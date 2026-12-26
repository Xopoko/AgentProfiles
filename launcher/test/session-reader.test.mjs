import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import zlib from 'node:zlib';
import { createSessionReader } from '../core/session-reader.mjs';

const THREAD = '00000000-0000-7000-8000-000000000001';
const DAY = '.codex/sessions/2026/12/10/';
const LOG = `${DAY}rollout-2026-12-10T10-00-00-${THREAD}.jsonl`;
const at = '2026-12-10T10:00:00.000Z';
const row = (type, payload, extra) => JSON.stringify({ timestamp: at, ...extra, type, payload }) + '\n';
const call = (id) => row('response_item', {
  type: 'function_call', call_id: id, name: 'exec_command', arguments: JSON.stringify({ cmd: 'npm test' }),
});
const ids = (batch) => batch.events.map((event) => event.id);
const pack = (text) => zlib.zstdCompressSync(Buffer.from(text));
const zstd = { skip: !zlib.zstdCompressSync && 'this Node has no zstd' };
const links = { skip: process.platform === 'win32' && 'symlinks need extra rights on Windows' };

async function setup(t, content, name = LOG) {
  const home = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'session-reader-')));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const file = path.join(home, name);
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, content);
  const reader = createSessionReader({ home, env: {} });
  t.after(() => reader.close());
  const { id } = (await reader.list()).sessions[0];
  return { home, file, reader, id };
}

// Reads to the end like the app does.
async function readAll(reader, id, cursor) {
  const result = { events: [], batches: 0, progress: 0 };
  while (result.progress < 1) {
    const batch = await reader.read(id, cursor);
    assert.ok(batch.progress >= result.progress && batch.progress <= 1);
    assert.equal(batch.reset, cursor === undefined);
    cursor = batch.cursor;
    result.events.push(...batch.events);
    Object.assign(result, { cursor, progress: batch.progress, partial: batch.partial, batches: result.batches + 1 });
  }
  return result;
}

// Counts files that are still open.
function trackFiles(t, onOpen) {
  const { open } = fs;
  const files = { opened: 0, left: 0 };
  t.mock.method(fs, 'open', async (...args) => {
    const handle = await open(...args);
    files.opened++;
    files.left++;
    const close = handle.close.bind(handle);
    handle.close = () => { files.left--; return close(); };
    onOpen?.();
    return handle;
  });
  return files;
}

describe('session reader', () => {
  it('returns only new rows of a live log, including split ones', async (t) => {
    const { file, reader, id } = await setup(t, call('a'));
    const first = await reader.read(id);
    assert.deepEqual([ids(first), first.reset, first.progress, first.partial], [['a'], true, 1, false]);
    const idle = await reader.read(id, first.cursor);
    assert.deepEqual([ids(idle), idle.reset, idle.progress], [[], false, 1]);

    const text = call('b');
    const cut = text.indexOf('}') + 1; // looks finished, but is not
    await fs.appendFile(file, text.slice(0, cut));
    const half = await reader.read(id, idle.cursor);
    assert.deepEqual([ids(half), half.partial], [[], false]);
    await fs.appendFile(file, text.slice(cut, -1));
    const whole = await reader.read(id, half.cursor);
    assert.deepEqual(ids(whole), ['b']); // no newline yet
    await fs.appendFile(file, '\n' + call('c'));
    const last = await reader.read(id, whole.cursor);
    assert.deepEqual([ids(last), last.reset, last.partial], [['c'], false, false]);
  });

  it('keeps multibyte text that spans two reads', async (t) => {
    const patch = '*** Begin Patch\n*** Add File: /work/ж.txt\n+жж\n*** End Patch';
    const text = Buffer.from(row('response_item', { type: 'custom_tool_call', call_id: 'a', name: 'apply_patch', input: patch }));
    const cut = text.indexOf(0xd0) + 1;
    const { file, reader, id } = await setup(t, text.subarray(0, cut));
    const { cursor } = await reader.read(id);
    await fs.appendFile(file, text.subarray(cut));
    assert.equal((await reader.read(id, cursor)).events[0].path, '/work/ж.txt');
  });

  it('starts again after a lost cursor, truncation, rewrite or replacement', async (t) => {
    const { file, reader, id } = await setup(t, call('a') + call('b'));
    let batch = await reader.read(id);
    const again = async (expected, cursor = batch.cursor) => {
      batch = await reader.read(id, cursor);
      assert.deepEqual([ids(batch), batch.reset], [expected, true]);
    };
    await again(['a', 'b'], batch.cursor - 1);
    await fs.writeFile(file, call('c'));
    await again(['c']);
    await fs.writeFile(file, call('d'));
    await fs.utimes(file, new Date(), new Date(Date.now() + 5000));
    await again(['d']);
    await fs.writeFile(`${file}.new`, call('e') + call('f'));
    await fs.rename(`${file}.new`, file);
    await again(['e', 'f']);
  });

  it('skips broken and oversized rows and keeps reading', async (t) => {
    const { reader, id } = await setup(t, 'null\n[]\n7\n\r\n' + call('a'));
    const fine = await reader.read(id);
    assert.deepEqual([ids(fine), fine.partial], [['a'], false]);
    const broken = await setup(t, '{"type":\n' + call('a'));
    const batch = await broken.reader.read(broken.id);
    assert.deepEqual([ids(batch), batch.partial], [['a'], true]);

    const big = 'x'.repeat(17 * 1024 * 1024);
    for (const [type, partial] of [['response_item', true], ['world_state', false]]) {
      const { reader, id } = await setup(t, row(type, { big }, { ordinal: 5 }) + call('b'));
      const all = await readAll(reader, id);
      assert.deepEqual([ids(all), all.partial], [['b'], partial], type);
      assert.ok(all.batches > 2);
    }
  });

  it('uses the session folder for relative paths', async (t) => {
    const patch = '*** Begin Patch\n*** Add File: a.txt\n+a\n*** End Patch';
    const { reader, id } = await setup(t, row('turn_context', { cwd: '/work/app' }) +
      row('response_item', { type: 'custom_tool_call', call_id: 'a', name: 'apply_patch', input: patch }));
    assert.equal((await reader.read(id)).events[0].path, path.resolve('/work/app', 'a.txt'));
  });

  it('reads nothing but listed logs', async (t) => {
    const { file, reader } = await setup(t, call('a'));
    for (const id of [file, '../x', '__proto__', '', null, undefined, {}, 1]) assert.equal(await reader.read(id), null);
  });

  it('refuses links swapped in after listing', links, async (t) => {
    const { home, file, reader, id } = await setup(t, call('a'));
    await fs.rename(file, path.join(home, 'moved'));
    await fs.symlink(path.join(home, 'moved'), file);
    assert.equal(await reader.read(id), null);
    await fs.rm(file);
    await fs.rename(path.join(home, 'moved'), file);
    assert.deepEqual(ids(await reader.read(id)), ['a']);
    await fs.rename(path.dirname(file), path.join(home, 'day'));
    await fs.symlink(path.join(home, 'day'), path.dirname(file));
    assert.equal(await reader.read(id), null);
  });

  it('returns null for a deleted log', async (t) => {
    const { file, reader, id } = await setup(t, call('a'));
    const { cursor } = await reader.read(id);
    await fs.rm(file);
    assert.equal(await reader.read(id, cursor), null);
    assert.equal(await reader.read(id), null);
  });

  it('stops running and queued reads on close, and can be used again', async (t) => {
    let onOpen;
    const { reader, id } = await setup(t, call('a'));
    const files = trackFiles(t, () => onOpen?.());
    const { cursor } = await reader.read(id);
    onOpen = () => { onOpen = null; reader.close(); };
    assert.deepEqual(await Promise.all([reader.read(id, cursor), reader.read(id)]), [null, null]);
    await reader.close();
    assert.equal(files.left, 0);
    const batch = await reader.read(id, cursor);
    assert.deepEqual([ids(batch), batch.reset], [['a'], true]);
  });

  describe('compressed', zstd, () => {
    it('continues a plain log after compression, with or without a last newline', async (t) => {
      const { file, reader, id } = await setup(t, call('a'));
      const { cursor } = await reader.read(id);
      await fs.writeFile(`${file}.zst`, pack(call('a') + call('b').trimEnd()));
      await fs.rm(file);
      const batch = await reader.read(id, cursor);
      assert.deepEqual([ids(batch), batch.reset, batch.partial, batch.progress], [['a', 'b'], true, false, 1]);
      const idle = await reader.read(id, batch.cursor);
      assert.deepEqual([ids(idle), idle.reset, idle.progress], [[], false, 1]);
      await fs.writeFile(`${file}.zst`, pack(call('a') + call('b') + call('c')));
      const next = await reader.read(id, idle.cursor);
      assert.deepEqual([ids(next), next.reset], [['a', 'b', 'c'], true]);
    });

    it('spreads a tiny file that expands a lot over bounded batches', async (t) => {
      const packed = pack(row('world_state', { big: 'x'.repeat(100 * 1024 * 1024) }) + call('a'));
      assert.ok(packed.length < 64 * 1024);
      const { reader, id } = await setup(t, packed, `${LOG}.zst`);
      const files = trackFiles(t);
      const all = await readAll(reader, id);
      assert.deepEqual([ids(all), all.partial], [['a'], false]);
      assert.ok(all.batches >= 12, `${all.batches} batches`);
      assert.equal(files.left, 0);
    });

    it('stops a compressed read half way', async (t) => {
      const { reader, id } = await setup(t, pack(call('a') + ' '.repeat(40 * 1024 * 1024)), `${LOG}.zst`);
      const files = trackFiles(t);
      const first = await reader.read(id);
      assert.ok(first.progress < 1);
      const running = reader.read(id, first.cursor);
      await new Promise(setImmediate);
      await reader.close();
      assert.equal(await running, null);
      assert.equal(files.left, 0);
      const batch = await reader.read(id, first.cursor);
      assert.deepEqual([ids(batch), batch.reset], [['a'], true]);
    });

    it('keeps what a damaged file still holds, and finishes', async (t) => {
      const text = Array.from({ length: 5000 }, (_, i) => call(`call-${i}-${Math.random()}`)).join('');
      const packed = pack(text);
      const cases = {
        cut: packed.subarray(0, packed.length >> 1),
        trailing: Buffer.concat([pack(call('a')), Buffer.from('garbage')]),
        'cut row': pack(call('a') + call('b').slice(0, 60)),
      };
      for (const [name, content] of Object.entries(cases)) {
        const { reader, id } = await setup(t, content, `${LOG}.zst`);
        const all = await readAll(reader, id);
        assert.ok(all.events.length > 0, name);
        assert.equal(all.partial, true, name);
      }
      for (const content of ['', 'not zstd']) {
        const { reader, id } = await setup(t, content, `${LOG}.zst`);
        const all = await readAll(reader, id);
        assert.deepEqual([ids(all), all.partial], [[], true]);
      }
    });

    it('is refused when Node has no zstd', async (t) => {
      const { reader, id } = await setup(t, pack(call('a')), `${LOG}.zst`);
      const original = Object.getOwnPropertyDescriptor(zlib, 'createZstdDecompress');
      t.after(() => Object.defineProperty(zlib, 'createZstdDecompress', original));
      Object.defineProperty(zlib, 'createZstdDecompress', { ...original, value: undefined });
      assert.equal(await reader.read(id), null);
    });
  });
});
