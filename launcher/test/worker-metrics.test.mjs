import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { describe, it } from 'node:test';
import { createContext } from '../core/paths.mjs';
import {
  agyUsage, createAgyMetrics, createClaudeMetrics, createCodexMetrics, createCopilotMetrics, usageSince,
} from '../core/worker-metrics.mjs';
import { runAntigravity } from '../runners/antigravity.mjs';
import { runClaudeCode } from '../runners/claude-code.mjs';
import { runCodex } from '../runners/codex.mjs';
import { runCopilot } from '../runners/copilot.mjs';

const NONE = { denied: 0, recovered: 0, unresolved: 0, unknown: 0 };
const usage = (input, write, read, output) => ({
  input_tokens: input, cache_creation_input_tokens: write, cache_read_input_tokens: read, output_tokens: output,
});
const call = (id, name, input) => ({ type: 'assistant', message: { content: [{ type: 'tool_use', id, name, input }] } });
const reply = (id, content, extra) => ({
  type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, content, is_error: content !== 'ok' }] }, ...extra,
});
const parse = (create, events, status = 'completed') => {
  const metrics = create();
  events.forEach((ev) => metrics.push(ev));
  return metrics.finish(status);
};
const claude = (events, status) => parse(createClaudeMetrics, events, status);

describe('Claude metrics', () => {
  it('counts a message once and adds cache writes to fresh', () => {
    const block = { type: 'assistant', message: { id: 'm1', usage: usage(2, 100, 50, 7) } };
    assert.deepEqual(claude([block, block, { type: 'assistant', message: { id: 'm2', usage: usage(1, 0, 150, 3) } }]),
      { usage: { fresh: 103, cached: 200, output: 10 }, permissions: NONE });
    assert.deepEqual(claude([]), { usage: null, permissions: null });
    assert.equal(claude([{ type: 'result', usage: usage(0, 0, 0, 0) }]).usage, null);
  });

  it('prefers the last cost-state of a transcript', () => {
    const cost = (...outputs) => ({ type: 'cost-state', modelUsage: Object.fromEntries(outputs.map((output, i) => [`m${i}`, {
      inputTokens: 1, cacheCreationInputTokens: 10, cacheReadInputTokens: 100, outputTokens: output, thinkingTokens: 4,
    }])) });
    const message = { type: 'assistant', message: { id: 'm', usage: usage(9, 9, 9, 9) } };
    assert.deepEqual(claude([cost(5), message, cost(6, 7), message]).usage, { fresh: 22, cached: 200, output: 13 });
  });

  it('takes the output of this call from its result, ignoring session-wide modelUsage', () => {
    const message = (id, side) => ({ type: 'assistant', parent_tool_use_id: side ? 'task' : null,
      message: { id, usage: usage(10, 0, 90, 1) } });
    const result = (...values) => ({ type: 'result', usage: usage(...values), modelUsage: { m: { inputTokens: 9e6 } } });
    assert.deepEqual(claude([message('a'), message('b'), message('s', true), result(20, 0, 180, 40)]).usage,
      { fresh: 30, cached: 270, output: 41 });
    // Two results: first as separate turns, then as a running total.
    assert.equal(claude([message('a'), result(10, 0, 90, 40), message('b'), result(10, 0, 90, 5)]).usage.output, 45);
    assert.equal(claude([message('a'), result(10, 0, 90, 40), message('b'), result(20, 0, 180, 45)]).usage.output, 45);
    // A failed call can report zeros after real work.
    assert.deepEqual(claude([message('a'), result(0, 0, 0, 0)], 'failed').usage, { fresh: 10, cached: 90, output: 1 });
  });

  it('recognizes denials, deduplicates them and proves recovery only by the same action', () => {
    const refusal = 'Claude requested permissions to edit /a.js, but you haven\'t granted it yet.';
    const events = [
      call('1', 'Edit', { file_path: '/a.js' }), reply('1', refusal),
      call('2', 'Bash', { command: 'npm test' }), reply('2', [{ type: 'text', text: 'This command requires approval' }]),
      call('3', 'Write', { file_path: '/a.js' }), reply('3', 'ok'),
      call('4', 'Bash', { command: 'ls' }), reply('4', 'ok'),
      { type: 'system', subtype: 'permission_denied', tool_name: 'Bash', tool_use_id: '2' },
      { type: 'result', subtype: 'success', permission_denials: [
        { tool_name: 'Edit', tool_use_id: '1' }, { tool_name: 'Bash', tool_use_id: '2' }] },
    ];
    assert.deepEqual(claude(events).permissions, { denied: 2, recovered: 1, unresolved: 0, unknown: 1 });
    assert.deepEqual(claude(events, 'blocked').permissions, { denied: 2, recovered: 1, unresolved: 1, unknown: 0 });
    for (const status of ['failed', 'cutOff']) assert.equal(claude(events, status).permissions.unknown, 1);
    // Success before the denial proves nothing.
    assert.equal(claude([call('0', 'Bash', { command: 'x' }), reply('0', 'ok'), call('1', 'Bash', { command: 'x' }),
      reply('1', 'x: Operation not permitted')]).permissions.unknown, 1);
  });

  it('separates sandbox refusals from compiler and test failures', () => {
    const denied = (text, extra) => claude([call('1', 'Bash', { command: 'make' }), reply('1', text, extra)]).permissions.denied;
    for (const text of [
      'Exit code 1\ntouch: /etc/x: Operation not permitted', 'zsh: permission denied: ./run',
      "Error: EPERM: operation not permitted, mkdtemp '/private/tmp/x'", "PermissionError: [Errno 1] Operation not permitted: '/x'",
      'error: Permission denied (os error 13)', 'sandbox-exec: sandbox_apply: Operation not permitted',
      'App is outside repo; --restricted confines the file tools to the working directory.',
      'sed command requires approval (contains potentially dangerous operations)',
    ]) assert.equal(denied(text), 1, text);
    for (const text of [
      "main.swift:4:9: error: cannot find 'permission' in scope", 'a.c:3:1: error: "x: Permission denied"',
      'error: build failed', 'not ok 3 - shows "permission denied" to the user', 'git@host: Permission denied (publickey).',
    ]) assert.equal(denied(text), 0, text);
    assert.equal(denied('Exit code 1', { toolDenialKind: 'permission-rule' }), 1);
    assert.equal(denied('Exit code 1', { sandboxViolations: ['deny'] }), 1);
    assert.equal(claude([call('1', 'Read', {}), { type: 'user', message: { content: [
      { type: 'tool_result', tool_use_id: '1', content: 'x: Operation not permitted' }] } }]).permissions.denied, 0);
  });
});

describe('other CLI metrics', () => {
  it('reads Codex declined and sandboxed commands', () => {
    const item = (id, command, status, exit_code, aggregated_output = '') => ({ type: 'item.completed',
      item: { id, type: 'command_execution', command, status, exit_code, aggregated_output } });
    assert.deepEqual(parse(createCodexMetrics, [
      item('1', 'a', 'declined', -1), item('2', 'b', 'failed', 1, 'touch: /x: Operation not permitted'),
      item('3', 'c', 'failed', 1, 'a.swift:1:1: error: no such module'), item('4', 'a', 'completed', 0),
      item('5', 'd', 'completed', 0, 'x: Permission denied'),
    ]), { denied: 2, recovered: 1, unresolved: 0, unknown: 1 });
    assert.equal(usageSince({ fresh: 5, cached: 0, output: 0 }, { fresh: 4, cached: 9, output: 9 }), null);
  });

  it('uses the AGY total to avoid counting cache and thinking twice', () => {
    const of = (input_tokens, cache_read_tokens, output_tokens, thinking_tokens, total_tokens) =>
      agyUsage({ input_tokens, cache_read_tokens, output_tokens, thinking_tokens, total_tokens });
    assert.deepEqual(of(100, 60, 20, 5, 120), { fresh: 40, cached: 60, output: 20 });
    assert.deepEqual(of(100, 60, 20, 5, 125), { fresh: 40, cached: 60, output: 25 });
    assert.deepEqual(of(100, 60, 20, 5, 180), { fresh: 100, cached: 60, output: 20 });
    assert.deepEqual(of(100, 60, 20, 5, 185), { fresh: 100, cached: 60, output: 25 });
  });

  it('matches AGY denied steps with the final list and stderr', () => {
    const step = (step_index, state, message) => ({ event: 'step_update', step_update: { step_type: 'tool', step_index, state,
      tool_name: 'run_command', tool_info: { parameters: { CommandLine: 'make' }, error: message && { message } } } });
    const result = (count) => ({ event: 'result', result: { status: 'SUCCESS', denied_actions: Array(count).fill({}) } });
    assert.deepEqual(parse(createAgyMetrics, [step(1, 'ERROR', 'permission check failed: make'), step(2, 'DONE'), result(1)]),
      { denied: 1, recovered: 1, unresolved: 0, unknown: 0 });
    assert.equal(parse(createAgyMetrics, [step(1, 'ERROR', 'a.c:1:1: error: x'), result(0)]).denied, 0);
    const metrics = createAgyMetrics();
    metrics.push(result(0));
    assert.equal(metrics.finish('completed', 'the tool was auto-denied').unknown, 1);
  });

  it('sums Copilot calls and never takes session totals on resume', () => {
    const tokens = { inputTokens: 100, cacheReadTokens: 60, cacheWriteTokens: 10, outputTokens: 5, reasoningTokens: 2 };
    const used = (id) => ({ id, type: 'assistant.usage', data: tokens });
    const shutdown = { type: 'session.shutdown', data: { modelMetrics: { m: { usage: tokens } } } };
    const one = { fresh: 40, cached: 60, output: 5 };
    assert.deepEqual(parse(createCopilotMetrics, [used('a'), used('a'), used('b'), shutdown]).usage,
      { fresh: 80, cached: 120, output: 10 });
    assert.deepEqual(parse(createCopilotMetrics, [shutdown]).usage, one);
    assert.equal(parse(() => createCopilotMetrics({ resumed: true }), [shutdown]).usage, null);
    const start = (toolCallId) => ({ type: 'tool.execution_start', data: { toolCallId, toolName: 'bash', arguments: { command: 'ls' } } });
    const denied = { type: 'permission.completed', data: { toolCallId: '1', result: { kind: 'denied-by-rules' } } };
    assert.deepEqual(parse(createCopilotMetrics, [start('1'), denied,
      { type: 'tool.execution_complete', data: { toolCallId: '1', success: false, error: { code: 'denied', message: 'no' } } },
      start('2'), { type: 'tool.execution_complete', data: { toolCallId: '2', success: true } },
    ]).permissions, { denied: 1, recovered: 1, unresolved: 0, unknown: 0 });
  });
});

describe('runner metrics', () => {
  async function setup(t, bin, events, { stderr = '', onSpawn } = {}) {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'worker-metrics-'));
    t.after(() => fs.rm(dir, { recursive: true, force: true }));
    const inputs = [];
    const ctx = createContext({
      platform: 'darwin', home: dir, env: { HOME: dir },
      runCommand: async () => ({ stdout: `/usr/bin/${bin}\n`, stderr: '', exitCode: 0 }),
      spawn: () => {
        const child = Object.assign(new EventEmitter(), {
          stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), kill() {},
        });
        child.stdin.on('data', (chunk) => inputs.push(String(chunk)));
        setImmediate(async () => {
          await onSpawn?.(dir);
          child.stderr.end(stderr);
          child.stdout.end(events.map((ev) => JSON.stringify(ev)).join('\n') + '\n');
          setImmediate(() => child.emit('close', 0));
        });
        return child;
      },
    });
    const run = async (runner, opts = {}) => {
      const seen = [];
      await runner(ctx, { cwd: dir, prompt: 'Go', model: 'test', sandbox: 'workspace-write', profile: 'standard',
        onProgress: (info) => { if (info.metrics) seen.push(info.metrics); }, ...opts });
      assert.equal(seen.length, 1, 'exactly one metrics event per CLI call');
      return seen[0];
    };
    return { dir, ctx, inputs, run };
  }

  it('reports once per Claude call, also after failures and early aborts', async (t) => {
    const events = [call('1', 'Bash', { command: 'x' }), reply('1', 'This command requires approval')];
    const ok = await setup(t, 'claude', [...events, { type: 'result', subtype: 'success', result: 'done', usage: usage(1, 2, 3, 4) }]);
    assert.deepEqual(await ok.run(runClaudeCode), {
      usage: { fresh: 3, cached: 3, output: 4 }, permissions: { denied: 1, recovered: 0, unresolved: 0, unknown: 1 } });
    assert.match(ok.inputs.join(''), /^Edit files with Edit\/Write/);
    ok.inputs.length = 0;
    await ok.run(runClaudeCode, { sandbox: 'read-only' });
    assert.doesNotMatch(ok.inputs.join(''), /Edit files with/);
    assert.deepEqual(await ok.run(runClaudeCode, { signal: AbortSignal.abort() }), { usage: null, permissions: null });
    const failed = await setup(t, 'claude', [...events, { type: 'result', is_error: true, result: 'BOOM', usage: usage(1, 2, 3, 4) }]);
    assert.equal((await failed.run(runClaudeCode)).permissions.unresolved, 1);
    const limit = await setup(t, 'claude', [...events, { type: 'result', is_error: true, result: 'usage limit reached' }]);
    assert.equal((await limit.run(runClaudeCode)).permissions.unknown, 1);
  });

  it('subtracts the saved Codex total on resume and reads it after a failure', async (t) => {
    const id = '019b0000-0000-7000-8000-000000000001';
    const total = (input_tokens, cached_input_tokens, output_tokens) => JSON.stringify({ type: 'event_msg', payload: {
      type: 'token_count', info: { total_token_usage: { input_tokens, cached_input_tokens, output_tokens, reasoning_output_tokens: 1 } } } }) + '\n';
    const rollout = async (dir, text) => {
      const folder = path.join(dir, '.codex/sessions/2026/12/16');
      await fs.mkdir(folder, { recursive: true });
      await fs.appendFile(path.join(folder, `rollout-2026-12-16T00-00-00-${id}.jsonl`), text);
    };
    const started = { type: 'thread.started', thread_id: id };
    const completed = { type: 'turn.completed', usage: { input_tokens: 300, cached_input_tokens: 200, output_tokens: 30 } };
    // The second token_count and a large tail check that the last total wins.
    const write = (dir) => rollout(dir, total(200, 120, 20) + JSON.stringify({ pad: 'x'.repeat(300_000) }) + '\n' + total(300, 200, 30));

    const fresh = await setup(t, 'codex', [started, completed]);
    assert.deepEqual((await fresh.run(runCodex)).usage, { fresh: 100, cached: 200, output: 30 });
    assert.equal((await fresh.run(runCodex, { threadId: id })).usage, null, 'unknown baseline');

    const resumed = await setup(t, 'codex', [started, completed], { onSpawn: write });
    await rollout(resumed.dir, total(100, 60, 10));
    assert.deepEqual((await resumed.run(runCodex, { threadId: id })).usage, { fresh: 60, cached: 140, output: 20 });

    const failed = await setup(t, 'codex', [started, { type: 'turn.failed', error: { message: 'x' } }], { onSpawn: write });
    assert.deepEqual((await failed.run(runCodex)).usage, { fresh: 100, cached: 200, output: 30 });
  });

  it('does not double a running AGY total on resume', async (t) => {
    const result = (conversation_id, input_tokens, output_tokens) => [{ event: 'result', result: {
      status: 'SUCCESS', response: 'done', conversation_id, usage: { input_tokens, output_tokens, total_tokens: input_tokens + output_tokens } } }];
    const turn = async (id, input, output, threadId) =>
      (await (await setup(t, 'agy', result(id, input, output))).run(runAntigravity, { threadId })).usage;
    assert.deepEqual(await turn('metrics-a', 100, 10), { fresh: 100, cached: 0, output: 10 });
    const resumed = await setup(t, 'agy', result('metrics-a', 150, 15));
    const estimate = await resumed.run(runAntigravity, { threadId: 'metrics-a' });
    assert.deepEqual(estimate.usage, { fresh: 50, cached: 0, output: 5 });
    assert.equal(estimate.usageEstimated, true);
    assert.deepEqual(await turn('metrics-a', 40, 4, 'metrics-a'), { fresh: 40, cached: 0, output: 4 });
    assert.equal(await turn('metrics-b', 150, 15, 'metrics-b'), null);
    const restarted = await setup(t, 'agy', result('restored-session', 150, 15));
    const restored = await restarted.run(runAntigravity, {
      threadId: 'restored-session', agyTotals: { fresh: 100, cached: 0, output: 10 },
    });
    assert.deepEqual(restored.usage, { fresh: 50, cached: 0, output: 5 });
    const silent = await setup(t, 'agy', [{ event: 'result', result: { status: 'SUCCESS', response: '', denied_actions: [{ action: 'command' }] } }]);
    assert.deepEqual((await silent.run(runAntigravity)).permissions, { denied: 1, recovered: 0, unresolved: 1, unknown: 0 });
  });

  it('reports Copilot metrics once', async (t) => {
    const copilot = await setup(t, 'copilot', [
      { id: 'u', type: 'assistant.usage', data: { inputTokens: 10, cacheReadTokens: 4, outputTokens: 2 } },
      { type: 'assistant.message', data: { content: 'done' } }, { type: 'result', exitCode: 0 },
    ]);
    assert.deepEqual(await copilot.run(runCopilot, { source: { vendor: 'github' } }),
      { usage: { fresh: 6, cached: 4, output: 2 }, permissions: NONE });
  });
});
