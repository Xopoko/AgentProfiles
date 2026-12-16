import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { it } from 'node:test';
import { createContext } from '../core/paths.mjs';
import { smartProfiles, smartSnapshot, routeEvidence } from '../core/smart.mjs';
import { saveOrchestrationReport } from '../runners/common.mjs';

const agy = { agent: 'antigravity', source: 'google', model: 'gemini-4-neon-high' };
const local = { agent: 'claude-code', source: 'strata', model: 'local' };

it('attributes only the actual CLI and effort, excludes unavailable turns and keeps private calibration scoped', async t => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'smart-'));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const ctx = createContext({ home });
  const at = new Date().toISOString();
  const report = {
    ...agy, id: 'a0000001', task: 'private task', status: 'completed', startedAt: at,
    readOnly: false, sandbox: 'workspace-write', fallbackReason: 'source-exhausted',
    routing: { selection: { mode: 'smart', requestedModel: 'other', tags: ['review'] }, events: [] },
    effortTurns: [
      { at, ...agy, status: 'unavailable' },
      { at, ...agy, model: 'gemini-4-neon-low', applied: 'low', ms: 12300, status: 'completed', checksPassed: false },
      { at, ...local, status: 'blocked', reused: true },
    ],
  };
  await saveOrchestrationReport(ctx, report);
  await saveOrchestrationReport(ctx, { ...report, id: 'a0000002', source: 'another', effortTurns: [] });
  await saveOrchestrationReport(ctx, { ...report, id: 'a0000003', effortTurns: [], startedAt: '2001-01-01T00:00:00Z' });
  await fs.writeFile(path.join(ctx.orchestrationReportsDir, 'bad00000.md'), 'bad data');
  const trial = { ...local, effort: 'default', url: 'private endpoint', testSeconds: 30, editSeconds: 300 };
  await fs.writeFile(path.join(ctx.orchestrationHome, 'benchmarks.json'), JSON.stringify([trial]));
  const scheme = { sources: [{ id: local.source, url: trial.url }] };
  const snapshot = await smartSnapshot(ctx, scheme);
  const { read, write, benchmarks } = routeEvidence(snapshot, agy, ['review']);
  assert.equal(read.n, 0);
  assert.equal(write.n, 1);
  assert.equal(write.effort.low.p50s, 12.3);
  assert.equal(write.checksFailed, 1);
  assert.deepEqual(write.tags, {});
  assert.equal(benchmarks.rewrite.passed.length, 4);
  assert.equal(routeEvidence(snapshot, { ...agy, agent: 'copilot' }).benchmarks, null);
  const qwen = routeEvidence(snapshot, local);
  assert.equal(qwen.write.session.reused.blocked, 1);
  assert.equal(qwen.benchmarks, null);
  assert.equal(qwen.calibration.editSeconds, 300);
  assert.equal(routeEvidence(await smartSnapshot(ctx, { sources: [] }), local).calibration, undefined);
  assert.doesNotMatch(JSON.stringify(snapshot), /private task/);
  const profiles = [local, agy].map(route => ({ model: route.model, routes: [route], tags: [] }));
  const brief = smartProfiles(profiles, snapshot, false);
  assert.match(brief[1].bench, /rewrite/);
  assert.doesNotMatch(JSON.stringify(brief), /private|https:|routes/);
  assert.match(smartProfiles(profiles, snapshot, true)[1].bench, /fan-out/);
});
