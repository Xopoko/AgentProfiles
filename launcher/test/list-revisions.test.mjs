import { test } from 'node:test';
import assert from 'node:assert/strict';
import { listDelta, listProperties, selectAgents } from '../core/agent-list.mjs';
import { compactResult } from '../core/economy.mjs';

function agent(id, ordinal, extra = {}) {
  return {
    id, ordinal, name: `Agent ${id}`, task: `task ${id}`, files: [], status: 'running', delivered: false,
    startedAt: '2026-12-01T00:00:00.000Z', effortTurns: [], ...extra,
  };
}

// Mirrors the MCP formatting path: select, render rows, then compact.
function render(team, args, { elapsed = 0, checkpoint } = {}) {
  const { agents, ...meta } = selectAgents(team, args);
  const rows = agents.map(a => ({
    id: a.id, name: a.name, status: a.status, elapsed_sec: elapsed,
    ...(a.progress && { progress: a.progress }),
    ...(a.answer && { answer: a.answer }),
    ...(a.status !== 'running' && !a.delivered && { unread: true }),
  }));
  const page = args.context ? { ...meta, checkpoint, agents: rows } : { ...meta, agents: rows };
  return args.full || args.context ? page : compactResult(page, { list: true });
}

const team = () => new Map([['a', agent('a', 1)], ['b', agent('b', 2)], ['c', agent('c', 3)]]);

test('without opt-in the page keeps its old shape', () => {
  const t = team();
  const page = render(t, {});
  assert.equal(listDelta({}, {}, page), page);
  assert.deepEqual(Object.keys(listProperties()).filter(k => /revision|checkpoint_only/.test(k)),
    ['revision', 'since_revision', 'checkpoint_only']);
});

test('since_revision returns only changed rows and ignores elapsed time', () => {
  const manager = {};
  const t = team();
  t.get('a').progress = 'Codex (sol) working · 0 min · 1 commands · 0 files · running tests';
  const first = listDelta(manager, { revision: true }, render(t, { revision: true }));
  assert.equal(typeof first.revision, 'string');
  assert.equal(first.agents.length, 3);
  assert.equal(first.revision_reset, undefined);

  t.get('a').progress = t.get('a').progress.replace('0 min', '1 min');
  const same = listDelta(manager, { since_revision: first.revision }, render(t, {}, { elapsed: 99 }));
  assert.deepEqual(same, { revision: first.revision, agents: [] });

  t.get('b').progress = 'running tests';
  const progressed = listDelta(manager, { since_revision: first.revision }, render(t, {}, { elapsed: 120 }));
  assert.notEqual(progressed.revision, first.revision);
  assert.deepEqual(progressed.agents.map(a => [a.id, a.progress]), [['b', 'running tests']]);
  assert.equal(progressed.order, undefined);
  assert.equal(progressed.removed_ids, undefined);

  // The older revision still diffs against its own snapshot.
  const fromFirst = listDelta(manager, { since_revision: first.revision }, render(t, {}));
  assert.deepEqual(fromFirst.agents.map(a => a.id), ['b']);
});

test('status and unread changes, removals, new rows and order are reported', () => {
  const manager = {};
  const t = team();
  const args = { status: 'all', full: true };
  const first = listDelta(manager, { ...args, revision: true }, render(t, args));
  assert.deepEqual(first.agents.map(a => a.id), ['c', 'b', 'a']);

  Object.assign(t.get('a'), { status: 'completed', finishedAt: '2026-12-02T00:00:00.000Z', answer: 'done' });
  t.delete('b');
  t.set('d', agent('d', 4));
  const next = listDelta(manager, { ...args, since_revision: first.revision }, render(t, args));
  assert.deepEqual(next.agents.map(a => [a.id, a.status, a.unread]), [['a', 'completed', true], ['d', 'running', undefined]]);
  assert.deepEqual(next.removed_ids, ['b']);
  assert.deepEqual(next.order, ['a', 'd', 'c']);

  t.get('a').delivered = true;
  const read = listDelta(manager, { ...args, since_revision: next.revision }, render(t, args));
  assert.deepEqual(read.agents.map(a => [a.id, a.unread]), [['a', undefined]]);
  assert.equal(read.order, undefined);
});

test('pagination meta is always sent and page shifts are diffed', () => {
  const manager = {};
  const t = team();
  const args = { status: 'all', limit: 2 };
  const first = listDelta(manager, { ...args, revision: true }, render(t, args));
  assert.equal(first.total, 3);
  assert.equal(first.next_offset, 2);
  t.set('d', agent('d', 4));
  const next = listDelta(manager, { ...args, since_revision: first.revision }, render(t, args));
  assert.equal(next.total, 4);
  assert.equal(next.next_offset, 2);
  assert.deepEqual(next.agents.map(a => a.id), ['d']);
  assert.deepEqual(next.removed_ids, ['b']);
  assert.deepEqual(next.order, ['d', 'c']);
});

test('checkpoint is sent only when changed and null when cleared', () => {
  const manager = {};
  const t = team();
  const args = { context: true };
  const first = listDelta(manager, { ...args, revision: true }, render(t, args, { checkpoint: 'plan A' }));
  assert.equal(first.checkpoint, 'plan A');
  const same = listDelta(manager, { ...args, since_revision: first.revision }, render(t, args, { checkpoint: 'plan A' }));
  assert.ok(!('checkpoint' in same));
  const changed = listDelta(manager, { ...args, since_revision: same.revision }, render(t, args, { checkpoint: 'plan B' }));
  assert.equal(changed.checkpoint, 'plan B');
  assert.deepEqual(changed.agents, []);
  const cleared = listDelta(manager, { ...args, since_revision: changed.revision }, render(t, args, { checkpoint: null }));
  assert.equal(cleared.checkpoint, null);
  assert.ok('checkpoint' in cleared);
});

test('expired, mismatched or restarted revisions reset to the full page', () => {
  const manager = {};
  const t = team();
  const first = listDelta(manager, { revision: true }, render(t, {}));

  const mismatched = listDelta(manager, { since_revision: first.revision, full: true }, render(t, { full: true }));
  assert.equal(mismatched.revision_reset, true);
  assert.equal(mismatched.agents.length, 3);

  const restarted = listDelta({}, { since_revision: first.revision }, render(t, {}));
  assert.equal(restarted.revision_reset, true);
  assert.equal(restarted.agents.length, 3);

  const unknown = listDelta(manager, { since_revision: 'nope' }, render(t, {}));
  assert.equal(unknown.revision_reset, true);

  // Snapshots are bounded; the oldest one expires.
  for (let i = 0; i < 40; i++) {
    t.get('a').progress = `step ${i}`;
    listDelta(manager, { revision: true }, render(t, {}));
  }
  const expired = listDelta(manager, { since_revision: first.revision }, render(t, {}));
  assert.equal(expired.revision_reset, true);
  assert.deepEqual(expired.agents.map(a => a.id), ['c', 'b', 'a']);

  assert.throws(() => listDelta(manager, { since_revision: 7 }, render(t, {})), /since_revision/);
});

test('snapshots hold digests, not answers', () => {
  const manager = {};
  const t = team();
  Object.assign(t.get('a'), { status: 'completed', finishedAt: '2026-12-02T00:00:00.000Z', answer: 'SECRET-ANSWER' });
  const page = render(t, { status: 'all' });
  assert.ok(JSON.stringify(page).includes('SECRET-ANSWER'));
  const { revision } = listDelta(manager, { status: 'all', revision: true }, page);
  // Mutating the returned page must not affect the stored snapshot.
  page.agents[0].answer = 'changed';
  const next = listDelta(manager, { status: 'all', since_revision: revision }, render(t, { status: 'all' }));
  assert.deepEqual(next.agents, []);
});
