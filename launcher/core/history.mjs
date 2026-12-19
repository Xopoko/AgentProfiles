import { blockedReason } from './task-access.mjs';
import fs from 'node:fs/promises';
import { isDeepStrictEqual } from 'node:util';
import path from 'node:path';
import { createContext, mapLimit } from './paths.mjs';
import { slugify } from './seed.mjs';
import { enrichHistory, parseMetrics } from './team-metrics.mjs';
import { feedbackHistory } from './feedback.mjs';
import { PHASES } from './jobs.mjs';
import { resolveModelAlias } from './route.mjs';
import { isIssue, runMatcher } from './run-search.mjs';
import { parallelKey } from './parallel.mjs';
import { parseValidation } from './validation.mjs';

const MAX_SANE_DURATION_MS = 24 * 60 * 60_000;
const RECENT_RUN_LIMIT = 100;
const ABANDONED_MS = 6 * 60 * 60_000;
const reportCache = new Map();
const CACHE_LIMIT = 10_000;
export const REPORT_HEADER_BYTES = 8192;

const TERMINAL_STATUSES = new Set(['completed', 'blocked', 'failed', 'cutOff']);
const SELECTION_MODES = new Set(['lead', 'smart', 'priority', 'local', 'explicit']);
const ROUTING_EVENT_KINDS = new Set(['assigned', 'skipped', 'fallback', 'failed']);

const toIso = (ms) => Number.isFinite(ms) ? new Date(ms).toISOString() : null;
const dateField = (field) => typeof field === 'string' ? Date.parse(field) : NaN;
const reportText = (value, max = 256) => typeof value === 'string' && value.trim()
  ? value.trim().slice(0, max)
  : null;

function parseEffortTurns(raw) {
  if (!raw) return [];
  let turns;
  try { turns = JSON.parse(raw); } catch { return []; }
  if (!Array.isArray(turns)) return [];
  return turns.flatMap(turn => {
    const at = toIso(dateField(turn?.at));
    if (!at) return [];
    return [{
      at, requested: reportText(turn.requested, 32), applied: reportText(turn.applied, 32),
      model: reportText(turn.model),
      ...(PHASES.includes(turn.phase) && { phase: turn.phase }),
      ...(['completed', 'failed', 'blocked', 'unavailable'].includes(turn.status) && {
        status: turn.status, agent: reportText(turn.agent), source: reportText(turn.source),
        ...(Number.isSafeInteger(turn.ms) && turn.ms >= 0 && turn.ms <= MAX_SANE_DURATION_MS && { ms: turn.ms }),
        ...(typeof turn.checksPassed === 'boolean' && { checksPassed: turn.checksPassed }),
      }),
      ...(typeof turn.reused === 'boolean' && { reused: turn.reused }),
      ...(turn.validation && { validation: parseValidation(turn.validation) }),
      ...(/^[a-f0-9]{8}$/.test(turn.duplicateOf) && { duplicate: true }),
    }];
  });
}

// Long conversations can grow past the normal header buffer. Extend only
// headers containing turn history, stopping before large tasks and answers.
export async function readReportHeader(fh, buf, limit = 4 * 1024 * 1024) {
  let { bytesRead } = await fh.read(buf, 0, buf.length, 0);
  const first = buf.toString('utf8', 0, bytesRead);
  if (bytesRead < buf.length || !first.includes('- Effort turns:') || first.includes('\n## Task')) {
    return { headerText: first, bytesRead };
  }
  const chunks = [Buffer.from(buf)];
  while (bytesRead < limit) {
    const { bytesRead: n } = await fh.read(buf, 0, buf.length, bytesRead);
    if (!n) break;
    chunks.push(Buffer.from(buf.subarray(0, n)));
    bytesRead += n;
    if (n < buf.length || buf.includes('## Task')) break;
  }
  return { headerText: Buffer.concat(chunks).toString('utf8'), bytesRead };
}

export const comparisonKey = model => parallelKey(model, resolveModelAlias);
const abstentions = new Set(['unknown', 'unsupported', 'unavailable', 'tie']);

function parseComparison(raw, selection, version) {
  if (!raw || selection?.mode !== 'smart' || !selection.requestedModel) return;
  let value;
  try { value = JSON.parse(raw); } catch { return; }
  if (value?.version !== version || typeof value.defaulted !== 'boolean') return;
  const model = reportText(value.model);
  if (value.model !== null && (!model || model !== value.model)) return;
  const primary = selection.requestedModel;
  const { defaulted, reason } = value;
  if (reason === 'error' && !model) return { primary, defaulted, outcome: 'error' };
  if (version === 2 || reason !== undefined) {
    if (model ? !['tags', 'history'].includes(reason) : !abstentions.has(reason)) return;
  }
  // Compare model families before the launcher's per-turn effort adjustment.
  const outcome = model === null ? 'abstain' : comparisonKey(model) === comparisonKey(primary) ? 'match' : 'different';
  const signals = Array.isArray(value.signals) && value.signals.filter(s => typeof s === 'string' && /^[a-zA-Z]{1,32}$/.test(s)).slice(0, 16);
  const leaders = Array.isArray(value.leaders) && value.leaders.slice(0, 8).map(s => reportText(s)).filter(Boolean);
  const fallback = version === 2 && reportText(value.fallback);
  return {
    primary, model, defaulted, outcome, ...(reason && { reason }),
    ...(signals?.length && { signals }), ...(leaders?.length && { leaders }),
    ...(fallback && { nonDefault: comparisonKey(fallback) !== comparisonKey(primary) }),
  };
}

function parseRouting(raw) {
  if (!raw) return { selection: null, events: [] };
  let routing;
  try {
    routing = JSON.parse(raw);
  } catch {
    return { selection: null, events: [] };
  }
  const choice = routing?.selection;
  const selection = SELECTION_MODES.has(choice?.mode) ? {
    mode: choice.mode,
    requestedModel: reportText(choice.requestedModel),
    tags: Array.isArray(choice.tags)
      ? [...new Set(choice.tags.map((tag) => reportText(tag, 64)).filter(Boolean))].slice(0, 16)
      : [],
    reason: reportText(choice.reason, 512),
  } : null;
  const events = (Array.isArray(routing?.events) ? routing.events.slice(-8) : []).flatMap((event) => {
    const at = toIso(dateField(event?.at));
    if (!at || !ROUTING_EVENT_KINDS.has(event.kind)) return [];
    const resetsAt = toIso(dateField(event.resetsAt));
    return [{
      at,
      kind: event.kind,
      executor: reportText(event.executor),
      source: reportText(event.source),
      model: reportText(event.model),
      reason: reportText(event.reason, 512),
      resetsAt,
      ...(resetsAt && event.estimated === true && { estimated: true }),
    }];
  });
  return { selection, events };
}

function parseReadOnly(fields) {
  const sandbox = fields.get('Sandbox')?.toLowerCase();
  const readOnly = fields.get('Read only')?.toLowerCase();
  if (sandbox === 'read-only' || readOnly === 'true') return true;
  if (readOnly === 'false' || sandbox === 'workspace-write' || sandbox === 'full access') return false;
  return null;
}

/**
 * Parse only the bullet header of a subagent report markdown file.
 * @param {string} headerText
 * @param {{ id: string, defaultOrch: string, birthtimeMs: number, mtimeMs: number }} meta
 */
export function parseReportHeader(headerText, meta) {
  const taskIdx = headerText.search(/\r?\n## Task\b/);
  const head = taskIdx >= 0 ? headerText.slice(0, taskIdx) : headerText;

  let titleAgent = null;
  let titleId = null;
  const fields = new Map();

  for (const rawLine of head.split(/\r?\n/)) {
    if (!titleAgent) {
      const h = /^#\s+(.+?)\s+subagent\s+(\S+)\s*$/i.exec(rawLine);
      if (h) {
        titleAgent = h[1].trim();
        titleId = h[2].trim();
        continue;
      }
    }
    const m = /^-\s+([^:]+):\s*(.*)$/.exec(rawLine);
    if (m) {
      fields.set(m[1].trim(), m[2].trim());
    }
  }

  const rawStatus = (fields.get('Status') || 'unknown').toLowerCase();
  const status =
    rawStatus === 'completed' || rawStatus === 'blocked'
      ? rawStatus
      : rawStatus === 'failed'
        ? 'failed'
        : rawStatus === 'cut off'
          ? 'cutOff'
          : rawStatus === 'running'
            ? 'running'
            : rawStatus === 'native'
              ? 'native'
              : 'other';

  const updatedParsed = dateField(fields.get('Updated'));
  const updatedMs = Number.isFinite(updatedParsed) ? updatedParsed : meta.mtimeMs;

  const startedParsed = dateField(fields.get('Started'));
  let startedMs = null;
  if (Number.isFinite(startedParsed)) {
    startedMs = startedParsed;
  } else if (meta.birthtimeMs > 0 && Number.isFinite(updatedMs) && meta.birthtimeMs <= updatedMs) {
    startedMs = meta.birthtimeMs;
  }

  const finishedParsed = dateField(fields.get('Finished'));
  const terminal = TERMINAL_STATUSES.has(status);
  const finishedMs = terminal
    ? Number.isFinite(finishedParsed) ? finishedParsed : updatedParsed
    : null;
  const durationEndMs = Number.isFinite(finishedMs) ? finishedMs : updatedMs;
  let durationMs = null;
  if (
    terminal &&
    startedMs !== null &&
    Number.isFinite(durationEndMs) &&
    durationEndMs >= startedMs &&
    durationEndMs - startedMs <= MAX_SANE_DURATION_MS
  ) {
    durationMs = durationEndMs - startedMs;
  }

  const harnessRaw = (fields.get('Harness') || '').toLowerCase();
  let agent;
  if (harnessRaw) {
    agent = harnessRaw;
  } else {
    const t = (titleAgent || '').toLowerCase();
    if (t === 'routing') agent = null;
    else if (t === 'gemini') agent = 'antigravity';
    else if (t === 'copilot') agent = 'copilot';
    else if (t === 'local') agent = 'local';
    else if (t === 'claude') agent = 'native';
    else agent = 'codex';
  }

  const account = fields.get('Account') || null;
  const explicitExecutor = fields.get('Executor');
  let executor;
  if (explicitExecutor) {
    executor = explicitExecutor;
  } else if (agent === 'codex') {
    executor = account ? `codex-${slugify(account)}` : 'codex';
  } else if (agent === 'antigravity') {
    executor = 'agy';
  } else if (agent === 'local') {
    executor = 'qwen';
  } else if (agent === 'native') {
    executor = 'claude';
  } else {
    executor = agent;
  }

  const modelRaw = fields.get('Model');
  const model = modelRaw ? modelRaw.replace(/\s*\(default\)\s*$/i, '').trim() || 'unknown' : 'unknown';

  const routing = parseRouting(fields.get('Routing'));
  const comparison = parseComparison(fields.get('Comparison'), routing.selection, 1);
  const comparisonV2 = parseComparison(fields.get('Comparison v2'), routing.selection, 2);
  const transition = routing.events.find((event) => event.kind === 'fallback');
  const fallback = fields.get('Fallback') || (transition ? transition.reason || 'fallback' : null);
  const usageResets = fields.get('Usage resets') || null;
  const orchestrator = fields.get('Orchestrator') || meta.defaultOrch;
  const cwd = fields.get('Working directory') || null;

  const timestampMs = startedMs ?? updatedMs;

  return {
    id: titleId || meta.id,
    status,
    agent,
    executor,
    explicitExecutor,
    model,
    orchestrator,
    account,
    source: fields.get('Source') || null,
    task: fields.get('Task') || '',
    readOnly: parseReadOnly(fields),
    ...(fields.get('Sandbox')?.toLowerCase() === 'full access' && { fullAccess: true }),
    cwd,
    fallback,
    usageResets,
    threadId: reportText(fields.get('Codex thread') ?? fields.get('Gemini conversation') ??
      fields.get('Copilot session') ?? fields.get('Claude session') ?? fields.get('Session')),
    resume: reportText(/^Continue with `([^`\r\n]+)`\.?\r?$/m.exec(head)?.[1], 512),
    failure: reportText(fields.get('Failure'), 400),
    effort: reportText(fields.get('Effort')),
    effortTurns: parseEffortTurns(fields.get('Effort turns')),
    parentThreadId: reportText(fields.get('Orchestrator thread')),
    teamId: reportText(fields.get('Team')),
    metrics: parseMetrics(fields.get('Metrics')),
    profile: reportText(fields.get('Profile')),
    files: fields.get('Files changed')?.split(', ').filter(Boolean),
    timestampMs,
    updatedMs,
    startedMs,
    finishedMs,
    reportedUpdatedMs: updatedParsed,
    durationMs,
    ...routing,
    ...(comparison && { comparison }),
    ...(comparisonV2 && { comparisonV2 }),
  };
}

// Report headers use historical harness names for native and local launches.
function reportIdentity(rec) {
  let agent = rec.agent;
  if (agent === 'native' || agent === 'claude') agent = 'claude-code';
  else if (agent === 'local') agent = 'copilot';

  return {
    executor: rec.explicitExecutor || (agent === 'claude-code' ? 'claude' : rec.executor),
    agent,
    model: rec.model === 'unknown' ? null : rec.model,
    source: rec.source,
  };
}

export function reportRun(rec) {
  return {
    id: rec.id,
    task: rec.task,
    orchestrator: rec.orchestrator,
    ...reportIdentity(rec),
    account: rec.account,
    startedAt: toIso(rec.startedMs ?? rec.timestampMs),
    finishedAt: toIso(rec.finishedMs),
    updatedAt: toIso(rec.updatedMs),
    durationMs: rec.durationMs,
    cwd: rec.cwd,
    status: rec.status,
    readOnly: rec.readOnly,
    ...(rec.fullAccess && { fullAccess: true }),
    selection: rec.selection,
    ...(rec.comparison && { comparison: rec.comparison }),
    ...(rec.comparisonV2 && { comparisonV2: rec.comparisonV2 }),
    events: rec.events,
    fallback: rec.fallback,
    ...(rec.threadId && rec.threadId !== 'not started yet' && { threadId: rec.threadId }),
    ...(rec.resume && { resume: rec.resume }),
    ...(rec.summary && { summary: rec.summary }),
    ...(rec.failure || (['failed', 'blocked'].includes(rec.status) && rec.summary)
      ? { error: rec.failure || reportText(rec.summary, 400) } : {}),
    ...(rec.effort && { effort: rec.effort }),
    ...(rec.effortTurns?.length && { effortTurns: rec.effortTurns }),
    ...(rec.parentThreadId && { parentThreadId: rec.parentThreadId }),
    ...(rec.usage && { usage: rec.usage }),
    ...(rec.usageEstimated && { usageEstimated: true }),
    ...(rec.incompleteUsage && { incompleteUsage: true }),
    ...(rec.permissions && { permissions: rec.permissions }),
    ...(rec.profile && { profile: rec.profile }),
    ...(rec.files && { files: [...rec.files] }),
  };
}

function computeMedian(sorted) {
  if (sorted.length === 0) return null;
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return Math.round(sorted[mid]);
  return Math.round((sorted[mid - 1] + sorted[mid]) / 2);
}

function summarizeDurations(durations) {
  if (durations.length === 0) return { count: 0, avgMs: null, medianMs: null };
  const sorted = [...durations].sort((a, b) => a - b);
  const sum = sorted.reduce((acc, v) => acc + v, 0);
  return {
    count: sorted.length,
    avgMs: Math.round(sum / sorted.length),
    medianMs: computeMedian(sorted),
  };
}

function makeGroupBucket() {
  return {
    total: 0,
    completed: 0,
    failed: 0,
    blocked: 0,
    cutOff: 0,
    running: 0,
    abandoned: 0,
    native: 0,
    fallbacks: 0,
    _durations: [],
  };
}

function addToBucket(bucket, rec) {
  bucket.total++;
  if (rec.status === 'completed') bucket.completed++;
  else if (rec.status === 'failed') bucket.failed++;
  else if (rec.status === 'blocked') bucket.blocked++;
  else if (rec.status === 'cutOff') bucket.cutOff++;
  else if (rec.status === 'running') bucket.running++;
  else if (rec.status === 'abandoned') bucket.abandoned++;
  else if (rec.status === 'native') bucket.native++;
  if (rec.fallback) bucket.fallbacks++;
  if (rec.durationMs !== null) bucket._durations.push(rec.durationMs);
}

function finalizeBuckets(map) {
  const out = {};
  const entries = [...map.entries()].sort((a, b) => b[1].total - a[1].total || a[0].localeCompare(b[0]));
  for (const [key, b] of entries) {
    const dur = summarizeDurations(b._durations);
    out[key] = {
      total: b.total,
      completed: b.completed,
      failed: b.failed,
      blocked: b.blocked,
      cutOff: b.cutOff,
      running: b.running,
      abandoned: b.abandoned,
      native: b.native,
      fallbacks: b.fallbacks,
      avgMs: dur.avgMs,
      medianMs: dur.medianMs,
    };
  }
  return out;
}

const UNASSIGNED = 'unassigned';

// The machine's local calendar date (YYYY-MM-DD), the day the window shows for a run.
function localDate(ms) {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function excerpt(text, rec, classifyLegacy = false) {
  // Tasks can contain answer templates before the actual response.
  let section;
  for (const match of text.matchAll(/^## (?:Answer|Report)[ \t]*\r?$/gm)) section = match;
  if (!section) return;
  const body = text.slice(section.index + section[0].length).trim();
  const reason = blockedReason(body);
  // Only short legacy reports have their whole answer available during aggregation.
  if (classifyLegacy && reason && rec.status === 'completed') {
    rec.status = 'blocked';
    rec.failure = reason;
  }
  const partial = reason && rec.status === 'blocked' ? body.replace(/^[^\n]*\n?/, '') : body;
  rec.summary = reportText(partial, 600);
}

const inventories = new Map();
const DAY = 86_400_000;

// Only overlap simultaneous scans. The next poll always checks for new files,
// removals and in-place updates, even when directory mtimes have not changed.
async function inventory(ctx, key) {
  const files = [];
  for (const [dir, defaultOrch] of [[ctx.claudeReportsDir, 'claude'], [ctx.orchestrationReportsDir, 'codex']]) {
    const names = await fs.readdir(dir).catch(() => []);
    for (const name of names) {
      if (name.endsWith('.md')) files.push({ filePath: path.join(dir, name), id: name.slice(0, -3), defaultOrch });
    }
  }
  const scanned = await mapLimit(files, 64, async item => {
    const st = await fs.stat(item.filePath).catch(() => null);
    return st?.isFile() ? { ...item, st } : null;
  });
  const entries = scanned.filter(Boolean);
  // Pick a stable working set *before* opening anything. Inserting a scan of
  // 10,001 files one at a time into a 10,000-entry FIFO would evict every hit.
  const hot = entries.length <= CACHE_LIMIT ? entries
    : [...entries].sort((a, b) => b.st.mtimeMs - a.st.mtimeMs).slice(0, CACHE_LIMIT);
  const keep = new Set(hot.map(entry => entry.filePath));
  for (const [file, cached] of reportCache) {
    if (cached.key === key && !keep.has(file)) reportCache.delete(file);
  }
  return { entries, keep };
}

const versionOf = st => [st.ino, st.size, st.mtimeMs, st.ctimeMs].join(':');

async function readHeader({ filePath, id, defaultOrch, st }, buffer) {
  const fh = await fs.open(filePath, 'r');
  try {
    const { bytesRead, headerText } = await readReportHeader(fh, buffer);
    const rec = parseReportHeader(headerText, { id, defaultOrch, birthtimeMs: st.birthtimeMs, mtimeMs: st.mtimeMs });
    const more = st.size > bytesRead;
    if (!more && rec.status !== 'running') excerpt(headerText, rec, true);
    return { filePath, rec, more, version: versionOf(st) };
  } finally {
    await fh.close();
  }
}

// Live status, queue activity and history use the same immutable header. Cache
// the read itself so overlapping requests also open a new report only once.
export async function reportHeaders(ctx, modifiedSince) {
  const key = JSON.stringify([ctx.claudeReportsDir, ctx.orchestrationReportsDir]);
  if (!inventories.has(key)) inventories.set(key, inventory(ctx, key).finally(() => inventories.delete(key)));
  const { entries, keep } = await inventories.get(key);
  const files = entries.filter(item => item.st.mtimeMs >= modifiedSince);
  const buffers = [];
  const headers = await mapLimit(files, 64, (item, slot) => {
    const { st, defaultOrch, filePath } = item;
    const version = defaultOrch + ':' + versionOf(st);
    if (item.pending) return item.pending;
    const hit = reportCache.get(filePath);
    if (hit?.version === version) return hit.header;
    const header = readHeader(item, buffers[slot] ??= Buffer.alloc(REPORT_HEADER_BYTES)).catch(() => {
      // Unreadable or removed between listing and opening. Retry on the next poll.
      if (reportCache.get(filePath)?.header === header) reportCache.delete(filePath);
      return null;
    });
    item.pending = header;
    if (keep.has(filePath)) {
      if (!hit && reportCache.size >= CACHE_LIMIT) reportCache.delete(reportCache.keys().next().value);
      reportCache.set(filePath, { key, version, header });
    }
    return header;
  });
  return headers.filter(Boolean);
}

export async function periodReports(ctx, now, cutoffMs) {
  // Leave one day of tolerance for clock skew between metadata and report times.
  const headers = await reportHeaders(ctx, cutoffMs === null ? -Infinity : cutoffMs - DAY);
  const records = [];
  for (const cached of headers) {
    const { filePath, rec } = cached;
    if (cutoffMs !== null && (!Number.isFinite(rec.timestampMs) || rec.timestampMs < cutoffMs)) continue;
    const abandoned = rec.status === 'running' && now - rec.updatedMs > ABANDONED_MS;
    records.push({ ...rec, status: abandoned ? 'abandoned' : rec.status, filePath, cached });
  }
  return records;
}

const newestFirst = (a, b) =>
  (b.timestampMs || 0) - (a.timestampMs || 0) ||
  (b.updatedMs || 0) - (a.updatedMs || 0) ||
  a.orchestrator.localeCompare(b.orchestrator) ||
  a.id.localeCompare(b.id) || a.filePath.localeCompare(b.filePath);

function resetEntries(rec) {
  // Entries without a suffix predate the explicit outcome field.
  if (!rec.usageResets) return [];
  const events = [];
  for (const detail of rec.usageResets.split(',').map(s => s.trim()).filter(Boolean)) {
    const outcome = /\(([^)]*)\)\s*$/.exec(detail)?.[1].trim();
    if (outcome === undefined || outcome === 'reset') events.push({ at: toIso(rec.updatedMs), id: rec.id, detail });
  }
  return events;
}

// The queue needs recent choices and one day of events, never full answers,
// team transcripts, project discovery or two sets of period statistics.
export async function activity(envOpts) {
  const ctx = createContext(envOpts);
  const now = ctx.now();
  const records = await periodReports(ctx, now, now - 7 * DAY);
  const today = now - DAY;
  const events = records.filter(record => record.timestampMs >= today && record.usageResets)
    .flatMap(resetEntries).sort((a, b) => String(b.at).localeCompare(String(a.at))).slice(0, 12);
  const recentRuns = records.sort(newestFirst).slice(0, RECENT_RUN_LIMIT).flatMap(rec => {
    const current = rec.timestampMs >= today;
    const routed = current && (rec.fallback || rec.events.some(e => e.kind === 'fallback' || e.kind === 'skipped'));
    const choice = rec.status !== 'running' && ['lead', 'smart'].includes(rec.selection?.mode)
      && (rec.selection.reason || rec.selection.tags?.length || rec.comparison);
    if (!routed && !choice) return [];
    return [{
      id: rec.id, status: rec.status, startedAt: toIso(rec.timestampMs),
      ...reportIdentity(rec),
      ...(choice && { task: rec.task, selection: rec.selection, comparison: rec.comparison }),
      ...(routed && { events: rec.events, fallback: rec.fallback }),
    }];
  });
  return structuredClone({ recentRuns, resets: { events } });
}

/**
 * Aggregate statistics from subagent reports in both
 * `~/.claude/codex-subagents/reports` and `~/.orchestration/reports`.
 *
 * Reads headers in parallel, then loads full answers only for the requested page.
 *
 * @param {{ days?: number | null, offset?: number, limit?: number } & import('./paths.mjs').CoreContextOptions} [options]
 * @param {import('./paths.mjs').CoreContextOptions} [envOpts]
 */
export async function history(options = {}, envOpts) {
  const { summary, records } = await readPeriod(options, envOpts);
  return { ...summary, ...await readPage(records, options) };
}

// Locate the last loaded run in the new order. A poll can keep older rows
// only if everything from the page boundary to that run is unchanged.
function refreshThrough(records, previous, id, start) {
  const end = records.findIndex(r => r.id === id) + 1;
  if (!previous || end <= start) return end;
  const oldEnd = previous.findIndex(r => r.id === id) + 1;
  const shift = oldEnd - end;
  if (!start || previous[start - 1 + shift]?.id !== records[start - 1].id) return end;
  for (let i = start; i < end; i++) {
    const a = previous[i + shift];
    const b = records[i];
    if (a.cached !== b.cached || a.status !== b.status || a.parentThreadId !== b.parentThreadId
      || !isDeepStrictEqual(a.metrics, b.metrics)) return end;
  }
  return start;
}

// Each window owns its two latest snapshots. A refresh always takes a fresh
// reading. Paging and filtering use the same ordering as the displayed totals,
// even if a worker finishes concurrently. No report paths cross the bridge.
export function createHistoryReader(envOpts) {
  let sequence = 0;
  const snapshots = new Map();
  return async (options = {}) => {
    const { snapshot, filter, days = 7 } = options;
    const known = snapshots.get(snapshot);
    // Expired pages cannot be joined to the current ordering. Let the client
    // refresh once, without evicting another snapshot for each stale request.
    if (snapshot && !known) return { days, expired: true };
    if (known && known.days === days) {
      return { snapshot, days, ...await readPage(known.records, options) };
    }
    const { summary, records } = await readPeriod({ days }, envOpts);
    const page = await readPage(records, options);
    if (options.through && !filter && !page.runsOffset) {
      const prior = snapshots.get(options.reuse);
      page.refreshThrough = refreshThrough(records, prior?.days === days && prior.records, options.through, page.recentRuns.length);
    }
    const id = ++sequence;
    if (snapshots.size >= 2) snapshots.delete(snapshots.keys().next().value);
    snapshots.set(id, { days, records });
    return { ...(filter ? { days } : summary), snapshot: id, ...page };
  };
}

async function readPage(records, { offset, limit, filter }) {
  const runsOffset = Number.isSafeInteger(offset) ? Math.max(0, offset) : 0;
  const runsLimit = Number.isSafeInteger(limit) ? Math.min(500, Math.max(1, limit)) : RECENT_RUN_LIMIT;
  let matches = records;
  let counts;
  if (filter) {
    // Live rows from the status probe are newer than their on-disk reports.
    const live = new Set(filter.liveIds);
    const match = runMatcher(filter, rec => ({
      ...reportIdentity(rec), status: rec.status === 'running' ? 'stale' : rec.status,
    }));
    const all = records.filter(rec => !live.has(rec.id) && match(rec));
    const issues = all.filter(isIssue);
    counts = { all: all.length, issues: issues.length };
    matches = filter.issues ? issues : all;
  }
  const page = matches.slice(runsOffset, runsOffset + runsLimit);
  const recentRuns = await mapLimit(page, 4, async rec => {
    // Read large answers only for this page, and only from the file version
    // whose metadata is shown. A later update belongs to the next snapshot.
    const cached = rec.cached;
    if (cached.more && TERMINAL_STATUSES.has(rec.status)) {
      let file;
      try {
        file = await fs.open(rec.filePath, 'r');
        const st = await file.stat();
        if (cached.version === versionOf(st)) {
          excerpt(await file.readFile('utf8'), cached.rec);
          cached.more = false;
        }
      } catch {
        // A report may disappear between listing and paging.
      } finally {
        await file?.close().catch(() => {});
      }
    }
    return structuredClone(reportRun({ ...rec, summary: cached.rec.summary }));
  });
  return { runsOffset, runsLimit, total: matches.length, recentRuns, ...(counts && { counts }) };
}

async function readPeriod(options, envOpts) {
  const ctx = createContext(envOpts ?? options);
  const days = options?.days === undefined ? 7 : options.days;
  const now = ctx.now();
  const cutoffMs = typeof days === 'number' && days > 0 ? now - days * DAY : null;

  const records = await periodReports(ctx, now, cutoffMs);

  const byStatus = { completed: 0, failed: 0, blocked: 0, cutOff: 0, running: 0, abandoned: 0, native: 0 };
  const activeIds = [];
  const allDurations = [];
  const fallbackByReason = {};
  let fallbackTotal = 0;
  const counts = () => ({ matched: 0, different: 0, abstained: 0 });
  const pairedCounts = () => ({ ...counts(), defaults: counts(), nonDefault: counts() });
  const tally = (totals, check, nonDefault) => {
    const key = { match: 'matched', different: 'different', abstain: 'abstained' }[check.outcome];
    totals[key]++;
    if (check.defaulted) totals.defaults[key]++;
    if (nonDefault) totals.nonDefault[key]++;
  };
  let comparisons, pairedComparisons;
  const resetsByAccount = {};
  const resetEvents = [];

  const dayMap = new Map();
  const execMap = new Map();
  const agentMap = new Map();
  const modelMap = new Map();
  const projectMap = new Map();
  const projectOf = await projectResolver(records);

  for (const rec of records) {
    const { comparison: v1, comparisonV2: v2 } = rec;
    if (v1 && v1.outcome !== 'error') {
      comparisons ??= { ...counts(), defaults: counts() };
      tally(comparisons, v1);
      if (v2 && v2.outcome !== 'error' && v1.defaulted === v2.defaulted) {
        pairedComparisons ??= { v1: pairedCounts(), v2: pairedCounts() };
        tally(pairedComparisons.v1, v1, v2.nonDefault);
        tally(pairedComparisons.v2, v2, v2.nonDefault);
      }
    }
    if (rec.status === 'running') activeIds.push(rec.id);
    if (rec.cwd) {
      const { project, path: projectPath } = projectOf(rec.cwd);
      const bucket = projectMap.get(projectPath) ?? { project, path: projectPath, total: 0, completed: 0, failed: 0, blocked: 0 };
      bucket.total++;
      if (rec.status === 'completed') bucket.completed++;
      if (rec.status === 'failed') bucket.failed++;
      if (rec.status === 'blocked') bucket.blocked++;
      projectMap.set(projectPath, bucket);
    }
    if (rec.status in byStatus) byStatus[rec.status]++;
    if (rec.durationMs !== null) allDurations.push(rec.durationMs);

    if (rec.fallback) {
      fallbackTotal++;
      fallbackByReason[rec.fallback] = (fallbackByReason[rec.fallback] || 0) + 1;
    }

    const confirmed = resetEntries(rec);
    for (const event of confirmed) {
      const account = event.detail.replace(/\s*\([^)]*\)\s*$/, '').trim() || event.detail;
      resetsByAccount[account] = (resetsByAccount[account] || 0) + 1;
      resetEvents.push(event);
    }

    const dayKey = Number.isFinite(rec.timestampMs) ? localDate(rec.timestampMs) : 'unknown';

    let day = dayMap.get(dayKey);
    if (!day) {
      day = {
        date: dayKey,
        total: 0,
        completed: 0,
        failed: 0,
        blocked: 0,
        cutOff: 0,
        running: 0,
        abandoned: 0,
        native: 0,
        fallbacks: 0,
        resets: 0,
        byExecutor: {},
        byAgent: {},
        byModel: {},
      };
      dayMap.set(dayKey, day);
    }
    day.total++;
    if (rec.status === 'completed') day.completed++;
    else if (rec.status === 'failed') day.failed++;
    else if (rec.status === 'blocked') day.blocked++;
    else if (rec.status === 'cutOff') day.cutOff++;
    else if (rec.status === 'running') day.running++;
    else if (rec.status === 'abandoned') day.abandoned++;
    else if (rec.status === 'native') day.native++;
    if (rec.fallback) day.fallbacks++;
    day.resets += confirmed.length;

    // Claude may write a run before there is an executor, including when
    // every candidate was rejected. Count the run in the day's series as
    // unassigned without attributing work to an agent or model.
    if (!rec.agent) {
      day.byExecutor[UNASSIGNED] = (day.byExecutor[UNASSIGNED] || 0) + 1;
      continue;
    }

    day.byExecutor[rec.executor] = (day.byExecutor[rec.executor] || 0) + 1;
    day.byAgent[rec.agent] = (day.byAgent[rec.agent] || 0) + 1;
    day.byModel[rec.model] = (day.byModel[rec.model] || 0) + 1;

    if (!execMap.has(rec.executor)) execMap.set(rec.executor, makeGroupBucket());
    addToBucket(execMap.get(rec.executor), rec);

    if (!agentMap.has(rec.agent)) agentMap.set(rec.agent, makeGroupBucket());
    addToBucket(agentMap.get(rec.agent), rec);

    if (!modelMap.has(rec.model)) modelMap.set(rec.model, makeGroupBucket());
    addToBucket(modelMap.get(rec.model), rec);
  }

  const byDay = [...dayMap.values()].sort((a, b) => a.date.localeCompare(b.date));
  resetEvents.sort((a, b) => String(b.at ?? '').localeCompare(String(a.at ?? '')));
  records.sort(newestFirst);
  const [teams, feedback] = await Promise.all([
    enrichHistory(ctx, records, projectOf), feedbackHistory(ctx, cutoffMs, now),
  ]);
  const summary = {
    days: days ?? null,
    from: cutoffMs !== null ? new Date(cutoffMs).toISOString() : null,
    to: new Date(now).toISOString(),
    byStatus,
    ...(comparisons && { comparisons }),
    ...(pairedComparisons && { pairedComparisons }),
    ...(feedback && { feedback }),
    duration: summarizeDurations(allDurations),
    fallbacks: {
      total: fallbackTotal,
      byReason: fallbackByReason,
    },
    resets: {
      total: resetEvents.length,
      byAccount: resetsByAccount,
      events: resetEvents,
    },
    byDay,
    byExecutor: finalizeBuckets(execMap),
    byAgent: finalizeBuckets(agentMap),
    byModel: finalizeBuckets(modelMap),
    byProject: [...projectMap.values()].sort((a, b) => b.total - a.total || a.project.localeCompare(b.project)),
    activeIds,
    teams,
  };
  return { records, summary };
}

// A report's folder grouped by its project: the nearest folder with .git, with
// agent worktrees (.claude/worktrees/...) counted under the repository they came from.
async function projectResolver(records) {
  const roots = new Map();
  const rootOf = async (folder) => {
    if (roots.has(folder)) return roots.get(folder);
    let root = folder;
    for (let dir = folder; ; dir = path.dirname(dir)) {
      if (await fs.stat(path.join(dir, '.git')).then(() => true, () => false)) { root = dir; break; }
      if (path.dirname(dir) === dir) break;
    }
    roots.set(folder, root);
    return root;
  };
  const resolved = new Map();
  for (const cwd of new Set(records.map((rec) => rec.cwd).filter(Boolean))) {
    const folder = cwd.replace(/[\\/]\.claude[\\/]worktrees[\\/].*$/i, '');
    const root = await rootOf(folder);
    resolved.set(cwd, { project: path.basename(root) || root, path: root });
  }
  return (cwd) => resolved.get(cwd);
}
