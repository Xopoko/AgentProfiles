import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { describe, it } from 'node:test';
import { classifyCommand, createCommandChecks } from '../core/command-checks.mjs';
import { createContext } from '../core/paths.mjs';
import { runAntigravity } from '../runners/antigravity.mjs';
import { runClaudeCode } from '../runners/claude-code.mjs';
import { runCodex } from '../runners/codex.mjs';
import { runCopilot } from '../runners/copilot.mjs';

const collect = (events) => {
  const checks = createCommandChecks();
  for (const ev of events) checks.push(ev);
  return checks.finish();
};
const T = (result) => ({ kind: 'test', result });
const B = (result) => ({ kind: 'build', result });

// Claude Code: stream-json events and transcript lines share this shape.
const bash = (id, command, extra = {}) => ({ type: 'assistant', message: { content: [
  { type: 'tool_use', id, name: 'Bash', input: { command, ...extra } }] } });
const result = (id, content, is_error = false, extra = {}) => ({ type: 'user', ...extra, message: { content: [
  { type: 'tool_result', tool_use_id: id, content, is_error }] } });

describe('classifyCommand', () => {
  it('recognizes common test and build steps, also wrapped by a shell', () => {
    const cases = {
      'npm test': 'test', 'pnpm run test:unit': 'test', 'yarn build': 'build', 'bun test': 'test',
      'node --test test/*.test.mjs': 'test', 'npx vitest run': 'test', 'python3 -m pytest -q tests': 'test',
      'uv run pytest': 'test', 'go test ./...': 'test', 'cargo build --release': 'build', 'cargo nextest run': 'test',
      'swift test': 'test', 'swift build': 'build', 'tsc --noEmit': 'build', 'make': 'build', 'make -j 8 test': 'test',
      'xcodebuild -scheme test -destination "platform=iOS Simulator,name=iPhone 16" build': 'build',
      'xcodebuild -quiet -scheme App test-without-building': 'test', 'xcrun swift test': 'test',
      './gradlew :app:assembleDebug': 'build', 'mvn -q clean verify': 'test', 'dotnet test': 'test',
      './dev test -d "iPhone 16"': 'test', 'CI=1 npm test': 'test', 'cd app && npm run build': 'build',
      'npm test > out.log 2>&1': 'test', "/bin/zsh -lc 'cd pkg && swift test 2>&1'": 'test',
      'bash -lc "go build ./..."': 'build', 'npm --prefix app run test:ui': 'test',
      'xcrun --sdk macosx swiftc app.swift -o app': 'build',
    };
    for (const [command, kind] of Object.entries(cases)) assert.equal(classifyCommand(command), kind, command);
    assert.equal(classifyCommand(['/bin/bash', '-lc', 'npm test']), 'test');
    assert.equal(classifyCommand(['cargo', 'test']), 'test');
  });

  it('ignores prose, hidden exit statuses and steps that only plan or list', () => {
    for (const command of [
      'echo npm test', 'printf "go test"', 'git commit -m "npm test"', 'grep -r "npm test" .', 'cat Makefile',
      'swiftc -parse App.swift', 'swiftc -typecheck test.swift', 'go constructor', 'toString',
      'npm test | tail -20', 'npm test || true', 'npm test; echo done', 'npm test && echo ok', 'npm test &',
      'npm run build && npm test', 'swift build\nswift test', 'echo $(npm test)', 'npm test `x`', 'bash -c "npm test | tee log"',
      'terraform plan', 'npx tsc --plan', 'make -n test', 'make lint', 'pytest --collect-only', 'jest --listTests',
      'cargo test --no-run', 'xcodebuild -list', 'xcodebuild -showBuildSettings build', 'npm test -- --watch',
      'vitest watch', 'tsc -w', 'npm run dev', 'npm ci', 'npm install', 'go vet ./...', 'mvn clean', 'bash build.sh',
      'npm test "unterminated', 'npm test <<EOF', 'sudo make', 'npm run test:watch', 'go help test', '', 42, null,
      ['echo', 'npm test'], ['npm', 'test;', 'rm'],
    ]) assert.equal(classifyCommand(command), undefined, JSON.stringify(command));
  });
});

describe('createCommandChecks', () => {
  it('pairs Claude calls by id, deduplicates replays and keeps errors honest', () => {
    const events = [
      bash('a', 'npm test'), result('a', 'ok'),
      bash('b', 'swift build'), result('b', 'Exit code 1\nerror: no such module', true),
      bash('c', 'go test ./...'), result('c', 'Permission to use Bash has been denied.', true),
      bash('d', 'make test'), result('d', 'Command timed out after 2m 0s', true),
      bash('e', 'npm test', { run_in_background: true }), result('e', 'Command running in background with ID: x'),
      bash('f', 'pytest'), result('f', [{ type: 'text', text: 'partial' }], false, { toolUseResult: { interrupted: true } }),
      bash('g', 'cargo test'),
      bash('h', 'echo npm test'), result('h', 'npm test'),
      // A transcript can repeat lines; the first completion of an id stands.
      bash('a', 'npm test'), result('a', 'Exit code 2', true), result('b', 'ok'),
      { type: 'assistant', isReplay: true, message: { content: [{ type: 'tool_use', id: 'old', name: 'Bash', input: { command: 'npm test' } }] } },
      result('old', 'ok'), result('unseen', 'ok'),
      { type: 'assistant', message: { content: [{ type: 'tool_use', id: 'p', name: 'PowerShell', input: { command: 'npm test' } }] } },
    ];
    assert.deepEqual(collect(events), [
      T('passed'), B('failed'), T('unknown'), T('unknown'), T('unknown'), T('unknown'), T('unknown'),
    ]);
  });

  it('is cumulative and never carries commands, output or ids', () => {
    const checks = createCommandChecks();
    checks.push(bash('secret-id', 'cd /Users/someone/private && npm test'));
    assert.deepEqual(checks.finish(), [T('unknown')]);
    checks.push(result('secret-id', 'Exit code 1\n/Users/someone/private/token', true));
    checks.push(bash('x', 'npm run build'));
    checks.push(result('x', 'ok'));
    const out = checks.finish();
    assert.deepEqual(out, [T('failed'), B('passed')]);
    assert.doesNotMatch(JSON.stringify(out), /secret|private|token|npm/);
    for (const entry of out) assert.deepEqual(Object.keys(entry), ['kind', 'result']);
    checks.push(undefined);
    checks.push({ type: 'user', message: { content: [null, 7] } });
    assert.deepEqual(checks.finish(), out);
  });

  it('reads Codex command items with wrapped shells and exit codes', () => {
    const item = (type, id, command, status, exit_code) => ({ type, item: { id, type: 'command_execution', command, status, exit_code } });
    assert.deepEqual(collect([
      item('item.started', '1', "/bin/zsh -lc 'npm test'", 'in_progress', null),
      item('item.completed', '1', "/bin/zsh -lc 'npm test'", 'failed', 1),
      item('item.completed', '2', "bash -lc 'cargo build'", 'completed', 0),
      item('item.completed', '3', "bash -lc 'go test ./...'", 'declined', -1),
      item('item.completed', '4', "bash -lc 'npm test | tail'", 'completed', 0),
      item('item.started', '5', 'swift test', 'in_progress', null),
      item('item.completed', '1', "/bin/zsh -lc 'npm test'", 'completed', 0),
    ]), [T('failed'), B('passed'), T('unknown'), T('unknown')]);
  });

  it('reads Copilot exit codes, skips checkpoints and async shells', () => {
    const start = (toolCallId, command, extra) => ({ type: 'tool.execution_start',
      data: { toolCallId, toolName: 'bash', arguments: { command, ...extra } } });
    const done = (toolCallId, data) => ({ type: 'tool.execution_complete', data: { toolCallId, ...data } });
    assert.deepEqual(collect([
      start('1', 'npm test'), done('1', { success: true, result: { content: 'npm ERR! exited with exit code 1\nok\n<exited with exit code 0>' } }),
      start('2', 'npm run build'), done('2', { success: true, result: { content: 'x\n<exited with exit code 2>' } }),
      start('3', 'go test ./...'), done('3', { success: true, shellExecution: { exitCode: 0 } }),
      start('4', 'pytest'), done('4', { success: false, error: { code: 'denied', message: 'no' } }),
      start('5', 'pytest', { mode: 'async' }), done('5', { success: true, result: { content: '<exited with exit code 0>' } }),
      start('6', 'make test'), done('6', { success: true, result: { content: 'all good' } }),
      { ...start('7', 'npm test'), checkpoint: true }, { ...done('7', { success: true, shellExecution: { exitCode: 0 } }), checkpoint: true },
      { type: 'tool.execution_start', data: { toolCallId: '8', toolName: 'view', arguments: { command: 'npm test' } } },
    ]), [T('passed'), B('failed'), T('passed'), T('unknown'), T('unknown'), T('unknown')]);
  });

  it('pairs AGY steps by index and needs a reported exit code', () => {
    const step = (step_index, state, CommandLine, tool_info = {}) => ({ event: 'step_update', step_update: {
      step_type: 'tool', tool_name: 'run_command', step_index, state, tool_info: { parameters: { CommandLine }, ...tool_info } } });
    assert.deepEqual(collect([
      step(1, 'RUNNING', 'npm test'), step(1, 'DONE', 'npm test', { exit_code: 0 }),
      step(2, 'RUNNING', 'swift build'), step(2, 'ERROR', 'swift build', { exitCode: 1, error: { message: 'failed' } }),
      step(3, 'DONE', 'go test ./...'),
      step(4, 'ERROR', 'pytest', { error: { message: 'permission check failed' } }),
      step(undefined, 'RUNNING', 'make test'), step(undefined, 'DONE', 'make test', { exit_code: 0 }),
      step(1, 'DONE', 'npm test', { exit_code: 1 }),
    ]), [T('passed'), B('failed'), T('unknown'), T('unknown'), T('passed')]);
  });

  it('pairs FreeHand starts and ends in order and reads the exit tail', () => {
    const start = (command) => ({ type: 'tool_start', name: 'bash', args: { command } });
    const end = (command, result) => ({ type: 'tool_end', name: 'bash', args: { command }, result });
    assert.deepEqual(collect([
      start('swift test'), end('swift test', 'Test Suite passed\n[exit 0, 3.1s]'),
      start('swift build'), end('swift build', 'error: x\n[exit 1, 0.4s]'),
      start('npm test'), end('npm test', 'out\n[killed after 600s timeout]'),
      start('ls'), end('ls', 'a\n[exit 0, 0.0s]'),
      start('make test'), end('make test', '[exit -9, 1.0s]'),
      start('go test ./...'),
    ]), [T('passed'), B('failed'), T('unknown'), T('unknown'), T('unknown')]);
  });
});

describe('runner integration', () => {
  async function run(t, bin, runner, events, opts = {}) {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'command-checks-'));
    t.after(() => fs.rm(dir, { recursive: true, force: true }));
    const ctx = createContext({
      platform: 'linux', home: dir, env: { HOME: dir },
      runCommand: async () => ({ stdout: `/usr/bin/${bin}\n`, stderr: '', exitCode: 0 }),
      spawn: () => {
        const child = Object.assign(new EventEmitter(), {
          stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), kill() {},
        });
        child.stdin.resume();
        setImmediate(() => {
          child.stderr.end('');
          child.stdout.end(events.map((ev) => JSON.stringify(ev)).join('\n') + '\n');
          setImmediate(() => child.emit('close', 0));
        });
        return child;
      },
    });
    const seen = [];
    let metrics = 0;
    await runner(ctx, { cwd: dir, prompt: 'Go', model: 'test', sandbox: 'workspace-write', profile: 'standard',
      skipUsageWatch: true, onProgress: (info) => {
        if (info.metrics) metrics++;
        if (info.commandCheck) seen.push(info.commandCheck);
      }, ...opts });
    assert.equal(metrics, 1, 'metrics stay one event per call');
    return seen;
  }

  it('reports each observation once at the end of a Claude call', async (t) => {
    const seen = await run(t, 'claude', runClaudeCode, [
      bash('1', 'npm test'), result('1', 'Exit code 1', true), bash('2', 'npm run build'), result('2', 'ok'),
      bash('3', 'echo npm test'), result('3', 'npm test'),
      { type: 'result', subtype: 'success', result: 'Tests pass.' },
    ]);
    assert.deepEqual(seen, [T('failed'), B('passed')]);
  });

  it('reports Codex, Copilot and AGY observations', async (t) => {
    const codex = await run(t, 'codex', runCodex, [
      { type: 'item.completed', item: { id: 'i', type: 'command_execution', command: "bash -lc 'go test ./...'", status: 'completed', exit_code: 0 } },
      { type: 'turn.completed', usage: {} },
    ]);
    assert.deepEqual(codex, [T('passed')]);
    const copilot = await run(t, 'copilot', runCopilot, [
      { type: 'tool.execution_start', data: { toolCallId: 'c', toolName: 'bash', arguments: { command: 'npm test' } } },
      { type: 'tool.execution_complete', data: { toolCallId: 'c', success: true, shellExecution: { exitCode: 3 } } },
      { type: 'result', exitCode: 0 },
    ], { source: { vendor: 'github' } });
    assert.deepEqual(copilot, [T('failed')]);
    const agy = await run(t, 'agy', runAntigravity, [
      { event: 'step_update', step_update: { step_type: 'tool', tool_name: 'run_command', step_index: 1, state: 'DONE',
        tool_info: { parameters: { CommandLine: 'swift build' } } } },
      { event: 'result', result: { status: 'SUCCESS', response: 'done', conversation_id: 'conv' } },
    ]);
    assert.deepEqual(agy, [B('unknown')]);
  });
});
