import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { it } from 'node:test';
import { createContext } from '../core/paths.mjs';
import { history } from '../core/history.mjs';
import { saveOrchestrationReport } from '../runners/common.mjs';
import { appendMetrics } from '../core/team-metrics.mjs';

const chat = '00000000-1111-4222-8333-444444444444';
const at = '2026-12-16T00:03:00.000Z';
const rec = {
  orchestrator: 'codex', agent: 'claude-code', model: 'worker', executor: 'c', source: 'test',
  task: 'Review', status: 'completed', startedAt: at, finishedAt: at, updatedAt: at, sandbox: 'workspace-write',
};
const sample = {
  usage: { fresh: 21, cached: 300, output: 33 },
  permissions: { denied: 2, recovered: 1, unresolved: 0, unknown: 1 },
};

async function setup(t) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'team-stat-'));
  t.after(() => fs.rm(home, { force: true, recursive: true }));
  return createContext({ home, env: {}, now: () => Date.parse(at) + 100 });
}

it('counts a team across pages once, with multiple models and phases on the same id', async t => {
  const ctx = await setup(t);
  const base = { ...rec, parentThreadId: chat, cwd: ctx.home };
  const metrics = appendMetrics(appendMetrics(appendMetrics([], 'worker', sample), 'worker', sample),
    'other', { ...sample, usageEstimated: true });
  await saveOrchestrationReport(ctx, { ...base, id: 'a', metrics,
    effortTurns: [{ at, phase: 'develop' }, { at, phase: 'fix', reused: true }, { at, phase: 'verify', reused: false }] });
  await saveOrchestrationReport(ctx, { ...base, id: 'b', effortTurns: [{ at, phase: 'review' }] });
  const page = await history({ limit: 1 }, ctx);
  const [team] = page.teams;
  assert.equal(page.recentRuns.length, 1);
  assert.deepEqual([team.id, team.total, team.reused, team.followUps], [chat, 2, 1, 2]);
  assert.deepEqual(Object.fromEntries(team.phases.map(p => [p.phase, p.count])), { develop: 1, fix: 1, verify: 1, review: 1 });
  assert.deepEqual(team.permissions, { denied: 6, recovered: 3, unresolved: 0, unknown: 3 });
  const worker = team.workers.find(w => w.model === 'worker');
  assert.deepEqual([worker.measured, worker.count, worker.usage.output], [1, 2, 66]);
  assert.equal(team.usage?.output ?? null, null);
  const [run] = page.recentRuns;
  assert.equal(run.usage.output, 99);
  assert.equal(run.usageEstimated, true);
  assert.equal(team.workers.find(w => w.model === 'other').usageEstimated, true);
  assert.equal(run.effortTurns[1].phase, 'fix');
  assert.equal(run.parentThreadId, chat);
  assert.deepEqual((await history({ limit: 1, offset: 1 }, ctx)).teams, page.teams);
});

it('keeps unrelated chats distinct and leaves unmeasured work unknown', async t => {
  const ctx = await setup(t);
  for (const id of ['older', 'another']) {
    await saveOrchestrationReport(ctx, { ...rec, id, cwd: ctx.home, teamId: id });
  }
  const { teams } = await history({}, ctx);
  assert.equal(teams.length, 2);
  for (const team of teams) {
    assert.match(team.id, /^session-/);
    assert.equal(team.workers[0].usage, null);
    assert.equal(team.permissions, null);
  }
});

it('reads exact legacy session metrics without counting replay blobs or using a neighboring file', async t => {
  const ctx = await setup(t);
  const threadId = '12345678-1234-4234-8234-123456789abc';
  const dir = path.join(ctx.claudeConfigDir, 'projects', ctx.home.replace(/[^A-Za-z0-9]/g, '-'));
  await fs.mkdir(dir, { recursive: true });
  const event = { type: 'user', message: { content: [
    { type: 'tool_result', tool_use_id: 't', is_error: true, content: 'This command requires approval' },
  ] } };
  const rows = [
    { type: 'assistant', message: { content: [{ type: 'tool_use', id: 't', name: 'Bash', input: { command: 'sed -i' } }] } },
    event, { ...event, type: 'api-request-blob' },
    { type: 'result', usage: { input_tokens: 3, cache_read_input_tokens: 10, output_tokens: 47 } },
    { type: 'cost-state', modelUsage: { worker: { outputTokens: 51, inputTokens: 2, cacheCreationInputTokens: 5, cacheReadInputTokens: 20 } } },
  ];
  await fs.writeFile(path.join(dir, threadId + '.jsonl'), rows.map(r => JSON.stringify(r)).join('\n'));
  await saveOrchestrationReport(ctx, { ...rec, id: 'one', cwd: ctx.home, threadId });
  const run = (await history({}, ctx)).recentRuns[0];
  assert.deepEqual(run.usage, { fresh: 7, cached: 20, output: 51 });
  assert.equal(run.permissions.denied, 1);
  assert.equal(run.status, 'completed');

  // A transcript without a cost snapshot still has the final CLI result.
  await fs.writeFile(path.join(dir, threadId + '.jsonl'), rows.slice(0, -1).map(r => JSON.stringify(r)).join('\n'));
  const [legacy] = (await history({}, ctx)).recentRuns;
  assert.deepEqual(legacy.usage, { fresh: 3, cached: 10, output: 47 });
});
