import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { describe, it } from 'node:test';
import { history, readUsage } from '../core/index.mjs';
import { ORCHESTRATION_DISABLED_MESSAGE } from '../core/route.mjs';
import {
  AgentManager,
  COPILOT_PROMPT_LIMIT,
  probeAntigravityExhaustion,
  runAntigravity,
  runClaudeCode,
  runCodex,
  runCopilot,
} from '../runners/index.mjs';
import { evaluateCodexLimits } from '../runners/codex.mjs';
import { LaunchFailed, parseResetTime, prepareSpawnCommand, runStreamingProcess } from '../runners/common.mjs';

function makeFakeChild({ stdoutLines = [], stderr = '', exitCode = 0, delayMs = 5, onStdin }) {
  const child = new EventEmitter();
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderrStream = new PassThrough();
  child.stdin = stdin;
  child.stdout = stdout;
  child.stderr = stderrStream;

  let stdinBuf = '';
  stdin.on('data', (chunk) => {
    stdinBuf += chunk.toString('utf8');
  });

  let finished = false;
  const finish = (code) => {
    if (finished) return;
    finished = true;
    stdout.end();
    stderrStream.end();
    child.emit('exit', code);
    child.emit('close', code);
  };

  child.kill = () => {
    finish(null);
  };

  const emitAll = () => {
    if (finished) return;
    onStdin?.(stdinBuf);
    for (const line of stdoutLines) {
      stdout.write((typeof line === 'string' ? line : JSON.stringify(line)) + '\n');
    }
    if (stderr) stderrStream.write(stderr);
    finish(exitCode);
  };

  setTimeout(emitAll, delayMs);
  return child;
}

it('unwraps npm launchers without passing prompts through cmd.exe', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'orch-shims-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const bin = path.join(dir, 'cli.cmd');
  const args = ['-p', 'one\n"two & three %PATH%'];
  const ctx = { platform: 'win32', nodePath: process.execPath };
  for (const name of ['cli.exe', 'cli.cjs']) {
    const target = path.join(dir, name);
    await fs.writeFile(target, '');
    const native = name.endsWith('.exe');
    await fs.writeFile(bin, (native ? '' : '"%_prog%" ') + '"%dp0%\\' + name + '"   %*');
    assert.deepEqual(await prepareSpawnCommand(ctx, bin, args),
      native ? { command: target, args } : { command: process.execPath, args: [target, ...args] });
  }
  await fs.writeFile(bin, '@echo %*');
  await assert.rejects(prepareSpawnCommand(ctx, bin, args), LaunchFailed);
});

it('stops the Windows tree before killing the parent and closes inherited pipes', async () => {
  const controller = new AbortController();
  const calls = [];
  const child = Object.assign(new EventEmitter(), {
    pid: 123, stdout: new PassThrough(), stderr: new PassThrough(), kill: () => calls.push('kill'),
  });
  const result = runStreamingProcess({
    platform: 'win32', env: {}, spawn: () => child,
    runCommand: async (cmd, args, opts) => {
      await new Promise(setImmediate);
      calls.push([path.basename(cmd), args, opts.windowsHide]);
    },
  }, { bin: 'x.exe', args: [] }, { signal: controller.signal });
  await new Promise(setImmediate);
  controller.abort();
  await result;
  assert.deepEqual(calls, [['taskkill.exe', ['/PID', '123', '/T', '/F'], true], 'kill']);
  assert.ok(child.stdout.destroyed && child.stderr.destroyed);
});

it('parses compound reset intervals, short retry windows and zoned clocks', () => {
  const now = Date.parse('2026-01-03T15:00:00Z');
  for (const [text, seconds] of [
    ['try again in 3 days', 259200], ['resets in 2 days 4 hours', 187200],
    ['retry after 1w 1d 2h', 698400], ['Retry-After: 20', 20],
    ['resets 5pm (Europe/Moscow)', 82800], ['resets at 17:00 (UTC)', 7200],
  ]) assert.equal(parseResetTime(text, now), now + seconds * 1000, text);
  assert.equal(parseResetTime('retry in 2 unknown', now), undefined);
});

it('preserves UTF-8 characters split across CLI output chunks', async () => {
  const child = new EventEmitter();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.stdin = new PassThrough();
  const answer = Buffer.from('{"answer":"готово"}\n');
  const split = answer.indexOf(Buffer.from('г')) + 1;
  const result = runStreamingProcess({ platform: 'linux', spawn: () => child }, {
    bin: 'fake-cli', args: [],
  }, {
    onEvent(event, run) {
      run.answer = event.answer;
    },
  });
  await new Promise(setImmediate);
  child.stdout.write(answer.subarray(0, split));
  child.stdout.end(answer.subarray(split));
  child.stderr.end();
  child.emit('close', 0);
  assert.equal((await result).answer, 'готово');
});

describe('agent runners and exhaustion migration', () => {
  it('runs codex with clean flags, .agent-profile lookup, HIDDEN_ENV, ORCHESTRATION_DEPTH=1, and resume', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'orch-run-codex-'));
    try {
      const codexHome = path.join(dir, 'codex-second');
      const projectDir = path.join(dir, 'repo', 'sub');
      await Promise.all([
        fs.mkdir(codexHome, { recursive: true }),
        fs.mkdir(projectDir, { recursive: true }),
      ]);
      await fs.writeFile(path.join(dir, 'repo', '.agent-profile'), 'custom-pack\n', 'utf8');
      await fs.mkdir(path.join(dir, '.codex'));
      await fs.writeFile(path.join(dir, '.codex', 'AGENTS.md'), 'Private instructions');
      await fs.writeFile(path.join(codexHome, 'custom-pack.config.toml'), 'model = "gpt-6.2-sol"\n', 'utf8');

      const spawns = [];
      const ctx = {
        _isContext: true,
        isCustom: true,
        platform: 'win32',
        home: dir,
        codexHome: path.join(dir, '.codex'),
        env: {
          USERPROFILE: dir,
          CLAUDECODE: '1',
          ANTHROPIC_API_KEY: 'secret-key',
          CODEX_API_KEY: 'inherited-key',
          OPENAI_API_KEY: 'inherited-key',
          CODEX_SUBAGENTS_BIN: 'C:\\fake\\codex.exe',
        },
        now: () => 1_700_000_000_000,
        runCommand: async (cmd, args) => {
          if (args[0] === 'features' && args[1] === 'list') {
            return {
              stdout: 'apps stable true\nplugins beta true\nprefer_mxc experimental false\n',
              stderr: '',
              exitCode: 0,
            };
          }
          return { stdout: '', stderr: '', exitCode: 1 };
        },
        spawn: (cmd, args, opts) => {
          let receivedStdin = '';
          const child = makeFakeChild({
            stdoutLines: [
              { type: 'thread.started', thread_id: 'thr_1234567890abcdef' },
              { type: 'item.completed', item: { type: 'file_change', changes: [{ path: 'a.js' }] } },
              { type: 'item.completed', item: { type: 'agent_message', text: 'Done from codex' } },
              { type: 'turn.completed' },
            ],
            onStdin: (s) => {
              receivedStdin = s;
            },
          });
          spawns.push({ cmd, args, opts, getStdin: () => receivedStdin });
          return child;
        },
      };

      const res = await runCodex(ctx, {
        source: { id: 'openai-second', name: 'Second', home: codexHome },
        executor: { id: 'codex-second', clean: true },
        model: 'gpt-6.2-sol',
        effort: 'xhigh',
        sandbox: 'full-access',
        readOnly: false,
        cwd: projectDir,
        prompt: 'Implement X',
        skipUsageWatch: true,
      });

      assert.equal(res.isComplete, true);
      assert.equal(res.answer, 'Done from codex');
      assert.equal(res.threadId, 'thr_1234567890abcdef');
      assert.deepEqual(res.files, ['a.js']);
      assert.equal(res.profile, 'custom-pack');

      const first = spawns[0];
      assert.equal(first.opts.windowsHide, true);
      assert.equal(first.opts.env.CODEX_HOME, codexHome);
      assert.equal(first.opts.env.CODEX_API_KEY, undefined);
      assert.equal(first.opts.env.OPENAI_API_KEY, undefined);
      assert.equal(first.opts.env.CLAUDECODE, '');
      assert.equal(first.opts.env.ANTHROPIC_API_KEY, '');
      assert.equal(first.opts.env.ORCHESTRATION_DEPTH, '1');
      assert.ok(first.args.includes('-p') && first.args.includes('custom-pack'));
      assert.ok(first.args.includes('--disable') && first.args.includes('apps'));
      assert.ok(!first.args.includes('plugins')); // kept when profile is active
      assert.ok(first.args.includes('--enable') && first.args.includes('prefer_mxc'));
      assert.ok(first.args.includes('--dangerously-bypass-approvals-and-sandbox'));
      assert.ok(first.getStdin().includes('TASK:\nImplement X'));

      const instructions = path.join(codexHome, 'AGENTS.md');
      await assert.rejects(fs.stat(instructions), { code: 'ENOENT' });
      ctx.env.CODEX_SUBAGENTS_SYNC_INSTRUCTIONS = '1';
      // Resume call uses `exec -p custom-pack resume ... <threadId> -`
      await runCodex(ctx, {
        source: { id: 'openai-second', name: 'Second', home: codexHome },
        executor: { id: 'codex-second', clean: true },
        model: 'config',
        effort: 'high',
        profile: 'custom-pack',
        sandbox: 'workspace-write',
        readOnly: true,
        cwd: projectDir,
        prompt: 'Follow up',
        threadId: 'thr_1234567890abcdef',
        isFollowUp: true,
        skipUsageWatch: true,
      });

      assert.match(await fs.readFile(instructions, 'utf8'), /Private instructions/);
      const second = spawns[1];
      assert.ok(second.args.includes('resume'));
      assert.ok(!second.args.includes('-m') && !second.args.includes('config'));
      assert.ok(second.args.includes('thr_1234567890abcdef'));
      assert.ok(second.args.includes('sandbox_mode="read-only"'));
      assert.equal(second.getStdin(), 'Follow up');
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('builds correct argv/env for claude-code (permissions + local gateway), copilot (BYOK + prompt limit), and antigravity', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'orch-run-others-'));
    try {
      const spawns = [];
      const baseCtx = {
        _isContext: true,
        isCustom: true,
        platform: 'win32',
        home: dir,
        orchestrationHome: path.join(dir, '.orchestration'),
        orchestrationTasksDir: path.join(dir, '.orchestration', 'tasks'),
        copilotProvidersPath: path.join(dir, '.copilot', 'providers.json'),
        localAppData: path.join(dir, 'AppData', 'Local'),
        env: {
          USERPROFILE: dir,
          CLAUDECODE: '1',
          CODEX_SUBAGENTS_COPILOT_BIN: 'C:\\fake\\copilot.exe',
        },
        now: () => 1_700_000_000_000,
        runCommand: async (cmd, args) => {
          if (cmd === 'where.exe' && args[0] === 'claude') {
            return { stdout: 'C:\\fake\\claude.exe\n', stderr: '', exitCode: 0 };
          }
          if (cmd === 'where.exe' && args[0] === 'agy') {
            return { stdout: 'C:\\fake\\agy.exe\n', stderr: '', exitCode: 0 };
          }
          return { stdout: '', stderr: '', exitCode: 1 };
        },
        spawn: (cmd, args, opts) => {
          spawns.push({ cmd, args, opts });
          if (cmd.includes('claude')) {
            return makeFakeChild({
              stdoutLines: [
                { type: 'system', subtype: 'init', session_id: 'sess-claude-1' },
                { type: 'result', subtype: 'success', is_error: false, result: 'Claude OK', session_id: 'sess-claude-1' },
              ],
            });
          }
          if (cmd.includes('copilot')) {
            return makeFakeChild({
              stdoutLines: [
                { type: 'session.start' },
                { type: 'assistant.message', data: { content: 'Copilot OK' } },
                { type: 'result', exitCode: 0 },
              ],
            });
          }
          return makeFakeChild({
            stdoutLines: [
              { event: 'init', conversation_id: 'conv-agy-1' },
              { event: 'result', result: { status: 'SUCCESS', conversation_id: 'conv-agy-1', response: 'Gemini OK' } },
            ],
          });
        },
      };

      // 1. Claude Code read-only local -> --permission-mode plan, --model local, ANTHROPIC_BASE_URL=http://127.0.0.1:8796
      const cLocal = await runClaudeCode(baseCtx, {
        source: { id: 'strata', vendor: 'strata', kind: 'local' },
        model: 'local',
        sandbox: 'full-access',
        readOnly: true,
        cwd: dir,
        prompt: 'Inspect',
      });
      assert.equal(cLocal.answer, 'Claude OK');
      assert.equal(cLocal.threadId, 'sess-claude-1');
      assert.equal(spawns[0].opts.env.ANTHROPIC_BASE_URL, 'http://127.0.0.1:8796');
      assert.equal(spawns[0].opts.env.CODEX_SUBAGENTS, 'off');
      assert.equal(spawns[0].opts.env.ORCHESTRATION_DEPTH, '1');
      assert.ok(spawns[0].args.includes('--permission-mode') && spawns[0].args.includes('plan'));
      assert.ok(spawns[0].args.includes('--model') && spawns[0].args.includes('local'));
      assert.ok(spawns[0].args.includes('--restricted') && spawns[0].args.includes('--strict-mcp-config'));
      assert.equal(spawns[0].args[spawns[0].args.indexOf('--tools') + 1], 'Read,Glob,Grep');

      // 2. Claude Code workspace-write writer -> --permission-mode acceptEdits + --resume
      await runClaudeCode(baseCtx, {
        source: { id: 'anthropic', vendor: 'anthropic', kind: 'subscription' },
        model: 'claude-sonnet-5-5',
        effort: 'high',
        sandbox: 'workspace-write',
        readOnly: false,
        cwd: dir,
        prompt: 'Edit',
        threadId: 'sess-claude-1',
      });
      assert.ok(spawns[1].args.includes('acceptEdits'));
      assert.ok(spawns[1].args.includes('--resume') && spawns[1].args.includes('sess-claude-1'));

      // 3. Claude Code full-access writer -> --dangerously-skip-permissions
      await runClaudeCode(baseCtx, {
        source: { id: 'anthropic', vendor: 'anthropic', kind: 'subscription' },
        model: 'claude-sonnet-5-5',
        sandbox: 'full-access',
        readOnly: false,
        cwd: dir,
        prompt: 'Full edit',
      });
      assert.ok(spawns[2].args.includes('--dangerously-skip-permissions'));

      // 4. Copilot BYOK read-only with long prompt -> writes task file, uses --deny-tool write & strata/qwen4
      const longTask = 'x'.repeat(COPILOT_PROMPT_LIMIT + 100);
      const cop = await runCopilot(baseCtx, {
        source: { id: 'strata', vendor: 'strata', kind: 'local' },
        model: 'qwen4',
        cliModel: 'strata/qwen4',
        sandbox: 'full-access',
        readOnly: true,
        cwd: dir,
        prompt: longTask,
        agentId: 'ag01',
      });
      assert.equal(cop.answer, 'Copilot OK');
      assert.ok(spawns[3].args.includes('--model') && spawns[3].args.includes('strata/qwen4'));
      assert.ok(spawns[3].args.includes('--deny-tool') && spawns[3].args.includes('write'));
      assert.ok(spawns[3].args.includes('--add-dir'));

      // 5. Antigravity happy path
      const agy = await runAntigravity(baseCtx, {
        source: { id: 'google', vendor: 'google', kind: 'subscription' },
        model: 'gemini-4-neon-high',
        effort: 'high',
        sandbox: 'full-access',
        readOnly: false,
        cwd: dir,
        prompt: 'Build',
      });
      assert.equal(agy.answer, 'Gemini OK');
      assert.equal(agy.threadId, 'conv-agy-1');
      assert.ok(spawns[4].args.includes('--model') && spawns[4].args.includes('gemini-4-neon-high'));
      assert.ok(spawns[4].args.includes('--dangerously-skip-permissions'));

      // The more restrictive Antigravity modes must not grant full access.
      for (const [sandbox, mode] of [['workspace-write', 'accept-edits'], ['read-only', 'plan']]) {
        await runAntigravity(baseCtx, {
          source: { id: 'google', vendor: 'google', kind: 'subscription' },
          model: 'gemini-4-neon-high', sandbox, cwd: dir, prompt: 'Check project',
        });
        const { args } = spawns.at(-1);
        assert.ok(args.includes('--sandbox'));
        assert.ok(!args.includes('--dangerously-skip-permissions'));
        assert.equal(args[args.indexOf('--mode') + 1], mode);
        const settings = JSON.parse(args[args.indexOf('--settings') + 1]);
        assert.equal(settings.toolPermission, mode === 'plan' ? 'request-review' : 'proceed-in-sandbox');
        assert.ok(settings.permissions.deny.includes('unsandboxed(*)'));
        if (mode === 'plan') assert.ok(settings.permissions.deny.includes('command(*)'));
      }
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('waits for a stopped turn to settle before starting a follow-up', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'orch-stop-follow-up-'));
    const entered = Promise.withResolvers();
    const cancelled = Promise.withResolvers();
    try {
      const scheme = {
        version: 2,
        sources: [{ id: 'openai', kind: 'subscription', vendor: 'openai', name: 'Codex' }],
        subagents: {
          enabled: true, sandbox: 'read-only',
          levels: [{ id: 'l1', executors: [{ id: 'codex', agent: 'codex', source: 'openai', model: 'gpt-6.2-sol' }] }],
        },
      };
      const manager = new AgentManager({
        home: dir, env: { USERPROFILE: dir }, defaultCwd: dir, scheme,
        customRunner: async (_route, { prompt, readOnly, signal, onProgress }) => {
          assert.equal(readOnly, true);
          if (prompt === 'First') {
            entered.resolve(signal);
            await cancelled.promise;
            onProgress({ metrics: { usage: { fresh: 21, cached: 70, output: 9 } } });
            return { answer: 'Answer from stopped turn', threadId: 'stopped-session' };
          }
          return { answer: 'Follow-up answer', threadId: 'new-session', isComplete: true };
        },
      });

      const { id } = await manager.start({ task: 'First' });
      const signal = await entered.promise;
      assert.equal((await manager.stop(id)).stopped, true);
      assert.equal(signal.aborted, true);
      const followUp = manager.message({ id, message: 'Continue' });
      assert.equal(manager.list().agents[0].status, 'cut off');
      cancelled.resolve();
      assert.equal((await followUp).status, 'running');
      const { agents: [run] } = await manager.wait({ ids: [id], timeout_sec: 2 });
      assert.equal(run.status, 'completed');
      assert.equal(run.answer, 'Follow-up answer');
      assert.equal(run.thread_id, 'new-session');
      const report = await fs.readFile(run.report, 'utf8');
      assert.match(report, /- Status: completed/);
      assert.match(report, /- Metrics: .*"fresh":21,"cached":70,"output":9/);
    } finally {
      cancelled.resolve();
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  for (const local of [false, true]) {
    it(`passes the saved ${local ? 'Qwen' : 'AGY'} session to the CLI after reconnecting by owner`, async t => {
      const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'orch-restart-'));
      t.after(() => fs.rm(dir, { recursive: true, force: true }));
      const parent = '12345678-1111-2222-3333-456789012345';
      const source = { id: 'source', vendor: local ? 'strata' : 'google', kind: local ? 'local' : 'subscription' };
      const executor = local
        ? { id: 'q', agent: 'claude-code', source: source.id, model: 'local', models: ['local', 'qwen4'] }
        : { id: 'g', agent: 'antigravity', source: source.id, model: 'gemini-4-neon-high' };
      const calls = [];
      const opts = {
        home: dir, defaultCwd: dir, platform: 'darwin', env: { HOME: dir, CODEX_THREAD_ID: parent },
        scheme: { version: 2, sources: [source], subagents: { levels: [{ executors: [executor] }] } },
        gatewayUp: true, skipPreRunProbe: true,
        runCommand: async () => ({ stdout: local ? '/usr/bin/claude' : '/usr/bin/agy', stderr: '', exitCode: 0 }),
        spawn: (_, args) => {
          calls.push(args);
          return makeFakeChild({ stdoutLines: local
            ? [{ type: 'result', subtype: 'success', session_id: 'q-session', result: 'OK' }]
            : [{ event: 'result', result: { status: 'SUCCESS', conversation_id: 'g-session', response: 'OK' } }] });
        },
      };
      const task = { task: 'Read', name: 'Docs', read_only: true, model: local ? 'qwen4' : executor.model };
      const first = await new AgentManager(opts).connect(parent);
      const started = await first.runOnce({ ...task, phase: 'review', effort: 'low' });
      assert.equal(started.status, 'completed', started.error);
      await first.stopAll();
      const second = await new AgentManager(opts).connect(parent);
      const resumed = await second.runOnce({ ...task, phase: 'verify', effort: 'medium' });
      assert.equal(resumed.status, 'completed', resumed.error);
      assert.equal(started.id, resumed.id);
      const flag = local ? '--resume' : '--conversation';
      assert.equal(calls.length, 2);
      assert.ok(!calls[0].includes(flag) && calls[1].includes(flag));
      assert.equal(calls[1][calls[1].indexOf(flag) + 1], local ? 'q-session' : 'g-session');
      await second.stopAll();
    });
  }

  it('lets running subagents finish but starts nothing new while orchestration is off', async (t) => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'orch-disabled-'));
    const gate = Promise.withResolvers();
    t.after(() => {
      gate.resolve();
      return fs.rm(dir, { recursive: true, force: true });
    });
    const scheme = {
      version: 2,
      sources: [{ id: 'openai', kind: 'subscription', vendor: 'openai', name: 'Codex' }],
      subagents: {
        enabled: true, sandbox: 'read-only',
        levels: [{ id: 'l1', executors: [{ id: 'codex', agent: 'codex', source: 'openai', model: 'gpt-6.2-sol' }] }],
      },
    };
    const prompts = [];
    const manager = new AgentManager({
      home: dir, env: { USERPROFILE: dir }, defaultCwd: dir, scheme, skipPreRunProbe: true,
      customRunner: async (_route, { prompt }) => {
        prompts.push(prompt);
        if (prompt === 'First') await gate.promise;
        return { answer: `Done: ${prompt}`, threadId: 'thread', isComplete: true };
      },
    });

    const { id } = await manager.start({ task: 'First' });
    assert.equal((await manager.message({ id, message: 'Queued' })).status, 'queued');
    scheme.disabled = true;
    const refused = { message: ORCHESTRATION_DISABLED_MESSAGE };
    await assert.rejects(manager.start({ task: 'Second' }), refused);
    await assert.rejects(manager.message({ id, message: 'Another' }), refused);

    gate.resolve();
    const { agents: [run] } = await manager.wait({ ids: [id], timeout_sec: 5 });
    assert.equal(run.status, 'completed');
    assert.equal(run.answer, 'Done: First');
    assert.equal(run.notice, `1 queued message(s) were not sent. ${ORCHESTRATION_DISABLED_MESSAGE}`);
    assert.deepEqual(prompts, ['First']);
    const [listed] = manager.list({ ids: [id] }).agents;
    assert.equal(listed.queued_messages, undefined);
    assert.equal(listed.notice, run.notice);
    await assert.rejects(manager.message({ id, message: 'Later' }), refused);

    // Turned back on, the same subagent continues on a new message.
    scheme.disabled = false;
    assert.equal((await manager.message({ id, message: 'Back on' })).status, 'running');
    const { agents: [resumed] } = await manager.wait({ ids: [id], timeout_sec: 5 });
    assert.equal(resumed.answer, 'Done: Back on');
    assert.equal(resumed.notice, undefined);
    assert.deepEqual(prompts, ['First', 'Back on']);
  });

  it('does not move work to another card once orchestration is off', async (t) => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'orch-disabled-migrate-'));
    t.after(() => fs.rm(dir, { recursive: true, force: true }));
    const now = Date.parse('2026-12-11T12:00:00.000Z');
    const scheme = {
      version: 2,
      sources: [
        { id: 'openai', kind: 'subscription', vendor: 'openai', name: 'Codex' },
        { id: 'google', kind: 'subscription', vendor: 'google', name: 'Google AI' },
      ],
      subagents: {
        enabled: true, sandbox: 'read-only',
        levels: [
          { id: 'l1', executors: [{ id: 'codex', agent: 'codex', source: 'openai', model: 'gpt-6.2-sol' }] },
          { id: 'l2', executors: [{ id: 'agy', agent: 'antigravity', source: 'google', model: 'gemini-4-neon-high' }] },
        ],
      },
    };
    const calls = [];
    const manager = new AgentManager({
      home: dir, env: { USERPROFILE: dir }, userEnv: {}, defaultCwd: dir, now: () => now, scheme, skipPreRunProbe: true,
      customRunner: async ({ executor }) => {
        calls.push(executor);
        if (executor !== 'codex') return { answer: 'Moved', isComplete: true };
        scheme.disabled = true;
        return { exhausted: true, resetAt: now + 60_000, error: 'Limit reached.' };
      },
    });

    const { id } = await manager.start({ task: 'Long task' });
    const { agents: [run] } = await manager.wait({ ids: [id], timeout_sec: 5 });
    assert.equal(run.status, 'failed');
    assert.equal(run.error, `Limit reached. ${ORCHESTRATION_DISABLED_MESSAGE}`);
    assert.equal(run.executor, 'codex');
    assert.deepEqual(calls, ['codex']);
  });

  it('probes and records exhaustion for the specific Antigravity quota pool', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'orch-antigravity-pool-'));
    try {
      const now = Date.parse('2026-12-11T12:00:00Z');
      const reset = Date.parse('2026-12-11T13:00:00Z');
      const ctx = {
        env: {}, now: () => now,
        runCommand: async () => ({
          exitCode: 0,
          stdout: `Gemini Models\tWeekly Limit Remaining\t70%\t\nClaude and GPT models\tFive Hour Limit Remaining\t0%\t${new Date(reset).toISOString()}`,
        }),
      };
      assert.equal(await probeAntigravityExhaustion(ctx, 'fake-agy', 'gpt-6.2-sol'), reset);
      assert.equal(await probeAntigravityExhaustion(ctx, 'fake-agy', 'gemini-4-neon-high'), undefined);

      const scheme = {
        version: 2,
        sources: [{ id: 'google', kind: 'subscription', vendor: 'google', name: 'Antigravity' }],
        subagents: {
          enabled: true, sandbox: 'read-only',
          levels: [{ id: 'l1', executors: [
            { id: 'gpt', agent: 'antigravity', source: 'google', model: 'gpt-6.2-sol' },
            { id: 'gemini', agent: 'antigravity', source: 'google', model: 'gemini-4-neon-high' },
          ] }],
        },
        rules: { selection: { mode: 'priority', models: [{ model: 'gpt-6.2-sol' }, { model: 'gemini-4-neon-high' }] } },
      };
      const opts = { home: dir, env: { USERPROFILE: dir }, defaultCwd: dir, now: () => now, scheme };
      const calls = [];
      const manager = new AgentManager({
        ...opts,
        customRunner: async ({ executor }) => {
          calls.push(executor);
          return executor === 'gpt' ? { exhausted: true, resetAt: reset } : { answer: 'OK', isComplete: true };
        },
      });
      assert.equal((await manager.runOnce({ task: 'First task' })).executor, 'gemini');
      assert.equal((await manager.runOnce({ task: 'Second task' })).executor, 'gemini');
      assert.deepEqual(calls, ['gpt', 'gemini', 'gemini']);
      const usage = await readUsage(opts);
      assert.equal(usage.sources.google, undefined);
      assert.equal(usage.models['antigravity:claude-gpt']?.exhaustedUntil, reset);

      usage.models['antigravity:claude-gpt'].estimated = true;
      const retry = new AgentManager({
        ...opts, usage, customRunner: async () => ({ answer: 'OK', isComplete: true }),
      });
      const run = await retry.runOnce({ task: 'Retry' });
      const report = await fs.readFile(run.report, 'utf8');
      const { events } = JSON.parse(report.match(/^- Routing: (.+)$/m)[1]);
      const skipped = events.find((event) => event.reason === 'model-exhausted');
      assert.equal(skipped.resetsAt, new Date(reset).toISOString());
      assert.equal(skipped.estimated, true);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('migrates to next executor with continuation prompt on mid-run exhaustion, updates usage.json, and writes report', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'orch-migrate-'));
    try {
      const now = Date.parse('2026-12-11T12:00:00.000Z');
      const resetAt = now + 7_200_000;
      const scheme = {
        version: 2,
        sources: [
          { id: 'openai-second', kind: 'subscription', vendor: 'openai', name: 'Second', home: path.join(dir, 'second') },
          { id: 'google', kind: 'subscription', vendor: 'google', name: 'Google AI' },
        ],
        subagents: {
          enabled: true,
          sandbox: 'full-access',
          levels: [
            { id: 'l1', executors: [{ id: 'codex-second', agent: 'codex', source: 'openai-second', model: 'gpt-6.2-sol', effort: 'high' }] },
            { id: 'l2', executors: [{ id: 'agy', agent: 'antigravity', source: 'google', model: 'gemini-4-neon-high' }] },
          ],
        },
      };

      const calls = [];
      const manager = new AgentManager({
        home: dir,
        env: { USERPROFILE: dir },
        userEnv: {},
        now: () => now,
        scheme,
        defaultCwd: dir,
        skipPreRunProbe: true,
        customRunner: async (route, runnerOpts) => {
          calls.push({ executor: route.executor, agent: route.agent, prompt: runnerOpts.prompt, threadId: runnerOpts.threadId });
          if (route.executor === 'codex-second') {
            return {
              answer: 'Partial findings from Codex',
              threadId: 'thr-1',
              files: [],
              commands: 2,
              isComplete: false,
              exhausted: true,
              resetAt,
            };
          }
          return {
            answer: 'Final answer from Gemini',
            threadId: 'conv-2',
            files: ['changed.txt'],
            commands: 1,
            isComplete: true,
            exhausted: false,
          };
        },
      });

      const started = await manager.start({ task: 'Fix bug #42', name: 'bug-42', effort: 'max' });
      assert.equal(started.executor, 'codex-second');
      assert.equal(started.level, 1);

      const waited = await manager.wait({ ids: [started.id], mode: 'all', timeout_sec: 10 });
      assert.equal(waited.timed_out, false);
      const res = waited.agents[0];
      assert.equal(res.status, 'completed');
      assert.equal(res.executor, 'agy');
      assert.equal(res.agent, 'antigravity');
      assert.equal(res.level, 2);
      assert.equal(res.answer, 'Final answer from Gemini');
      assert.equal(res.effort, 'xhigh');
      assert.equal(res.model, 'gemini-4-neon-xhigh');

      // Continuation prompt carries original task & partial answer
      assert.equal(calls.length, 2);
      assert.ok(calls[1].prompt.includes('continues earlier work from another Codex session'));
      assert.ok(calls[1].prompt.includes('Fix bug #42'));
      assert.ok(calls[1].prompt.includes('Partial findings from Codex'));

      // usage.json updated under lock with resetAt
      const usage = await readUsage({ home: dir, env: { USERPROFILE: dir } });
      assert.equal(usage.sources['openai-second'].exhaustedUntil, resetAt);

      // Report written in mod format with new orchestration fields and readable by history()
      const reportText = await fs.readFile(res.report, 'utf8');
      assert.ok(reportText.includes('- Orchestrator: codex'));
      assert.ok(reportText.includes('- Executor: agy'));
      assert.ok(reportText.includes('- Source: google'));
      assert.ok(reportText.includes('- Level: 2'));
      assert.ok(reportText.includes('- Started: 2026-12-11T12:00:00.000Z'));
      assert.ok(reportText.includes('- Status: completed'));
      assert.ok(reportText.includes('## Task\n\nFix bug #42'));
      assert.ok(reportText.includes('## Answer\n\nFinal answer from Gemini'));

      const stats = await history({ days: 7 }, { home: dir, env: { USERPROFILE: dir }, now: () => now });
      assert.equal(stats.total, 1);
      assert.equal(stats.byExecutor.agy.completed, 1);
      assert.equal(stats.fallbacks.total, 1);
      const fallback = stats.recentRuns[0].events.find((event) => event.kind === 'fallback');
      assert.equal(fallback.resetsAt, new Date(resetAt).toISOString());
      assert.equal(fallback.estimated, undefined);

      // Follow-up message resumes same thread
      const msgRes = await manager.message({ id: started.id, message: 'Now add a test', effort: 'medium' });
      assert.equal(msgRes.status, 'running');
      assert.equal(msgRes.resumed, true);
      assert.equal(msgRes.effort, 'medium');
      assert.equal(msgRes.model, 'gemini-4-neon-medium');
      await manager.wait({ ids: [started.id], mode: 'all', timeout_sec: 10 });
      assert.equal(calls[2].threadId, 'conv-2');
      assert.equal(calls[2].prompt, 'Now add a test');

      // Queued message while running is delivered right after the active turn completes
      let releaseSlow;
      const slowGate = new Promise((r) => {
        releaseSlow = r;
      });
      const queuedCalls = [];
      const queueManager = new AgentManager({
        home: dir,
        env: { USERPROFILE: dir },
        userEnv: {},
        now: () => now,
        scheme,
        defaultCwd: dir,
        skipPreRunProbe: true,
        customRunner: async (_route, runnerOpts) => {
          queuedCalls.push({ effort: runnerOpts.effort, prompt: runnerOpts.prompt, threadId: runnerOpts.threadId });
          if (queuedCalls.length === 1) {
            await slowGate;
            return { answer: 'Turn 1', threadId: 'thr-q', files: [], commands: 0, isComplete: true, exhausted: false };
          }
          return { answer: 'Turn 2: ' + runnerOpts.prompt, threadId: 'thr-q', files: [], commands: 0, isComplete: true, exhausted: false };
        },
      });
      const qStart = await queueManager.start({ task: 'First turn' });
      const qMsg = await queueManager.message({ id: qStart.id, message: 'Queued follow-up', effort: 'low' });
      assert.equal(qMsg.status, 'queued');
      assert.equal(qMsg.queued, 1);
      releaseSlow();
      const qWait = await queueManager.wait({ ids: [qStart.id], mode: 'all', timeout_sec: 10 });
      assert.equal(qWait.agents[0].status, 'completed');
      assert.equal(qWait.agents[0].answer, 'Turn 2: Queued follow-up');
      assert.equal(queuedCalls[1].threadId, 'thr-q');
      assert.deepEqual(queuedCalls.map(c => c.effort), ['high', 'low']);
      const { recentRuns } = await history({ days: 7 }, { home: dir, env: { USERPROFILE: dir }, now: () => now });
      const levels = id => recentRuns.find(run => run.id === id).effortTurns
        .map(turn => [turn.requested, turn.applied, turn.model]);
      assert.deepEqual(levels(started.id), [
        ['max', 'xhigh', 'gemini-4-neon-xhigh'], ['medium', 'medium', 'gemini-4-neon-medium'],
      ]);
      assert.deepEqual(levels(qStart.id), [
        [null, 'high', 'gemini-4-neon-high'], ['low', 'low', 'gemini-4-neon-low'],
      ]);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});

async function checkEstimatedFallback(reportPath, home, now) {
  const report = await fs.readFile(reportPath, 'utf8');
  const routing = JSON.parse(report.match(/^- Routing: (.+)$/m)[1]);
  const { recentRuns } = await history({}, { home, env: { USERPROFILE: home }, now: () => now });
  for (const { events } of [routing, recentRuns[0]]) {
    const fallback = events.find((event) => event.kind === 'fallback');
    assert.equal(fallback.resetsAt, new Date(now + 30 * 60_000).toISOString());
    assert.equal(fallback.estimated, true);
  }
}

describe('runner results and agent turns', () => {
  const fakeCtx = (dir, platform, env, stdoutLines, spawns) => ({
    _isContext: true, isCustom: true, platform, home: dir, codexHome: path.join(dir, '.codex'),
    env: { USERPROFILE: dir, ...env },
    now: () => 1_700_000_000_000,
    runCommand: async (cmd, args) => cmd === 'where.exe' && args[0] === 'claude'
      ? { stdout: 'C:\\fake\\claude.exe\n', stderr: '', exitCode: 0 }
      : { stdout: '', stderr: '', exitCode: 1 },
    spawn: (cmd, args, opts) => {
      const call = { cmd, args, opts };
      const xcconfig = opts.env.XCODE_XCCONFIG_FILE;
      if (xcconfig?.endsWith('/sandboxed-swift.xcconfig')) call.config = readFileSync(xcconfig, 'utf8');
      spawns.push(call);
      return makeFakeChild({ stdoutLines, onStdin: input => { call.input = input; } });
    },
  });

  it('distinguishes AGY streaming, refusals and silent success without replaying edits', async () => {
    const delta = text_delta => ({ event: 'step_update', step_update: { step_type: 'agent_response', text_delta } });
    const tool = { event: 'step_update', step_update: { step_type: 'tool', tool_name: 'run_command', state: 'ERROR' } };
    async function run(steps, result, stderr = '') {
      const ctx = fakeCtx(os.tmpdir(), 'darwin', {}, [], []);
      ctx.runCommand = async () => ({ stdout: '/usr/bin/agy', exitCode: 0 });
      ctx.spawn = () => makeFakeChild({ stderr, stdoutLines: [
        { event: 'init', conversation_id: 'session' }, ...steps,
        { event: 'result', result: { status: 'SUCCESS', response: '', ...result } },
      ] });
      return runAntigravity(ctx, { sandbox: 'workspace-write', cwd: os.tmpdir(), prompt: 'test' });
    }
    const blocked = await run([delta('Checking'), tool], { denied_actions: [{ action: 'command' }] });
    assert.ok(blocked.blocked && !blocked.isComplete && !blocked.exhausted);
    assert.equal(blocked.threadId, 'session');
    const silent = await run([], {});
    assert.equal(silent.isComplete, false);
    assert.match(silent.error, /без итогового ответа/);
    const streamed = await run([delta('Working'), tool, delta('All '), delta('done')], { response: '  ' });
    assert.equal(streamed.answer, 'All done');
    assert.ok(streamed.isComplete);
    assert.equal((await run([delta('draft')], { response: 'final' })).answer, 'final');
    assert.ok((await run([], {}, 'a tool required permission, auto-denied')).blocked);
  });

  it('checks error fields for limits without matching metadata, paths or stack traces', async (t) => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'orch-errors-'));
    t.after(() => fs.rm(dir, { recursive: true, force: true }));
    const ctx = fakeCtx(dir, 'win32', { CODEX_SUBAGENTS_COPILOT_BIN: 'copilot.exe' }, [], []);
    ctx.runCommand = async (cmd, [name]) => cmd === 'where.exe'
      ? { stdout: name + '.exe', exitCode: 0 } : { exitCode: 1 };
    const opts = { cwd: dir, prompt: 'Go', model: 'test', source: { vendor: 'github' } };
    for (const [run, event] of [
      [runClaudeCode, { type: 'result', is_error: true, result: 'failed', duration_ms: 429,
        permission_denials: ['src/rate_limit.test.ts'] }],
      [runCopilot, { type: 'result', exitCode: 1, usage: { codeChanges: { filesModified: ['quota.ts'] } } }],
      [runAntigravity, { event: 'error', message: 'Max retries exhausted' }],
    ]) {
      ctx.spawn = () => makeFakeChild({ stdoutLines: [event], stderr: 'cli.js:429:17' });
      const result = await run(ctx, opts);
      assert.equal(result.exhausted, false);
      assert.match(result.error, /cli.js:429/);
    }
    ctx.spawn = () => makeFakeChild({ stdoutLines: [{ type: 'error', error: { status: 429, message: 'retry after 20s' } }] });
    const limit = await runClaudeCode(ctx, opts);
    assert.equal(limit.exhausted, true);
    assert.equal(limit.resetAt, ctx.now() + 20_000);
    assert.match(limit.error, /retry after/);
    ctx.spawn = () => makeFakeChild({ stdoutLines: [{ type: 'result', is_error: true,
      result: 'API Error: Server is temporarily limiting requests (not your usage limit) · All configured Claude models have reached their usage limits.' }] });
    assert.equal((await runClaudeCode(ctx, opts)).exhausted, true);
  });

  it('auto-approves sandboxed Bash only for macOS Claude writers', async () => {
    const spawns = [];
    const ctx = fakeCtx(os.tmpdir(), 'darwin', {}, [
      { type: 'result', subtype: 'success', result: 'done' },
    ], spawns);
    ctx.runCommand = async () => ({ stdout: '/usr/bin/claude', exitCode: 0 });
    for (const sandbox of ['workspace-write', 'read-only', 'full-access']) {
      await runClaudeCode(ctx, { sandbox, cwd: os.tmpdir(), prompt: 'test', model: 'opus', readDirs: ['/Applications/Example.app'] });
    }
    const [writer, reader, full] = spawns.map(call => call.args);
    assert.deepEqual(JSON.parse(writer[writer.indexOf('--settings') + 1]).sandbox, {
      enabled: true, autoAllowBashIfSandboxed: true, failIfUnavailable: true, allowUnsandboxedCommands: false,
    });
    assert.ok(!reader.includes('--settings') && !full.includes('--settings'));
    assert.ok(reader.includes('Read,Glob,Grep'));
    assert.equal(reader[reader.indexOf('--add-dir') + 1], '/Applications/Example.app');
    assert.ok(!writer.includes('--add-dir') && !full.includes('--add-dir'));
    assert.ok(spawns.every(call => !call.opts.env.XCODE_XCCONFIG_FILE));
    if (process.platform === 'darwin' && os.tmpdir().includes('/var/folders/')) {
      await runClaudeCode(ctx, { sandbox: 'workspace-write', appleBuild: true, cwd: os.tmpdir(), prompt: 'test' });
      const args = spawns.at(-1).args;
      const settings = JSON.parse(args[args.indexOf('--settings') + 1]);
      assert.deepEqual(settings.sandbox.filesystem.allowWrite, [await fs.realpath(os.tmpdir())]);
      assert.equal(settings.sandbox.allowUnsandboxedCommands, false);
      assert.ok(settings.permissions.allow.includes('Bash(xcodebuild test *)'));
      assert.ok(settings.permissions.allow.includes('Bash(xcodebuild build-for-testing *)'));
      assert.ok(settings.permissions.allow.includes('Bash(xcrun xctest *)'));
      const { input, opts } = spawns.at(-1);
      const config = spawns.at(-1).config;
      assert.match(config, /^OTHER_SWIFT_FLAGS = \$\(inherited\) -disable-sandbox$/m);
      assert.match(input, /xcodebuild build-for-testing[^\n]*-derivedDataPath .*agentprofiles-dd-/);
      assert.match(input, /xcrun xctest/);
      const derived = input.match(/-derivedDataPath (.+?) -quiet/)[1];
      await assert.rejects(fs.stat(derived), { code: 'ENOENT' });
      assert.equal(ctx.env.XCODE_XCCONFIG_FILE, undefined);
      ctx.env.XCODE_XCCONFIG_FILE = '/custom.xcconfig';
      await runClaudeCode(ctx, { sandbox: 'workspace-write', appleBuild: true, cwd: os.tmpdir(), prompt: 'test' });
      assert.equal(spawns.at(-1).opts.env.XCODE_XCCONFIG_FILE, '/custom.xcconfig');
      assert.ok(!settings.permissions.allow.includes('Bash(*)'));
    }
  });

  it('applies appleBuild xcconfig and temporary DerivedData only for macOS AGY writers', async () => {
    const spawns = [];
    const ctx = fakeCtx(os.tmpdir(), 'darwin', {}, [
      { event: 'init', conversation_id: 'conv-1' },
      { event: 'result', result: { status: 'SUCCESS', conversation_id: 'conv-1', response: 'done' } },
    ], spawns);
    ctx.runCommand = async () => ({ stdout: '/usr/bin/agy', exitCode: 0 });
    for (const extra of [
      { sandbox: 'workspace-write' },
      { sandbox: 'read-only', appleBuild: true },
      { sandbox: 'full-access', appleBuild: true },
    ]) {
      await runAntigravity(ctx, { cwd: os.tmpdir(), prompt: 'test', ...extra });
      const { args, input, opts } = spawns.at(-1);
      const full = extra.sandbox === 'full-access';
      assert.equal(args.includes('--dangerously-skip-permissions'), full);
      assert.equal(args.includes('--sandbox'), !full);
      if (full) assert.equal(JSON.parse(args[args.indexOf('--settings') + 1]).enableTerminalSandbox, false);
      assert.equal(opts.env.XCODE_XCCONFIG_FILE, undefined);
      const text = JSON.parse(input).message.content;
      assert.ok(!text.includes('build-for-testing') && !text.includes('xcrun xctest'));
    }
    if (process.platform !== 'darwin' || !os.tmpdir().includes('/var/folders/')) return;
    const derivedPaths = [];
    for (const extra of [{}, { threadId: 'conv-1', isFollowUp: true }]) {
      await runAntigravity(ctx, { sandbox: 'workspace-write', appleBuild: true, cwd: os.tmpdir(), prompt: 'test', ...extra });
      const { args, input, opts } = spawns.at(-1);
      assert.ok(args.includes('--sandbox') && !args.includes('--dangerously-skip-permissions'));
      const settings = JSON.parse(args[args.indexOf('--settings') + 1]);
      assert.equal(settings.enableTerminalSandbox, true);
      assert.equal(settings.toolPermission, 'proceed-in-sandbox');
      assert.ok(settings.permissions.deny.includes('unsandboxed(*)'));
      if (extra.threadId) assert.equal(args[args.indexOf('--conversation') + 1], extra.threadId);
      assert.equal(path.basename(opts.env.XCODE_XCCONFIG_FILE), 'sandboxed-swift.xcconfig');
      assert.match(spawns.at(-1).config, /^OTHER_SWIFT_FLAGS = \$\(inherited\) -disable-sandbox$/m);
      const text = JSON.parse(input).message.content;
      assert.match(text, /xcodebuild build-for-testing[^\n]*-derivedDataPath .*agentprofiles-dd-/);
      assert.match(text, /xcrun xctest/);
      const derived = text.match(/-derivedDataPath (.+?) -quiet/)?.[1];
      assert.ok(derived);
      assert.equal(path.dirname(opts.env.XCODE_XCCONFIG_FILE), derived);
      derivedPaths.push(derived);
      await assert.rejects(fs.stat(derived), { code: 'ENOENT' });
    }
    assert.notEqual(derivedPaths[0], derivedPaths[1]);
    assert.equal(ctx.env.XCODE_XCCONFIG_FILE, undefined);
  });

  it('links simulator failures to the actual shell invocation in both CLIs', async () => {
    const command = './dev test -d phone Suite';
    const error = 'xcrun failed (1)\nCoreSimulatorService connection became invalid.';
    const attempts = [];
    const opts = { sandbox: 'workspace-write', cwd: os.tmpdir(), prompt: 'Test',
      onSimulatorAttempt: (...args) => attempts.push(args) };
    const claude = fakeCtx(os.tmpdir(), 'darwin', {}, [
      { type: 'assistant', message: { content: [{ type: 'tool_use', id: 't', name: 'Bash', input: { command } }] } },
      { type: 'user', message: { content: [
        { type: 'tool_result', tool_use_id: 'other', is_error: true, content: error },
        { type: 'tool_result', tool_use_id: 't', is_error: true, content: error },
      ] } },
      { type: 'result', subtype: 'success', result: 'done' },
    ], []);
    claude.runCommand = async () => ({ stdout: '/usr/bin/claude', exitCode: 0 });
    await runClaudeCode(claude, opts);
    const agy = fakeCtx(os.tmpdir(), 'darwin', {}, [
      { event: 'step_update', step_update: { step_type: 'tool', tool_name: 'run_command', state: 'ERROR',
        tool_info: { parameters: { CommandLine: command }, error: { message: error } } } },
      { event: 'result', result: { status: 'SUCCESS', response: 'done' } },
    ], []);
    agy.runCommand = async () => ({ stdout: '/usr/bin/agy', exitCode: 0 });
    await runAntigravity(agy, opts);
    assert.deepEqual(attempts, [[command, error], [command, error]]);
  });

  it('distinguishes unresolved permission denials from a successful recovery', async () => {
    const run = async result => {
      const ctx = fakeCtx(os.tmpdir(), 'darwin', {}, [
        { type: 'user', message: { content: [{ type: 'tool_result', is_error: true,
          content: 'App is outside repo; --restricted confines the file tools to the working directory.' }] } },
        { type: 'result', subtype: 'success', result, permission_denials: [{ tool_name: 'Glob' }] },
      ], []);
      ctx.runCommand = async () => ({ stdout: '/usr/bin/claude', exitCode: 0 });
      return runClaudeCode(ctx, { sandbox: 'read-only', cwd: os.tmpdir(), prompt: 'Find file' });
    };
    assert.match((await run('I could not open the file.')).blocked, /restricted/);
    assert.ok(!(await run('Verified the requested result with another tool.')).blocked);
  });

  it('limits Claude tools in economy mode, including on resume, without relaxing read-only', async () => {
    const spawns = [];
    const ctx = fakeCtx(os.tmpdir(), 'darwin', {}, [
      { type: 'result', subtype: 'success', result: 'done' },
    ], spawns);
    ctx.runCommand = async () => ({ stdout: '/usr/bin/claude', exitCode: 0 });
    for (const extra of [{}, { threadId: 'resume' }, { extended: true }, { extended: true, readOnly: true }]) {
      await runClaudeCode(ctx, {
        sandbox: 'workspace-write', cwd: os.tmpdir(), prompt: 'test', model: 'opus', economy: true, ...extra,
      });
    }
    const [writer, resumed, extended, reader] = spawns.map(call => call.args);
    for (const args of [writer, resumed]) {
      assert.ok(args.includes('--disable-slash-commands') && args.includes('--strict-mcp-config'));
      assert.ok(args.includes('Read,Edit,Write,Glob,Grep,Bash') && args.includes('acceptEdits'));
    }
    assert.ok(resumed.includes('--resume'));
    assert.ok(!extended.includes('--tools') && !extended.includes('--disable-slash-commands'));
    assert.ok(reader.includes('--restricted') && reader.includes('Read,Glob,Grep'));
  });

  it('keeps a finished Claude turn after a limit error and uses the checked gateway address', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'orch-claude-limit-'));
    try {
      const spawns = [];
      const ctx = fakeCtx(dir, 'win32', { ANTHROPIC_BASE_URL: 'http://127.0.0.1:9999/' }, [
        { type: 'error', error: { message: 'HTTP 429 rate limit' } },
        { type: 'result', subtype: 'success', is_error: false, result: 'Done' },
      ], spawns);
      const res = await runClaudeCode(ctx, {
        source: { id: 'strata', vendor: 'strata', kind: 'local' }, model: 'local',
        sandbox: 'read-only', cwd: dir, prompt: 'Inspect',
      });
      assert.deepEqual([res.isComplete, res.exhausted, res.answer], [true, false, 'Done']);
      assert.equal(spawns[0].opts.env.ANTHROPIC_BASE_URL, 'http://127.0.0.1:9999');
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('turns the clean Codex profile off only with an explicit clean: false', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'orch-codex-clean-'));
    try {
      const spawns = [];
      const ctx = fakeCtx(dir, 'linux', { CODEX_SUBAGENTS_BIN: '/fake/codex' }, [{ type: 'turn.completed' }], spawns);
      const run = (executor) => runCodex(ctx, {
        source: { id: 'openai', kind: 'subscription' }, executor, sandbox: 'read-only', cwd: dir,
        prompt: 'Check', profile: '', skipUsageWatch: true,
      });
      await run({ id: 'codex' });
      await run({ id: 'codex', clean: false });
      assert.ok(spawns[0].args.includes('mcp_servers={}'));
      assert.ok(!spawns[1].args.includes('mcp_servers={}'));
      assert.ok(!spawns[1].args.includes('skills.include_instructions=false'));
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('ignores an elapsed Codex window when deciding exhaustion', () => {
    const now = 1_700_000_000_000;
    const week = now + 5 * 86_400_000;
    const limits = (primaryUsed, primaryReset) => ({ rateLimits: {
      primary: { usedPercent: primaryUsed, resetsAt: primaryReset },
      secondary: { usedPercent: 12, resetsAt: week },
    } });
    assert.deepEqual(evaluateCodexLimits(limits(100, now - 1), now), { isSpent: false, exhaustedUntil: week });
    assert.deepEqual(evaluateCodexLimits(limits(100, now + 60_000), now), { isSpent: true, exhaustedUntil: now + 60_000 });
  });

  it('marks only the Claude model whose limit ran out and moves to another Claude model', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'orch-claude-model-limit-'));
    try {
      const now = Date.parse('2026-12-11T12:00:00Z');
      const scheme = {
        version: 2,
        sources: [{ id: 'anthropic', kind: 'subscription', vendor: 'anthropic', name: 'Claude' }],
        subagents: { enabled: true, sandbox: 'full-access', levels: [{ id: 'l1', executors: [
          { id: 'sonnet', agent: 'claude-code', source: 'anthropic', model: 'sonnet' },
          { id: 'opus', agent: 'claude-code', source: 'anthropic', model: 'claude-opus-5-5' },
        ] }] },
      };
      const opts = { home: dir, env: { USERPROFILE: dir }, userEnv: {}, now: () => now, scheme, defaultCwd: dir, skipPreRunProbe: true };
      const manager = new AgentManager({
        ...opts,
        customRunner: async ({ executor }) => executor === 'sonnet'
          ? { exhausted: true, resetAt: now - 1 }
          : { answer: 'Opus answer', isComplete: true, exhausted: true },
      });
      const done = await manager.runOnce({ task: 'Write the scene' });
      assert.deepEqual([done.status, done.executor, done.answer], ['completed', 'opus', 'Opus answer']);
      const usage = await readUsage(opts);
      assert.equal(usage.sources.anthropic, undefined);
      assert.deepEqual(Object.keys(usage.models), ['claude-sonnet-5-5']);
      assert.equal(usage.models['claude-sonnet-5-5'].estimated, true);
      await checkEstimatedFallback(done.report, dir, now);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('refreshes only Updated and still migrates if usage.json is locked', async (t) => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'orch-heartbeat-'));
    t.after(() => fs.rm(dir, { recursive: true, force: true }));
    const rename = fs.rename;
    t.mock.method(fs, 'rename', async (from, to) => {
      if (path.basename(to) === 'usage.json') throw Object.assign(new Error('busy usage file'), { code: 'EPERM' });
      return rename(from, to);
    });
    let now = Date.parse('2026-01-03T15:00:00Z');
    const gate = Promise.withResolvers();
    t.mock.timers.enable({ apis: ['setInterval'] });
    const manager = new AgentManager({
      home: dir, env: { USERPROFILE: dir }, defaultCwd: dir, now: () => now,
      scheme: {
        version: 2,
        sources: [{ id: 'anthropic', kind: 'subscription', vendor: 'anthropic', name: 'Claude' }],
        subagents: { enabled: true, levels: [{ id: 'l1', executors: [
          { id: 'one', agent: 'claude-code', source: 'anthropic', model: 'sonnet' },
          { id: 'two', agent: 'claude-code', source: 'anthropic', model: 'opus' },
        ] }] },
      },
      customRunner: async ({ executor }) => executor === 'one' ? gate.promise : { isComplete: true, answer: 'OK' },
    });
    const { id } = await manager.start({ task: 'A' });
    const agent = manager.agents.get(id);
    const before = await fs.readFile(agent.reportPath, 'utf8');
    now += 60_000;
    t.mock.timers.tick(60_000);
    await agent.reportWrite;
    assert.equal(await fs.readFile(agent.reportPath, 'utf8'),
      before.replace(/^- Updated: .+$/m, '- Updated: ' + new Date(now).toISOString()));
    gate.resolve({ exhausted: true, resetAt: now - 1 });
    const { agents: [done] } = await manager.wait({ ids: [id], timeout_sec: 3 });
    assert.equal(done.status, 'completed');
    assert.match(await fs.readFile(done.report, 'utf8'), /"markError":"busy usage file"/);
    await checkEstimatedFallback(done.report, dir, now);
  });

  it('skips missing CLIs, retries earlier cards on follow-up and marks estimated model limits', async (t) => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'orch-retry-'));
    t.after(() => fs.rm(dir, { recursive: true, force: true }));
    const opts = { home: dir, env: { USERPROFILE: dir }, userEnv: {}, defaultCwd: dir, now: () => 1_800_000_000_000 };
    const calls = [];
    const manager = new AgentManager({
      ...opts,
      scheme: {
        version: 2,
        sources: [{ id: 'anthropic', kind: 'subscription', vendor: 'anthropic', name: 'Claude' }],
        subagents: { enabled: true, levels: [{ id: 'l1', executors: [
          { id: 'first', agent: 'claude-code', source: 'anthropic', model: 'sonnet' },
          { id: 'second', agent: 'claude-code', source: 'anthropic', model: 'claude-opus-5-5[1m]', bypassPermissions: true },
        ] }] },
      },
      customRunner: async ({ executor }, opts) => {
        calls.push([executor, opts.sandbox]);
        if (calls.length === 1) throw new LaunchFailed('Claude Code CLI (claude) not found.');
        if (calls.length === 3) return { exhausted: true, error: 'rate limit exceeded' };
        return { isComplete: true, answer: 'OK' };
      },
    });
    const { id } = await manager.start({ task: 'A' });
    const wait = async () => (await manager.wait({ ids: [id], timeout_sec: 2 })).agents[0];
    const first = await wait();
    assert.match(await fs.readFile(first.report, 'utf8'), /"kind":"skipped".*?"reason":"agent-missing"/);
    await manager.message({ id, message: 'B' });
    const second = await wait();
    assert.equal(second.status, 'completed');
    assert.deepEqual(calls, [
      ['first', 'workspace-write'], ['second', 'full-access'],
      ['second', 'full-access'], ['first', 'workspace-write'],
    ]);
    assert.deepEqual((await readUsage(opts)).models, {
      'claude-opus-5-5': { estimated: true, exhaustedUntil: opts.now() + 1_800_000 },
    });
  });

  it('checks a revoked permission again before dispatching a queued turn', async (t) => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'orch-revoke-'));
    t.after(() => fs.rm(dir, { recursive: true, force: true }));
    const card = { id: 'opus', agent: 'claude-code', source: 'api', model: 'opus', bypassPermissions: true };
    const entered = Promise.withResolvers();
    const finish = Promise.withResolvers();
    const turns = [];
    const manager = new AgentManager({
      home: dir, env: { USERPROFILE: dir }, defaultCwd: dir,
      scheme: {
        version: 2,
        sources: [{ id: 'api', kind: 'subscription', vendor: 'anthropic', name: 'Claude' }],
        subagents: { enabled: true, levels: [{ id: 'l1', executors: [card] }] },
      },
      customRunner: async (_, { sandbox }) => {
        turns.push(sandbox);
        entered.resolve();
        await finish.promise;
        return { isComplete: true, answer: 'OK' };
      },
    });
    const { id } = await manager.start({ task: 'First' });
    await entered.promise;
    assert.equal((await manager.message({ id, message: 'Second' })).status, 'queued');
    delete card.bypassPermissions;
    finish.resolve();
    const { agents: [result] } = await manager.wait({ ids: [id], timeout_sec: 2 });
    assert.equal(result.status, 'blocked');
    assert.match(result.error, /permissions changed/);
    assert.deepEqual(turns, ['full-access']);
  });

  it('runs messages queued before a failed turn first and reports only the latest answer', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'orch-queue-order-'));
    const gate = Promise.withResolvers();
    try {
      const scheme = {
        version: 2,
        sources: [{ id: 'openai', kind: 'subscription', vendor: 'openai', name: 'Codex' }],
        subagents: { enabled: true, levels: [{ id: 'l1', executors: [{ id: 'codex', agent: 'codex', source: 'openai', model: 'gpt-6.2-sol' }] }] },
      };
      const prompts = [];
      const manager = new AgentManager({
        home: dir, env: { USERPROFILE: dir }, defaultCwd: dir, scheme,
        customRunner: async (_route, { prompt }) => {
          prompts.push(prompt);
          if (prompt === 'A') {
            await gate.promise;
            return { error: 'boom' };
          }
          return { answer: prompt === 'B' ? 'Answer B' : '', isComplete: true };
        },
      });
      const { id } = await manager.start({ task: 'A' });
      assert.equal((await manager.message({ id, message: 'B' })).status, 'queued');
      gate.resolve();
      const [failed] = (await manager.wait({ ids: [id], timeout_sec: 2 })).agents;
      assert.deepEqual([failed.status, failed.queued_messages], ['failed', 1]);
      assert.equal((await manager.message({ id, message: 'C' })).queued, 1);
      const { agents: [run] } = await manager.wait({ ids: [id], timeout_sec: 2 });
      assert.deepEqual(prompts, ['A', 'B', 'C']);
      assert.deepEqual([run.status, run.answer], ['completed', '']);
    } finally {
      gate.resolve();
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});
