// Recovers build and test checks for legacy Claude Code runs from the exact
// local provider transcript. Only Bash command lines and exit statuses are
// read, and only for the turns that predate recorded validation.
import { createReadStream } from 'node:fs';
import { lstat } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import path from 'node:path';
import { classifyCommand, createCommandChecks } from './command-checks.mjs';

const conversation = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
const CACHE_LIMIT = 10_000;
const CONCURRENCY = 3;
const MAX_LINE = 8 * 1024 * 1024;
// Transcript lines are written while the run is live: allow small skew only.
const SLACK_MS = 60_000;
const BASH_USE = /"name"\s*:\s*"Bash"/;
const RESULT_IDS = /"tool_use_id"\s*:\s*"([^"\\]{1,200})"/g;

const cache = new Map();

const hasValidation = (turn) => Boolean(turn && typeof turn === 'object' && turn.validation
  && typeof turn.validation === 'object');

/** Upper bound for legacy events, Infinity when no turn was recorded, null to skip. */
function legacyBound(rec) {
  const turns = Array.isArray(rec.effortTurns) ? rec.effortTurns : [];
  const first = turns.findIndex(hasValidation);
  if (first < 0) return Infinity;
  if (first === 0) return null;
  const at = Date.parse(turns[first].at);
  return Number.isFinite(at) ? at : null;
}

function eligible(rec) {
  return rec && typeof rec === 'object' && rec.agent === 'claude-code' && typeof rec.threadId === 'string'
    && conversation.test(rec.threadId) && typeof rec.cwd === 'string' && path.isAbsolute(rec.cwd)
    && Number.isFinite(rec.finishedMs) && !rec.fallback;
}

const inside = (cwd, root) => cwd === root || cwd.startsWith(root.endsWith(path.sep) ? root : root + path.sep);

async function scan(file, { threadId, cwd, from, until }) {
  const checks = createCommandChecks();
  const open = new Set();
  let project;
  const input = createReadStream(file, { encoding: 'utf8' });
  const lines = createInterface({ input, crlfDelay: Infinity });
  try {
    for await (const line of lines) {
      if (line.length > MAX_LINE) continue;
      // Parse only Bash starts and results of classified starts.
      let wanted = false;
      if (BASH_USE.test(line)) wanted = true;
      else if (open.size && line.includes('tool_use_id')) {
        for (const m of line.matchAll(RESULT_IDS)) if (open.has(m[1])) { wanted = true; break; }
      }
      if (!wanted && project !== undefined) continue;
      if (!wanted && !line.includes('"cwd"')) continue;
      let ev;
      try { ev = JSON.parse(line); } catch { continue; }
      if (!ev || typeof ev !== 'object' || (ev.type !== 'user' && ev.type !== 'assistant')) continue;
      if (ev.sessionId !== threadId || ev.isSidechain === true) continue;
      if (typeof ev.cwd === 'string') {
        // Lossy project keys may collide: the session must belong to this directory.
        if (project === undefined) {
          project = ev.cwd;
          if (project !== cwd) return null;
        }
        if (!inside(ev.cwd, cwd)) continue;
      } else if (project === undefined) continue;
      if (!wanted) continue;
      const at = Date.parse(ev.timestamp);
      if (!Number.isFinite(at) || at < from || at >= until) continue;
      if (!Array.isArray(ev.message?.content)) continue;
      if (ev.type === 'assistant' && ev.isReplay !== true) {
        for (const block of ev.message.content) {
          if (block?.type === 'tool_use' && block.name === 'Bash' && typeof block.id === 'string'
            && classifyCommand(block.input?.command)) open.add(block.id);
        }
      } else if (ev.type === 'user') {
        for (const block of ev.message.content) {
          if (block?.type === 'tool_result') open.delete(block.tool_use_id);
        }
      }
      checks.push(ev);
    }
  } finally {
    lines.close();
    input.destroy();
  }
  if (project === undefined) return null;
  return checks.finish();
}

async function recover(ctx, rec, until) {
  const file = path.join(ctx.claudeConfigDir, 'projects', rec.cwd.replace(/[^A-Za-z0-9]/g, '-'),
    rec.threadId + '.jsonl');
  const info = await lstat(file);
  if (!info.isFile()) return null;
  const started = Number.isFinite(rec.startedMs) ? rec.startedMs : rec.timestampMs;
  const from = Number.isFinite(started) ? started - SLACK_MS : -Infinity;
  const end = Math.min(until, rec.finishedMs + SLACK_MS);
  const key = [file, rec.threadId, rec.cwd, from, end].join('\0');
  const version = `${info.mtimeMs}:${info.size}:${info.ino}`;
  const hit = cache.get(key);
  if (hit?.version === version) {
    cache.delete(key);
    cache.set(key, hit);
    return hit.result;
  }
  const result = scan(file, { threadId: rec.threadId, cwd: rec.cwd, from, until: end }).catch(() => null);
  if (!hit && cache.size >= CACHE_LIMIT) cache.delete(cache.keys().next().value);
  cache.set(key, { version, result });
  return result;
}

/**
 * Build and test outcomes for legacy Claude Code runs, keyed by record object.
 * Runs without a readable, unambiguous transcript are left out.
 */
export async function recoverChecks(ctx, records) {
  const out = new Map();
  if (!ctx?.claudeConfigDir || !Array.isArray(records)) return out;
  const jobs = [];
  const threads = new Map();
  for (const rec of records) {
    if (!eligible(rec)) continue;
    const until = legacyBound(rec);
    if (until === null) continue;
    jobs.push({ rec, until });
    threads.set(rec.threadId, (threads.get(rec.threadId) || 0) + 1);
  }
  // A transcript shared by several reports cannot be attributed to one of them.
  const work = jobs.filter(({ rec }) => threads.get(rec.threadId) === 1);
  let index = 0;
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, work.length) }, async () => {
    while (index < work.length) {
      const { rec, until } = work[index++];
      const checks = await recover(ctx, rec, until).catch(() => null);
      if (checks) out.set(rec, checks.map((c) => ({ kind: c.kind, result: c.result })));
    }
  }));
  return out;
}
