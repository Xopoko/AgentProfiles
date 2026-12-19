import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { codexMetrics } from '../core/codex-metrics.mjs';
import { createContext } from '../core/paths.mjs';

const START = Date.parse('2026-12-10T10:00:00.000Z');
const at = (minutes) => new Date(START + minutes * 60_000).toISOString();
let serial = 0;
const uuid = (minutes) => {
  const hex = (START + minutes * 60_000).toString(16).padStart(12, '0');
  return `${hex.slice(0, 8)}-${hex.slice(8)}-7000-8000-${String(++serial).padStart(12, '0')}`;
};
const raw = (input, cached, output) => ({ input_tokens: input, cached_input_tokens: cached, output_tokens: output });
const line = (type, payload, minutes = 1) => ({ timestamp: at(minutes), type, payload });
const meta = (id, extra) => line('session_meta', { id, timestamp: at(0), ...extra }, 0);
const turn = (model, minutes) => line('turn_context', { model }, minutes);
const usage = (id, response, value, total = value) => line('token_usage_record', {
  thread_id: id, response_id: response, usage: value, thread_token_usage: total,
});
const total = (value) => line('event_msg', { type: 'token_count', info: value && { total_token_usage: value } });
const call = (id, tool, args, result) => line('event_msg', {
  type: 'item_completed', thread_id: id, completed_at_ms: START + 5 * 60_000,
  item: {
    type: 'McpToolCall', id: 'call', server: 'orchestration', tool, arguments: args,
    result: { content: [{ type: 'text', text: JSON.stringify(result) }] },
  },
});
const text = (records) => records.map((record) => JSON.stringify(record) + '\n').join('');
const run = (id, extra) => ({ id, startedAt: at(2), cwd: '/work', orchestrator: 'codex', ...extra });
const unknown = { fresh: null, cached: null, output: null };

async function setup(t) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'codex-metrics-'));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const ctx = createContext({ home, env: {}, now: () => START + 24 * 60 * 60_000 });
  ctx.metricsWaitMs = 30_000;
  const write = async (name, records, dir = 'sessions/2026/12/10') => {
    const file = path.join(home, '.codex', dir, `rollout-2026-12-10T10-00-00-${name}.jsonl`);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, text(records));
    return file;
  };
  return { ctx, write };
}

describe('codexMetrics', () => {
  it('counts each response once, including compactions, across the files of a chat', async (t) => {
    const { ctx, write } = await setup(t);
    const id = uuid(0);
    await write(id, [
      meta(id), turn('old', 0),
      usage(id, 'r1', raw(100, 60, 10)), usage(id, 'r1', raw(100, 60, 10)),
      line('response_item', { type: 'message', text: 'x'.repeat(3 * 1024 * 1024) }),
      usage(id, 'c1', raw(200, 150, 20)),
      line('compacted', { replacement_history: [], compaction_response_id: 'c1' }),
      total(raw(100, 60, 10)),
    ]);
    await write(`${id}_${uuid(3)}`, [
      meta(id), turn('new', 4),
      // The usage of this compaction is present only in its own record.
      line('compacted', { latest_token_usage_record: { thread_id: id, response_id: 'c2', usage: raw(50, 0, 5) } }),
      usage(id, 'r1', raw(100, 60, 10)), usage('other', 'r9', raw(999, 0, 999)),
    ], 'archived_sessions');
    const result = await codexMetrics(ctx, [
      run('a', { parentThreadId: id }), run('b', { parentThreadId: id }),
      run('c', { parentThreadId: id, orchestrator: 'claude' }),
    ]);
    assert.deepEqual(result, {
      teams: [{
        id, model: 'new', startedAt: at(0),
        usage: { fresh: 140, cached: 210, output: 35 },
        compactions: 2, compactionUsage: { fresh: 100, cached: 150, output: 25 },
        runIds: ['a', 'b'],
      }],
      parents: { a: id, b: id },
    });
  });

  it('links old reports only by an agent id returned to the chat that launched it', async (t) => {
    const { ctx, write } = await setup(t);
    const [lead, batch, other] = [uuid(0), uuid(0), uuid(1)];
    await write(lead, [meta(lead), call(lead, 'agent_read', { task: 't' }, { id: 'one' })]);
    await write(batch, [meta(batch), call(batch, 'agent_start', { jobs: [{ task: 't' }] }, { agents: [{ id: 'two' }, { status: 'failed' }] })]);
    await write(other, [
      meta(other),
      call(other, 'agent_list', {}, { agents: [{ id: 'one' }, { id: 'three' }] }),
      call(other, 'agent_read', { id: 'two', task: 't' }, { id: 'two' }),
      call(other, 'agent_start', { jobs: [{ id: 'one' }] }, { agents: [{ id: 'one' }] }),
      line('response_item', { type: 'message', text: '"server":"orchestration" {"id":"three"}' }),
    ]);
    const { parents, teams } = await codexMetrics(ctx, [run('one'), run('two'), run('three')]);
    assert.deepEqual(parents, { one: lead, two: batch });
    assert.deepEqual(teams.map((team) => team.runIds), [['one'], ['two']]);
  });

  it('keeps missing numbers unknown and falls back to running totals', async (t) => {
    const { ctx, write } = await setup(t);
    const [old, fork, partial, empty, missing] = [uuid(0), uuid(0), uuid(0), uuid(0), uuid(0)];
    await write(old, [meta(old), total(raw(10, 4, 1)), total(raw(30, 10, 3)), total(null), line('compacted', { message: '' })]);
    // Inherited compactions and totals belong to the parent chat.
    await write(fork, [
      meta(fork, { forked_from_id: old }), meta(old), line('compacted', { compaction_response_id: 'parent' }), total(raw(900, 0, 9)),
    ]);
    await write(partial, [meta(partial), usage(partial, 'r1', { input_tokens: 10, output_tokens: 2 })]);
    await write(empty, [meta(empty), total(null)]);
    const { teams } = await codexMetrics(ctx, [old, fork, partial, empty, missing]
      .map((parentThreadId, index) => run(String(index), { parentThreadId })));
    assert.deepEqual(teams.map((team) => team.usage), [
      { fresh: 20, cached: 10, output: 3 }, unknown, { fresh: null, cached: null, output: 2 }, unknown, unknown,
    ]);
    assert.deepEqual(teams.map((team) => team.compactions), [1, 0, 0, 0, null]);
    assert.deepEqual(teams[0].compactionUsage, unknown);
  });

  it('uses the running total when an earlier file of the chat is gone', async (t) => {
    const { ctx, write } = await setup(t);
    const id = uuid(0);
    await write(`${id}_${uuid(1)}`, [
      meta(id), usage(id, 'r2', raw(10, 5, 1), raw(110, 65, 11)),
      line('compacted', { latest_token_usage_record: { thread_id: id, response_id: 'c2', usage: raw(50, 0, 5) } }),
    ]);
    const { teams } = await codexMetrics(ctx, [run('a', { parentThreadId: id })]);
    assert.deepEqual(teams[0].usage, { fresh: 45, cached: 65, output: 11 });
  });

  it('reads only added lines and waits for a complete one', async (t) => {
    const { ctx, write } = await setup(t);
    const id = uuid(0);
    const file = await write(id, [meta(id), usage(id, 'r1', raw(10, 0, 1))]);
    const output = async () => (await codexMetrics(ctx, [run('a', { parentThreadId: id })])).teams[0].usage.output;
    assert.equal(await output(), 1);
    // Already counted bytes are not read again.
    const fh = await fs.open(file, 'r+');
    await fh.write(' '.repeat(20), 0);
    await fh.close();
    const added = text([usage(id, 'r2', raw(10, 0, 2))]);
    await fs.appendFile(file, added.slice(0, 40));
    assert.equal(await output(), 1);
    await fs.appendFile(file, added.slice(40));
    assert.deepEqual(await Promise.all([output(), output()]), [3, 3]);
  });

  it('returns unknown values while a long first read continues', async (t) => {
    const { ctx, write } = await setup(t);
    const id = uuid(0);
    await write(id, [meta(id), line('response_item', { text: 'x'.repeat(40 * 1024 * 1024) }), usage(id, 'r1', raw(10, 0, 1))]);
    const runs = [run('a', { parentThreadId: id })];
    const early = await codexMetrics({ ...ctx, metricsWaitMs: 0 }, runs);
    assert.deepEqual(early.teams[0].usage, unknown);
    assert.equal((await codexMetrics(ctx, runs)).teams[0].usage.output, 1);
  });
});
