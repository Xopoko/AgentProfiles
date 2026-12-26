import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import zlib from 'node:zlib';
import { createContext } from '../core/paths.mjs';
import { createSessionCatalog } from '../core/session-catalog.mjs';

const START = Date.parse('2026-12-10T10:00:00.000Z');
const uuid = (n) => `00000000-0000-7000-8000-${String(n).padStart(12, '0')}`;
const rollout = (id, segment) => `rollout-2026-12-10T10-00-00-${id}${segment ? `_${segment}` : ''}.jsonl`;
const text = (records) => records.map((record) => JSON.stringify(record) + '\n').join('');
const codex = (id, cwd = '/work/app', extra = {}) => text([
  { type: 'session_meta', payload: { id, cwd, ...extra } },
  { type: 'response_item', payload: { type: 'message', content: 'private words' } },
  { type: 'turn_context', payload: { cwd, model: 'gpt-test' } },
]);
const claude = (cwd = '/work/site') => text([
  { type: 'queue-operation', content: 'private words' },
  { type: 'user', cwd, message: { role: 'user', content: 'private words' } },
  { type: 'attachment', cwd, attachment: { type: 'model', identity: { modelId: 'claude-test' } } },
]);
const zstd = { skip: !zlib.zstdCompressSync && 'this Node has no zstd' };
const links = { skip: process.platform === 'win32' && 'symlinks need extra rights on Windows' };

async function setup(t, env = {}) {
  const home = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'session-catalog-')));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const ctx = createContext({ home, env });
  let minute = 0;
  const write = async (name, content, at = ++minute) => {
    const file = path.join(home, name);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, content);
    const time = new Date(START + at * 60_000);
    await fs.utimes(file, time, time);
    return file;
  };
  return { home, ctx, write, catalog: createSessionCatalog(ctx) };
}
const day = '.codex/sessions/2026/12/10/';

describe('session catalog', () => {
  it('returns nothing without any logs', async (t) => {
    const { catalog } = await setup(t);
    assert.deepEqual(await catalog.list(), { sessions: [], more: false });
    assert.equal(catalog.resolve('missing'), null);
  });

  it('lists both providers, recent first, without message text', async (t) => {
    const { catalog, write } = await setup(t);
    const first = await write(day + rollout(uuid(1)), codex(uuid(1)));
    await write(`.claude/projects/-work-site/${uuid(2)}.jsonl`, claude());
    await write('.codex/archived_sessions/' + rollout(uuid(3)), codex(uuid(3), 'C:\\work\\tool'));
    await write('.codex/session_index.jsonl', text([
      { id: uuid(1), thread_name: 'Old name' }, { id: uuid(1), thread_name: ' New\n name ' },
    ]));
    const { sessions, more } = await catalog.list();
    assert.equal(more, false);
    assert.deepEqual(sessions.map(({ id, ...rest }) => rest), [
      { provider: 'codex', threadId: uuid(3), project: 'tool', model: 'gpt-test', archived: true, updatedAt: START + 180_000 },
      { provider: 'claude', threadId: uuid(2), project: 'site', model: 'claude-test', archived: false, updatedAt: START + 120_000 },
      { provider: 'codex', threadId: uuid(1), project: 'app', title: 'New name', model: 'gpt-test', archived: false, updatedAt: START + 60_000 },
    ]);
    assert.doesNotMatch(JSON.stringify(sessions), /private|\/work|\.jsonl/);
    const found = catalog.resolve(sessions[2].id);
    assert.equal(found.file, first);
    assert.equal(found.provider, 'codex');
    assert.equal(found.cwd, '/work/app');
    assert.equal(found.compressed, false);
  });

  it('limits the page and still finds an old thread exactly', async (t) => {
    const { catalog, write } = await setup(t);
    for (let n = 1; n <= 62; n++) await write(day + rollout(uuid(n)), codex(uuid(n)));
    const page = await catalog.list();
    assert.equal(page.sessions.length, 60);
    assert.equal(page.more, true);
    const last = await catalog.list({ offset: page.sessions.length });
    assert.deepEqual(last.sessions.map(entry => entry.threadId), [uuid(2), uuid(1)]);
    assert.equal(last.more, false);
    assert.equal((await catalog.list({ limit: 1 })).sessions[0].threadId, uuid(62));
    assert.equal((await catalog.list({ limit: 0 })).sessions.length, 1);
    assert.equal((await catalog.list({ limit: Infinity })).sessions.length, 60);
    const all = await catalog.list({ limit: 1e9 });
    assert.equal(all.sessions.length, 62);
    assert.equal(all.more, false);
    const old = await catalog.list({ threadId: uuid(1).toUpperCase(), provider: 'codex', limit: 1 });
    assert.deepEqual(old.sessions.map((item) => item.threadId), [uuid(1)]);
    assert.equal(old.more, false);
    assert.deepEqual((await catalog.list({ threadId: uuid(1), provider: 'claude' })).sessions, []);
    assert.deepEqual((await catalog.list({ threadId: uuid(1).slice(0, 20) })).sessions, []);
  });

  it('keeps every part of a split thread under the thread id', async (t) => {
    const { catalog, write } = await setup(t);
    await write(day + rollout(uuid(1)), codex(uuid(1)));
    await write(day + rollout(uuid(1), uuid(9)), codex(uuid(1)));
    await write(day + 'rollout-notes.jsonl', codex(uuid(5)));
    const { sessions } = await catalog.list({ threadId: uuid(1), provider: 'codex' });
    assert.equal(sessions.length, 2);
    assert.equal(new Set(sessions.map((item) => item.id)).size, 2);
    assert.equal((await catalog.list()).sessions.length, 2);
  });

  it('reads compressed rollouts and keeps the id after compression and archiving', zstd, async (t) => {
    const { catalog, write } = await setup(t);
    const plain = await write(day + rollout(uuid(1)), codex(uuid(1)));
    const { id } = (await catalog.list()).sessions[0];
    const packed = await write('.codex/archived_sessions/' + rollout(uuid(1)) + '.zst',
      zlib.zstdCompressSync(Buffer.from(codex(uuid(1)))), 1);
    // While both copies exist, the plain one is used.
    assert.equal((await catalog.list()).sessions.length, 1);
    assert.equal(catalog.resolve(id).file, plain);
    await fs.rm(plain);
    const { sessions } = await catalog.list();
    assert.equal(sessions[0].id, id);
    assert.equal(sessions[0].archived, true);
    assert.equal(sessions[0].project, 'app');
    assert.equal(sessions[0].model, 'gpt-test');
    assert.equal(catalog.resolve(id).file, packed);
    assert.equal(catalog.resolve(id).compressed, true);
  });

  it('lists every compressed part of a split thread with its own stable id', zstd, async (t) => {
    const { catalog, write } = await setup(t);
    const packed = zlib.zstdCompressSync(Buffer.from(codex(uuid(1))));
    const files = [await write(day + rollout(uuid(1)) + '.zst', packed)];
    for (let n = 101; n <= 130; n++) files.push(await write(day + rollout(uuid(1), uuid(n)) + '.zst', packed));
    await write(day + rollout(uuid(2)), codex(uuid(2)));
    const { sessions } = await catalog.list({ threadId: uuid(1), provider: 'codex' });
    assert.deepEqual(sessions.map((item) => catalog.resolve(item.id).file), files.reverse());
    for (const item of sessions) {
      assert.match(item.id, /^[0-9a-f]{32}$/);
      assert.deepEqual([item.threadId, item.project, item.model], [uuid(1), 'app', 'gpt-test']);
      assert.equal(catalog.resolve(item.id).compressed, true);
    }
    const again = await catalog.list({ threadId: uuid(1), provider: 'codex' });
    assert.deepEqual(again.sessions, sessions);
  });

  it('fills missing titles from task titles of the same thread and harness', async (t) => {
    const { catalog, write } = await setup(t);
    const report = (name, harness, field, thread, task, at = 1) => write(`.orchestration/reports/${name}.md`, [
      `# Claude subagent ${name}`, '', '- Status: completed', `- Harness: ${harness}`, `- Task: ${task}`,
      `- Started: ${new Date(START + at * 60_000).toISOString()}`, `- ${field}: ${thread}`,
      '', '## Task', 'private words', '', '## Answer', 'private words', '',
    ].join('\n'));
    for (const n of [1, 2, 3, 4]) await write(`.claude/projects/-work-site/${uuid(n)}.jsonl`, claude());
    await write(`.claude/projects/-work-site/${uuid(5)}.jsonl`,
      claude() + text([{ type: 'custom-title', customTitle: 'Chosen' }]));
    await write(day + rollout(uuid(6)), codex(uuid(6)));
    await report('new', 'claude-code', 'Claude session', uuid(1), 'Second launch', 9);
    await report('old', 'claude-code', 'Claude session', uuid(1), 'First launch', 1);
    await report('long', 'claude-code', 'Claude session', uuid(2), 'x'.repeat(500));
    await report('other', 'codex', 'Codex thread', uuid(3), 'Wrong harness');
    await report('part', 'claude-code', 'Claude session', uuid(4).slice(0, -1), 'Partial id');
    await report('own', 'claude-code', 'Claude session', uuid(5), 'Not used');
    await report('codex', 'codex', 'Codex thread', uuid(6), 'Codex task');
    const { sessions } = await catalog.list();
    assert.deepEqual(sessions.map((item) => item.title),
      ['Codex task', 'Chosen', undefined, undefined, 'x'.repeat(200), 'Second launch']);
    assert.doesNotMatch(JSON.stringify(sessions), /private/);
  });

  it('checks reports only for missing titles and at most every 15 seconds', async (t) => {
    const { home, catalog, write } = await setup(t);
    let now = 1_000;
    t.mock.method(performance, 'now', () => now);
    let reads = 0;
    const { readdir } = fs;
    t.mock.method(fs, 'readdir', (dir, ...args) => {
      if (dir === path.join(home, '.orchestration/reports')) reads++;
      return readdir(dir, ...args);
    });
    await write(day + rollout(uuid(1)), codex(uuid(1)));
    await write('.codex/session_index.jsonl', text([{ id: uuid(1), thread_name: 'Named' }]));
    await catalog.list();
    assert.equal(reads, 0);
    await write(day + rollout(uuid(2)), codex(uuid(2)));
    await Promise.all([catalog.list(), catalog.list()]);
    assert.equal(reads, 1);
    await write('.orchestration/reports/late.md',
      `# Codex subagent late\n\n- Status: running\n- Harness: codex\n- Task: Late task\n- Codex thread: ${uuid(2)}\n`);
    now += 14_999;
    assert.equal((await catalog.list()).sessions[0].title, undefined);
    assert.equal(reads, 1);
    now += 1;
    assert.equal((await catalog.list()).sessions[0].title, 'Late task');
    assert.equal(reads, 2);
  });

  it('includes configured Codex homes once and ignores relative ones', async (t) => {
    const { home, ctx, write, catalog } = await setup(t);
    await write('.orchestration/scheme.json', JSON.stringify({ sources: [
      { id: 'a', home: path.join(home, 'second') }, { id: 'b', home: ctx.codexHome }, { id: 'c', home: 'relative' }, null,
    ] }));
    await write(day + rollout(uuid(1)), codex(uuid(1)));
    await write('second/sessions/2026/12/10/' + rollout(uuid(2)), codex(uuid(2)));
    await write('second/session_index.jsonl', text([{ id: uuid(2), thread_name: 'Second' }]));
    const { sessions } = await catalog.list();
    assert.deepEqual(sessions.map((item) => [item.threadId, item.title]), [[uuid(2), 'Second'], [uuid(1), undefined]]);
  });

  it('includes extra Codex profiles from AGENTPROFILES_CODEX_HOMES', async (t) => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'session-catalog-homes-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const dir = path.join(root, 'work/sessions/2026/12/10');
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, rollout(uuid(1))), codex(uuid(1)));
    const { catalog } = await setup(t, { AGENTPROFILES_CODEX_HOMES: root });
    assert.equal((await catalog.list()).sessions.length, 1);
  });

  it('lists Claude subagents with their task label and parent', async (t) => {
    const { catalog, write } = await setup(t);
    const dir = `.claude/projects/-work-site/${uuid(1)}`;
    await write(`${dir}.jsonl`, claude() + text([
      { type: 'ai-title', aiTitle: 'Generated' }, { type: 'custom-title', customTitle: 'Chosen' },
    ]));
    await write(`${dir}/subagents/agent-abc.meta.json`, JSON.stringify({ agentType: 'Explore', description: 'Find tests' }));
    await write(`${dir}/subagents/agent-abc.jsonl`, claude());
    await write(`${dir}/tool-results/other.jsonl`, claude());
    const { sessions } = await catalog.list();
    assert.deepEqual(sessions.map((item) => [item.threadId, item.title]), [['abc', 'Find tests'], [uuid(1), 'Chosen']]);
    assert.equal(catalog.resolve(sessions[0].id).parentThreadId, uuid(1));
  });

  it('never follows symlinks and accepts only known ids', links, async (t) => {
    const { home, catalog, write } = await setup(t);
    const real = await write('outside/' + rollout(uuid(1)), codex(uuid(1)));
    await write(day + rollout(uuid(2)), codex(uuid(2)));
    await fs.symlink(real, path.join(home, day, rollout(uuid(1))));
    await fs.symlink(path.join(home, 'outside'), path.join(home, '.codex/sessions/2026/12/11'));
    await fs.symlink(path.join(home, 'outside'), path.join(home, '.codex/archived_sessions'));
    await fs.mkdir(path.join(home, '.claude'), { recursive: true });
    await fs.symlink(path.join(home, 'outside'), path.join(home, '.claude/projects'));
    const { sessions } = await catalog.list();
    assert.deepEqual(sessions.map((item) => item.threadId), [uuid(2)]);
    for (const id of [real, '../outside', uuid(2), '__proto__', null, {}]) assert.equal(catalog.resolve(id), null);
  });

  it('describes damaged and unfinished logs by name, then picks up new lines', async (t) => {
    const { catalog, write } = await setup(t);
    await write('.claude/projects/-work-empty/' + uuid(1) + '.jsonl', '');
    await write(day + rollout(uuid(2)), '{"type":"session_meta","payl');
    const before = (await catalog.list()).sessions;
    assert.deepEqual(before.map((item) => [item.project, item.model]), [['', undefined], ['-work-empty', undefined]]);
    await write(day + rollout(uuid(2)), codex(uuid(2)));
    const after = (await catalog.list()).sessions[0];
    assert.equal(after.id, before[0].id);
    assert.deepEqual([after.project, after.model], ['app', 'gpt-test']);
  });

  it('opens only the returned logs, and not again until they change', async (t) => {
    const { catalog, write } = await setup(t);
    for (let n = 1; n <= 5; n++) await write(day + rollout(uuid(n)), codex(uuid(n)));
    const opened = [];
    const { open } = fs;
    t.mock.method(fs, 'open', (file, ...args) => {
      opened.push(path.basename(file));
      return open(file, ...args);
    });
    await catalog.list({ limit: 2 });
    assert.deepEqual(opened.sort(), [rollout(uuid(4)), rollout(uuid(5))]);
    await catalog.list({ limit: 2 });
    assert.equal(opened.length, 2);
    await write(day + rollout(uuid(5)), codex(uuid(5)) + '{}\n', 9);
    assert.equal((await catalog.list({ limit: 2 })).sessions[0].updatedAt, START + 9 * 60_000);
    // The folder and model are already known, so appended lines need no reading.
    assert.equal(opened.length, 2);
  });

  it('forgets deleted logs', async (t) => {
    const { catalog, write } = await setup(t);
    const file = await write(day + rollout(uuid(1)), codex(uuid(1)));
    const { id } = (await catalog.list()).sessions[0];
    await fs.rm(file);
    assert.deepEqual((await catalog.list()).sessions, []);
    assert.equal(catalog.resolve(id), null);
  });
});
