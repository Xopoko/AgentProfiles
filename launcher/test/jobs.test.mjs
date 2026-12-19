import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { describe, it } from 'node:test';
import { compactResult } from '../core/economy.mjs';
import { parseJobs, PHASES } from '../core/jobs.mjs';
import { history } from '../core/history.mjs';
import { createAnalyticsReader } from '../core/analytics.mjs';
import { createMcpServer } from '../mcp.mjs';

const SOL = 'gpt-6.2-sol';
const TERRA = 'gpt-6.1-terra';
const TOOLS = ['agent_read', 'agent_start'];

async function harness(t, { runner = async () => {}, workspaceWriters } = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'orch-jobs-'));
  const executor = (id, model) => ({ id, agent: 'codex', source: 'openai', model });
  const scheme = {
    version: 2,
    sources: [{ id: 'openai', kind: 'subscription', vendor: 'openai', name: 'Codex' }],
    subagents: {
      economy: true, sandbox: 'workspace-write', workspaceWriters,
      levels: [{ id: 'l1', executors: [executor('sol', SOL), executor('terra', TERRA)] }],
    },
    rules: { selection: { mode: 'lead', models: [{ model: SOL, tags: ['code'] }, { model: TERRA, tags: ['search'] }] } },
  };
  const input = new PassThrough();
  const output = new PassThrough();
  const turns = [];
  const server = createMcpServer({ input, output, env: {}, workspaceWriters, managerOpts: {
    home: dir, defaultCwd: dir, env: { USERPROFILE: dir }, scheme,
    customRunner: async (_, opts) => {
      turns.push(opts);
      await runner(opts, turns);
      return { answer: `done ${opts.prompt}`, threadId: opts.prompt, isComplete: true };
    },
  } });
  t.after(async () => {
    await server.shutdown();
    await fs.rm(dir, { recursive: true, force: true });
  });

  const pending = new Map();
  let buffer = '';
  output.on('data', (chunk) => {
    const lines = (buffer + chunk).split('\n');
    buffer = lines.pop();
    for (const line of lines.filter(Boolean)) {
      const message = JSON.parse(line);
      pending.get(message.id)?.(message.result);
      pending.delete(message.id);
    }
  });
  server.start();
  let nextId = 0;
  const request = (method, params) => new Promise((resolve) => {
    pending.set(++nextId, resolve);
    input.write(JSON.stringify({ jsonrpc: '2.0', id: nextId, method, params }) + '\n');
  });
  const raw = (name, args, _meta) => request('tools/call', { name, arguments: args, _meta });
  const call = async (name, args, _meta) => {
    const result = await raw(name, args, _meta);
    assert.ok(!result.isError, result.content[0].text);
    return JSON.parse(result.content[0].text);
  };
  return { dir, scheme, turns, manager: server.manager, request, raw, call };
}

describe('economy jobs batches', { timeout: 30_000 }, () => {
  it('sends live changes, keeps a checkpoint small and retains the full finished answer', async t => {
    const gate = Promise.withResolvers();
    const { call, request } = await harness(t, { runner: () => gate.promise });
    t.after(() => gate.resolve());
    await request('initialize', {});
    const task = { task: 'inspect', effort: 'medium', checkpoint: 'check the results' };
    const { id } = await call('agent_read', task);
    const checkpoint = await call('agent_list', { checkpoint_only: true });
    assert.equal(checkpoint.checkpoint, task.checkpoint);
    assert.ok(checkpoint.settings_changed.instructions);
    assert.ok(!('agents' in checkpoint));
    const running = await call('agent_wait', { ids: [id], timeout_sec: 0, full: true });
    assert.equal(running.agents[0].status, 'running');
    assert.ok(running.agents[0].progress && !running.agents[0].report);
    const page = await call('agent_list', { context: true, revision: true });
    const delta = { context: true, since_revision: page.revision };
    assert.deepEqual((await call('agent_list', delta)).agents, []);
    gate.resolve();
    const done = await call('agent_wait', { ids: [id], full: true });
    assert.ok(done.agents[0].report && done.agents[0].answer === 'done inspect');
    const change = await call('agent_list', delta);
    assert.equal(change.agents[0].status, 'completed');
    assert.equal(change.checkpoint, undefined);
  });

  it('warns about matching work, skips only on request, and counts commands independently of Git', async t => {
    const gate = Promise.withResolvers();
    const { call, dir } = await harness(t, { runner: async ({ onProgress }) => {
      await gate.promise;
      onProgress({ check: { command: 'git diff HEAD', exitCode: 0 } });
      onProgress({ check: { command: './dev test changed --plan', exitCode: 0 } });
      onProgress({ check: { command: './dev test -d phone Tests', exitCode: 1 } });
      onProgress({ commandCheck: { kind: 'build', result: 'passed' } });
    } });
    t.after(() => gate.resolve());
    const task = { task: 'repeatable', effort: 'medium', phase: 'review', model: SOL };
    const guarded = { ...task, skip_if_running: true };
    const batch = await call('agent_read', { jobs: [guarded, guarded], wait_sec: 0 });
    const first = batch.agents.find(a => a.id);
    assert.deepEqual(batch.agents.find(a => !a.id), { status: 'skipped', duplicate_of: first.id });
    const independent = await call('agent_read', task);
    assert.equal(independent.duplicate_of, first.id);
    assert.notEqual(independent.id, first.id);
    const different = await call('agent_read', { ...guarded, phase: 'verify' });
    assert.ok(different.id && !different.duplicate_of);
    gate.resolve();
    await call('agent_wait', { ids: [first.id, independent.id, different.id] });
    const summary = await createAnalyticsReader({ home: dir, env: { USERPROFILE: dir } })();
    assert.deepEqual(summary.validation, [{ model: SOL, observed: 3, recovered: 0,
      duplicates: 1, build: { passed: 3 }, test: { failed: 3 } }]);
    assert.ok((await call('agent_read', { ...guarded, wait_sec: 5 })).id);
  });

  it('distinguishes a duplicate racing for the last slot from an unrelated limit failure', async t => {
    const gate = Promise.withResolvers();
    const { call, scheme, turns } = await harness(t, { runner: () => gate.promise });
    t.after(() => gate.resolve());
    scheme.subagents.modelLimits = { [SOL]: 1 };
    const job = { task: 'inspect', model: SOL, effort: 'low', skip_if_running: true };
    const { agents } = await call('agent_read', { jobs: [job, job], wait_sec: 0 });
    const first = agents.find(a => a.id);
    assert.ok(first);
    assert.deepEqual(agents.find(a => !a.id), { status: 'skipped', duplicate_of: first.id });
    const other = await call('agent_read', { jobs: [{ ...job, task: 'unrelated' }], wait_sec: 0 });
    assert.equal(other.agents[0].status, 'failed');
    gate.resolve();
    await call('agent_wait', { ids: [first.id] });
    assert.equal(turns.length, 1);
  });

  it('advertises jobs without requiring the single-task fields', async t => {
    const { request } = await harness(t);
    const { tools } = await request('tools/list', {});
    for (const name of TOOLS) {
      const { properties, required = [] } = tools.find(tool => tool.name === name).inputSchema;
      assert.deepEqual([properties.jobs.minItems, properties.jobs.maxItems], [1, 64], name);
      assert.deepEqual([...properties.jobs.items.required].sort(), ['effort', 'task'], name);
      assert.ok(!required.includes('task') && !required.includes('effort'), name);
      const job = properties.jobs.items.properties;
      assert.deepEqual(job.phase.enum, PHASES, name);
      assert.equal(job.id.type, 'string', name);
      assert.equal(job.id.description.includes('apple_build'), name === 'agent_start');
      assert.equal(Object.hasOwn(job, 'apple_build'), name === 'agent_start');
    }
  });

  for (const name of TOOLS) {
    it(`${name} parses follow-ups mixed with new jobs`, () => {
      const base = { task: 'next', effort: 'low' };
      const resume = { ...base, id: 'a1', phase: 'fix' };
      const parse = (...jobs) => parseJobs(name, { jobs, cwd: '/repo' });
      const [old, fresh, other] = parse(resume, { ...base, model: SOL, phase: 'review' }, { ...base, id: 'a2' });
      assert.deepEqual(old, resume);
      assert.deepEqual(other, { ...base, id: 'a2' });
      assert.deepEqual(fresh, {
        ...base, model: SOL, phase: 'review', cwd: '/repo',
        read_only: name === 'agent_read', allow_model_fallback: true,
      });
      for (const phase of PHASES) assert.equal(parse({ ...base, phase })[0].phase, phase);

      const extras = {
        model: SOL, allow_model_fallback: true, matched_tags: ['code'], selection_reason: 'x',
        name: 'x', read_only: true, cwd: '/repo', read_dirs: ['/x'],
      };
      for (const [key, value] of Object.entries(extras)) {
        assert.throws(() => parse({ ...resume, [key]: value }), new RegExp(`jobs\\[0\\]\\.${key}`));
      }
      assert.throws(() => parse(resume, base, resume), /jobs\[2\]\.id: duplicate/);
      for (const id of ['', ' ', null, undefined, 1]) assert.throws(() => parse({ ...base, id }), /jobs\[0\]\.id/);
      for (const job of [base, resume]) {
        assert.throws(() => parse({ ...job, phase: 'deploy' }), /jobs\[0\]\.phase/);
      }
      assert.throws(() => parse({ id: 'a1', task: 'next' }), /jobs\[0\]\.effort/);
      assert.throws(() => parse({ id: 'a1', effort: 'low' }), /jobs\[0\]\.task/);

      const apple = { ...resume, apple_build: true };
      if (name === 'agent_read') assert.throws(() => parse(apple), /jobs\[0\]\.apple_build/);
      else assert.deepEqual(parse(apple), [apple]);
    });
  }

  it('runs different jobs in parallel and returns them in input order', async t => {
    const allRunning = Promise.withResolvers();
    const lastDone = Promise.withResolvers();
    const finished = [];
    const { dir, turns, manager, call } = await harness(t, {
      runner: async ({ prompt, onProgress }, started) => {
        if (prompt === 'one') onProgress({ files: ['src/parser.js'] });
        if (started.length === 3) allRunning.resolve();
        await allRunning.promise;
        // The first job finishes last, so completion order differs from input order.
        if (prompt === 'one') await lastDone.promise;
        finished.push(prompt);
        if (finished.length === 2) lastDone.resolve();
      },
    });
    t.after(() => { allRunning.resolve(); lastDone.resolve(); });
    await fs.mkdir(path.join(dir, 'sub'));

    const jobs = [
      { task: 'one', effort: 'low', model: TERRA, matched_tags: ['search'], selection_reason: 'Lookup', name: 'First' },
      { task: 'two', effort: 'high', model: SOL, apple_build: true },
      { task: 'three', effort: 'medium', model: TERRA, read_only: true },
    ];
    const { agents } = await call('agent_start', { jobs, cwd: 'sub', wait_sec: 10 });

    assert.equal(finished.at(-1), 'one');
    assert.deepEqual(agents.map(a => [a.status, a.answer, a.model, a.effort]),
      jobs.map(j => ['completed', `done ${j.task}`, j.model, j.effort]));
    const byTask = jobs.map(j => turns.find(turn => turn.prompt === j.task));
    assert.deepEqual(byTask.map(o => [o.model, o.effort]), jobs.map(j => [j.model, j.effort]));
    assert.deepEqual(byTask.map(o => o.readOnly), [false, false, true]);
    assert.deepEqual(byTask.map(o => o.appleBuild), [false, true, false]);
    assert.ok(byTask.every(o => o.economy && o.cwd === path.join(dir, 'sub')));
    const first = manager.agents.get(agents[0].id);
    assert.equal(first.name, 'First');
    const matches = await call('agent_list', { query: 'Parser.js', status: 'completed' });
    assert.deepEqual(matches.agents.map(a => a.id), [first.id]);
    assert.deepEqual(first.routingSelection, {
      mode: 'lead', requestedModel: TERRA, tags: ['search'], reason: 'Lookup',
    });
  });

  it('shares model data within a batch and checks it again on the next launch', async t => {
    const { call, dir, scheme } = await harness(t);
    scheme.sources[0].home = path.join(dir, 'codex');
    scheme.rules.selection.mode = 'smart';
    const jobs = [SOL, TERRA, SOL].map(model => ({ model, task: 'inspect', effort: 'low' }));
    const read = t.mock.method(fs, 'readFile');
    for (let n = 1; n <= 2; n++) {
      const result = await call('agent_read', { jobs });
      assert.deepEqual(result.agents.map(a => a.model), [SOL, TERRA, SOL]);
      assert.equal(read.mock.calls.filter(({ arguments: [p] }) => path.basename(p) === 'models_cache.json').length, n);
    }
  });

  it('compact answers keep complete Unicode code points at both ends of a long report', () => {
    const edge = '🟢'.repeat(1000);
    assert.equal(compactResult({ answer: edge }).answer, edge);
    const long = { answer: edge + 'middle'.repeat(50000) + '🟣'.repeat(1000) };
    const result = compactResult(long);
    assert.equal(result.truncated, true);
    assert.equal(result.answer, '🟢'.repeat(667) + ' … ' + '🟣'.repeat(333));
  });

  it('keeps completed results unread when an all-agents wait is cancelled', async t => {
    const gate = Promise.withResolvers();
    const { call, manager } = await harness(t, { runner: opts => opts.prompt === 'hold' ? gate.promise : undefined });
    const controller = new AbortController();
    try {
      const [done, pending] = (await call('agent_read', {
        jobs: ['done', 'hold'].map(task => ({ task, effort: 'low' })), wait_sec: 0,
      })).agents;
      await manager.agents.get(done.id).turnPromise;
      const wait = manager.wait({ signal: controller.signal });
      controller.abort();
      await assert.rejects(wait, { name: 'AbortError' });
      assert.deepEqual((await call('agent_list')).agents.map(a => a.id), [pending.id, done.id]);
      gate.resolve();
      assert.equal((await call('agent_wait')).agents.length, 2);
    } finally {
      gate.resolve();
    }
  });

  it('authorizes 64 concurrent jobs, refuses overflow across calls and keeps a refused session reusable', async t => {
    const gate = Promise.withResolvers();
    const { scheme, manager, request, call, raw, turns } = await harness(t, {
      runner: opts => opts.prompt.startsWith('hold') ? gate.promise : undefined,
    });
    scheme.rules.selection.mode = 'smart';
    scheme.subagents.modelLimits = { [SOL]: 64, [TERRA]: 1 };
    const init = await request('initialize', {});
    assert.match(init.instructions, /User-authorized.*gpt-6.2-sol=64.*gpt-6.1-terra=1/);
    const tools = (await request('tools/list', {})).tools;
    for (const name of TOOLS) {
      assert.match(tools.find(t => t.name === name).inputSchema.properties.jobs.description, /gpt-6.2-sol=64/);
    }
    const job = { task: 'first', effort: 'low', model: SOL };
    const { id } = await call('agent_read', { ...job, name: 'reader', wait_sec: 5 });
    let launched;
    try {
      launched = await call('agent_read', { jobs: Array(64).fill({ ...job, task: 'hold' }), wait_sec: 0 });
      assert.equal(new Set(launched.agents.filter(a => a.id).map(a => a.id)).size, 64);
      const page = await call('agent_list');
      assert.deepEqual([page.agents.length, page.next_offset, page.total, page.history_count], [5, 5, 64, 1]);
      const rest = await call('agent_list', { offset: page.next_offset, limit: 64 });
      assert.deepEqual(new Set([...page.agents, ...rest.agents].map(a => a.id)), new Set(launched.agents.map(a => a.id)));
      const refused = await raw('agent_message', { id, message: 'again', effort: 'low' });
      assert.equal(refused.isError, true);
      assert.match(refused.content[0].text, /gpt-6.2-sol.*AgentProfiles \(64\).*занято 64/);
      const mixed = await call('agent_start', { jobs: [job, { ...job, model: TERRA }] });
      assert.match(mixed.agents[0].error, /AgentProfiles \(64\)/);
      assert.equal(mixed.agents[1].status, 'completed');
      assert.equal(turns.length, 66);
      manager.opts.scheme = structuredClone(scheme);
      manager.opts.scheme.subagents.modelLimits[SOL] = 2;
      assert.equal((await call('agent_models', {})).parallel_limits.models[SOL], 2);
      assert.match((await raw('agent_read', job)).content[0].text, /AgentProfiles \(2\).*занято 64/);
    } finally {
      gate.resolve();
    }
    const finished = await call('agent_wait', { ids: launched.agents.map(a => a.id), timeout_sec: 10 });
    assert.ok(finished.agents.every(a => a.status === 'completed'));
    assert.deepEqual(await call('agent_list'), { history_count: 66, agents: [] });
    const resumed = await call('agent_read', { ...job, name: 'reader', phase: 'verify', effort: 'medium', wait_sec: 5 });
    assert.equal(resumed.id, id);
    assert.equal(resumed.status, 'completed');
    assert.equal(turns.at(-1).threadId, 'first');
  });

  it('updates Smart choices once per chat before launching any part of a stale batch', async t => {
    const { call, request, scheme, turns } = await harness(t);
    const selection = scheme.rules.selection;
    selection.mode = 'smart';
    const meta = n => ({ 'x-codex-turn-metadata': {
      thread_id: 'aaaaaaaa-bbbb-cccc-dddd-' + String(n).padStart(12, '0'), sandbox_mode: 'danger-full-access',
    } });
    const first = meta(1);
    const other = meta(2);
    const job = { task: 'Inspect the queue', effort: 'low' };
    const { instructions } = await request('initialize');
    assert.match(instructions, /settings_changed/);
    const owner = await call('agent_read', { ...job, wait_sec: 5 }, first);
    scheme.sources[0].name = 'Private display name';
    assert.ok(!(await call('agent_list', {}, first)).settings_changed);

    const change = { tags: ['review'], strong: 'Check edge cases.' };
    Object.assign(selection.models[0], change);
    scheme.subagents.levels[0].executors[0].bypassPermissions = true;
    const mixed = { jobs: [{ ...job, id: owner.id }, { ...job, model: TERRA }] };
    const update = await call('agent_read', mixed, first);
    assert.equal(update.started, false);
    assert.equal(turns.length, 1);
    assert.match(update.settings_changed.instructions, /Full access cards/);
    const choices = update.settings_changed.choices;
    assert.deepEqual(choices.agent_read, [TERRA]);
    assert.deepEqual(choices.agent_start, [SOL, TERRA]);
    assert.deepEqual(choices.profiles[0], { model: SOL, ...change });
    assert.doesNotMatch(JSON.stringify(update), /Private display name|"benchmarks"|"recent"/);
    const retry = await call('agent_read', mixed, first);
    assert.equal(retry.agents[0].id, owner.id);
    assert.equal(retry.agents[1].model, TERRA);
    assert.equal(turns.length, 3);
    assert.ok(!retry.settings_changed);
    assert.deepEqual((await call('agent_list', {}, other)).settings_changed, update.settings_changed);
    assert.ok(!(await call('agent_list', {}, other)).settings_changed);
    assert.ok((await call('agent_list', { context: true }, first)).settings_changed);
  });

  it('keeps a pending result and delivers edits made during the wait, including a return to the initial settings', async t => {
    const gate = Promise.withResolvers();
    const waiting = Promise.withResolvers();
    const { manager, call, request, scheme, turns } = await harness(t, { runner: () => gate.promise });
    const initial = structuredClone(scheme);
    await request('initialize');
    const { id } = await call('agent_read', { task: 'Inspect', effort: 'low' });
    const wait = manager.wait.bind(manager);
    manager.wait = (...args) => { waiting.resolve(); return wait(...args); };
    const reply = call('agent_wait', { ids: [id], timeout_sec: 5 });
    await waiting.promise;
    scheme.rules.guide = 'Updated guidance';
    scheme.subagents.sandbox = 'full-access';
    gate.resolve();
    const result = await reply;
    assert.equal(result.agents[0].answer, 'done Inspect');
    assert.equal(turns.length, 1);
    assert.match(result.settings_changed.instructions, /Updated guidance/);
    assert.doesNotMatch(JSON.stringify(result.settings_changed), /agent_read|read_only/);
    assert.ok(!(await call('agent_list')).settings_changed);
    manager.opts.scheme = initial;
    const reverted = (await call('agent_list')).settings_changed;
    assert.match(reverted.instructions, /agent_read/);
    assert.doesNotMatch(reverted.instructions, /Updated guidance/);
  });

  it('ignores inactive notes and bounds large profile updates without silently hiding the lookup', async t => {
    const { call, request, scheme } = await harness(t);
    const selection = scheme.rules.selection;
    selection.useNotes = false;
    await request('initialize');
    selection.models[0].strong = 'hidden';
    assert.ok(!(await call('agent_list')).settings_changed);
    for (const p of selection.models) p.tags = Array.from({ length: 32 }, (_, i) => String(i) + 'x'.repeat(60));
    const { choices } = (await call('agent_list')).settings_changed;
    assert.match(choices.lookup, /agent_models/);
    assert.ok(JSON.stringify(choices).length < 3200);
    assert.ok(!JSON.stringify(choices).includes('hidden'));
    assert.ok(!(await call('agent_wait', { ids: [] })).settings_changed);
  });

  it('stops simultaneous stale launches even if another reply delivered the change first', async t => {
    const { call, request, scheme, turns } = await harness(t);
    await request('initialize');
    scheme.rules.selection.models[0].tags = ['analysis'];
    const task = { task: 'Review', effort: 'low', wait_sec: 5 };
    const [page, a, b] = await Promise.all([
      call('agent_list'), call('agent_read', task), call('agent_start', task),
    ]);
    assert.equal(turns.length, 0);
    assert.deepEqual([a.started, b.started], [false, false]);
    assert.equal([page, a, b].filter(r => r.settings_changed?.choices).length, 1);
    assert.equal(a.settings_changed.instructions, undefined);
    assert.equal((await call('agent_read', task)).status, 'completed');
    assert.equal(turns.length, 1);
  });

  it('keeps the smart prefix stable and counts a continued reader once per applied effort', async t => {
    const { scheme, manager, call, request } = await harness(t);
    scheme.rules.selection.mode = 'smart';
    const init = await request('initialize', {});
    assert.match(init.instructions, /Primary Agent/);
    const before = await request('tools/list', {});
    assert.match(before.tools.find(tool => tool.name === 'agent_read').description, /Smart/);
    const first = await call('agent_read', { jobs: [{
      task: 'private detail', model: TERRA, matched_tags: ['search', 'bad'], effort: 'medium', selection_reason: 'private reason',
    }] });
    const { id } = first.agents[0];
    assert.equal(first.next, undefined);
    assert.equal(manager.agents.get(id).routingSelection.mode, 'smart');
    await call('agent_read', { jobs: [{ id, task: 'private follow-up', effort: 'low' }] });
    const readers = await call('agent_models', { read_only: true });
    const stats = readers.models.find(p => p.model === TERRA).routes[0].recent;
    assert.equal(stats.n, 2);
    assert.equal(stats.effort.medium.n, 1);
    assert.equal(stats.effort.low.n, 1);
    assert.equal(stats.session.reused.n, 1);
    assert.equal(stats.tags.search.n, 1);
    assert.doesNotMatch(JSON.stringify(readers), /private|bad/);
    assert.ok((await call('agent_models', {})).models.every(p => !p.routes[0].recent.n));
    assert.deepEqual(await request('tools/list', {}), before);
  });

  it('compares both predictions once per new Smart choice without changing the route or MCP answers', async t => {
    const { scheme, call, dir, request } = await harness(t);
    Object.assign(scheme.rules.selection, { mode: 'smart', fallback: SOL });
    const init = await request('initialize', {});
    assert.ok(init.instructions.includes(SOL));
    assert.doesNotMatch(init.instructions, /matched_tags|selection_reason/);
    const job = { task: 'Search', effort: 'low' };
    const { agents } = await call('agent_read', { jobs: [
      job, { ...job, model: TERRA }, { ...job, task: 'Unclear', model: SOL, matched_tags: ['code'] },
      { ...job, model: SOL, allow_model_fallback: false },
    ] });
    assert.deepEqual(agents.map(a => a.model), [SOL, TERRA, SOL, SOL]);
    assert.doesNotMatch(JSON.stringify(agents), /comparison/);
    await call('agent_read', { jobs: [{ id: agents[0].id, task: 'code', effort: 'medium' }] });
    const read = options => history(options, { home: dir, env: { USERPROFILE: dir } });
    const { recentRuns, comparisons, pairedComparisons } = await read({ limit: 1 });
    assert.equal(recentRuns.length, 1);
    assert.deepEqual(comparisons, {
      matched: 1, different: 1, abstained: 1, defaults: { matched: 0, different: 1, abstained: 0 },
    });
    const expected = { ...comparisons, nonDefault: { matched: 1, different: 0, abstained: 0 } };
    assert.deepEqual(pairedComparisons, { v1: expected, v2: expected });
    const runs = (await read({})).recentRuns;
    for (const key of ['comparison', 'comparisonV2']) {
      const result = i => runs.find(r => r.id === agents[i].id)[key];
      assert.equal(result(0).model, TERRA);
      assert.equal(result(0).primary, SOL);
      assert.equal(result(1).outcome, 'match');
      assert.equal(result(2).reason, 'unknown');
      assert.equal(result(3), undefined);
    }
  });

  it('records a v1 tie and a v2 recommendation without overriding the default', async t => {
    const { scheme, call, dir } = await harness(t);
    scheme.rules.selection = { mode: 'smart', fallback: SOL, models: [
      { model: SOL, tags: ['complex development'] }, { model: TERRA, tags: ['independent review'] },
    ] };
    const { agents } = await call('agent_read', { jobs: [
      { task: 'Review the code and recommend a small fix', effort: 'medium' },
    ] });
    assert.equal(agents[0].model, SOL);
    const { pairedComparisons, recentRuns: [run] } = await history({}, { home: dir, env: { USERPROFILE: dir } });
    assert.equal(run.comparison.reason, 'tie');
    assert.equal(run.comparisonV2.model, TERRA);
    assert.equal(pairedComparisons.v1.abstained, 1);
    assert.equal(pairedComparisons.v2.different, 1);
  });

  it('keeps a successful Smart run when a malformed tag breaks classification', async t => {
    const { scheme, call, dir } = await harness(t);
    Object.assign(scheme.rules.selection, { mode: 'smart', fallback: SOL });
    scheme.rules.selection.models[0].tags = [null];
    const run = await call('agent_read', { task: 'Search', effort: 'low', wait_sec: 5 });
    assert.equal(run.status, 'completed');
    assert.equal(run.model, SOL);
    const report = await history({}, { home: dir, env: { USERPROFILE: dir } });
    assert.equal(report.recentRuns.length, 1);
    assert.equal(report.comparisons, undefined);
    assert.equal(report.pairedComparisons, undefined);
    assert.equal(report.recentRuns[0].comparison.outcome, 'error');
    assert.equal(report.recentRuns[0].comparisonV2.model, TERRA);
  });

  for (const mode of ['lead', 'smart']) it(`${mode} allows fallback unless explicitly disabled`, async t => {
    const { scheme, turns, call, dir } = await harness(t);
    scheme.rules.selection.mode = mode;
    scheme.subagents.levels[0].executors[1].off = true;
    const job = { effort: 'low', model: TERRA };
    const { agents } = await call('agent_read', { wait_sec: 10, jobs: [
      { ...job, task: 'default' },
      { ...job, task: 'pinned', allow_model_fallback: false },
      { ...job, task: 'code', allow_model_fallback: true },
    ] });
    assert.deepEqual(agents.map(a => a.status), ['completed', 'failed', 'completed']);
    assert.deepEqual([agents[0].model, agents[2].model], [SOL, SOL]);
    assert.ok(agents[1].error && !agents[1].id);
    assert.deepEqual(turns.map(o => o.prompt).sort(), ['code', 'default']);
    const report = await history({}, { home: dir, env: { USERPROFILE: dir } });
    const run = report.recentRuns.find(r => r.id === agents[2].id);
    for (const key of ['comparison', 'comparisonV2']) {
      if (mode === 'lead') assert.equal(run[key], undefined);
      else {
        assert.equal(run[key].primary, TERRA);
        assert.equal(run[key].model, SOL);
        assert.equal(run[key].outcome, 'different');
        assert.equal(run[key].defaulted, false);
      }
    }
  });

  it('waits by default and keeps reports that fit the shared budget', async t => {
    const { call } = await harness(t);
    const jobs = [1500, 2400].map(n => ({ task: 'x'.repeat(n), effort: 'low' }));
    const { agents } = await call('agent_read', { jobs });
    assert.deepEqual(agents.map(a => a.answer), jobs.map(j => 'done ' + j.task));
    const larger = await call('agent_read', { jobs: [...jobs, jobs[1]] });
    assert.ok(larger.agents[1].truncated);
    assert.ok(larger.agents.reduce((n, a) => n + a.answer.length, 0) <= 5000);
    const asyncBatch = await call('agent_read', { jobs: jobs.slice(0, 1), wait_sec: 0 });
    assert.ok(asyncBatch.agents[0].id && !asyncBatch.agents[0].answer);
  });

  it('advertises one launch tool only when every active card has full access', async t => {
    const { scheme, request } = await harness(t);
    const { subagents, rules } = scheme;
    const [card, other] = subagents.levels[0].executors;
    const { selection } = rules;
    rules.guide = 'Check the final result.';
    selection.models[1].tags = ['x'.repeat(1600)];
    const discover = async (mode) => {
      const params = mode ? { _meta: { 'x-codex-turn-metadata': { sandbox_mode: mode } } } : {};
      const { instructions } = await request('initialize', params);
      const { tools } = await request('tools/list', params);
      return { instructions, tools };
    };
    for (const [mode, economy, global] of [
      ['smart', true, false], ['lead', false, true], ['local', true, true], [null, false, false],
    ]) {
      rules.selection = mode ? { ...selection, mode } : undefined;
      subagents.economy = economy;
      subagents.sandbox = global ? 'full-access' : 'workspace-write';
      card.bypassPermissions = other.bypassPermissions = !global;
      const { instructions, tools } = await discover();
      assert.match(instructions, /agent_start for every task/);
      assert.match(instructions, /Check the final result/);
      assert.doesNotMatch(JSON.stringify({ instructions, tools }), /agent_read|read_only|read_dirs|read-only|\breaders?\b|\bwriters?\b/i);
      const start = tools.find(tool => tool.name === 'agent_start');
      assert.ok(start.inputSchema.properties.jobs.items.properties.effort);
      if (mode === 'smart' || mode === 'lead') assert.match(start.description, /agent_models\(\)/);
    }

    // A stored permission that cannot take effect must not hide the reader.
    const hasReader = async mode => (await discover(mode)).tools.some(tool => tool.name === 'agent_read');
    assert.ok(await hasReader('read-only'));
    assert.ok(await hasReader('workspace-write'));
    for (const [object, key, value] of [
      [card, 'tasks', 'read-only'], [scheme.sources[0], 'off', true],
      [subagents, 'sandbox', 'read-only'], [card, 'bypassPermissions', false],
    ]) {
      const original = object[key];
      object[key] = value;
      assert.ok(await hasReader(), key);
      object[key] = original;
    }
    assert.equal(await hasReader('danger-full-access'), false);
    other.bypassPermissions = false;
    other.off = true;
    assert.equal(await hasReader(), false);
    other.off = false;
    scheme.sources.push({ ...scheme.sources[0], id: 'alternate', off: true });
    other.source = 'alternate';
    assert.equal(await hasReader(), false);
    scheme.sources[1].off = false;
    assert.ok(await hasReader());
    subagents.sandbox = 'full-access';
    other.tasks = 'read-only';
    assert.ok(await hasReader());
  });

  it('keeps full-access cards out of mixed reader catalogs and routes', async t => {
    const { scheme, request, raw, call, turns } = await harness(t);
    scheme.subagents.levels[0].executors[0].bypassPermissions = true;
    scheme.rules.selection.fallback = SOL;
    const meta = { 'x-codex-turn-metadata': { sandbox_mode: 'danger-full-access' } };
    for (const mode of ['lead', 'smart']) {
      scheme.rules.selection.mode = mode;
      scheme.subagents.economy = mode === 'smart';
      const { instructions } = await request('initialize');
      assert.match(instructions, /agent_start without read_only.*Full access.*gpt-6\.2-sol.*agent_read/);
      const { tools } = await request('tools/list');
      const reader = tools.find(t => t.name === 'agent_read');
      const start = tools.find(t => t.name === 'agent_start');
      assert.ok(reader.annotations.readOnlyHint && reader.description.includes(TERRA));
      assert.ok(!reader.description.includes(SOL) && start.description.includes(SOL));
      assert.ok(start.inputSchema.properties.jobs.items.properties.read_only);
      const catalog = await call('agent_models', { read_only: true }, meta);
      assert.deepEqual(catalog.models.map(m => m.model), [TERRA]);
    }

    const task = { task: 'Review changes', effort: 'low', wait_sec: 5 };
    assert.equal((await call('agent_read', task, meta)).model, TERRA);
    assert.equal((await call('agent_read', task)).model, TERRA);
    const pinned = await raw('agent_read', { ...task, model: SOL }, meta);
    assert.ok(pinned.isError);
    assert.match(pinned.content[0].text, /agent_start/);
    assert.ok(turns.every(o => o.readOnly && o.model === TERRA));
    const full = await call('agent_start', task, meta);
    assert.equal(full.model, SOL);
    assert.equal(turns.at(-1).sandbox, 'full-access');

    // A read-only account may offer the same model as a full-access writer.
    scheme.subagents.levels[0].executors.push({
      id: 'reader', source: 'openai', agent: 'codex', model: SOL, tasks: 'read-only',
    });
    const { instructions } = await request('initialize');
    assert.doesNotMatch(instructions, /Full access cards \[.*gpt-6\.2-sol/);
    assert.equal((await call('agent_read', { ...task, model: SOL }, meta)).model, SOL);
  });

  it('applies the selected card’s access to reviews and batches while honoring explicit restrictions', async t => {
    const { scheme, turns, call } = await harness(t);
    scheme.rules.selection.mode = 'smart';
    const [card] = scheme.subagents.levels[0].executors;
    card.bypassPermissions = true;
    const meta = { 'x-codex-turn-metadata': { sandbox_mode: 'danger-full-access' } };
    const job = { task: 'Review the code', effort: 'low', phase: 'review', model: SOL };
    const jobs = [job, { ...job, model: TERRA }, { ...job, model: TERRA, read_only: true }];
    const batch = await call('agent_start', { jobs }, meta);
    const { agents } = await call('agent_list', { context: true }, meta);
    const byJob = records => batch.agents.map(({ id }) => records.find(a => (a.agentId ?? a.id) === id));
    assert.deepEqual(byJob(agents).map(a => a.access), ['full-access', 'write', 'read']);
    assert.deepEqual(byJob(agents).map(a => a.model), [SOL, TERRA, TERRA]);
    assert.deepEqual(byJob(turns).map(o => o.sandbox), ['full-access', 'workspace-write', 'read-only']);
    card.bypassPermissions = false;
    scheme.subagents.sandbox = 'full-access';
    await call('agent_start', { ...job, wait_sec: 5 }, meta);
    assert.equal(turns.at(-1).sandbox, 'full-access');
    await call('agent_read', { ...job, wait_sec: 5 }, meta);
    assert.equal(turns.at(-1).sandbox, 'read-only');
    await call('agent_start', { ...job, wait_sec: 5 });
    assert.equal(turns.at(-1).sandbox, 'workspace-write');

    // Some clients first send the turn sandbox with tools/call.
    card.tasks = 'writers';
    const limited = { 'x-codex-turn-metadata': { sandbox_mode: 'read-only' } };
    const review = { task: job.task, effort: job.effort };
    await call('agent_start', { jobs: [review] }, limited);
    const last = turns.at(-1);
    assert.deepEqual([last.model, last.sandbox, last.readOnly], [TERRA, 'read-only', true]);
  });

  it('never widens read-only access', async t => {
    const { turns, manager, raw, call } = await harness(t, { workspaceWriters: true });
    const job = { task: 'inspect', effort: 'low' };
    const meta = mode => ({ 'x-codex-turn-metadata': JSON.stringify({ sandbox_mode: mode }) });
    const write = meta('workspace-write');

    const { agents } = await call('agent_read', { jobs: [job, job], wait_sec: 10 }, write);
    assert.deepEqual(agents.map(a => a.status), ['completed', 'completed']);
    assert.deepEqual(turns.map(o => o.readOnly), [true, true]);

    // Conflicting flags may be refused or overridden, but must not create a writer.
    await raw('agent_read', { jobs: [job, { ...job, read_only: false }], wait_sec: 10 }, write);
    await raw('agent_read', { jobs: [job], read_only: false, wait_sec: 10 }, write);
    await raw('agent_start', { jobs: [job], read_only: true, wait_sec: 10 }, write);
    assert.ok(turns.every(o => o.readOnly));

    const launched = manager.agents.size;
    const appleReader = await raw('agent_read', { jobs: [job, { ...job, apple_build: true }], wait_sec: 10 }, write);
    assert.equal(appleReader.isError, true);
    assert.equal(manager.agents.size, launched);

    // Each job still checks the caller's sandbox: only the reader may start.
    const mixed = await call('agent_start', {
      jobs: [{ ...job, task: 'edit' }, { ...job, read_only: true }], wait_sec: 10,
    }, meta('read-only'));
    assert.deepEqual(mixed.agents.map(a => a.status), ['failed', 'completed']);
    assert.ok(turns.every(o => o.readOnly && o.prompt !== 'edit'));
  });

  for (const name of TOOLS) {
    it(`${name} validates the whole batch before launching anything`, async t => {
      const { scheme, turns, manager, raw, call } = await harness(t);
      scheme.subagents.modelLimits = { [SOL]: 64 };
      const job = { task: 'valid', effort: 'low' };
      const invalid = {
        'empty task': { ...job, task: ' \n' },
        'no task': { effort: 'low' },
        'no effort': { task: 'valid' },
        'unknown effort': { ...job, effort: 'invalid' },
        'nested parts': { ...job, parts: ['a'] },
        'own cwd': { ...job, cwd: '.' },
        'not an object': null,
      };
      const rejected = {
        ...Object.fromEntries(Object.entries(invalid).map(([label, last]) => [label, { jobs: [job, job, last] }])),
        'no jobs': { jobs: [] },
        'too many jobs': { jobs: Array(65).fill(job) },
        'jobs is not an array': { jobs: job },
        'with task': { jobs: [job], task: 'shared' },
        'with effort': { jobs: [job], effort: 'low' },
        'with parts': { jobs: [job], parts: ['a'] },
        'with the whole old form': { jobs: [job], task: 'shared', effort: 'low', parts: ['a'] },
      };
      for (const [label, args] of Object.entries(rejected)) {
        assert.equal((await raw(name, { ...args, wait_sec: 1 })).isError, true, label);
      }

      // Valid boundary sizes also prove that no rejected batch launched late.
      const one = await call(name, { jobs: [job], wait_sec: 10 });
      assert.deepEqual(one.agents.map(a => a.answer), ['done valid']);
      const jobs = Array.from({ length: 64 }, (_, i) => ({ task: `job ${i}`, effort: 'low' }));
      const { agents } = await call(name, { jobs });
      assert.deepEqual(agents.map(a => manager.agents.get(a.id).task), jobs.map(j => j.task));
      await call('agent_wait', { ids: agents.map(a => a.id), timeout_sec: 10 });
      assert.equal(manager.agents.size, 65);
      assert.equal(turns.length, 65);
    });
  }
});
