import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { feedbackHistory, requestFeedback, saveFeedback } from '../core/feedback.mjs';

test('sampling, concurrent reviews and date filters preserve separate turns and missing criteria', async t => {
  const orchestrationHome = await fs.mkdtemp(path.join(os.tmpdir(), 'orch-feedback-'));
  t.after(() => fs.rm(orchestrationHome, { recursive: true, force: true }));
  const scheme = { subagents: { feedback: true } };
  let now = Date.parse('2026-01-01T23:59:00Z');
  const ctx = { orchestrationHome, now: () => now };
  const manager = { ctx, teamId: 'thread', _currentScheme: async () => scheme };
  const entry = (id, ms, cli = 'codex') => [id, { id, turn: 1, model: 'm', effort: 'low', cli, ms }];
  const candidates = new Map([
    entry('10000000', 12000), entry('20000000', 20000), entry('30000000', 84000), entry('40000000', 100),
  ]);
  let i = 0;
  const refs = await requestFeedback(manager, scheme, candidates, () => ++i <= 3);
  assert.equal(refs.size, 3);
  now += 120000;
  const next = new Map([entry('10000000', 7000, 'copilot')]);
  next.get('10000000').turn = 2;
  const later = await requestFeedback(manager, scheme, next, () => true);
  const a = { ref: refs.get('10000000'), correctness: 'correct' };
  const b = { ref: refs.get('20000000'), rework: 'major' };
  const c = { ref: later.get('10000000'), usefulness: 'some' };
  await assert.rejects(saveFeedback(manager, { reviews: [{ ref: a.ref, correctness: 100 }] }), /valid ratings/);
  await assert.rejects(saveFeedback(manager, { reviews: [a, a] }), /unique/);
  const results = await Promise.all([
    saveFeedback(manager, { reviews: [a, c] }),
    saveFeedback(manager, { reviews: [a, b] }),
  ]);
  assert.equal(results.reduce((sum, r) => sum + r.saved, 0), 3);
  const period = await feedbackHistory(ctx, null, now);
  assert.equal(period.requested, 4);
  assert.equal(period.reviewed, 3);
  assert.equal(period.rows.length, 2);
  const codex = period.rows.find(row => row.cli === 'codex');
  assert.equal(codex.medianSec, 16);
  assert.deepEqual(codex.correct, { n: 1, total: 1 });
  assert.deepEqual(codex.noRework, { n: 0, total: 1 });
  assert.equal((await feedbackHistory(ctx, now - 60_000, now)).reviewed, 1);
});
