import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { accountModels } from '../core/account-models.mjs';
import { createContext } from '../core/paths.mjs';
import { sourceReserve } from '../core/reserve.mjs';
import { clearStatusCache, refreshReserveSnapshot, status } from '../core/status.mjs';

const SECRETS = ['OPENAI_API_KEY', 'CODEX_API_KEY', 'CODEX_ACCESS_TOKEN', 'GH_TOKEN', 'GITHUB_TOKEN',
  'COPILOT_GITHUB_TOKEN', 'ANTHROPIC_API_KEY', 'ANTHROPIC_BASE_URL'];
const ids = (result) => result.programs.map(({ agent, models }) => [agent, models.map((m) => m.id)]);

function assertFailed(result) {
  assert.deepEqual(result.programs, []);
  assert.ok(result.error);
  assert.doesNotMatch(JSON.stringify(result), /private/);
}

// `answer(message, call)` plays the CLI: it returns the raw chunks to write, or null to exit.
async function fixture(t, answer) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'orch-models-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const calls = [];
  const opts = {
    home: dir, platform: 'linux', userEnv: {},
    env: { CODEX_HOME: path.join(dir, 'inherited'), ...Object.fromEntries(SECRETS.map((key) => [key, 'private'])) },
    runCommand: async (_, [bin]) => ({ stdout: '/bin/' + bin, exitCode: 0 }),
    fetch: async () => assert.fail('a subscription must not use the network'),
    spawn(command, args, { env }) {
      const call = { command, args, env, received: [], killed: false };
      calls.push(call);
      const child = new EventEmitter();
      child.stdin = new PassThrough();
      child.stdout = new PassThrough();
      child.kill = () => { call.killed = true; setImmediate(() => child.emit('close', null)); };
      child.stdin.on('data', async (data) => {
        // Copilot puts a Content-Length header before the body; other CLIs read one JSON per line.
        const text = data.toString();
        const framed = /^Content-Length: (\d+)\r\n\r\n/.exec(text);
        if (framed) assert.equal(Buffer.byteLength(text.slice(framed[0].length)), Number(framed[1]));
        for (const line of text.slice(framed?.[0].length ?? 0).split('\n').filter(Boolean)) {
          const message = JSON.parse(line);
          call.received.push(message);
          const chunks = await answer(message, call);
          if (chunks === null) child.emit('close', 1);
          for (const chunk of chunks || []) {
            if (child.stdout.destroyed) return;
            child.stdout.write(chunk);
            await new Promise(setImmediate);
          }
        }
      });
      return child;
    },
  };
  const addHome = async (name, models) => {
    const home = path.join(dir, name);
    await fs.mkdir(home);
    await fs.writeFile(path.join(home, 'models.json'), JSON.stringify(models));
    return { id: name, kind: 'subscription', vendor: 'openai', home };
  };
  return { dir, calls, opts, addHome };
}

const line = (message) => [JSON.stringify(message) + '\n'];

// Answers from the CODEX_HOME it was started with, one model per page.
async function codex({ id, method, params }, { env }) {
  if (method === 'initialize') return line({ id, result: {} });
  if (method === 'account/read') return line({ id, result: { account: { type: 'chatgpt' } } });
  if (method !== 'model/list') return [];
  const models = JSON.parse(await fs.readFile(path.join(env.CODEX_HOME, 'models.json'), 'utf8'));
  const at = Number(params.cursor || 0);
  return line({ id, result: { data: models.slice(at, at + 1), nextCursor: at + 1 < models.length ? String(at + 1) : null } });
}

test('each Codex account lists only the models of its own home, without inherited keys', async (t) => {
  const { calls, opts, addHome } = await fixture(t, codex);
  const sources = [
    await addHome('first', [{ id: 'a', model: 'gpt-6.2-sol' }, { id: 'gpt-hidden', hidden: true }, { id: 'gpt-6.2-astra' }]),
    await addHome('second', [{ id: 'gpt-6-luna' }]),
    await addHome('empty', []),
  ];
  const [first, second, empty] = await Promise.all(sources.map((source) => accountModels(source, opts)));
  assert.deepEqual(ids(first), [['codex', ['gpt-6.2-sol', 'gpt-6.2-astra']]]);
  assert.equal(first.programs[0].models[0].name, 'Sol 6.2');
  assert.deepEqual(ids(second), [['codex', ['gpt-6-luna']]]);
  assertFailed(empty);

  assert.deepEqual(calls.map((call) => call.env.CODEX_HOME).sort(), sources.map((source) => source.home).sort());
  for (const { command, args, env, received, killed } of calls) {
    assert.deepEqual([command, args], ['/bin/codex', ['app-server']]);
    assert.doesNotMatch(JSON.stringify(env), /private/);
    assert.ok(killed);
    // Only metadata is requested: no thread or turn is ever started.
    assert.deepEqual([...new Set(received.map((m) => m.method))], ['initialize', 'initialized', 'account/read', 'model/list']);
  }
});

test('a Codex account that is missing, signed out or broken lists nothing', async (t) => {
  let reply;
  const { dir, calls, opts, addHome } = await fixture(t, (message, call) => (
    message.method === 'account/read' ? reply(message.id) : codex(message, call)));
  const source = await addHome('first', [{ id: 'gpt-6.2-sol' }]);
  assertFailed(await accountModels({ ...source, home: path.join(dir, 'gone') }, opts));
  assertFailed(await accountModels({ ...source, off: true }, opts));
  assertFailed(await accountModels({ ...source, kind: 'api' }, opts));
  assert.equal(calls.length, 0);
  for (reply of [
    (id) => line({ id, result: { account: null } }),
    (id) => line({ id, result: { account: { type: 'apiKey' } } }),
    (id) => line({ id, error: { message: 'private' } }),
    () => ['private, not JSON\n'],
    () => null,
  ]) {
    assertFailed(await accountModels(source, opts));
    assert.ok(calls.at(-1).killed);
    assert.ok(!calls.at(-1).received.some((m) => m.method === 'model/list'));
  }
});

test('Claude Code and Copilot replies survive being split inside a character', async (t) => {
  const split = (text) => {
    const bytes = Buffer.from(text);
    const at = bytes.indexOf(Buffer.from('é')) + 1;
    return [bytes.subarray(0, 5), bytes.subarray(5, at), bytes.subarray(at)];
  };
  let subscriptionType = 'max';
  const { calls, opts } = await fixture(t, (message) => {
    if (message.type === 'control_request') {
      const response = {
        account: { subscriptionType },
        models: [{ value: 'default', displayName: 'Default' }, { value: 'opus', resolvedModel: 'claude-opus-5-6', displayName: 'Opusé' }],
      };
      return split('{"type":"system"}\n' + JSON.stringify({ type: 'control_response', response: { request_id: '1', response } }) + '\n');
    }
    assert.equal(message.method, 'models.list');
    const frame = (body) => `Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`;
    return split(frame('{"method":"log"}') + frame(JSON.stringify({
      id: 1, result: { auto: true, models: [{ id: 'gpt-6.2-sol', name: 'Solé' }, { id: 'strata/qwen4', name: 'Local' }] },
    })));
  });
  const anthropic = { id: 'anthropic', kind: 'subscription', vendor: 'anthropic' };
  assert.deepEqual(await accountModels(anthropic, opts), {
    programs: [{ agent: 'claude-code', models: [{ id: 'claude-opus-5-6', name: 'Opusé' }] }],
  });
  assert.deepEqual(await accountModels({ id: 'github', kind: 'subscription', vendor: 'github' }, opts), {
    programs: [{ agent: 'copilot', models: [{ id: 'auto', name: 'Auto' }, { id: 'gpt-6.2-sol', name: 'Solé' }] }],
  });
  assert.deepEqual(calls.map((call) => call.command), ['/bin/claude', '/bin/copilot']);
  for (const { env } of calls) {
    for (const key of SECRETS) assert.equal(env[key], undefined, key);
  }
  // Without a subscription Claude Code would be billed by key.
  subscriptionType = null;
  assertFailed(await accountModels(anthropic, opts));
});

test('Claude usage reads the shared week without a plugin or a model turn, including before a protected run', async (t) => {
  const now = Date.parse('2026-03-01T10:00:00Z');
  const reset = '2026-03-04T06:00:00Z';
  const limits = {
    five_hour: null, seven_day: { utilization: 48, resets_at: reset },
    model_scoped: [{ display_name: 'Fable', utilization: 3, resets_at: reset }],
  };
  const { calls, opts } = await fixture(t, ({ request_id }) => line({
    type: 'control_response', response: {
      request_id, subtype: 'success', response: { rate_limits_available: true, rate_limits: limits, session: 'private' },
    },
  }));
  const ctx = createContext({ ...opts, now: () => now, fetch: async () => ({ ok: false }) });
  const source = { id: 'claude', kind: 'subscription', vendor: 'anthropic', reservePercent: 15 };
  const scheme = { sources: [source, { ...source, id: 'alias' }] };
  const snapshot = await refreshReserveSnapshot(ctx, scheme);
  assert.equal(sourceReserve(source, snapshot, now).remaining, 52);
  limits.five_hour = { utilization: 90, resets_at: '2026-03-01T12:00:00Z' };
  const { sources } = await status({ ...ctx, scheme });
  assert.deepEqual(sources.claude.windows, [
    { name: '5h', usedPercent: 90, resetsAt: limits.five_hour.resets_at },
    { name: 'week', usedPercent: 48, resetsAt: reset },
  ]);
  assert.equal(sources.claude.problem, undefined);
  assert.equal(sources.claude.reserve.reason, 'threshold');
  assert.doesNotMatch(JSON.stringify(sources), /private|Fable/);
  assert.equal(calls.length, 2);
  for (const { command, args, env, received, killed } of calls) {
    assert.equal(command, '/bin/claude');
    assert.ok(killed && args.includes('--safe-mode') && args.includes('--no-session-persistence'));
    assert.doesNotMatch(JSON.stringify(env), /private/);
    assert.deepEqual(received, [{ type: 'control_request', request_id: '1', request: { subtype: 'get_usage', skip_behaviors: true } }]);
  }
});

test('Claude polls honor newer measurements, ignore heartbeats and keep stale data marked on refresh failure', async (t) => {
  let now = Date.now();
  const { opts, calls } = await fixture(t, ({ request_id }) => line({
    type: 'control_response', response: calls.length > 1 ? { request_id, subtype: 'error', error: 'private' } : {
      request_id, subtype: 'success', response: { rate_limits_available: true, rate_limits: {
        five_hour: { utilization: 100, resets_at: new Date(now - 1000).toISOString() },
        seven_day: { utilization: 48, resets_at: new Date(now + 86_400_000).toISOString() },
      } },
    },
  }));
  const ctx = createContext({ ...opts, now: () => now, fetch: async () => ({ ok: false }) });
  ctx.isCustom = false;
  t.after(clearStatusCache);
  const scheme = { sources: [{ id: 'claude', kind: 'subscription', vendor: 'anthropic', reservePercent: 10 }] };
  const read = async () => (await status({ ...ctx, scheme })).sources.claude;
  const observedAt = new Date(now - 3_600_000).toISOString();
  await fs.mkdir(ctx.orchestrationHome);
  const save = (time, usedPercent) => fs.writeFile(ctx.claudeUsagePath, JSON.stringify({
    at: new Date(now).toISOString(), observedAt: time, windows: [{ name: 'week', usedPercent }],
  }));
  await save(observedAt, 3);
  assert.equal((await read()).reserve.remaining, 52);
  now += 15_000;
  await save(new Date(now).toISOString(), 95);
  assert.equal((await read()).reserve.reason, 'threshold');
  assert.equal(calls.length, 1);
  clearStatusCache();
  await save(observedAt, 3);
  now += 180_000;
  const claude = await read();
  assert.equal(calls.length, 2);
  assert.equal(claude.observedAt, observedAt);
  assert.equal(claude.problem, 'stale');
  assert.equal(claude.reserve.reason, 'unknown');
  assert.doesNotMatch(JSON.stringify(claude), /private/);
});

test('a local server lists its own models, and only for programs that point at it', async (t) => {
  const { dir, calls, opts } = await fixture(t);
  const served = {
    'http://127.0.0.1:9100': ['chosen-wire'],
    'http://127.0.0.1:9200': ['other-wire'],
  };
  const requested = [];
  opts.fetch = async (url) => {
    requested.push(url);
    const { origin, pathname } = new URL(url);
    if (!served[origin] || pathname !== '/v1/models') return { ok: false };
    return { ok: true, json: async () => ({ data: served[origin].map((id) => ({ id })) }) };
  };
  await fs.mkdir(path.join(dir, '.copilot'));
  const pointCopilotAt = (baseUrl) => fs.writeFile(path.join(dir, '.copilot', 'providers.json'), JSON.stringify({
    providers: [{ name: 'strata', baseUrl }],
    models: [
      { id: 'chosen', provider: 'strata', wireModel: 'chosen-wire' },
      { id: 'other', provider: 'strata', wireModel: 'other-wire' },
    ],
  }));
  const source = { id: 'lab', kind: 'local', vendor: 'strata', url: 'http://localhost:9100/v1/' };

  await pointCopilotAt('http://127.0.0.1:9100/v1');
  assert.deepEqual(ids(await accountModels(source, opts)), [['copilot', ['chosen']]]);
  // The same provider name on another server says nothing about this one.
  await pointCopilotAt('http://127.0.0.1:9200/v1');
  assertFailed(await accountModels(source, opts));
  assert.deepEqual([...new Set(requested)], ['http://127.0.0.1:9100/v1/models']);

  served['http://127.0.0.1:9100'] = [];
  assertFailed(await accountModels(source, opts));
  assertFailed(await accountModels({ ...source, url: 'http://127.0.0.1:9300' }, opts));
  const before = requested.length;
  assertFailed(await accountModels({ ...source, url: 'http://user:private@127.0.0.1:9100' }, opts));
  assert.equal(requested.length, before);
  assert.equal(calls.length, 0);
});
