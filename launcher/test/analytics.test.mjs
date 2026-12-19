import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createAnalyticsReader } from '../core/analytics.mjs';
import { createContext } from '../core/paths.mjs';

const at = '2024-01-01T00:00:00.000Z';
const finished = '2024-01-01T03:00:00.000Z';
const turn = { at, model: 'alpha', applied: 'medium', phase: 'review', status: 'completed', ms: 1000 };

async function archive(t) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'orch-analytics-'));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const options = { home, env: { USERPROFILE: home }, now: () => Date.parse('2025-01-01') };
  const ctx = createContext(options);
  const decisions = path.join(ctx.orchestrationHome, 'decisions');
  for (const dir of [ctx.orchestrationReportsDir, ctx.claudeReportsDir, decisions]) await fs.mkdir(dir, { recursive: true });
  const write = async (id, fields = {}, dir = ctx.orchestrationReportsDir) => {
    const file = path.join(dir, id + '.md');
    const header = { Started: at, Finished: finished, Status: 'completed', Model: 'alpha', Task: 'private text', ...fields };
    await fs.writeFile(file, Object.entries(header).map(([field, value]) =>
      '- ' + field + ': ' + (typeof value === 'string' ? value : JSON.stringify(value))).join('\n') + '\n## Answer\nprivate reply');
    return file;
  };
  return { read: createAnalyticsReader(options), write, decisions, legacy: ctx.claudeReportsDir };
}

test('reads both archives beyond the recent page, shares concurrent reads and reflects edits and removals', async t => {
  const { read, write, legacy } = await archive(t);
  assert.equal((await read()).from, null);
  await Promise.all(Array.from({ length: 101 }, (_, i) => write('old-' + i)));
  const file = await write('legacy', { Status: 'failed', Failure: 'HTTP 403 private details' }, legacy);
  const pending = read();
  assert.equal(read(), pending);
  const a = await pending;
  assert.equal(a.from, at);
  assert.equal(a.totals.sessions, 102);
  assert.equal(a.totals.sessionOnly, 102);
  assert.deepEqual(a.sessions[0].errors, [{ code: 'HTTP 403', count: 1 }]);
  assert.deepEqual(a.work, []);
  assert.equal(a.resources[0].fresh, null);
  assert.doesNotMatch(JSON.stringify(a), /private|old-0|legacy/);
  await fs.unlink(file);
  await write('old-0', { 'Effort turns': [turn] });
  const updated = await read();
  assert.equal(updated.totals.sessions, 101);
  assert.equal(updated.totals.failed, 0);
  assert.equal(updated.work[0].turns, 1);
});

test('times completed turns, keeps missing checks unknown and compares only fully measured sessions', async t => {
  const { read, write } = await archive(t);
  await write('timed', { 'Effort turns': [
    { ...turn, checksPassed: false },
    { ...turn, reused: true, ms: 600_000, phase: 'fix', applied: 'high' },
    { ...turn, reused: false, ms: 3000, checksPassed: true },
  ] });
  await write('incomplete', { 'Effort turns': [
    { ...turn, phase: 'fix', ms: null }, { ...turn, ms: 50, status: 'failed' }, { at },
  ] });
  const { totals, work } = await read();
  assert.deepEqual([totals.recorded, totals.followUps, totals.fixes], [6, 4, 1]);
  assert.deepEqual([totals.paired, totals.spanMs, totals.activeMs], [1, 10800000, 604000]);
  const all = work[0];
  assert.deepEqual([all.turns, all.completed, all.timed, all.medianMs, all.p90Ms], [5, 4, 3, 3000, 600000]);
  assert.deepEqual([all.long, all.longMs, all.checked, all.passed, all.failedChecks], [1, 600000, 2, 1, 1]);
  const review = work.find(r => r.phase === 'review' && r.model === 'alpha');
  assert.equal(review.efforts[0].medianMs, 2000);
  assert.equal(review.reuse.find(r => r.key === 'restart').medianMs, 3000);
  assert.equal(all.reuse.find(r => r.key === 'resumed').long, 1);
});

test('counts measured sessions once across effort variants and only actual transitions between models', async t => {
  const { read, write } = await archive(t);
  const high = 'gemini-example-high', low = 'gemini-example-low';
  const event = (model, kind = 'assigned') => ({ model, at, kind });
  await write('moved', {
    Model: low, Routing: { events: [event('offline', 'skipped'), event('alpha'), event(high), event(low)] },
    Metrics: [
      { model: 'alpha', usage: { fresh: 1, output: 2 } },
      { model: high, usage: { fresh: 10, cached: 0, output: 5 }, permissions: { denied: 2 } },
      { model: low, usage: { fresh: 3, cached: 6, output: 1 }, permissions: { denied: 1 } },
    ],
  });
  const { resources, sessions, switches } = await read();
  assert.deepEqual(switches, [{ from: 'alpha', to: 'gemini-example', count: 1, completed: 1 }]);
  assert.deepEqual(sessions.map(s => s.model), ['gemini-example']);
  assert.deepEqual(resources.find(r => r.model === 'gemini-example'), {
    model: 'gemini-example', sessions: 1, measured: 1, partial: false,
    fresh: 13, cached: 6, output: 6, permissionLogs: 1, affected: 1, denials: 3,
  });
  assert.equal(resources.find(r => r.model === 'alpha').partial, true);
});

test('pairs saved predictions by report and start time, with the same baseline sample', async t => {
  const { read, write, decisions } = await archive(t);
  const startedMs = Date.parse(at);
  for (const id of ['aaaaaaaa', 'bbbbbbbb']) {
    await write(id, {
      Routing: { selection: { mode: 'smart', requestedModel: 'alpha' } },
      Comparison: { version: 1, model: null, defaulted: false },
      'Comparison v2': { version: 2, model: 'alpha', defaulted: false, reason: 'tags', fallback: 'beta' },
    });
    const row = { id, startedMs, primary: 'alpha', nonDefault: true, decision: { status: 'ok', model: 'alpha' } };
    if (id === 'bbbbbbbb') row.startedMs++;
    await fs.writeFile(path.join(decisions, id + '-' + startedMs + '.json'), JSON.stringify(row));
  }
  assert.deepEqual((await read()).predictions.map(p => [p.method, p.total, p.skipped, p.matched, p.otherMatched]), [
    ['comparison', 2, 2, 0, 0], ['comparisonV2', 2, 0, 2, 2],
    ['decisions', 1, 0, 1, 1], ['baseline', 1, 0, 0, 0],
  ]);
});
