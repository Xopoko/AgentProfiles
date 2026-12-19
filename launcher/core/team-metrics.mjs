import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import path from 'node:path';
import { codexMetrics } from './codex-metrics.mjs';
import { createClaudeMetrics } from './worker-metrics.mjs';
import { PHASES } from './jobs.mjs';

const usageFields = ['fresh', 'cached', 'output'];
const accessFields = ['denied', 'recovered', 'unresolved', 'unknown'];
const count = n => Number.isSafeInteger(n) && n >= 0;
const conversation = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;

function add(a, b, fields) {
  if (!b || !fields.some(key => count(b[key]))) return a || null;
  return Object.fromEntries(fields.map(key => [key,
    !count(b[key]) || (a && !count(a[key])) ? null : (a?.[key] ?? 0) + b[key],
  ]));
}

export function mergeMetrics(previous, sample) {
  return {
    usage: add(previous?.usage, sample?.usage, usageFields),
    ...((previous?.usageEstimated || sample?.usageEstimated === true) && { usageEstimated: true }),
    ...((previous?.incompleteUsage || sample?.incompleteUsage === true || !sample?.usage) && { incompleteUsage: true }),
    permissions: add(previous?.permissions, sample?.permissions, accessFields),
  };
}

// Keep different providers separate if a turn migrates. A subagent report
// is cumulative, never add its previous on-disk snapshot a second time.
export function appendMetrics(metrics = [], model, sample) {
  if (!sample?.usage && !sample?.permissions) return metrics;
  const before = metrics.find(m => m.model === model);
  const updated = { model, ...mergeMetrics(before, sample) };
  return before ? metrics.map(m => m === before ? updated : m) : [...metrics, updated];
}

export function parseMetrics(value) {
  if (!value) return;
  try {
    const entries = JSON.parse(value);
    if (!Array.isArray(entries)) return;
    return entries.filter(e => e && typeof e.model === 'string' && e.model.length <= 128)
      .map(e => ({ model: e.model, ...mergeMetrics(null, e) }));
  } catch { return; }
}

const sessions = new Map();
async function claudeSession(file, status) {
  const info = await stat(file);
  const version = `${info.mtimeMs}:${info.size}:${status}`;
  if (sessions.get(file)?.version === version) return sessions.get(file).result;
  const result = (async () => {
    const parser = createClaudeMetrics();
    const lines = createInterface({ input: createReadStream(file), crlfDelay: Infinity });
    for await (const line of lines) {
      // Request blobs replay previous tool results and may include large media.
      if (!/"type"\s*:\s*"(?:user|assistant|cost-state|result)"/.test(line.slice(0, 1500))) continue;
      let event;
      try { event = JSON.parse(line); } catch { continue; }
      if (['user', 'assistant', 'cost-state', 'result'].includes(event.type)) parser.push(event);
    }
    return parser.finish(status);
  })();
  if (sessions.size >= 1000) sessions.delete(sessions.keys().next().value);
  sessions.set(file, { version, result });
  return result;
}

async function enrich(ctx, rec) {
  if (!rec.metrics?.length && rec.agent === 'claude-code' && conversation.test(rec.threadId)
    && rec.cwd && rec.finishedMs && !rec.fallback) {
    // Legacy Claude reports can be recovered from the exact provider session.
    // Never import a transcript path supplied in the text of a report.
    const key = rec.cwd.replace(/[^A-Za-z0-9]/g, '-');
    const file = path.join(ctx.claudeConfigDir, 'projects', key, rec.threadId + '.jsonl');
    const sample = await claudeSession(file, rec.status).catch(() => null);
    if (sample) rec.metrics = appendMetrics([], rec.model, sample);
  }
  if (rec.metrics?.length) Object.assign(rec, rec.metrics.reduce(mergeMetrics, null));
}

function teamOf(team, records, projectOf) {
  const workers = new Map();
  const phases = new Map();
  let reused = 0, followUps = 0, permissions = null;
  for (const rec of records) {
    const follow = rec.effortTurns.slice(1);
    followUps += follow.length;
    if (follow.some(t => t.reused !== false)) reused++;
    for (const turn of rec.effortTurns) {
      if (turn.phase) phases.set(turn.phase, (phases.get(turn.phase) || 0) + 1);
    }
    permissions = add(permissions, rec.permissions, accessFields);
    const samples = rec.metrics?.length ? rec.metrics : [{ model: rec.model }];
    for (const { model, usage, usageEstimated, incompleteUsage } of samples) {
      const worker = workers.get(model) || { model, count: 0, measured: 0, usage: null };
      worker.count++;
      if (usage) {
        worker.measured++;
        if (usageEstimated) worker.usageEstimated = true;
        if (incompleteUsage) worker.incompleteUsage = true;
        worker.usage = add(worker.usage, usage, usageFields);
      }
      workers.set(model, worker);
    }
  }
  const cwd = records[0].cwd;
  return {
    id: team.id, model: team.model, startedAt: team.startedAt, cwd,
    project: cwd ? projectOf(cwd).project : null,
    usage: team.usage, compactions: team.compactions, compactionUsage: team.compactionUsage,
    total: records.length, reused, followUps, permissions, workers: [...workers.values()],
    phases: PHASES.filter(phase => phases.has(phase)).map(phase => ({ phase, count: phases.get(phase) })),
  };
}

// Reuse the same cached CLI measurements without loading primary conversations
// or resolving projects when only subagent totals are needed.
export async function enrichWorkers(ctx, records) {
  let index = 0;
  await Promise.all(Array.from({ length: Math.min(3, records.length) }, async () => {
    while (index < records.length) await enrich(ctx, records[index++]);
  }));
}

export async function enrichHistory(ctx, records, projectOf) {
  if (!records.length) return [];
  const candidates = records.filter(r => r.orchestrator === 'codex');
  const lookup = codexMetrics(ctx, candidates.map(r => ({
    id: r.id, orchestrator: r.orchestrator, cwd: r.cwd, parentThreadId: r.parentThreadId,
    startedAt: new Date(r.timestampMs).toISOString(),
  }))).catch(() => ({ teams: [], parents: {} }));
  await enrichWorkers(ctx, records);
  const { teams, parents } = await lookup;
  const directory = new Map(teams.map(t => [t.id, t]));
  const groups = new Map();
  for (const rec of candidates) {
    const parent = rec.parentThreadId || parents[rec.id];
    if (parent) rec.parentThreadId = parent;
    const id = parent || (rec.teamId && 'session-' + rec.teamId);
    if (!id) continue;
    if (!groups.has(id)) groups.set(id, []);
    groups.get(id).push(rec);
  }
  return Array.from(groups, ([id, runs]) => teamOf(directory.get(id) || {
    id, model: 'Codex', startedAt: new Date(Math.min(...runs.map(r => r.timestampMs))).toISOString(),
    usage: null, compactions: null, compactionUsage: null,
  }, runs, projectOf)).sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt));
}
