import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { it } from 'node:test';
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
  const gate = Promise.withResolvers();
  let runs = 0;
  const create = () => new AgentManager({ ...opts, customRunner: async () => {
    runs++;
    await gate.promise;
    return { isComplete: true, answer: 'done' };
  } });
  const managers = Array.from({ length: 32 }, create);
  const all = await Promise.allSettled(managers.map((m, i) =>
    m.start({ task: 'test', read_only: i % 2 === 0, model: i % 2 === 0 ? 'qwen4' : 'local' })));
  gate.resolve();
  await Promise.all(managers.map(m => m.wait({ timeout_sec: 5 })));
  assert.equal(runs, 2);
  assert.equal(all.filter(r => r.status === 'fulfilled').length, 2);
  for (const r of all) if (r.status === 'rejected') assert.match(r.reason.message, /лимит.*\(2\)/);
  opts.scheme.subagents.localLimit = 1;
  const file = path.join(opts.home, '.orchestration/local-agents.json');
  assert.deepEqual(JSON.parse(await fs.readFile(file, 'utf8')), {});
  await fs.writeFile(file, JSON.stringify({ old: Date.now() - 10, active: Date.now() + 5000 }));
  await assert.rejects(create().start({ task: 'busy' }), /лимит.*\(1\)/);
  await fs.writeFile(file, JSON.stringify({ old: Date.now() - 10 }));
  const later = create();
  await later.start({ task: 'retry' });
  assert.equal((await later.wait()).agents[0].status, 'completed');
  for (const bad of [0, -1, 2.5, 33]) {
    opts.scheme.subagents.localLimit = bad;
    assert.ok(validateScheme(opts.scheme).length);
  }
});

it('only wakes the PC on demand and releases capacity on startup failure', async t => {
  const opts = await fixture(t);
  opts.fetch = async () => { throw new Error('offline'); };
  opts.missingAgents = [];
  assert.equal((await routeTask({}, opts)).ok, false);
  Object.assign(opts.scheme.subagents, { localLimit: 1, autoStartCyberfrost: true });
  assert.equal((await routeTask({}, opts)).executor, 'qwen');
  const events = [];
  const manager = new AgentManager({ ...opts,
    runCommand: async (cmd, args) => {
      assert.equal(cmd, path.join(opts.home, '.local/bin/local-model'));
      assert.deepEqual(args, ['start']);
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
