import assert from 'node:assert/strict';
import test from 'node:test';
import panel from '../core/benchmark-data.json' with { type: 'json' };
import { benchmarkProfile, buildProfile, publicHint, publicSummary } from '../core/benchmark-profile.mjs';
import { smartProfiles } from '../core/smart.mjs';
import { guidanceUpdates } from '../core/guidance-updates.mjs';

test('ranks exclude absent peers, split ties and give one vote to a family across sources', () => {
  const metric = (source, family, scores, reference) => ({ source, family, area: 'coding', scores, reference });
  const result = buildProfile({
    models: ['a', 'b', 'c', 'd', 'e'], sources: { x: { name: 'X' }, y: { name: 'Y' } },
    metrics: [
      metric('x', 'one', [4, 3, 2, 1, null]), metric('x', 'one', [8, 7, 6, 5, null]),
      metric('y', 'one', [1, 2, 3, 4, null]), metric('x', 'two', [0, 0, 0, 2, 2]),
      metric('y', 'few', [0, 1, null, null, 2]), metric('x', 'cost', [10, 5, 6, 2, 1], true),
      metric('x', 'missing', [null, 1, 1, 1, 1]),
    ],
  }, 'a');
  const [a] = result.areas;
  assert.deepEqual(a.rows.map(r => r.rank), [100, 100, 0, 25, null, null]);
  assert.equal(a.families, 2);
  assert.equal(a.rank, 38); // median(50, 25)
});

test('each measured model has traceable results, bounded advice and no implicit derivatives', () => {
  assert.equal(benchmarkProfile('gemini-4-neon-high'), benchmarkProfile('gemini-4-neon'));
  for (const id of ['local', 'qwen4', 'qwen4-35b-a3b-q4', 'gpt-6.3-astra-preview', 'other/gemini-4-neon']) {
    assert.equal(benchmarkProfile(id), null);
    assert.equal(publicHint(id), '');
  }
  for (const m of panel.metrics) {
    assert.equal(m.scores.length, panel.models.length);
    assert.ok(m.scores.some(Number.isFinite));
    if (Array.isArray(m.effort)) assert.equal(m.effort.length, panel.models.length);
  }
  for (const id of panel.models) {
    const profile = benchmarkProfile(id);
    const summary = publicSummary(id);
    assert.ok(profile.families && profile.sources);
    assert.ok(publicHint(id).length < 50);
    for (const a of profile.areas) {
      const expected = a.families >= 3 && a.sources >= 2 ? a.rank : undefined;
      assert.equal(summary?.medianPeerWinPct[a.area], expected);
      const keys = new Set();
      for (const r of a.rows) {
        assert.equal(new URL(r.url).protocol, 'https:');
        assert.ok(Number.isFinite(r.score));
        keys.add([r.publisher, r.test, r.effort].join('/'));
      }
      assert.equal(keys.size, a.rows.length);
    }
  }
});

test('Smart publishes one model summary across accounts, independently of CLI data and manual tags', () => {
  const model = 'qwen4-35b-a3b';
  const routes = ['a', 'b'].map(source => ({ source, agent: 'freehand', model }));
  const [entry] = smartProfiles([{ model, routes, tags: ['local'] }], { rows: [], calibration: [] }, true, true);
  assert.deepEqual(entry.tags, ['local']);
  assert.ok(entry.publicBenchmarks.families.coding >= 3);
  assert.equal(entry.routes.length, 2);
  const mixed = [...routes, { agent: 'copilot', model: 'ollama/' + model }];
  assert.equal(publicHint(model, mixed), '');
  assert.equal(publicSummary(model, mixed), undefined);
  assert.ok(entry.routes.every(r => r.benchmarks === null && !r.publicBenchmarks));
  assert.doesNotMatch(JSON.stringify(entry.publicBenchmarks), /https|scores|Terminal-Bench/);
});

test('a live update at the catalog limit drops public hints before user notes', () => {
  const model = 'gpt-6.3-astra';
  const profile = { model, tags: [] };
  const scheme = {
    sources: [{ id: 's', kind: 'subscription', vendor: 'openai' }],
    subagents: { levels: [{ executors: [{ id: 'a', source: 's', agent: 'codex', model }] }] },
    rules: { selection: { mode: 'smart', models: [profile] } },
  };
  const updates = guidanceUpdates({ opts: { scheme } });
  updates.initialize(scheme);
  profile.strong = 'x'.repeat(1600);
  profile.avoid = '';
  const manual = { agent_start: [model], agent_read: [model], profiles: [profile] };
  profile.avoid = 'y'.repeat(3200 - JSON.stringify(manual).length);
  const { choices } = updates.take('thread', scheme);
  assert.deepEqual(choices, manual);
  assert.ok(JSON.stringify(choices).length <= 3200);
});
