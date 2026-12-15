import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { describe, it } from 'node:test';
import { createContext } from '../core/paths.mjs';
import { withProjectChecks } from '../runners/project-checks.mjs';

const done = { threadId: 'session', commands: 1, isComplete: true };
const ctx = createContext({ env: { ...process.env, AP_SECRET: 'not-for-checks' } });
const reader = { readOnly: true, sandbox: 'read-only' };
const writer = { readOnly: false, sandbox: 'workspace-write', appleBuild: true };

async function workspace(t, script = 'exit 0') {
  const base = await fs.mkdtemp('/private/tmp/ap-check-test-');
  t.after(() => fs.rm(base, { recursive: true, force: true }));
  const cwd = path.join(base, 'sample');
  await fs.mkdir(cwd);
  await fs.writeFile(path.join(cwd, 'dev'), '#!/bin/sh\n' + script, { mode: 0o755 });
  return cwd;
}

function runChecks(opts, batch, verify) {
  let calls = 0;
  return withProjectChecks(ctx, { prompt: 'Verify', ...opts }, async (_, turn) => {
    if (!calls++) {
      const marker = turn.prompt.match(/AP_CHECK_\w+/)?.[0];
      assert.ok(marker);
      return { ...done, files: ['before'], answer: marker + ' ' + JSON.stringify(batch) };
    }
    assert.equal(turn.threadId, done.threadId);
    assert.equal(turn.isFollowUp, true);
    assert.equal(turn.readOnly, opts.readOnly);
    verify(JSON.parse(turn.prompt.split('\n').at(-1)));
    return { ...done, files: ['after'], answer: 'Verified' };
  });
}

describe('macOS project checks', { skip: process.platform !== 'darwin' }, () => {
  it('compares the working tree to HEAD and resumes the same reader', async t => {
    const cwd = await workspace(t);
    const git = (...args) => execFileSync('/usr/bin/git', args, { cwd, env: {
      GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', PATH: '/usr/bin:/bin',
    } });
    git('init', '-q');
    await fs.writeFile(path.join(cwd, 'a file'), 'old\n');
    git('add', 'a file');
    git('-c', 'user.name=test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'base');
    await fs.writeFile(path.join(cwd, 'a file'), 'new\n');
    const audit = [];
    const batch = ['git diff HEAD -- a file', 'git show HEAD:a file'];
    const result = await runChecks({ ...reader, cwd, onProgress: e => e.check && audit.push(e.check) }, batch,
      ([diff, show]) => {
        assert.match(diff.output, /-old\n\+new/);
        assert.equal(show.output, 'old');
      });
    assert.equal(result.answer, 'Verified');
    assert.equal(result.commands, 4);
    assert.deepEqual(result.files, ['before', 'after']);
    assert.deepEqual(audit, batch.map(command => ({ command, exitCode: 0 })));
  });

  it('isolates check logs, plan writes, external reads and inherited secrets', async t => {
    const cwd = await workspace(t, `
      test -z "$AP_SECRET" || exit 10
      if cat "$PWD/external" 2>/dev/null; then exit 11; fi
      if [ "$1" = check ]; then
        mkdir .build && echo ok >.build/log || exit 12
        echo copied
      else
        touch injected 2>/dev/null && exit 13
        echo read-only
        exit 7
      fi`);
    await fs.writeFile(path.join(cwd, '../outside'), 'private');
    await fs.symlink(path.join(cwd, '../outside'), path.join(cwd, 'external'));
    const result = await runChecks({ ...reader, cwd }, ['./dev check', './dev test changed --plan'],
      ([check, plan]) => {
        assert.equal(check.exitCode, 0, check.output);
        assert.equal(check.output, 'copied');
        assert.equal(plan.exitCode, 7, plan.output);
        assert.equal(plan.output, 'read-only');
      });
    assert.equal(result.answer, 'Verified');
    assert.deepEqual((await fs.readdir(cwd)).sort(), ['dev', 'external']);
  });

  it('rejects the entire batch for invalid paths, flags, duplicate or mismatched permissions', async t => {
    const cwd = await workspace(t);
    for (const command of ['git diff HEAD -- ../file', 'git diff HEAD -- /etc/hosts', 'git show HEAD:.git/config',
      'git show HEAD:dev; touch x', './dev check --write', './dev test -d phone Suite', 'git diff HEAD']) {
      const denied = await runChecks({ ...reader, cwd }, ['git diff HEAD', command]);
      assert.ok(denied.blocked, command);
      assert.equal(denied.commands, 1);
    }
    for (const command of ['./dev test -d phone --other', './dev ui -d ../path', './dev test -d phone x;id']) {
      assert.ok((await runChecks({ ...writer, cwd }, [command])).blocked);
    }
  });

  it('keeps the report when the local model quotes a completed check above it', async t => {
    const cwd = await workspace(t, 'echo passed');
    let request;
    const checks = [];
    const result = await withProjectChecks(ctx, { ...reader, cwd, prompt: 'Verify',
      onProgress: info => { if (info.check) checks.push(info.check); },
    }, async (_, turn) => {
      if (request) return { ...done, answer: request + '\n\nTests passed.' };
      request = turn.prompt.match(/AP_CHECK_\w+/)[0] + ' ["./dev test changed --plan"]';
      return { ...done, answer: 'Both are Swift Testing suites. Requesting the check:\n\n' + request };
    });
    assert.deepEqual(checks, [{ command: './dev test changed --plan', exitCode: 0 }]);
    assert.equal(result.answer, 'Tests passed.');
    assert.equal(result.blocked, undefined);
  });

  it('does not replay stale requests, re-run a check or execute an interrupted answer', async t => {
    const cwd = await workspace(t, 'echo ok');
    const request = ' ["./dev test changed --plan"]';
    const opts = { ...reader, cwd, prompt: 'Verify', isFollowUp: true, threadId: done.threadId };
    const stale = await withProjectChecks(ctx, opts, async () => ({ ...done, answer: 'AP_CHECK_old' + request }));
    assert.match(stale.blocked, /Expired/);
    let answer;
    const repeated = await withProjectChecks(ctx, opts, async (_, turn) => {
      answer ??= turn.prompt.match(/AP_CHECK_\w+/)[0] + request;
      return { ...done, answer };
    });
    assert.match(repeated.blocked, /repeated/);
    assert.equal(repeated.commands, 3);
    const controller = new AbortController();
    await assert.rejects(withProjectChecks(ctx, { ...opts, signal: controller.signal }, async (_, turn) => {
      controller.abort();
      return { ...done, answer: turn.prompt.match(/AP_CHECK_\w+/)[0] + request };
    }), { name: 'AbortError' });
  });

  it('recovers a failed simulator connection without trusting an answer based on old logs', async t => {
    const cwd = await workspace(t, 'echo fresh');
    const check = './dev test -d phone Suite';
    const error = 'xcrun failed (1)\nCoreSimulatorService connection became invalid.';
    const handled = [];
    const result = await withProjectChecks(ctx, { ...writer, cwd, prompt: 'Test' }, async (_, turn) => {
      if (turn.isFollowUp) {
        handled.push(...JSON.parse(turn.prompt.split('\n').at(-1)));
        return { ...done, answer: 'Current result' };
      }
      turn.onSimulatorAttempt(check, error);
      turn.onSimulatorAttempt(check, error);
      turn.onSimulatorAttempt(check + '; echo x', error);
      turn.onSimulatorAttempt(check + ' Other', 'Test failure');
      turn.onSimulatorAttempt(check + ' Recovered', error);
      turn.onSimulatorAttempt(check + ' Recovered', null);
      return { ...done, answer: 'An old log showed a pass' };
    });
    assert.equal(result.answer, 'Current result');
    assert.deepEqual(handled, [{ command: check, exitCode: 0, output: 'fresh' }]);
  });

  it('limits simulator runs to an opted-in writer and retains the outer sandbox', async t => {
    const cwd = await workspace(t, `
      mkdir .build && touch .build/test || exit 1
      touch ../escaped 2>/dev/null && exit 2
      touch source 2>/dev/null && exit 3
      echo "$@"`);
    for (const opts of [{ ...writer, appleBuild: false }, { ...writer, sandbox: 'full-access' }]) {
      await withProjectChecks(ctx, { ...opts, cwd, prompt: 'plain' }, async (_, turn) => {
        assert.equal(turn.prompt, 'plain');
        return done;
      });
    }
    const result = await runChecks({ ...writer, cwd }, ['./dev test -d phone Suite'], ([check]) => {
      assert.equal(check.exitCode, 0, check.output);
      assert.equal(check.output, 'test -d phone Suite');
    });
    assert.equal(result.answer, 'Verified');
    await fs.access(path.join(cwd, '.build/test'));
  });
});
