import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import zlib from 'node:zlib';
import { reportHeaders } from './history.mjs';
import { mapLimit, normPathKey, readJsonFile } from './paths.mjs';
import { discoverCodexHomes } from './seed.mjs';

const DEFAULT_LIMIT = 60;
const MAX_LIMIT = 1000;
// Codex splits long threads into <thread>_<segment> files and compresses the ones it no longer writes.
const ROLLOUT = /^(rollout-.{19}-([0-9a-f-]{36})(?:_[0-9a-f-]{36})?)\.jsonl(\.zst)?$/i;
const CHUNK = 64 * 1024;
// The model follows the instructions and tool lists, usually within the first 350 KB.
const HEAD_LIMIT = 512 * 1024;
const TAIL_LIMIT = 64 * 1024;
const INDEX_LIMIT = 4 * 1024 * 1024;
const TITLE_LENGTH = 200;
// Some sessions never get a title, so regular refreshes must not check every report each time.
const REPORTS_MS = 15_000;
const IO_LIMIT = 32;
const READ_LIMIT = 8;
const NO_FOLLOW = constants.O_NOFOLLOW ?? 0;

const text = (value) => typeof value === 'string' && value.trim() ? value.trim() : undefined;
const label = (value) => text(value)?.replace(/\s+/g, ' ').slice(0, TITLE_LENGTH);
const baseName = (dir) => dir.split(/[\\/]+/).filter(Boolean).at(-1) ?? dir;
const parse = (line) => {
  try { return JSON.parse(line.toString('utf8')); } catch { return null; }
};

const realPath = (target) => fs.realpath(target).catch(() => null);
const isRealDir = async (dir) => (await fs.lstat(dir).catch(() => null))?.isDirectory() === true;

// Dirent types describe the entry itself, so symlinks are neither files nor directories here.
async function children(dir) {
  const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
  const visible = entries.filter((entry) => !entry.name.startsWith('.'));
  return {
    dirs: visible.filter((entry) => entry.isDirectory()).map((entry) => path.join(dir, entry.name)),
    files: visible.filter((entry) => entry.isFile()).map((entry) => entry.name),
  };
}

// Files in dir and its subdirectories, down to the given depth.
async function walk(dir, depth) {
  const { dirs, files } = await children(dir);
  const nested = depth > 0 ? await Promise.all(dirs.map((child) => walk(child, depth - 1))) : [];
  return [...files.map((name) => ({ dir, name })), ...nested.flat()];
}

async function codexHomes(ctx) {
  const scheme = await readJsonFile(ctx.schemePath);
  const sources = Array.isArray(scheme?.sources) ? scheme.sources : [];
  const candidates = [
    ctx.codexHome,
    ...sources.map((source) => text(source?.home)).filter((home) => home && path.isAbsolute(home)),
    ...(await discoverCodexHomes(ctx)).map((entry) => entry.home),
  ];
  const homes = new Map();
  for (const home of await Promise.all(candidates.map(realPath))) {
    if (home) homes.set(normPathKey(home, ctx.platform), home);
  }
  return [...homes.values()];
}

async function codexFiles(home) {
  const found = await Promise.all(['sessions', 'archived_sessions'].map(async (folder) => {
    const root = path.join(home, folder);
    if (!await isRealDir(root)) return [];
    return (await walk(root, 3)).flatMap(({ dir, name }) => {
      const match = ROLLOUT.exec(name);
      if (!match) return [];
      return [{
        file: path.join(dir, name), provider: 'codex', home, threadId: match[2].toLowerCase(),
        archived: folder === 'archived_sessions', compressed: Boolean(match[3]),
        // Compressing or archiving a rollout keeps its id.
        key: `codex\n${home}\n${match[1].toLowerCase()}`,
      }];
    });
  }));
  return found.flat();
}

async function claudeFiles(configDir) {
  const home = await realPath(configDir);
  const root = home && path.join(home, 'projects');
  if (!root || !await isRealDir(root)) return [];
  const entry = (dir, name, extra) => {
    const file = path.join(dir, name);
    return { file, provider: 'claude', home, archived: false, compressed: false, key: `claude\n${file}`, ...extra };
  };
  const isLog = (name) => /\.jsonl$/i.test(name);
  const stem = (name) => name.replace(/\.jsonl$/i, '');
  const { dirs } = await children(root);
  const found = await mapLimit(dirs, READ_LIMIT, async (project) => {
    const fallback = path.basename(project);
    const top = await children(project);
    const nested = await mapLimit(top.dirs, READ_LIMIT, async (session) => {
      const agents = path.join(session, 'subagents');
      if (!await isRealDir(agents)) return [];
      return (await walk(agents, 3)).filter(({ name }) => /^agent-.+\.jsonl$/i.test(name)).map(({ dir, name }) =>
        entry(dir, name, {
          threadId: stem(name).slice('agent-'.length), parentThreadId: path.basename(session), fallback,
        }));
    });
    return [
      ...top.files.filter(isLog).map((name) => entry(project, name, { threadId: stem(name), fallback })),
      ...nested.flat(),
    ];
  });
  return found.flat();
}

function absorb(header, record) {
  const payload = record?.payload;
  if (record?.type === 'session_meta' || record?.type === 'turn_context') {
    header.cwd ??= text(payload?.cwd);
    if (record.type === 'turn_context') header.model ??= text(payload?.model);
    else {
      header.title ??= label(payload?.agent_nickname);
      header.parentThreadId ??= text(payload?.parent_thread_id);
    }
    return;
  }
  header.cwd ??= text(record?.cwd);
  const model = record?.attachment?.type === 'model'
    ? record.attachment.identity?.modelId
    : record?.type === 'assistant' ? record.message?.model : undefined;
  if (model !== '<synthetic>') header.model ??= text(model);
}

// Older reports call Claude Code launches native or claude.
const reportProvider = (agent) => agent === 'codex' ? 'codex'
  : ['claude-code', 'claude', 'native'].includes(agent) ? 'claude' : null;
const taskKey = (provider, threadId) => `${provider}\n${threadId.toLowerCase()}`;

// Task titles of AgentProfiles launches, as shown in History. The latest launch of a thread wins.
async function reportTitles(ctx) {
  const latest = new Map();
  for (const { rec } of await reportHeaders(ctx, -Infinity)) {
    const provider = reportProvider(rec.agent);
    const title = label(rec.task);
    if (!provider || !rec.threadId || !title) continue;
    const key = taskKey(provider, rec.threadId);
    const at = rec.timestampMs || 0;
    if (!(latest.get(key)?.at > at)) latest.set(key, { at, title });
  }
  return new Map([...latest].map(([key, { title }]) => [key, title]));
}

function claudeTitle(record) {
  if (record?.type === 'custom-title') return { custom: label(record.customTitle) };
  if (record?.type === 'ai-title') return { ai: label(record.aiTitle) };
  return {};
}

async function openLog(file, ino) {
  const handle = await fs.open(file, constants.O_RDONLY | NO_FOLLOW);
  try {
    const stat = await handle.stat();
    if (stat.isFile() && stat.ino === ino) return handle;
  } catch { /* closed below */ }
  await handle.close();
  return null;
}

async function* chunks(handle) {
  for (let position = 0; ;) {
    const { bytesRead, buffer } = await handle.read(Buffer.allocUnsafe(CHUNK), 0, CHUNK, position);
    if (!bytesRead) return;
    position += bytesRead;
    yield buffer.subarray(0, bytesRead);
  }
}

// Reads the first lines until the folder and model are known.
async function readHead(handle, compressed) {
  const header = {};
  let source = chunks(handle);
  if (compressed) {
    // Node before 22.15 has no zstd: such files are still listed by name.
    if (!zlib.createZstdDecompress) return { ...header, settled: true };
    const input = Readable.from(source);
    source = zlib.createZstdDecompress({ params: { [zlib.constants.ZSTD_d_windowLogMax]: 25 } });
    input.on('error', (err) => source.destroy(err));
    source.on('close', () => input.destroy());
    input.pipe(source);
  }
  let pending = [];
  let total = 0;
  try {
    for await (const chunk of source) {
      total += chunk.length;
      let start = 0;
      for (let end; (end = chunk.indexOf(10, start)) >= 0; start = end + 1) {
        absorb(header, parse(Buffer.concat([...pending, chunk.subarray(start, end)])));
        pending = [];
        if (header.cwd && header.model) return { ...header, settled: true };
      }
      pending.push(chunk.subarray(start));
      if (total >= HEAD_LIMIT) return { ...header, settled: true };
    }
  } catch { /* a damaged file keeps what was read */ }
  // The last line may be complete but not yet terminated.
  if (pending.length) absorb(header, parse(Buffer.concat(pending)));
  return { ...header, settled: false };
}

async function readTail(handle, limit) {
  const { size } = await handle.stat();
  const start = Math.max(0, size - limit);
  const buffer = Buffer.alloc(size - start);
  const { bytesRead } = await handle.read(buffer, 0, buffer.length, start);
  const lines = buffer.subarray(0, bytesRead).toString('utf8').split('\n');
  // The first line is cut unless the whole file was read.
  return start > 0 ? lines.slice(1) : lines;
}

/**
 * Lists local Codex and Claude Code sessions, one item per log file. Listing returns no message text.
 * Only the returned files are opened, and only again after they change.
 * @param {ReturnType<typeof import('./paths.mjs').createContext>} ctx
 */
export function createSessionCatalog(ctx) {
  // Internal entries by file path and by public id.
  let byFile = new Map();
  let byId = new Map();
  const titles = new Map();
  let scanning = null;
  let tasks = null;

  async function scan() {
    const homes = await codexHomes(ctx);
    const found = (await Promise.all([...homes.map(codexFiles), claudeFiles(ctx.claudeConfigDir)])).flat();
    const files = new Map();
    const ids = new Map();
    await mapLimit(found, IO_LIMIT, async (item) => {
      const stat = await fs.lstat(item.file).catch(() => null);
      if (!stat?.isFile()) return;
      const { key, ...details } = item;
      const old = byFile.get(item.file);
      const id = old?.id ?? createHash('sha256').update(key).digest('hex').slice(0, 32);
      const same = old?.ino === stat.ino && stat.size >= old.size;
      files.set(item.file, {
        ...details, id, ino: stat.ino, size: stat.size, updatedAt: Math.trunc(stat.mtimeMs),
        header: same ? old.header : undefined,
      });
    });
    for (const entry of files.values()) {
      const other = ids.get(entry.id);
      // While Codex compresses or archives a rollout, both copies may exist.
      if (!other || entry.updatedAt > other.updatedAt ||
          (entry.updatedAt === other.updatedAt && Number(entry.compressed) < Number(other.compressed))) {
        ids.set(entry.id, entry);
      }
    }
    byFile = files;
    byId = ids;
    return [...ids.values()].sort((a, b) => b.updatedAt - a.updatedAt || (a.id < b.id ? -1 : 1));
  }

  // Parallel callers share one directory pass.
  const refresh = () => scanning ??= scan().finally(() => { scanning = null; });

  async function indexTitles(home) {
    const file = path.join(home, 'session_index.jsonl');
    const stat = await fs.lstat(file).catch(() => null);
    if (!stat?.isFile()) return new Map();
    const stamp = `${stat.ino}:${stat.size}:${stat.mtimeMs}`;
    if (titles.get(home)?.stamp === stamp) return titles.get(home).names;
    const names = new Map();
    const handle = await openLog(file, stat.ino).catch(() => null);
    if (!handle) return names;
    try {
      // Codex appends a line for every rename, so the last one wins.
      for (const line of await readTail(handle, INDEX_LIMIT)) {
        const record = parse(line);
        const name = label(record?.thread_name);
        if (name && typeof record.id === 'string') names.set(record.id.toLowerCase(), name);
      }
      titles.set(home, { stamp, names });
    } catch { /* titles are optional */ } finally {
      await handle.close();
    }
    return names;
  }

  async function loadHeader(entry) {
    const old = entry.header;
    if (old && old.size === entry.size && old.updatedAt === entry.updatedAt) return;
    const next = { ...old, size: entry.size, updatedAt: entry.updatedAt };
    const titled = entry.provider === 'claude' && !entry.parentThreadId;
    if (old?.settled && !titled) {
      entry.header = next;
      return;
    }
    const handle = await openLog(entry.file, entry.ino).catch(() => null);
    if (!handle) return;
    try {
      if (!old?.settled) Object.assign(next, await readHead(handle, entry.compressed));
      if (titled) {
        for (const line of await readTail(handle, TAIL_LIMIT)) {
          if (!/"type":\s*"(?:custom|ai)-title"/.test(line)) continue;
          const { custom, ai } = claudeTitle(parse(line));
          next.customTitle = custom ?? next.customTitle;
          next.aiTitle = ai ?? next.aiTitle;
        }
      }
      entry.header = next;
    } catch { /* the file name and folder still describe it */ } finally {
      await handle.close().catch(() => {});
    }
  }

  // Claude Code keeps a short task label next to each subagent log.
  async function subagentLabel(entry) {
    if (entry.provider !== 'claude' || !entry.parentThreadId || entry.header?.title) return;
    const file = entry.file.replace(/\.jsonl$/i, '.meta.json');
    const stat = await fs.lstat(file).catch(() => null);
    if (!stat?.isFile() || stat.size > CHUNK) return;
    const meta = await readJsonFile(file);
    const title = label(meta?.description) ?? label(meta?.agentType);
    if (title && entry.header) entry.header.title = title;
  }

  function taskTitles() {
    const now = performance.now();
    if (!tasks || now - tasks.at >= REPORTS_MS) {
      const previous = tasks?.titles ?? new Map();
      tasks = { at: now, titles: reportTitles(ctx).catch(() => previous) };
    }
    return tasks.titles;
  }

  function ownTitle({ header, provider, home, threadId }, names) {
    return (provider === 'codex' ? names.get(home)?.get(threadId) : undefined) ??
      header?.customTitle ?? header?.aiTitle ?? header?.title;
  }

  function describe(entry, title) {
    const header = entry.header ?? {};
    return {
      id: entry.id,
      provider: entry.provider,
      threadId: entry.threadId,
      project: header.cwd ? baseName(header.cwd) : entry.fallback ?? '',
      ...(title && { title }),
      ...(header.model && { model: header.model }),
      archived: entry.archived,
      updatedAt: entry.updatedAt,
    };
  }

  return {
    /**
     * Most recently updated sessions first.
     * @param {{ limit?: number, offset?: number, threadId?: string, provider?: 'codex' | 'claude' }} [options]
     */
    async list({ limit, offset, threadId, provider } = {}) {
      const count = Number.isFinite(limit) ? Math.min(MAX_LIMIT, Math.max(1, Math.trunc(limit))) : DEFAULT_LIMIT;
      const start = Number.isSafeInteger(offset) && offset > 0 ? offset : 0;
      const wanted = typeof threadId === 'string' ? threadId.trim().toLowerCase() : null;
      const matching = (await refresh()).filter((entry) =>
        (provider == null || entry.provider === provider) &&
        (wanted === null || entry.threadId.toLowerCase() === wanted));
      const page = matching.slice(start, start + count);
      const homes = [...new Set(page.filter((entry) => entry.provider === 'codex').map((entry) => entry.home))];
      const names = new Map(await Promise.all(homes.map(async (home) => [home, await indexTitles(home)])));
      await mapLimit(page, READ_LIMIT, async (entry) => {
        await loadHeader(entry);
        await subagentLabel(entry);
      });
      const own = page.map((entry) => ownTitle(entry, names));
      const launched = own.every(Boolean) ? null : await taskTitles();
      return {
        sessions: page.map((entry, i) =>
          describe(entry, own[i] ?? launched?.get(taskKey(entry.provider, entry.threadId)))),
        more: matching.length > start + page.length,
      };
    },

    /**
     * The log behind an id from the last list. Paths are never accepted.
     * @param {string} id
     */
    resolve(id) {
      const entry = typeof id === 'string' ? byId.get(id) : undefined;
      if (!entry) return null;
      const { file, provider, threadId, archived, compressed, size, updatedAt, header } = entry;
      const parentThreadId = entry.parentThreadId ?? header?.parentThreadId;
      return {
        id, file, provider, threadId, archived, compressed, size, updatedAt,
        ...(header?.cwd && { cwd: header.cwd }),
        ...(parentThreadId && { parentThreadId }),
      };
    },
  };
}
