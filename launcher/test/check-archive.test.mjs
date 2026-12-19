import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { it } from 'node:test';
import { recoverChecks } from '../core/check-archive.mjs';

const A = '00000000-1111-4222-8333-444444444444';
const B = '00000000-1111-4222-8333-555555555555';
const t0 = Date.parse('2026-12-16T00:00:00.000Z');
const iso = (s) => new Date(t0 + s * 1000).toISOString();

async function setup(t) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'check-archive-'));
  t.after(() => fs.rm(home, { force: true, recursive: true }));
  const cwd = path.join(home, 'work', 'proj');
  await fs.mkdir(cwd, { recursive: true });
  return { ctx: { claudeConfigDir: path.join(home, 'claude') }, cwd, home };
}

const use = (id, command, s, extra = {}) => ({
  type: 'assistant', sessionId: extra.sessionId ?? A, cwd: extra.cwd, timestamp: iso(s), isSidechain: extra.isSidechain,
  message: { content: [{ type: 'tool_use', name: 'Bash', id, input: { command } }] },
});
const result = (id, s, code, extra = {}) => ({
  type: 'user', sessionId: extra.sessionId ?? A, cwd: extra.cwd, timestamp: iso(s),
  message: { content: [{ type: 'tool_result', tool_use_id: id, is_error: code !== 0,
    content: code ? `Exit code ${code}\nboom` : 'ok' }] },
  toolUseResult: { interrupted: false },
});

async function transcript(ctx, cwd, thread, events, tail = '') {
  const dir = path.join(ctx.claudeConfigDir, 'projects', cwd.replace(/[^A-Za-z0-9]/g, '-'));
  await fs.mkdir(dir, { recursive: true });
  const file = path.join(dir, thread + '.jsonl');
  await fs.writeFile(file, events.map((e) => JSON.stringify({ cwd, ...e, cwd: e.cwd ?? cwd })).join('\n') + '\n' + tail);
  return file;
}

const record = (cwd, extra = {}) => ({
  agent: 'claude-code', threadId: A, cwd, status: 'completed', startedMs: t0, finishedMs: t0 + 600_000,
  effortTurns: [], task: 'secret task', ...extra,
});

it('recovers legacy checks from the exact transcript, ignoring noise and truncated lines', async (t) => {
  const { ctx, cwd } = await setup(t);
  await transcript(ctx, cwd, A, [
    { type: 'user', sessionId: A, timestamp: iso(0), message: { content: 'please run npm test' } },
    use('t1', 'npm test', 1), result('t1', 2, 0),
    use('b1', 'cd app && npm run build', 3), result('b1', 4, 1),
    use('x1', 'ls -la', 5), result('x1', 6, 0),
    use('o1', 'go test ./...', 7),
    use('s1', 'pytest', 8, { isSidechain: true }), result('s1', 9, 0),
    use('c1', 'cargo test', 10, { sessionId: B }), result('c1', 11, 0, { sessionId: B }),
    { type: 'api-request-shape', sessionId: A, timestamp: iso(12), shape: { tools: [{ name: 'Bash' }] } },
  ], '{"type":"assistant","sessionId":"' + A + '","message":{"content":[{"type":"tool_use","name":"Bash"');
  const rec = record(cwd);
  const map = await recoverChecks(ctx, [rec]);
  assert.deepEqual(map.get(rec), [
    { kind: 'test', result: 'passed' }, { kind: 'build', result: 'failed' }, { kind: 'test', result: 'unknown' },
  ]);
});

it('skips fully recorded runs and keeps mixed runs strictly before the first validation', async (t) => {
  const { ctx, cwd } = await setup(t);
  await transcript(ctx, cwd, A, [
    use('t1', 'npm test', 10), result('t1', 20, 0),
    use('t2', 'npm test', 99), result('t2', 100, 1),
    use('t3', 'npm run build', 100), result('t3', 101, 0),
    use('t4', 'npm test', 200), result('t4', 201, 1),
  ]);
  const mixed = record(cwd, { effortTurns: [{ at: iso(0) }, { at: iso(100), validation: {} }, { at: iso(150) }] });
  const full = record(cwd, { effortTurns: [{ at: iso(0), validation: {} }] });
  let map = await recoverChecks(ctx, [mixed]);
  assert.deepEqual(map.get(mixed), [{ kind: 'test', result: 'passed' }, { kind: 'test', result: 'unknown' }]);
  map = await recoverChecks(ctx, [full]);
  assert.equal(map.size, 0);
  const legacy = record(cwd, { effortTurns: [{ at: iso(0) }, { at: iso(150) }] });
  map = await recoverChecks(ctx, [legacy]);
  assert.equal(map.get(legacy).length, 4);
});

it('refuses other projects, fallbacks, shared transcripts, links and unreadable logs', async (t) => {
  const { ctx, cwd, home } = await setup(t);
  const events = [use('t1', 'npm test', 1), result('t1', 2, 0)];
  // A colliding project key whose session belongs to another directory.
  const other = path.join(home, 'work-proj');
  await transcript(ctx, cwd, A, events.map((e) => ({ ...e, cwd: other })));
  assert.equal((await recoverChecks(ctx, [record(cwd)])).size, 0);

  await transcript(ctx, cwd, A, events);
  const ok = record(cwd);
  const runs = [
    record(cwd, { fallback: 'codex' }), record(cwd, { agent: 'codex' }), record(cwd, { finishedMs: null }),
    record(cwd, { threadId: '../' + A }), record(cwd, { threadId: B }), record('relative', {}),
  ];
  const map = await recoverChecks(ctx, [ok, ...runs]);
  assert.deepEqual([...map.keys()], [ok]);
  assert.deepEqual(map.get(ok), [{ kind: 'test', result: 'passed' }]);

  const twin = record(cwd);
  assert.equal((await recoverChecks(ctx, [ok, twin])).size, 0);

  // Outside its run window a transcript belongs to someone else.
  const later = record(cwd, { startedMs: t0 + 3_600_000, finishedMs: t0 + 4_000_000 });
  assert.deepEqual((await recoverChecks(ctx, [later])).get(later), []);

  const dir = path.join(ctx.claudeConfigDir, 'projects', cwd.replace(/[^A-Za-z0-9]/g, '-'));
  const linkCwd = path.join(home, 'linked');
  const linkDir = path.join(ctx.claudeConfigDir, 'projects', linkCwd.replace(/[^A-Za-z0-9]/g, '-'));
  await fs.mkdir(linkDir, { recursive: true });
  await fs.symlink(path.join(dir, A + '.jsonl'), path.join(linkDir, A + '.jsonl'));
  assert.equal((await recoverChecks(ctx, [record(linkCwd)])).size, 0);

  await fs.rm(path.join(dir, A + '.jsonl'));
  await fs.mkdir(path.join(dir, A + '.jsonl'));
  assert.equal((await recoverChecks(ctx, [record(cwd)])).size, 0);
  assert.equal((await recoverChecks(ctx, [record(path.join(home, 'missing'))])).size, 0);
});

it('keeps unfinished calls of aborted runs unknown and refreshes when the file changes', async (t) => {
  const { ctx, cwd } = await setup(t);
  const file = await transcript(ctx, cwd, A, [use('t1', 'npm test', 1)]);
  const rec = record(cwd, { status: 'aborted' });
  assert.deepEqual((await recoverChecks(ctx, [rec])).get(rec), [{ kind: 'test', result: 'unknown' }]);
  const again = await recoverChecks(ctx, [rec]);
  assert.deepEqual(again.get(rec), [{ kind: 'test', result: 'unknown' }]);
  await fs.appendFile(file, JSON.stringify({ ...result('t1', 2, 1), cwd }) + '\n');
  assert.deepEqual((await recoverChecks(ctx, [rec])).get(rec), [{ kind: 'test', result: 'failed' }]);
});

it('streams large transcripts with many runs under bounded concurrency', async (t) => {
  const { ctx, cwd } = await setup(t);
  const filler = 'x'.repeat(200_000);
  const events = [];
  for (let i = 0; i < 200; i++) {
    events.push({ type: 'user', sessionId: A, timestamp: iso(i), message: { content: [{ type: 'text', text: filler }] } });
  }
  events.push(use('t1', 'npm test', 300), result('t1', 301, 0));
  await transcript(ctx, cwd, A, events);
  const rec = record(cwd);
  const map = await recoverChecks(ctx, [rec]);
  assert.deepEqual(map.get(rec), [{ kind: 'test', result: 'passed' }]);
});
