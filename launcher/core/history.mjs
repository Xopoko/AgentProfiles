import fs from 'node:fs/promises';
import path from 'node:path';
import { createContext } from './paths.mjs';
import { slugify } from './seed.mjs';

const MAX_SANE_DURATION_MS = 24 * 60 * 60_000;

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
    rawStatus === 'completed'
      ? 'completed'
      : rawStatus === 'failed'
        ? 'failed'
        : rawStatus === 'cut off'
          ? 'cutOff'
          : rawStatus === 'running'
            ? 'running'
            : rawStatus === 'native'
              ? 'native'
              : 'other';

  const updatedRaw = fields.get('Updated');
  const updatedParsed = updatedRaw ? Date.parse(updatedRaw) : NaN;
  const updatedMs = Number.isFinite(updatedParsed) ? updatedParsed : meta.mtimeMs;

  const startedRaw = fields.get('Started');
  const startedParsed = startedRaw ? Date.parse(startedRaw) : NaN;
  let startedMs = null;
  if (Number.isFinite(startedParsed)) {
    startedMs = startedParsed;
  } else if (meta.birthtimeMs > 0 && Number.isFinite(updatedMs) && meta.birthtimeMs <= updatedMs) {
    startedMs = meta.birthtimeMs;
  }

  let durationMs = null;
  if (
    startedMs !== null &&
    Number.isFinite(updatedMs) &&
    updatedMs >= startedMs &&
    updatedMs - startedMs <= MAX_SANE_DURATION_MS &&
    (status === 'completed' || status === 'failed' || status === 'cutOff')
  ) {
    durationMs = updatedMs - startedMs;
  }

  const harnessRaw = (fields.get('Harness') || '').toLowerCase();
  let agent;
  if (harnessRaw) {
    agent = harnessRaw;
  } else {
    const t = (titleAgent || '').toLowerCase();
    if (t === 'gemini') agent = 'antigravity';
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

  const fallback = fields.get('Fallback') || null;
  const usageResets = fields.get('Usage resets') || null;
  const orchestrator = fields.get('Orchestrator') || meta.defaultOrch;
  const cwd = fields.get('Working directory') || null;

  const timestampMs = startedMs ?? updatedMs;

  return {
    id: titleId || meta.id,
    status,
    agent,
    executor,
    model,
    orchestrator,
    account,
    cwd,
    fallback,
    usageResets,
    timestampMs,
    updatedMs,
    durationMs,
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
    cutOff: 0,
    running: 0,
    native: 0,
    fallbacks: 0,
    _durations: [],
  };
}

function addToBucket(bucket, rec) {
  bucket.total++;
  if (rec.status === 'completed') bucket.completed++;
  else if (rec.status === 'failed') bucket.failed++;
  else if (rec.status === 'cutOff') bucket.cutOff++;
  else if (rec.status === 'running') bucket.running++;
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
      cutOff: b.cutOff,
      running: b.running,
      native: b.native,
      fallbacks: b.fallbacks,
      avgMs: dur.avgMs,
      medianMs: dur.medianMs,
    };
  }
  return out;
}

/**
 * Aggregate statistics from subagent reports in both
 * `~/.claude/codex-subagents/reports` and `~/.orchestration/reports`.
 *
 * Reads only the bullet header (first 4KB) of each file in parallel batches for speed.
 *
 * @param {{ days?: number | null } & import('./paths.mjs').CoreContextOptions} [options]
 * @param {import('./paths.mjs').CoreContextOptions} [envOpts]
 */
export async function history(options = {}, envOpts) {
  const ctx = createContext(envOpts ?? options);
  const days = options?.days === undefined ? 7 : options.days;
  const now = ctx.now();
  const cutoffMs = typeof days === 'number' && days > 0 ? now - days * 86_400_000 : null;

  const dirs = [
    { dir: ctx.claudeReportsDir, defaultOrch: 'claude' },
    { dir: ctx.orchestrationReportsDir, defaultOrch: 'codex' },
  ];

  /** @type {Array<{ filePath: string, id: string, defaultOrch: string }>} */
  const files = [];
  for (const { dir, defaultOrch } of dirs) {
    let names;
    try {
      names = await fs.readdir(dir);
    } catch {
      continue;
    }
    for (const name of names) {
      if (name.endsWith('.md')) {
        files.push({ filePath: path.join(dir, name), id: name.slice(0, -3), defaultOrch });
      }
    }
  }

  /** @type {ReturnType<typeof parseReportHeader>[]} */
  const records = [];
  const CONCURRENCY = 64;
  let cursor = 0;

  async function worker() {
    const buf = Buffer.alloc(4096);
    while (cursor < files.length) {
      const item = files[cursor++];
      let fh;
      try {
        const st = await fs.stat(item.filePath);
        // Fast skip if file mtime is far older than cutoff (with 1-day cushion for clock skew)
        if (cutoffMs !== null && st.mtimeMs < cutoffMs - 86_400_000) continue;

        fh = await fs.open(item.filePath, 'r');
        const { bytesRead } = await fh.read(buf, 0, buf.length, 0);
        const headerText = buf.toString('utf8', 0, bytesRead);
        const rec = parseReportHeader(headerText, {
          id: item.id,
          defaultOrch: item.defaultOrch,
          birthtimeMs: st.birthtimeMs,
          mtimeMs: st.mtimeMs,
        });

        if (cutoffMs !== null && (!Number.isFinite(rec.timestampMs) || rec.timestampMs < cutoffMs)) {
          continue;
        }
        records.push(rec);
      } catch {
        // Skip unreadable or vanished files.
      } finally {
        await fh?.close().catch(() => {});
      }
    }
  }

  await Promise.all(
    Array.from({ length: Math.min(CONCURRENCY, files.length) }, () => worker()),
  );

  const byStatus = { completed: 0, failed: 0, cutOff: 0, running: 0, native: 0 };
  const allDurations = [];
  const fallbackByReason = {};
  let fallbackTotal = 0;
  const resetsByAccount = {};
  const resetEvents = [];

  const dayMap = new Map();
  const execMap = new Map();
  const agentMap = new Map();
  const modelMap = new Map();
  const projectMap = new Map();
  const projectOf = await projectResolver(records);

  for (const rec of records) {
    if (rec.cwd) {
      const { project, path: projectPath } = projectOf(rec.cwd);
      const bucket = projectMap.get(projectPath) ?? { project, path: projectPath, total: 0, completed: 0, failed: 0 };
      bucket.total++;
      if (rec.status === 'completed') bucket.completed++;
      if (rec.status === 'failed') bucket.failed++;
      projectMap.set(projectPath, bucket);
    }
    if (rec.status in byStatus) byStatus[rec.status]++;
    if (rec.durationMs !== null) allDurations.push(rec.durationMs);

    if (rec.fallback) {
      fallbackTotal++;
      fallbackByReason[rec.fallback] = (fallbackByReason[rec.fallback] || 0) + 1;
    }

    let reportResetCount = 0;
    if (rec.usageResets) {
      // Format: "Second (reset)" or comma-separated entries
      for (const part of rec.usageResets.split(',').map((s) => s.trim()).filter(Boolean)) {
        reportResetCount++;
        const accName = part.replace(/\s*\([^)]*\)\s*$/, '').trim() || part;
        resetsByAccount[accName] = (resetsByAccount[accName] || 0) + 1;
        resetEvents.push({
          at: Number.isFinite(rec.updatedMs) ? new Date(rec.updatedMs).toISOString() : null,
          id: rec.id,
          detail: part,
        });
      }
    }

    const dayKey = Number.isFinite(rec.timestampMs)
      ? new Date(rec.timestampMs).toISOString().slice(0, 10)
      : 'unknown';

    let day = dayMap.get(dayKey);
    if (!day) {
      day = {
        date: dayKey,
        total: 0,
        completed: 0,
        failed: 0,
        cutOff: 0,
        running: 0,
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
    else if (rec.status === 'cutOff') day.cutOff++;
    else if (rec.status === 'running') day.running++;
    else if (rec.status === 'native') day.native++;
    if (rec.fallback) day.fallbacks++;
    day.resets += reportResetCount;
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

  return {
    days: days ?? null,
    from: cutoffMs !== null ? new Date(cutoffMs).toISOString() : null,
    to: new Date(now).toISOString(),
    total: records.length,
    byStatus,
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
  };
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
