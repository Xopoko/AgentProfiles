import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { it } from 'node:test';
import { reserveAgent } from '../core/local-agents.mjs';
import { createContext } from '../core/paths.mjs';
import { AgentManager } from '../runners/index.mjs';
import { validateScheme } from '../core/scheme.mjs';
import { routeTask } from '../core/route.mjs';

async function fixture(t) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'orch-slots-'));
  const dir = path.join(home, '.orchestration');
  await fs.mkdir(dir);
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const scheme = {
    version: 2, sources: [{ id: 'strata', kind: 'local', vendor: 'strata' }],
    subagents: { enabled: true, levels: [{ id: 'l', executors: [
      { id: 'qwen', source: 'strata', agent: 'claude-code', model: 'local', models: ['local', 'qwen4'] },
    ] }] },
    rules: { selection: { mode: 'priority', models: [{ model: 'local' }] } },
  };
  return { scheme, home, env: { HOME: home }, defaultCwd: home, gatewayUp: true, userEnv: {} };
}

it('enforces one user limit across managers, aliases and read/write tasks; frees slots after completion', async t => {
  const opts = await fixture(t);
  const direct = 'qwen4-35b-a3b';
  opts.scheme.subagents.levels[0].executors.push({ id: 'fh', source: 'strata', agent: 'freehand', model: direct });
  opts.scheme.rules.selection.models.push({ model: direct });
  const gate = Promise.withResolvers();
  let runs = 0;
  const create = () => new AgentManager({ ...opts, customRunner: async () => {
    runs++;
    await gate.promise;
    return { isComplete: true, answer: 'done' };
  } });
  const managers = Array.from({ length: 32 }, create);
  const all = await Promise.allSettled(managers.map((m, i) =>
    m.start({ task: 'test', read_only: i % 2 === 0, model: [direct, 'qwen4', 'local'][i % 3] })));
  gate.resolve();
  await Promise.all(managers.map(m => m.wait({ timeout_sec: 5 })));
  assert.equal(runs, 2);
  assert.equal(all.filter(r => r.status === 'fulfilled').length, 2);
  for (const r of all) if (r.status === 'rejected') assert.match(r.reason.message, /лимит.*\(2\)/);
  opts.scheme.subagents.localLimit = 1;
  const file = path.join(opts.home, '.orchestration/local-agents.json');
  assert.deepEqual(JSON.parse(await fs.readFile(file, 'utf8')), {});
  await fs.writeFile(file, JSON.stringify({ old: Date.now() - 10, active: Date.now() + 5000 }));
  for (const model of ['local', direct]) {
    await assert.rejects(create().start({ task: 'busy', model, allow_model_fallback: false }), /лимит.*\(1\)/);
  }
  await fs.writeFile(file, JSON.stringify({ old: Date.now() - 10 }));
  const later = create();
  await later.start({ task: 'retry' });
  assert.equal((await later.wait()).agents[0].status, 'completed');
  for (const bad of [0, -1, 2.5, 33]) {
    opts.scheme.subagents.localLimit = bad;
    assert.ok(validateScheme(opts.scheme).length);
  }
});

it('batches lease writes, counts each model separately and isolates refused grants', async t => {
  const ctx = createContext(await fixture(t));
  const file = path.join(ctx.orchestrationHome, 'model-agents.json');
  const read = t.mock.method(fs, 'readFile');
  const acquire = key => reserveAgent(ctx, key, () => ({ modelLimits: { alpha: 1, beta: 1 } }));
  const jobs = await Promise.allSettled([
    reserveAgent(ctx, 'alpha', () => { throw new Error('revoked'); }),
    acquire('alpha'), acquire('alpha'), acquire('beta'),
  ]);
  assert.match(jobs[0].reason.message, /revoked/);
  assert.match(jobs[2].reason.message, /alpha.*\(1\)/);
  assert.equal(read.mock.calls.filter(({ arguments: [p] }) => p === file).length, 1);
  assert.equal(Object.keys(JSON.parse(await fs.readFile(file, 'utf8'))).length, 2);
  await Promise.all([jobs[1].value(), jobs[3].value()]);
  assert.deepEqual(JSON.parse(await fs.readFile(file, 'utf8')), {});
});

it('renews an active slot after sleep and cannot resurrect it after release', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  let now = Date.now();
  const ctx = createContext({ ...await fixture(t), now: () => now });
  const acquire = () => reserveAgent(ctx, null, () => ({ localLimit: 1 }));
  const release = await acquire();
  now += 180_000;
  t.mock.timers.tick(25_000);
  await assert.rejects(acquire(), /лимит.*\(1\)/);
  t.mock.timers.tick(25_000);
  await release();
  t.mock.timers.tick(25_000);
  await (await acquire())();
});

it('only runs a trusted local start hook on demand and releases capacity on startup failure', async t => {
  const opts = await fixture(t);
  opts.fetch = async () => { throw new Error('offline'); };
  opts.missingAgents = [];
  assert.equal((await routeTask({}, opts)).ok, false);
  Object.assign(opts.scheme.subagents, { localLimit: 1, autoStartQwen4: true });
  assert.equal((await routeTask({}, opts)).ok, false);
  const command = path.join(opts.home, '.orchestration', process.platform === 'win32' ? 'start-local.exe' : 'start-local');
  await fs.writeFile(command, '', { mode: 0o700 });
  if (process.platform !== 'win32') {
    await fs.chmod(command, 0o777);
    assert.equal((await routeTask({}, opts)).ok, false);
    await fs.chmod(command, 0o700);
  }
  opts.env.OPENAI_API_KEY = 'test';
  assert.equal((await routeTask({}, opts)).executor, 'qwen');
  const events = [];
  const manager = new AgentManager({ ...opts,
    runCommand: async (cmd, args, { env }) => {
      assert.equal(cmd, command);
      assert.deepEqual(args, []);
      assert.equal(env.OPENAI_API_KEY, undefined);
      events.push('start');
      return { exitCode: events.length === 1 ? 1 : 0, stderr: 'PC offline' };
    },
    customRunner: async () => { events.push('run'); return { isComplete: true, answer: 'ready' }; },
  });
  await manager.selectionCatalog({ read_only: true });
  assert.deepEqual(events, []);
  await manager.start({ task: 'read' });
  assert.match((await manager.wait()).agents[0].error, /PC offline/);
  await manager.start({ task: 'retry' });
  assert.equal((await manager.wait()).agents[0].answer, 'ready');
  assert.deepEqual(events, ['start', 'start', 'run']);
});

it('uses one Gemini pool for different efforts and accounts, including migration from Claude', async t => {
  const opts = await fixture(t);
  const opus = 'claude-opus-5-6';
  const neon = 'gemini-4-neon-high';
  const sub = opts.scheme.subagents;
  delete opts.scheme.rules.selection;
  opts.scheme.sources = [
    { id: 'claude', kind: 'subscription', vendor: 'anthropic' },
    ...['one', 'two'].map(id => ({ id, kind: 'subscription', vendor: 'google' })),
  ];
  const card = source => ({ id: source, agent: 'antigravity', source, model: neon });
  sub.levels[0].executors = [{ id: 'opus', agent: 'claude-code', source: 'claude', model: opus }, card('one')];
  sub.modelLimits = { [opus]: 64, 'gemini-4-neon': 1 };
  const gate = Promise.withResolvers();
  const runs = [];
  opts.customRunner = async route => {
    runs.push(route.model);
    if (route.model === opus) return { exhausted: true, resetAt: Date.now() + 60_000 };
    await gate.promise;
    return { answer: 'ok', isComplete: true };
  };
  const a = new AgentManager(opts);
  const b = new AgentManager({ ...opts, scheme: { ...opts.scheme, subagents: {
    ...sub, levels: [{ id: 'alt', executors: [card('two')] }],
  } } });
  try {
    await b.start({ task: 'busy', effort: 'medium' });
    await assert.rejects(a.start({ model: neon, task: 'new', effort: 'low' }), /gemini-4-neon.*AgentProfiles \(1\)/);
    await a.start({ task: 'migrate' });
    const [result] = (await a.wait({ timeout_sec: 5 })).agents;
    assert.match(result.error, /gemini-4-neon.*AgentProfiles \(1\)/);
    assert.deepEqual(runs, ['gemini-4-neon-medium', opus]);
  } finally {
    gate.resolve();
    await b.wait({ timeout_sec: 5 });
  }
  await a.start({ model: neon, task: 'retry', effort: 'xhigh' });
  assert.equal((await a.wait()).agents[0].status, 'completed');
  assert.equal(runs.at(-1), 'gemini-4-neon-xhigh');
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(opts.home, '.orchestration/model-agents.json'), 'utf8')), {});
  for (const bad of [[], { '': 1 }, { opus: 0 }, { opus: 65 }, { opus: 1.5 }, { opus: '2' }]) {
    sub.modelLimits = bad;
    assert.match(validateScheme(opts.scheme).join(' '), /1 .*64/);
  }
});
