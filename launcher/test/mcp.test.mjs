import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createMcpServer } from '../mcp.mjs';

const LAUNCHER_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MCP_PATH = path.join(LAUNCHER_DIR, 'mcp.mjs');

function createRpcClient(child) {
  let nextId = 1;
  let buf = '';
  const pending = new Map();

  child.stdout.on('data', (chunk) => {
    buf += chunk.toString('utf8');
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      if (msg.id !== undefined && pending.has(msg.id)) {
        const { resolve } = pending.get(msg.id);
        pending.delete(msg.id);
        resolve(msg);
      }
    }
  });

  const request = (method, params) =>
    new Promise((resolve, reject) => {
      const id = nextId++;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`MCP request ${method} timed out`));
      }, 15_000);
      pending.set(id, {
        resolve: (msg) => {
          clearTimeout(timer);
          resolve(msg);
        },
      });
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });

  const notify = (method, params) => {
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n');
  };

  return { request, notify };
}

async function stopChild(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  await new Promise((resolve) => {
    const done = () => resolve();
    child.once('exit', done);
    child.once('close', done);
    try {
      child.stdin?.end();
    } catch {}
    try {
      child.kill();
    } catch {}
  });
}

async function writeFakeCli(dir, name, scriptBody) {
  const scriptPath = path.join(dir, `${name}.mjs`);
  await fs.writeFile(scriptPath, scriptBody, 'utf8');
  if (process.platform === 'win32') {
    const cmdPath = path.join(dir, `${name}.cmd`);
    await fs.writeFile(cmdPath, `@"${process.execPath}" "%~dp0\\${name}.mjs" %*\r\n`, 'utf8');
    return cmdPath;
  }
  const shPath = path.join(dir, name);
  await fs.writeFile(shPath, `#!/bin/sh\nexec "${process.execPath}" "${scriptPath}" "$@"\n`, 'utf8');
  await fs.chmod(shPath, 0o755);
  return shPath;
}

describe('MCP server stdio round-trip and recursion guard', () => {
  it('preserves UTF-8 characters split across incoming chunks', async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    const server = createMcpServer({ input, output, env: {} });
    server.start();
    try {
      const request = Buffer.from('{"jsonrpc":"2.0","id":"тест","method":"ping"}\n');
      const split = request.indexOf(Buffer.from('т')) + 1;
      const response = new Promise((resolve) => output.once('data', resolve));
      input.write(request.subarray(0, split));
      input.write(request.subarray(split));
      assert.deepEqual(JSON.parse(await response), { jsonrpc: '2.0', id: 'тест', result: {} });
    } finally {
      await server.shutdown();
    }
  });

  it('handles initialize, tools/list with filtered rules, agent_start -> agent_wait -> agent_message -> agent_stop', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'orch-mcp-'));
    let child;
    try {
      const orchHome = path.join(dir, 'orchestration');
      const binDir = path.join(dir, 'bin');
      const codexHome = path.join(dir, 'codex-second');
      await Promise.all([
        fs.mkdir(orchHome, { recursive: true }),
        fs.mkdir(binDir, { recursive: true }),
        fs.mkdir(codexHome, { recursive: true }),
      ]);

      await fs.writeFile(
        path.join(codexHome, 'models_cache.json'),
        JSON.stringify({
          models: [
            { slug: 'gpt-6.2-sol', supported_reasoning_levels: [{ effort: 'high' }, { effort: 'xhigh' }] },
            { slug: 'gpt-6.1-terra', supported_reasoning_levels: [{ effort: 'medium' }, { effort: 'high' }] },
          ],
        }),
        'utf8',
      );

      // Fake codex CLI: handles `features list`, `app-server`, and `exec` (including `resume` and slow task)
      const fakeCodex = await writeFakeCli(
        binDir,
        'codex',
        `
const args = process.argv.slice(2);
if (args[0] === 'features' && args[1] === 'list') {
  console.log('apps stable true');
  process.exit(0);
} else if (args[0] === 'app-server') {
  let buf = '';
  process.stdin.on('data', (c) => {
    buf += c.toString('utf8');
    let nl;
    while ((nl = buf.indexOf('\\n')) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      if (msg.method === 'initialize') {
        console.log(JSON.stringify({ id: msg.id, result: { ok: true } }));
      } else if (msg.method === 'account/rateLimits/read') {
        console.log(JSON.stringify({ id: msg.id, result: { rateLimits: { primary: { usedPercent: 10 } } } }));
      }
    }
  });
} else {
  let stdin = '';
  process.stdin.on('data', (c) => { stdin += c.toString('utf8'); });
  process.stdin.on('end', () => {
    const isResume = args.includes('resume');
    const depth = process.env.ORCHESTRATION_DEPTH || 'unset';
    if (stdin.includes('SLOW_TASK')) {
      console.log(JSON.stringify({ type: 'thread.started', thread_id: 'thr_slow_12345678' }));
      setTimeout(() => process.exit(0), 30000);
      return;
    }
    console.log(JSON.stringify({ type: 'thread.started', thread_id: 'thr_mcp_12345678' }));
    const reply = isResume
      ? 'FOLLOWUP_OK:' + stdin.trim()
      : 'HELLO_FROM_FAKE_CODEX(depth=' + depth + ')';
    console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: reply } }));
    console.log(JSON.stringify({ type: 'turn.completed' }));
    process.exit(0);
  });
}
`,
      );

      const scheme = {
        version: 2,
        sources: [
          { id: 'openai-second', kind: 'subscription', vendor: 'openai', name: 'Second', home: codexHome },
          { id: 'strata', kind: 'local', vendor: 'strata', name: 'Strata', url: 'http://127.0.0.1:8081' },
        ],
        subagents: {
          enabled: true,
          sandbox: 'workspace-write',
          levels: [
            {
              id: 'l1',
              executors: [
                { id: 'codex-second', agent: 'codex', source: 'openai-second', model: 'gpt-6.2-sol', models: ['gpt-6.2-sol', 'gpt-6.1-terra'], effort: 'high', clean: true },
              ],
            },
            {
              id: 'l2',
              executors: [
                { id: 'qwen', agent: 'copilot', source: 'strata', model: 'qwen4', off: true },
              ],
            },
          ],
        },
        rules: {
          guide: 'Launch parallel subagents before waiting.',
          models: [
            { model: 'gpt-6.1-terra', effort: 'medium', when: 'Read-only search.' },
            { model: 'qwen4', effort: 'low', when: 'Disabled local model should not appear.' },
          ],
        },
      };
      await fs.writeFile(path.join(orchHome, 'scheme.json'), JSON.stringify(scheme, null, 2), 'utf8');

      child = spawn(process.execPath, [MCP_PATH], {
        cwd: dir,
        env: {
          ...process.env,
          USERPROFILE: dir,
          HOME: dir,
          ORCHESTRATION_HOME: orchHome,
          CODEX_SUBAGENTS_BIN: fakeCodex,
          ORCHESTRATION_DEPTH: '0',
        },
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      });

      const rpc = createRpcClient(child);

      // 1. initialize
      const initRes = await rpc.request('initialize', {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'test-client', version: '1.0' },
      });
      assert.equal(initRes.result.protocolVersion, '2025-06-18');
      assert.equal(initRes.result.serverInfo.name, 'orchestration');
      assert.ok(initRes.result.instructions.includes('Launch parallel subagents before waiting.'));
      assert.ok(initRes.result.instructions.includes('gpt-6.1-terra'));
      assert.ok(!initRes.result.instructions.includes('`qwen4`'));

      rpc.notify('notifications/initialized', {});

      // 2. tools/list
      const listRes = await rpc.request('tools/list', {});
      const toolNames = listRes.result.tools.map((t) => t.name);
      assert.deepEqual(toolNames, [
        'agent_models',
        'agent_start',
        'agent_wait',
        'agent_message',
        'agent_list',
        'agent_stop',
        'agent_read',
      ]);
      assert.deepEqual(listRes.result.tools.filter(t => t.annotations?.readOnlyHint).map(t => t.name),
        ['agent_models', 'agent_wait', 'agent_list', 'agent_read']);
      const startTool = listRes.result.tools.find((tool) => tool.name === 'agent_start');
      assert.ok(startTool.description.includes('gpt-6.1-terra'));
      assert.ok(startTool.description.includes('Launch parallel subagents before waiting.'));
      assert.ok(!startTool.description.includes('`qwen4`'));

      // Updated settings are read by an already connected MCP session.
      scheme.rules.selection = {
        mode: 'lead',
        useNotes: true,
        fallback: 'gpt-6.2-sol',
        models: [
          { model: 'gpt-6.2-sol', tags: ['код'], strong: 'Поиск по проекту', avoid: 'Длинные сводки' },
          { model: 'qwen4', tags: ['логи'] },
        ],
      };
      await fs.writeFile(path.join(orchHome, 'scheme.json'), JSON.stringify(scheme), 'utf8');
      const choices = await rpc.request('tools/call', {
        name: 'agent_models', arguments: { read_only: true },
      });
      assert.deepEqual(JSON.parse(choices.result.content[0].text), {
        enabled: true, mode: 'lead',
        models: [{ model: 'gpt-6.2-sol', tags: ['код'], strong: 'Поиск по проекту', avoid: 'Длинные сводки' }],
        fallback: 'gpt-6.2-sol',
      });

      const read = await rpc.request('tools/call', {
        name: 'agent_read', arguments: { task: 'Inspect', read_only: false, readOnly: false, cwd: dir },
      });
      const readId = JSON.parse(read.result.content[0].text).id;
      await rpc.request('tools/call', { name: 'agent_wait', arguments: { ids: [readId] } });
      const readReport = await fs.readFile(path.join(orchHome, 'reports', `${readId}.md`), 'utf8');
      assert.match(readReport, /^- Read only: true$/m);

      // 3. agent_start (returns immediately)
      const startRes = await rpc.request('tools/call', {
        name: 'agent_start',
        arguments: {
          task: 'Read README',
          model: 'gpt-6.2-sol',
          allow_model_fallback: true,
          matched_tags: ['код', 'чужой тег'],
          selection_reason: 'Поиск по проекту',
          read_only: true,
          cwd: dir,
        },
      });
      assert.ok(!startRes.result.isError);
      const started = JSON.parse(startRes.result.content[0].text);
      assert.ok(started.id);
      assert.equal(started.executor, 'codex-second');
      assert.equal(started.agent, 'codex');
      assert.equal(started.source, 'openai-second');
      assert.equal(started.model, 'gpt-6.2-sol');
      assert.deepEqual(started.selection, {
        mode: 'lead', requestedModel: 'gpt-6.2-sol', tags: ['код'], reason: 'Поиск по проекту',
      });
      assert.equal(started.level, 1);

      // 4. agent_wait returns final answer and child saw ORCHESTRATION_DEPTH=1
      const waitRes = await rpc.request('tools/call', {
        name: 'agent_wait',
        arguments: { ids: [started.id], mode: 'all', timeout_sec: 15 },
      });
      const waited = JSON.parse(waitRes.result.content[0].text);
      assert.equal(waited.timed_out, false);
      assert.equal(waited.agents[0].status, 'completed', JSON.stringify(waited.agents[0]));
      assert.equal(waited.agents[0].answer, 'HELLO_FROM_FAKE_CODEX(depth=1)');

      // Report exists on disk in temp ORCHESTRATION_HOME/reports
      const reportContent = await fs.readFile(path.join(orchHome, 'reports', `${started.id}.md`), 'utf8');
      assert.ok(reportContent.includes('- Orchestrator: codex'));
      assert.ok(reportContent.includes('- Status: completed'));
      assert.ok(reportContent.includes('- Read only: true'));
      const recorded = JSON.parse(reportContent.match(/^- Routing: (.*)$/m)[1]);
      assert.deepEqual(recorded.selection, started.selection);
      assert.equal(recorded.events.length, 1);
      assert.equal(recorded.events[0].kind, 'assigned');
      assert.equal(recorded.events[0].source, 'openai-second');
      assert.ok(reportContent.includes('HELLO_FROM_FAKE_CODEX(depth=1)'));

      // 5. agent_message resumes on thread
      const msgRes = await rpc.request('tools/call', {
        name: 'agent_message',
        arguments: { id: started.id, message: 'Double check' },
      });
      const msgData = JSON.parse(msgRes.result.content[0].text);
      assert.equal(msgData.resumed, true);

      const waitRes2 = await rpc.request('tools/call', {
        name: 'agent_wait',
        arguments: { ids: [started.id], mode: 'all', timeout_sec: 15 },
      });
      const waited2 = JSON.parse(waitRes2.result.content[0].text);
      assert.equal(waited2.agents[0].answer, 'FOLLOWUP_OK:Double check');

      // 6. agent_stop cancels a slow task
      const slowStartRes = await rpc.request('tools/call', {
        name: 'agent_start',
        arguments: { task: 'SLOW_TASK', cwd: dir },
      });
      const slowStarted = JSON.parse(slowStartRes.result.content[0].text);

      const listAgentsRes = await rpc.request('tools/call', { name: 'agent_list', arguments: {} });
      const listed = JSON.parse(listAgentsRes.result.content[0].text);
      assert.ok(listed.agents.some((a) => a.id === slowStarted.id && a.status === 'running'));

      const stopRes = await rpc.request('tools/call', {
        name: 'agent_stop',
        arguments: { id: slowStarted.id },
      });
      const stopped = JSON.parse(stopRes.result.content[0].text);
      assert.equal(stopped.stopped, true);
      assert.equal(stopped.status, 'cut off');
    } finally {
      await stopChild(child);
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('exposes no tools and blocks calls when ORCHESTRATION_DEPTH >= 1 (recursion guard)', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'orch-mcp-depth-'));
    let child;
    try {
      child = spawn(process.execPath, [MCP_PATH], {
        cwd: dir,
        env: {
          ...process.env,
          USERPROFILE: dir,
          HOME: dir,
          ORCHESTRATION_HOME: path.join(dir, 'orchestration'),
          ORCHESTRATION_DEPTH: '1',
        },
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      });

      const rpc = createRpcClient(child);

      const initRes = await rpc.request('initialize', {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'nested-codex', version: '1.0' },
      });
      assert.equal(initRes.result.instructions, undefined);

      const listRes = await rpc.request('tools/list', {});
      assert.deepEqual(listRes.result.tools, []);

      const callRes = await rpc.request('tools/call', {
        name: 'agent_start',
        arguments: { task: 'Should be blocked' },
      });
      assert.equal(callRes.result.isError, true);
      assert.ok(callRes.result.content[0].text.includes('ORCHESTRATION_DEPTH'));
    } finally {
      await stopChild(child);
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});
