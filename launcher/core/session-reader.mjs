import fs from 'node:fs/promises';
import { constants } from 'node:fs';
import zlib from 'node:zlib';
import { createContext } from './paths.mjs';
import { createSessionCatalog } from './session-catalog.mjs';
import { createSessionDecoder } from './session-decoder.mjs';

const CHUNK = 256 * 1024;
const PACKED_CHUNK = 64 * 1024;
const MAX_ROW = 16 * 1024 * 1024;
const BATCH = 8 * 1024 * 1024;
const MAX_EVENTS = 256;
// Codex uses 2 MB windows. A file that asks for more than 32 MB is refused.
const WINDOW_LOG = 25;
const TYPES = new Set(['assistant', 'user', 'event_msg', 'response_item', 'session_meta', 'turn_context']);
const ROW_TYPE = /^\s*\{\s*(?:"timestamp"\s*:\s*"[^"]*"\s*,\s*)?(?:"ordinal"\s*:\s*\d+\s*,\s*)?"type"\s*:\s*"([^"]+)"/;

// Large unrelated records (API request blobs, snapshots, etc.) are recognized before parsing.
function unrelated(raw) {
  const type = ROW_TYPE.exec(raw.toString('latin1', 0, 200))?.[1];
  return type !== undefined && !TYPES.has(type);
}

function decode(state, raw, events, final) {
  if (!raw.length) return true;
  if (unrelated(raw)) return final;
  const text = raw.toString();
  try {
    for (const event of state.decoder.decode(JSON.parse(text))) events.set(event.id, event);
    return true;
  } catch {
    if (final && text.trim()) state.partial = true;
    return false;
  }
}

// Keep only unfinished JSON between reads. Never open a path from a tool call.
function consume(state, bytes, events, final = false) {
  if (state.skipping || state.length + bytes.length > MAX_ROW) {
    if (!state.skipping && !unrelated(state.pieces.length ? Buffer.concat(state.pieces, 200) : bytes)) {
      state.partial = true;
    }
    state.skipping = !final;
    state.pieces = [];
    state.length = 0;
    return;
  }
  if (!final) {
    if (bytes.length) {
      state.pieces.push(Buffer.from(bytes));
      state.length += bytes.length;
    }
    return;
  }
  const raw = state.length ? Buffer.concat([...state.pieces, bytes]) : bytes;
  state.pieces = [];
  state.length = 0;
  decode(state, raw, events, true);
}

// A plain log grows, so it is read by offset up to the size seen when it was opened.
function plainSource() {
  const buffer = Buffer.allocUnsafe(CHUNK);
  let offset = 0;
  return {
    final: false,
    async next(file, size) {
      if (offset >= size) return null;
      const { bytesRead } = await file.read(buffer, 0, Math.min(CHUNK, size - offset), offset);
      offset += bytesRead;
      return bytesRead ? buffer.subarray(0, bytesRead) : null;
    },
    done: (size) => offset >= size,
    progress: (size) => size ? offset / size : 1,
    damaged: () => false,
    close() {},
  };
}

// The decompressor stays open between batches, the file does not. Its output is pulled
// chunk by chunk, so a tiny input that expands to gigabytes just waits inside zlib.
function packedSource() {
  const stream = zlib.createZstdDecompress({
    chunkSize: CHUNK, params: { [zlib.constants.ZSTD_d_windowLogMax]: WINDOW_LOG },
  });
  let fed = 0;
  let writing = false;
  let failed = false;
  let wake = () => {};
  for (const name of ['readable', 'end', 'close']) stream.on(name, () => wake());
  stream.on('error', () => { failed = true; wake(); });
  const done = () => failed || stream.readableEnded || stream.destroyed;
  return {
    final: true,
    async next(file, size) {
      // Frames may also carry no output at all, so the input of a batch is limited too.
      const limit = Math.min(size, fed + BATCH);
      for (;;) {
        const chunk = stream.read();
        if (chunk) return chunk;
        if (done()) return null;
        if (!writing && fed < size) {
          if (fed >= limit) return null;
          const buffer = Buffer.allocUnsafe(Math.min(PACKED_CHUNK, limit - fed));
          const { bytesRead } = await file.read(buffer, 0, buffer.length, fed);
          if (done()) return null;
          if (!bytesRead) {
            failed = true;
            return null;
          }
          fed += bytesRead;
          writing = true;
          stream.write(buffer.subarray(0, bytesRead), () => { writing = false; wake(); });
        } else if (!writing && !stream.writableEnded) stream.end();
        await new Promise((resolve) => { wake = resolve; });
      }
    },
    done,
    // Output may still be waiting after the last input byte.
    progress: (size) => done() ? 1 : stream.bytesWritten / (size + 1),
    damaged: (size) => failed || (stream.readableEnded && stream.bytesWritten < size),
    close: () => stream.destroy(),
  };
}

async function batch(file, state, size, signal) {
  const events = new Map();
  for (let total = 0; total < BATCH && events.size < MAX_EVENTS;) {
    const data = await state.source.next(file, size);
    if (signal.aborted) return null;
    if (!data) break;
    total += data.length;
    let at = 0;
    for (let nl; (nl = data.indexOf(10, at)) !== -1; at = nl + 1) {
      consume(state, data.subarray(at, nl), events, true);
    }
    consume(state, data.subarray(at), events);
  }
  if (state.source.damaged(size)) state.partial = true;
  // An exporter may omit the last newline. Don't discard an in-progress write,
  // but nothing is ever added to a compressed log.
  if (state.length && state.source.done(size)) {
    const { final } = state.source;
    if ((final || state.pieces.at(-1).at(-1) === 125) && (decode(state, Buffer.concat(state.pieces), events, final) || final)) {
      state.length = 0;
      state.pieces = [];
    }
  }
  return [...events.values()];
}

// One selected session per window. A cursor is a receipt for the previous batch,
// never a byte offset supplied by the renderer. A lost response restarts the stream.
export function createSessionReader(options) {
  const catalog = createSessionCatalog(createContext(options));
  let current = null;
  let revision = 0;
  let controller = new AbortController();

  function drop() {
    current?.source.close();
    current = null;
  }

  // Codex may have archived or compressed the log since the last list. The id stays the same,
  // and an id that is gone for good is forgotten by the new pass.
  async function locate(id) {
    const entry = catalog.resolve(id);
    if (!entry || await fs.lstat(entry.file).catch(() => null)) return entry;
    await catalog.list({ limit: 1 });
    return catalog.resolve(id);
  }

  async function read(id, cursor, signal) {
    if (signal.aborted) return null;
    let file;
    let result = null;
    try {
      const entry = typeof id === 'string' ? await locate(id) : null;
      // Node before 22.15 has no zstd.
      if (!entry || (entry.compressed && !zlib.createZstdDecompress)) return null;
      const { file: name, provider, compressed } = entry;
      // Reject a directory or link swapped in after discovery, including ancestor links.
      if (await fs.realpath(name) !== name) return null;
      file = await fs.open(name, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      const stat = await file.stat();
      if (!stat.isFile() || signal.aborted) return null;
      const old = current;
      const changed = stat.size !== old?.size || stat.mtimeMs !== old?.mtimeMs;
      // Plain logs grow. Compressed ones are written once, so any change is a new file.
      const reset = !old || old.id !== id || cursor !== old.cursor || old.name !== name || old.ino !== stat.ino ||
        (changed && (compressed || stat.size <= old.size));
      if (reset) {
        drop();
        current = {
          id, name, ino: stat.ino, partial: false, skipping: false, pieces: [], length: 0,
          decoder: createSessionDecoder(provider), source: compressed ? packedSource() : plainSource(),
        };
      }
      const state = current;
      const events = await batch(file, state, stat.size, signal);
      if (!events) return null;
      state.size = stat.size;
      state.mtimeMs = stat.mtimeMs;
      state.cursor = ++revision;
      result = {
        events, reset, cursor: state.cursor, partial: state.partial, progress: state.source.progress(stat.size),
      };
      return result;
    } catch {
      return null;
    } finally {
      if (!result) drop();
      await file?.close().catch(() => {});
    }
  }

  // A new selection can arrive before a previous batch has finished.
  let queue = Promise.resolve();
  return {
    list: catalog.list,
    read(id, cursor) {
      const { signal } = controller;
      const request = queue.then(() => read(id, cursor, signal));
      queue = request.then(() => {}, () => {});
      return request;
    },
    /**
     * Stops running and queued reads (they return null) and frees the selected session.
     * The list is kept, and a later read starts from the beginning with reset.
     * @returns {Promise<void>} settles when no file is open
     */
    close() {
      controller.abort();
      controller = new AbortController();
      drop();
      return queue;
    },
  };
}
