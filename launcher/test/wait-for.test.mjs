import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { appendFile, mkdtemp, rename, rm, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../runners/wait-for.mjs', import.meta.url));

async function workspace(t) {
  const cwd = await mkdtemp(join(tmpdir(), 'wait-for-'));
  t.after(() => rm(cwd, { force: true, recursive: true }));
  return cwd;
}

function run(t, cwd, args, preload = '') {
  const flags = preload ? ['--import', 'data:text/javascript,' + encodeURIComponent(preload)] : [];
  const child = spawn(process.execPath, [...flags, cli, ...args], {
    cwd, stdio: ['ignore', 'pipe', 'pipe', 'ipc'], timeout: 5000,
  });
  t.after(() => { if (child.exitCode === null) child.kill(); });
  let stdout = '', stderr = '';
  child.stdout.on('data', data => { stdout += data; });
  child.stderr.on('data', data => { stderr += data; });
  const result = once(child, 'close').then(([code, signal]) => ({ code, signal, stdout, stderr }));
  return { child, result };
}

async function expect(result, status, code = 0) {
  assert.deepEqual(await result, { code, signal: null, stdout: '', stderr: status + '\n' });
}

function onWatch(before = '') {
  return `
    import fs from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    const watch = fs.watch;
    fs.watch = (...args) => {
      ${before}
      const watcher = watch(...args);
      process.send('watching');
      return watcher;
    };
    syncBuiltinESMExports();
  `;
}

async function checkpoint({ child, result }) {
  await Promise.race([once(child, 'message'), result.then(value => assert.fail(JSON.stringify(value)))]);
}

// Inject a write precisely between the baseline stat and watch registration.
test('change catches replacement before watch registration', async t => {
  const cwd = await workspace(t);
  await writeFile(join(cwd, 'log'), 'old');
  await writeFile(join(cwd, 'new'), 'new');
  const { result } = run(t, cwd, ['--file', 'log', '--change'], onWatch("fs.renameSync('new', 'log');"));
  await expect(result, 'changed');
});

test('wakes on creation and a subsequent append', async t => {
  const cwd = await workspace(t);
  const file = join(cwd, 'log');
  const creation = run(t, cwd, ['--file', 'log', '--pid', String(process.pid)], onWatch());
  await checkpoint(creation);
  await writeFile(file, 'started');
  await expect(creation.result, 'exists');
  const change = run(t, cwd, ['--file', 'log', '--change'], onWatch());
  await checkpoint(change);
  await appendFile(file, ' done');
  await expect(change.result, 'changed');
});

test('accepts empty files, cwd-relative paths and existing literal UTF-8 markers', async t => {
  const cwd = await workspace(t);
  const name = 'a log; $HOME';
  const file = join(cwd, name);
  await writeFile(file, '');
  await expect(run(t, cwd, ['--file', name]).result, 'exists');
  const text = '✓.*[done]';
  await writeFile(file, 'x'.repeat(65538) + text + ' private');
  await expect(run(t, cwd, ['--file', file, '--contains', text]).result, 'matched');
});

// Synchronize on the first scan, without relying on process startup time.
const afterRead = `
  import fs from 'node:fs/promises';
  import { syncBuiltinESMExports } from 'node:module';
  const open = fs.open;
  fs.open = async (...args) => {
    const handle = await open(...args);
    const close = handle.close.bind(handle);
    handle.close = async () => { await close(); process.send('read'); };
    return handle;
  };
  syncBuiltinESMExports();
`;

test('follows rotation and matches bytes split across appends', async t => {
  const cwd = await workspace(t);
  const log = join(cwd, 'log');
  await writeFile(log, 'private '.repeat(100));
  const wait = run(t, cwd, ['--file', 'log', '--contains', '✓DONE'], afterRead);
  await checkpoint(wait);
  const next = join(cwd, 'next');
  await writeFile(next, Buffer.concat([Buffer.alloc(100), Buffer.from('✓').subarray(0, 1)]));
  const rotated = checkpoint(wait);
  await rename(next, log);
  await rotated;
  await appendFile(log, Buffer.from('✓DONE').subarray(1));
  await expect(wait.result, 'matched');
});

test('times out without treating text as a regex or disclosing data', async t => {
  const cwd = await workspace(t);
  await writeFile(join(cwd, 'log'), 'private DONE');
  await expect(run(t, cwd, ['--file', 'log', '--contains', 'private.*DONE', '--timeout-ms', '100']).result,
    'timeout', 124);
});

test('deadline interrupts a large initial scan', async t => {
  const cwd = await workspace(t);
  const file = join(cwd, 'log');
  await writeFile(file, '');
  await truncate(file, 128 * 1024 * 1024);
  await appendFile(file, 'done');
  await expect(run(t, cwd, ['--file', file, '--contains', 'done', '--timeout-ms', '10']).result, 'timeout', 124);
});

test('a live sibling survives timeout and its exit can finish a combined wait', async t => {
  const cwd = await workspace(t);
  const sibling = spawn(process.execPath, ['-e', 'process.stdin.resume()'], { cwd });
  t.after(() => sibling.kill());
  const pid = ['--pid', String(sibling.pid)];
  await expect(run(t, cwd, [...pid, '--timeout-ms', '100']).result, 'timeout', 124);
  assert.equal(sibling.exitCode, null);
  await writeFile(join(cwd, 'log'), 'pending');
  const wait = run(t, cwd, [...pid, '--file', 'log', '--contains', 'done'], afterRead);
  await checkpoint(wait);
  sibling.stdin.end();
  await expect(wait.result, 'exited');
  await expect(run(t, cwd, pid).result, 'exited');
});

test('rejects invalid arguments and non-files with distinct error codes', async t => {
  const cwd = await workspace(t);
  for (const args of [[], ['--pid', '-1'], ['--pid', '0'], ['--pid', '2147483648'], ['--file', 'log', '--contains', ''],
    ['--file', 'log', '--change', '--contains', 'secret'], ['--pid', '1', '--timeout-ms', '1e5'], ['--run', 'secret']]) {
    const { code, stdout, stderr } = await run(t, cwd, args).result;
    assert.equal(code, 2);
    assert.equal(stdout, '');
    assert.match(stderr, /^node wait-for\.mjs /);
    assert.doesNotMatch(stderr, /secret/);
  }
  await expect(run(t, cwd, ['--file', '.']).result, 'error NOT_FILE', 1);
});
