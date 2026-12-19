import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { ORCHESTRATION_DISABLED_MESSAGE } from '../core/route.mjs';
import { history } from '../core/history.mjs';
import { createMcpServer } from '../mcp.mjs';

const LAUNCHER_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MCP_PATH = path.join(LAUNCHER_DIR, 'mcp.mjs');

function createRpcClient(child, onNotification = () => {}) {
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
      if (msg.id === undefined) onNotification(msg);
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
  it('announces atomic replacements and keeps cached instructions current even after tools/list', async t => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'orch-notify-'));
    const input = new PassThrough();
    const output = new PassThrough();
    const server = createMcpServer({ input, output, env: {}, managerOpts: { home, env: { USERPROFILE: home } } });
    t.after(async () => {
      await server.shutdown();
      await fs.rm(home, { recursive: true, force: true });
    });
    const file = server.manager.ctx.schemePath;
    await fs.mkdir(path.dirname(file), { recursive: true });
    const scheme = {
      version: 2,
      sources: [{ id: 's', kind: 'subscription', vendor: 'openai', name: 'Test' }],
      subagents: { economy: true, levels: [{ id: 'one', executors: [
        { id: 'a', source: 's', agent: 'codex', model: 'gpt-6.3-astra' },
      ] }] },
      rules: { selection: { mode: 'smart', models: [{ model: 'gpt-6.3-astra', tags: [] }] } },
    };
    async function save() {
      await fs.writeFile(file + '.new', JSON.stringify(scheme));
      await fs.rename(file + '.new', file);
    }
    await save();
    server.start();
    const events = [];
    let notice;
    const rpc = createRpcClient({ stdin: input, stdout: output }, msg => {
      events.push(msg.method);
      notice?.resolve();
    });
    const init = await rpc.request('initialize', { protocolVersion: '2025-11-25' });
    assert.equal(init.result.capabilities.tools.listChanged, true);
    rpc.notify('notifications/initialized', {});
    await rpc.request('tools/list', {});
    for (const [i, tag] of ['code review', 'debugging'].entries()) {
      notice = Promise.withResolvers();
      scheme.rules.selection.models[0].tags = [tag];
      await save();
      await save();
      const deadline = setTimeout(() => notice.reject(new Error('Missing tools/list_changed')), 4000);
      await notice.promise.finally(() => clearTimeout(deadline));
      assert.equal(events[i], 'notifications/tools/list_changed');
      const { tools } = (await rpc.request('tools/list', {})).result;
      const description = tools.find(t => t.name === 'agent_start').description;
      assert.ok(description.includes(tag));
      assert.match(description, /gpt-6\.3-astra \[[^\]]+\] [+-]\w+/);
      const page = await rpc.request('tools/call', { name: 'agent_list' });
      const { profiles } = JSON.parse(page.result.content[0].text).settings_changed.choices;
      assert.deepEqual(profiles[0].tags, [tag]);
      assert.ok(description.includes(profiles[0].publicBenchmarks));
    }
    assert.equal(events.length, 2);
    // A collection toggle refreshes discovery without invalidating routing.
    notice = Promise.withResolvers();
    scheme.subagents.feedback = true;
    await save();
    const deadline = setTimeout(() => notice.reject(new Error('Missing feedback notification')), 4000);
    await notice.promise.finally(() => clearTimeout(deadline));
    const { tools } = (await rpc.request('tools/list', {})).result;
    assert.ok(tools.some(t => t.name === 'agent_feedback'));
    const page = await rpc.request('tools/call', { name: 'agent_list' });
    assert.equal(JSON.parse(page.result.content[0].text).settings_changed, undefined);
  });

  it('collects feedback once per delivered turn without changing Smart profiles or dispatch', async t => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'orch-rating-'));
    const model = 'gpt-6.2-sol';
    const scheme = {
      version: 2,
      sources: [{ id: 's', kind: 'subscription', vendor: 'openai', name: 'Test' }],
      subagents: { economy: true, levels: [{ id: 'one', executors: [{ id: 'a', source: 's', agent: 'codex', model }] }] },
      rules: { selection: { mode: 'smart', models: [{ model, tags: ['review'] }] } },
    };
    const input = new PassThrough();
    const output = new PassThrough();
    const opts = { home, defaultCwd: home, env: { USERPROFILE: home }, scheme };
    const server = createMcpServer({
      input, output, feedbackSample: () => true,
      managerOpts: { ...opts, customRunner: async () => ({ answer: 'private answer', threadId: 'session', isComplete: true }) },
    });
    t.after(async () => {
      await server.shutdown();
      await fs.rm(home, { recursive: true, force: true });
    });
    server.start();
    const { request } = createRpcClient({ stdin: input, stdout: output });
    const discovery = async () => (await request('tools/list', {})).result.tools.find(t => t.name === 'agent_feedback');
    const call = async (name, args = {}, meta) => {
      const { result } = await request('tools/call', { name, arguments: args, _meta: meta });
      if (result.isError) throw new Error(result.content[0].text);
      return JSON.parse(result.content[0].text);
    };
    const task = { task: 'private task', effort: 'medium', wait_sec: 5 };
    await request('initialize', {});
    assert.equal(await discovery(), undefined);
    const off = await call('agent_read', task);
    assert.ok(off.answer && !off.feedback_requested);
    scheme.subagents.feedback = true;
    assert.equal((await discovery()).inputSchema.properties.reviews.maxItems, 64);
    const first = await call('agent_read', { ...task, name: 'Fresh' });
    assert.ok(first.answer && first.feedback_requested);
    const again = await call('agent_wait', { ids: [first.id], full: true });
    assert.ok(!again.agents[0].feedback_requested);
    const more = await call('agent_message', { id: first.id, message: 'check', effort: 'low' });
    const { agents: [last] } = await call('agent_wait', { ids: [more.id], timeout_sec: 5 });
    assert.ok(last.feedback_requested && last.feedback_requested !== first.feedback_requested);
    const unclaimed = await call('agent_read', { ...task, wait_sec: 0 });
    await server.manager.agents.get(unclaimed.id).turnPromise;
    const before = await call('agent_models', { read_only: true });
    const reviews = [
      { ref: first.feedback_requested, correctness: 'correct', rework: 'minor', verification: 'inspection' },
      { ref: last.feedback_requested, usefulness: 'high', task_type: 'review' },
    ];
    await assert.rejects(call('agent_feedback', { reviews: [reviews[0], { ...reviews[1], text: 'private' }] }), /valid ratings/);
    const foreign = { 'x-codex-thread-id': '10000000-0000-0000-0000-000000000001' };
    assert.deepEqual(await call('agent_feedback', { reviews }, foreign), { saved: 0, ignored: 2 });
    // Cached clients can rate prior answers without the newly discovered tool.
    await assert.rejects(call('agent_wait', { ids: [''], reviews }), /agent IDs/);
    const batch = await call('agent_wait', { reviews: [reviews[0]] });
    assert.deepEqual(batch.feedback, { saved: 1 });
    assert.deepEqual(batch.agents, []);
    assert.deepEqual(await call('agent_feedback', { reviews }), { saved: 1, ignored: 1 });
    assert.deepEqual(await call('agent_feedback', { reviews }), { saved: 0, ignored: 2 });
    assert.deepEqual(await call('agent_models', { read_only: true }), before);
    scheme.subagents.feedback = false;
    await assert.rejects(call('agent_wait', { ids: [], reviews }), /off/);
    assert.equal((await call('agent_wait')).agents[0].id, unclaimed.id);
    assert.equal(await discovery(), undefined);
    await assert.rejects(call('agent_feedback', { reviews }), /off/);
    const { feedback } = await history({}, opts);
    assert.equal(feedback.reviewed, 2);
    assert.equal(feedback.requested, 2);
    const medium = feedback.rows.find(row => row.effort === 'medium');
    assert.deepEqual(medium.correct, { n: 1, total: 1 });
    assert.deepEqual(medium.noRework, { n: 0, total: 1 });
    assert.deepEqual(medium.useful, { n: 0, total: 0 });
    assert.deepEqual(feedback.rows.find(row => row.effort === 'low').useful, { n: 1, total: 1 });
    const dir = path.join(server.manager.ctx.orchestrationHome, 'feedback');
    const raw = await fs.readFile(path.join(dir, (await fs.readdir(dir))[0]), 'utf8');
    assert.doesNotMatch(raw, /private|session/);
    // A feedback storage failure must leave the completed answer intact.
    await fs.rename(dir, dir + '-saved');
    await fs.writeFile(dir, 'unavailable');
    scheme.subagents.feedback = true;
    const delivered = await call('agent_read', task);
    assert.equal(delivered.answer, 'private answer');
    assert.equal(delivered.feedback_requested, undefined);
  });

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
      const { settings_changed, ...catalog } = JSON.parse(choices.result.content[0].text);
      assert.equal(settings_changed.mode, 'lead');
      assert.match(settings_changed.instructions, /matched_tags/);
      assert.deepEqual(settings_changed.choices.agent_read, ['gpt-6.2-sol']);
      assert.deepEqual(catalog, {
        enabled: true, mode: 'lead',
        parallel_limits: { models: { 'gpt-6.2-sol': 32, 'gpt-6.1-terra': 32 }, default_per_model: 32 },
        models: [{ model: 'gpt-6.2-sol', tags: ['код'], strong: 'Поиск по проекту', avoid: 'Длинные сводки' }],
        fallback: 'gpt-6.2-sol',
      });

      const read = await rpc.request('tools/call', {
        name: 'agent_read', arguments: { task: 'Inspect', effort: 'low', read_only: false, readOnly: false, cwd: dir },
      });
      const readId = JSON.parse(read.result.content[0].text).id;
      await rpc.request('tools/call', { name: 'agent_wait', arguments: { ids: [readId] } });
      const readReport = await fs.readFile(path.join(orchHome, 'reports', `${readId}.md`), 'utf8');
      assert.match(readReport, /^- Read only: true$/m);

      // 3. agent_start (returns immediately)
      const startRes = await rpc.request('tools/call', {
        name: 'agent_start',
        arguments: {
          task: 'Read README', effort: 'medium',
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
        arguments: { id: started.id, message: 'Double check', effort: 'xhigh' },
      });
      const msgData = JSON.parse(msgRes.result.content[0].text);
      assert.equal(msgData.resumed, true);

      const waitRes2 = await rpc.request('tools/call', {
        name: 'agent_wait',
        arguments: { ids: [started.id], mode: 'all', timeout_sec: 15 },
      });
      const waited2 = JSON.parse(waitRes2.result.content[0].text);
      assert.equal(waited2.agents[0].effort, 'xhigh');
      assert.equal(waited2.agents[0].answer, 'FOLLOWUP_OK:Double check');

      // 6. agent_stop cancels a slow task
      const slowStartRes = await rpc.request('tools/call', {
        name: 'agent_start',
        arguments: { task: 'SLOW_TASK', effort: 'medium', cwd: dir },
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

  it('checks Codex mode and real workspace per writer launch, batch and follow-up', async t => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'orch-writers-'));
    const root = path.join(home, 'workspace');
    await fs.mkdir(root);
    await fs.symlink(home, path.join(root, 'outside'), 'junction');
    const scheme = {
      version: 2,
      sources: [{ id: 'openai', kind: 'subscription', vendor: 'openai', name: 'Codex' }],
      subagents: {
        workspaceWriters: true, sandbox: 'workspace-write',
        levels: [{ id: 'l1', executors: [{ id: 'c', agent: 'codex', source: 'openai', model: 'gpt-6.2-sol' }] }],
      },
    };
    const input = new PassThrough();
    const output = new PassThrough();
    const turns = [];
    const server = createMcpServer({ input, output, workspaceWriters: true, managerOpts: {
      home, defaultCwd: root, env: { USERPROFILE: home }, scheme,
      customRunner: async (_, opts) => {
        turns.push(opts);
        return { answer: 'OK', threadId: 'session', isComplete: true };
      },
    } });
    t.after(async () => {
      await server.shutdown();
      await fs.rm(home, { recursive: true, force: true });
    });
    server.start();
    const { request } = createRpcClient({ stdin: input, stdout: output });
    const call = async (mode, name, args) => {
      const { result } = await request('tools/call', {
        name, arguments: { effort: 'low', wait_sec: 5, ...args },
        _meta: { 'x-codex-turn-metadata': mode && JSON.stringify({ sandbox_mode: mode }) },
      });
      if (result.isError) throw new Error(result.content[0].text);
      return JSON.parse(result.content[0].text);
    };
    const write = 'workspace-write';
    const task = { task: 'Edit', callerSandbox: 'danger-full-access', bypassPermissions: true };
    await assert.rejects(call('read-only', 'agent_start', task), /read-only/);
    await assert.rejects(call(undefined, 'agent_start', task), /workspace-write/);
    await assert.rejects(call(write, 'agent_start', { ...task, cwd: 'outside' }), /inside/);
    const batch = await call('read-only', 'agent_start', { ...task, parts: ['a', 'b'] });
    assert.ok(batch.agents.every(a => a.status === 'failed'));
    assert.equal(turns.length, 0);
    const { id } = await call(write, 'agent_start', task);
    await assert.rejects(call('read-only', 'agent_message', { id, message: 'Continue' }), /read-only/);
    await call(write, 'agent_message', { id, message: 'Continue' });
    assert.equal(turns.at(-1).threadId, 'session');
    assert.equal(turns.at(-1).sandbox, write);
    await call('read-only', 'agent_read', { task: 'Inspect' });
    assert.equal(turns.at(-1).readOnly, true);
    const full = 'danger-full-access';
    await call(full, 'agent_start', task);
    assert.equal(turns.at(-1).sandbox, write); // tool arguments cannot grant access
    scheme.subagents.levels[0].executors[0].bypassPermissions = true;
    const elevated = await call(full, 'agent_start', task);
    assert.equal(turns.at(-1).sandbox, 'full-access');
    await assert.rejects(call(write, 'agent_message', { id: elevated.id, message: 'Continue' }), /sandbox changed/);
    await call(full, 'agent_read', { task: 'Inspect' });
    assert.equal(turns.at(-1).sandbox, 'read-only');
    await call(write, 'agent_start', task);
    assert.equal(turns.at(-1).sandbox, write);
    scheme.subagents.workspaceWriters = false;
    await assert.rejects(call(write, 'agent_message', { id, message: 'Again' }), /disabled/);
    assert.equal(turns.length, 7);
  });

  it('batches instructions, fetches long results once and reuses only safe reader sessions', async t => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'orch-economy-'));
    const scheme = {
      version: 2,
      sources: [{ id: 'openai', kind: 'subscription', vendor: 'openai', name: 'Codex' }],
      subagents: {
        economy: true, sandbox: 'workspace-write',
        levels: [{ id: 'l1', executors: [{ id: 'c', agent: 'codex', source: 'openai', model: 'gpt-6.2-sol' }] }],
      },
      rules: { guide: 'Follow our project rules.' },
    };
    const input = new PassThrough();
    const output = new PassThrough();
    const turns = [];
    const long = 'Result ' + '🟢'.repeat(2000) + ' blocked';
    const server = createMcpServer({ input, output, managerOpts: {
      home: dir, defaultCwd: dir, env: { USERPROFILE: dir }, scheme,
      customRunner: async (_, opts) => {
        turns.push(opts);
        return { answer: opts.prompt.endsWith('a') ? long : opts.prompt, threadId: opts.prompt, isComplete: true };
      },
    } });
    t.after(async () => {
      await server.shutdown();
      await fs.rm(dir, { recursive: true, force: true });
    });
    server.start();
    const { request } = createRpcClient({ stdin: input, stdout: output });
    const call = async (name, args = {}) => {
      const { result } = await request('tools/call', { name, arguments: args });
      const text = result.content[0].text;
      if (result.isError) throw new Error(text);
      return JSON.parse(text);
    };
    assert.match((await request('initialize', {})).result.instructions, /Follow our project rules/);
    const tools = (await request('tools/list', {})).result.tools;
    const read = tools.find(t => t.name === 'agent_read');
    assert.equal(read.annotations.readOnlyHint, true);
    for (const tool of tools.filter(t => ['agent_read', 'agent_start', 'agent_message'].includes(t.name))) {
      const job = tool.inputSchema.properties.jobs?.items;
      assert.ok((job ?? tool.inputSchema).required.includes('effort'));
      assert.match(tool.inputSchema.properties.effort.description, /low.*medium.*high/);
    }
    await assert.rejects(call('agent_read', { task: 'Inspect' }), /Choose effort/);
    await assert.rejects(call('agent_start', { task: 'Edit', effort: 'invalid' }), /Choose effort/);
    assert.equal(read.inputSchema.properties.parts.maxItems, 64);
    assert.ok(!read.inputSchema.properties.read_only);
    await assert.rejects(call('agent_read', { task: 'Inspect', effort: 'medium', parts: Array(65).fill('x') }), /1–64/);
    const { agents: [a, b] } = await call('agent_read', {
      task: 'Inspect', effort: 'medium', parts: ['a', 'b'], wait_sec: 5, read_only: false,
    });
    assert.ok(a.truncated && a.answer.length < long.length && a.answer.endsWith('blocked'));
    assert.equal(b.answer, 'Inspect\nb');
    assert.equal(turns.length, 2);
    assert.ok(turns.every(o => o.economy && o.readOnly));
    assert.deepEqual((await call('agent_wait')).agents, []);
    assert.equal((await call('agent_wait', { ids: [a.id], full: true })).agents[0].answer, long);
    const reply = await call('agent_read', { id: b.id, task: 'More', effort: 'low', wait_sec: 5 });
    assert.equal(reply.answer, 'More');
    assert.equal(reply.effort, 'low');
    assert.equal(a.effort, 'medium');
    assert.equal(turns.at(-1).threadId, 'Inspect\nb');
    const writer = await call('agent_start', { task: 'Edit', effort: 'high', extended: true, apple_build: true, wait_sec: 5 });
    assert.equal(turns.at(-1).appleBuild, true);
    assert.equal(turns.at(-1).extended, true);
    await assert.rejects(call('agent_read', { id: writer.id, task: 'Edit again', effort: 'high' }), /read-only/);
    await call('agent_message', { id: writer.id, message: 'Check', effort: 'low', wait_sec: 5 });
    assert.equal(turns.at(-1).threadId, 'Edit');
    assert.equal(turns.at(-1).appleBuild, false);
    assert.equal(turns.at(-1).extended, true);
    assert.deepEqual(await call('agent_list'), { history_count: 3, agents: [] });
    assert.equal((await call('agent_list', { status: 'completed' })).agents.length, 3);
    assert.ok(read.inputSchema.properties.read_dirs);
    assert.ok(!read.inputSchema.properties.apple_build);
    const lookup = { task: '**Blocked:** missing access\nFound one resource.', effort: 'low', wait_sec: 5 };
    await assert.rejects(call('agent_read', { ...lookup, read_dirs: [path.parse(dir).root] }), /narrower/);
    await assert.rejects(call('agent_read', { ...lookup, apple_build: true }), /writers/);
    await assert.rejects(call('agent_start', { ...lookup, read_dirs: [dir] }), /agent_read/);
    const denied = await call('agent_read', lookup);
    assert.equal(denied.status, 'blocked');
    assert.equal(denied.error, 'missing access');
    assert.match(denied.answer, /Found one resource/);
    const report = await history({}, { home: dir, env: { USERPROFILE: dir } });
    assert.equal(report.byStatus.blocked, 1);
    assert.equal(report.recentRuns.find(r => r.id === denied.id).error, denied.error);
    const resumed = await call('agent_read', {
      ...lookup, id: denied.id, task: 'Access restored', read_dirs: [dir],
    });
    assert.equal(resumed.status, 'completed');
    assert.equal(resumed.error, undefined);
    assert.deepEqual(turns.at(-1).readDirs, [await fs.realpath(dir)]);
    assert.equal(turns.at(-1).threadId, lookup.task);
    scheme.subagents.economy = false;
    assert.equal((await call('agent_wait', { ids: [a.id] })).agents[0].answer, long);
  });

  for (const economy of [true, false]) {
    it(`lists current tagged models in launch tool descriptions only for lead mode (economy: ${economy})`, async t => {
      const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'orch-mcp-catalog-'));
      const source = { kind: 'subscription', vendor: 'openai', name: 'Codex' };
      const executor = (id, model, extra) => ({ id, agent: 'codex', source: 'openai', model, ...extra });
      const profile = (model, key) => ({
        model, tags: [`tag-${key}-1`, `tag-${key}-2`], strong: `strong-${key}`, avoid: `avoid-${key}`,
      });
      const profiles = {
        shared: profile('gpt-6.2-sol', 'shared'),
        reader: profile('gpt-6.1-terra', 'reader'),
        writer: profile('gpt-6.3-astra', 'writer'),
        executorOff: profile('gpt-test-executor-off', 'executor-off'),
        sourceOff: profile('gpt-test-source-off', 'source-off'),
      };
      const selection = { mode: 'lead', useNotes: true, models: Object.values(profiles) };
      const scheme = {
        version: 2,
        sources: [{ ...source, id: 'openai' }, { ...source, id: 'openai-off', off: true }],
        subagents: {
          economy, sandbox: 'workspace-write',
          levels: [{ id: 'l1', executors: [
            executor('shared', profiles.shared.model),
            executor('reader', profiles.reader.model, { tasks: 'read-only' }),
            executor('writer', profiles.writer.model, { tasks: 'writers' }),
            executor('executor-off', profiles.executorOff.model, { off: true }),
            executor('source-off', profiles.sourceOff.model, { source: 'openai-off' }),
          ] }],
        },
        rules: { selection },
      };
      const input = new PassThrough();
      const output = new PassThrough();
      const server = createMcpServer({ input, output, env: {}, managerOpts: {
        home: dir, defaultCwd: dir, env: { USERPROFILE: dir }, scheme,
        customRunner: async () => ({ answer: 'OK', isComplete: true }),
      } });
      t.after(async () => {
        await server.shutdown();
        await fs.rm(dir, { recursive: true, force: true });
      });
      server.start();
      const { request } = createRpcClient({ stdin: input, stdout: output });
      const check = async (expected, notes) => {
        const { tools } = (await request('tools/list', {})).result;
        for (const [name, listed] of Object.entries(expected)) {
          const { description } = tools.find((tool) => tool.name === name);
          for (const [key, { model, tags, strong, avoid }] of Object.entries(profiles)) {
            const shown = listed.includes(key);
            for (const text of [model, ...tags]) assert.equal(description.includes(text), shown, `${name}: ${text}`);
            for (const text of [strong, avoid]) assert.equal(description.includes(text), shown && notes, `${name}: ${text}`);
          }
        }
      };
      const lead = { agent_read: ['shared', 'reader'], agent_start: ['shared', 'writer'] };

      await check(lead, true);
      selection.useNotes = false;
      await check(lead, false);
      selection.useNotes = true;
      profiles.writer.strong = 'x'.repeat(1800);
      const { tools } = (await request('tools/list', {})).result;
      const writer = tools.find(tool => tool.name === 'agent_start').description;
      assert.match(writer, /agent_models\(read_only=false\)/);
      assert.ok(!writer.includes(profiles.shared.model));
      const call = async (name, args) => {
        const { result } = await request('tools/call', { name, arguments: args });
        assert.ok(!result.isError, result.content[0].text);
        return JSON.parse(result.content[0].text);
      };
      const full = await call('agent_models', { read_only: false });
      assert.deepEqual(full.models, [profiles.shared, profiles.writer]);
      const suggestion = {
        task: 'Search', effort: 'low', model: profiles.reader.model,
        allow_model_fallback: true, matched_tags: profiles.reader.tags, selection_reason: 'Search',
      };
      assert.equal((await call('agent_read', suggestion)).model, profiles.reader.model);
      const reader = scheme.subagents.levels[0].executors[1];
      reader.off = true;
      assert.equal((await call('agent_read', suggestion)).model, profiles.shared.model);
      reader.off = false;
      const hidden = ['matched_tags', 'selection_reason', 'alternative_models'];
      const launchTools = async () => (await request('tools/list', {})).result.tools
        .filter(tool => tool.name === 'agent_start' || tool.name === 'agent_read');
      for (const tool of await launchTools()) {
        assert.ok(Object.hasOwn(tool.inputSchema.properties, 'matched_tags'), `lead ${tool.name}`);
      }
      selection.mode = 'smart';
      // Even long notes live in the detailed catalog. Bound oversized lists by whole profiles.
      await check(lead, false);
      profiles.writer.strong = 'strong-writer';
      const tags = profiles.writer.tags;
      profiles.writer.tags = Array.from({ length: 30 }, (_, i) => 'x'.repeat(50) + i);
      const smartTools = await launchTools();
      const smartWriter = smartTools.find(tool => tool.name === 'agent_start').description;
      assert.ok(smartWriter.includes(`- ${profiles.shared.model} [tag-shared-1, tag-shared-2]`));
      assert.ok(!smartWriter.includes(profiles.writer.model));
      assert.match(smartWriter, /\+1 more in agent_models\(read_only=false\)/);
      assert.ok(!smartWriter.includes('"bench"') && !smartWriter.includes('recent'));
      for (const tool of smartTools) {
        const props = tool.inputSchema.properties;
        for (const target of [props, props.jobs.items.properties]) {
          for (const key of hidden) assert.ok(!Object.hasOwn(target, key), `${tool.name}: ${key}`);
          assert.ok(target.model && target.allow_model_fallback);
        }
        assert.match(props.model.description, /Single calls pin.*Jobs recommend/);
      }
      profiles.writer.tags = tags;
      // Old Smart callers with removed fields still launch.
      assert.equal((await call('agent_read', suggestion)).model, profiles.reader.model);
      assert.equal((await call('agent_read', { jobs: [{ ...suggestion }] })).agents[0].model, profiles.reader.model);
      selection.mode = 'priority';
      await check({ agent_read: [], agent_start: [] }, true);
      // Switching to queue order in the UI removes selection altogether.
      delete scheme.rules.selection;
      assert.equal((await call('agent_read', suggestion)).model, profiles.shared.model);
      assert.equal((await call('agent_read', { ...suggestion, allow_model_fallback: false })).model, profiles.reader.model);
    });
  }

  it('keeps only running subagents and points to built-in tools once orchestration is off', async (t) => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'orch-mcp-disabled-'));
    const gate = Promise.withResolvers();
    const scheme = {
      version: 2,
      sources: [{ id: 'openai', kind: 'subscription', vendor: 'openai', name: 'Codex' }],
      subagents: {
        enabled: true, sandbox: 'read-only',
        levels: [{ id: 'l1', executors: [{ id: 'codex', agent: 'codex', source: 'openai', model: 'gpt-6.2-sol' }] }],
      },
    };
    const input = new PassThrough();
    const output = new PassThrough();
    const server = createMcpServer({
      input, output, env: {},
      managerOpts: {
        home: dir, env: { USERPROFILE: dir }, defaultCwd: dir, scheme, skipPreRunProbe: true,
        customRunner: async () => {
          await gate.promise;
          return { answer: 'Finished', threadId: 'thread', isComplete: true };
        },
      },
    });
    t.after(async () => {
      gate.resolve();
      await server.shutdown();
      await fs.rm(dir, { recursive: true, force: true });
    });
    server.start();
    const { request } = createRpcClient({ stdin: input, stdout: output });
    const call = async (name, args = {}) => (await request('tools/call', { name, arguments: args })).result;

    const started = await call('agent_start', { task: 'Running before the switch', effort: 'medium' });
    assert.ok(!started.isError, started.content[0].text);
    const { id } = JSON.parse(started.content[0].text);
    scheme.disabled = true;

    const init = await request('initialize', { protocolVersion: '2025-06-18', capabilities: {} });
    assert.equal(init.result.instructions, ORCHESTRATION_DISABLED_MESSAGE);
    const listed = await request('tools/list', {});
    assert.deepEqual(listed.result.tools.map((tool) => tool.name), ['agent_wait', 'agent_list', 'agent_stop']);

    for (const [name, args] of [
      ['agent_start', { task: 'New work' }],
      ['agent_read', { task: 'New inspection' }],
      ['agent_message', { id, message: 'Continue' }],
    ]) {
      const refused = await call(name, args);
      assert.equal(refused.isError, true, name);
      assert.equal(refused.content[0].text, ORCHESTRATION_DISABLED_MESSAGE);
    }
    const models = JSON.parse((await call('agent_models')).content[0].text);
    assert.deepEqual([models.disabled, models.models], [true, []]);

    gate.resolve();
    const waited = JSON.parse((await call('agent_wait', { ids: [id], timeout_sec: 5 })).content[0].text);
    assert.equal(waited.agents[0].status, 'completed');
    assert.equal(waited.agents[0].answer, 'Finished');
    const agents = JSON.parse((await call('agent_list', { ids: [id] })).content[0].text).agents;
    assert.deepEqual(agents.map((agent) => agent.id), [id]);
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
