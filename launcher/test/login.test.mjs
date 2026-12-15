import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { loginProvider } from '../core/login.mjs';

const authUrl = 'https://auth.openai.com/oauth/authorize?state=private';
const auth = (id) => JSON.stringify({ tokens: { account_id: id, access_token: 'private' } });

async function fixture(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'orch-login-'));
  const home = path.join(dir, 'first');
  await fs.mkdir(home);
  const saved = { id: 'first', kind: 'subscription', vendor: 'openai', home, resets: true };
  const scheme = JSON.stringify({ version: 2, sources: [saved, { id: 'api', kind: 'api', vendor: 'openai' }] });
  const schemePath = path.join(dir, 'scheme.json');
  await fs.writeFile(schemePath, scheme);
  await fs.writeFile(path.join(home, 'auth.json'), auth('one'));
  const calls = [];
  const opened = [];
  const context = {
    home: dir, platform: 'linux', userEnv: {},
    env: { ORCHESTRATION_HOME: dir, CODEX_HOME: home, CODEX_API_KEY: 'private', GH_TOKEN: 'private', ANTHROPIC_API_KEY: 'private' },
    runCommand: async (_, [bin]) => ({ stdout: '/bin/' + bin, exitCode: 0 }),
  };

  async function login(vendor, { url = authUrl, account = 'two', code = 0, ...options } = {}) {
    context.spawn = (command, args, { env }) => {
      calls.push({ command, args, env });
      const child = new EventEmitter();
      child.stdin = new PassThrough();
      child.stdout = new PassThrough();
      child.kill = () => setImmediate(() => child.emit('close', null));
      if (vendor !== 'openai') {
        setImmediate(() => { child.exitCode = code; child.emit('close', code); });
        return child;
      }
      const reply = (data) => setImmediate(() => child.stdout.write(JSON.stringify(data) + '\n'));
      createInterface({ input: child.stdin }).on('line', async (line) => {
        const { id, method } = JSON.parse(line);
        if (method === 'initialize') reply({ id, result: {} });
        if (method === 'account/read') reply({ id, result: { account: { type: 'chatgpt' } } });
        if (method !== 'account/login/start') return;
        if (code) return reply({ id, error: { message: 'private' } });
        reply({ id, result: { type: 'chatgpt', authUrl: url, loginId: 'test' } });
        reply({ method: 'account/login/completed', params: { loginId: 'other', success: false } });
        if (!account) return;
        await fs.writeFile(path.join(env.CODEX_HOME, 'auth.json'), auth(account));
        reply({ method: 'account/login/completed', params: { loginId: 'test', success: true } });
      });
      return child;
    };
    return loginProvider(vendor, { context, openBrowser: async (url) => { opened.push(url); }, ...options });
  }
  t.after(async () => {
    // No sign-in may rewrite a working profile or apply a scheme on its own.
    try {
      assert.equal(await fs.readFile(path.join(home, 'auth.json'), 'utf8'), auth('one'));
      assert.equal(await fs.readFile(schemePath, 'utf8'), scheme);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
  return { home, calls, opened, login, context, accounts: () => fs.readdir(path.join(dir, 'accounts')) };
}

test('a verified ChatGPT sign-in gets a private home and ignores inherited keys', async (t) => {
  const { login, calls, opened, accounts } = await fixture(t);
  const result = await login('openai');
  assert.deepEqual(result, { ok: true, home: calls[0].env.CODEX_HOME });
  assert.deepEqual(await accounts(), [path.basename(result.home)]);
  assert.deepEqual(opened, [authUrl]);
  assert.doesNotMatch(JSON.stringify(calls), /private/);
  assert.match(await fs.readFile(path.join(result.home, 'config.toml'), 'utf8'), /cli_auth_credentials_store = "file"/);
  if (process.platform !== 'win32') assert.equal((await fs.stat(result.home)).mode & 0o077, 0);
});

test('existing sign-ins are reused by saved id only and duplicate homes are discarded', async (t) => {
  const { login, calls, opened, accounts, home } = await fixture(t);
  for (const sourceId of [home, 'missing', 'api', null, { home }]) assert.ok((await login('openai', { sourceId })).error);
  assert.ok((await login('anthropic', { sourceId: 'first' })).error);
  assert.ok((await login('unknown')).error);
  assert.equal(calls.length, 0);
  assert.deepEqual(await login('openai', { sourceId: 'first' }), { ok: true });
  assert.equal(calls[0].env.CODEX_HOME, home);
  assert.deepEqual(opened, []);
  assert.deepEqual(await login('openai', { account: 'one' }), { duplicateId: 'first' });
  assert.deepEqual(await accounts(), []);
});

test('cancel stops the app server and discards only the pending home', { timeout: 5000 }, async (t) => {
  const { login, accounts } = await fixture(t);
  const controller = new AbortController();
  const result = await login('openai', {
    signal: controller.signal, account: null, openBrowser: async () => controller.abort(),
  });
  assert.deepEqual(result, { cancelled: true });
  assert.deepEqual(await accounts(), []);
});

test('unexpected URLs and CLI failures neither open a browser nor expose raw output', async (t) => {
  const { login, opened, accounts, context } = await fixture(t);
  for (const options of [
    { code: 1 }, { url: 'https://auth.openai.com.example/' }, { url: 'http://auth.openai.com/' },
    { url: 'https://user:private@auth.openai.com/' }, { url: 'file:///private' }, { url: 'malformed private' },
  ]) {
    const result = await login('openai', { account: null, ...options });
    assert.ok(result.error && !result.home);
    assert.doesNotMatch(JSON.stringify(result), /private/);
  }
  context.runCommand = async () => ({ exitCode: 1 });
  assert.match((await login('openai')).error, /найти Codex CLI/);
  assert.deepEqual(opened, []);
  assert.deepEqual(await accounts(), []);
});

test('shared providers run the fixed browser login and require a successful exit', async (t) => {
  const { login, calls } = await fixture(t);
  for (const [vendor, cli, args] of [
    ['anthropic', 'claude', ['auth', 'login', '--claudeai']],
    ['google', 'agy', ['login']],
    ['github', 'copilot', ['login', '--web-flow']],
  ]) {
    assert.ok((await login(vendor, { code: 1 })).error);
    assert.deepEqual(await login(vendor), { ok: true });
    assert.equal(calls.at(-1).command, '/bin/' + cli);
    assert.deepEqual(calls.at(-1).args, args);
    assert.doesNotMatch(JSON.stringify(calls.at(-1).env), /private/);
  }
});
