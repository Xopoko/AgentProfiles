// Read-only all-time analytics. The unit of observation is either a whole
// report (session) or an explicitly recorded turn, never both in one series.
import fs from 'node:fs/promises';
import path from 'node:path';
import { comparisonKey, periodReports } from './history.mjs';
import { createContext, mapLimit } from './paths.mjs';
import { parallelKey } from './parallel.mjs';
import { enrichWorkers } from './team-metrics.mjs';
import { validationStats } from './validation.mjs';
import { recoverChecks } from './check-archive.mjs';

const LONG_MS = 10 * 60_000;
const UNKNOWN = 'unknown';
const modelOf = model => model ? parallelKey(model, value => value) : UNKNOWN;
const count = (rows, test) => rows.reduce((n, r) => n + Number(Boolean(test(r))), 0);
const sum = values => values.reduce((n, v) => n + v, 0);
const ascending = (a, b) => a - b;
const median = sorted => sorted.length
  ? (sorted[Math.floor(sorted.length / 2)] + sorted[Math.floor((sorted.length - 1) / 2)]) / 2 : null;

function timing(rows) {
  const ms = rows.filter(t => t.status === 'completed' && Number.isFinite(t.ms)).map(t => t.ms).sort(ascending);
  const long = ms.filter(v => v >= LONG_MS);
  return {
    turns: rows.length, completed: count(rows, t => t.status === 'completed'),
    timed: ms.length, activeMs: sum(ms), medianMs: median(ms), p90Ms: ms[Math.ceil(ms.length * .9) - 1] ?? null,
    long: long.length, longMs: sum(long),
    checked: count(rows, t => typeof t.checksPassed === 'boolean'),
    passed: count(rows, t => t.checksPassed === true),
    failedChecks: count(rows, t => t.checksPassed === false && t.status === 'completed'),
  };
}

// Compute medians from individual durations for each supported combination.
// Only aggregates cross IPC, even for an archive with thousands of prompts.
function workGroups(records) {
  const groups = new Map();
  for (const r of records) {
    r.effortTurns.forEach((t, i) => {
      if (!t.status) return;
      const model = modelOf(t.model);
      const phase = t.phase || UNKNOWN;
      const use = !i ? 'first' : t.reused === true ? 'resumed' : t.reused === false ? 'restart' : UNKNOWN;
      const row = { ...t, use };
      for (const m of [null, model]) {
        for (const p of [null, phase]) {
          const key = JSON.stringify([m, p]);
          if (!groups.has(key)) groups.set(key, { model: m, phase: p, rows: [] });
          groups.get(key).rows.push(row);
        }
      }
    });
  }
  const split = (rows, getKey) => Array.from(Map.groupBy(rows, getKey), ([key, items]) => ({ key, ...timing(items) }));
  return Array.from(groups.values(), ({ model, phase, rows }) => ({
    model, phase, ...timing(rows),
    efforts: split(rows, t => t.applied || UNKNOWN),
    reuse: split(rows, t => t.use),
  }));
}

function sessionStats(records) {
  const spans = [], active = [];
  let recorded = 0, followUps = 0, fixes = 0;
  for (const r of records) {
    const turns = r.effortTurns;
    recorded += turns.length;
    followUps += Math.max(0, turns.length - 1);
    fixes += count(turns.slice(1), t => t.phase === 'fix');
    // Keep an identical cohort for both medians. A gap in timing, including
    // on a migration, cannot be estimated from the wall clock.
    if (r.status !== 'completed' || turns.length < 2 || !Number.isFinite(r.durationMs) ||
        !turns.every(t => Number.isFinite(t.ms))) continue;
    const elapsed = sum(turns.map(t => t.ms));
    if (elapsed > r.durationMs) continue;
    spans.push(r.durationMs);
    active.push(elapsed);
  }
  return {
    sessions: records.length, completed: count(records, r => r.status === 'completed'),
    failed: count(records, r => r.status === 'failed'), blocked: count(records, r => r.status === 'blocked'),
    recorded, sessionOnly: count(records, r => !r.effortTurns.length), followUps, fixes,
    paired: spans.length, spanMs: median(spans.sort(ascending)), activeMs: median(active.sort(ascending)),
  };
}

function resourceStats(records) {
  const buckets = new Map();
  function bucket(model) {
    if (!buckets.has(model)) buckets.set(model, {
      model, sessions: 0, measured: 0, partial: false, fresh: null, cached: null, output: null,
      permissionLogs: 0, denials: 0, affected: 0,
    });
    return buckets.get(model);
  }
  for (const r of records) {
    const included = new Set([modelOf(r.model)]), measured = new Set(), logged = new Set(), affected = new Set();
    for (const turn of r.effortTurns) {
      if (turn.model && turn.status && turn.status !== 'unavailable') included.add(modelOf(turn.model));
    }
    // Metrics are cumulative per session and model, even after a handoff.
    // Two effort variants can be one model in the table.
    for (const metric of r.metrics ?? []) {
      const model = modelOf(metric.model);
      included.add(model);
      const b = bucket(model);
      if (metric.usage) {
        measured.add(model);
        for (const key of ['fresh', 'cached', 'output']) {
          if (Number.isFinite(metric.usage[key])) b[key] = (b[key] ?? 0) + metric.usage[key];
          else b.partial = true;
        }
      }
      if (metric.incompleteUsage || metric.usageEstimated) b.partial = true;
      if (Number.isFinite(metric.permissions?.denied)) {
        logged.add(model);
        b.denials += metric.permissions.denied;
        if (metric.permissions.denied) affected.add(model);
      }
    }
    for (const m of included) bucket(m).sessions++;
    for (const m of measured) bucket(m).measured++;
    for (const m of logged) bucket(m).permissionLogs++;
    for (const m of affected) bucket(m).affected++;
  }
  return [...buckets.values()].sort((a, b) => b.sessions - a.sessions);
}

// A skipped candidate, or an unavailable preference before launch, never ran.
// Only consecutive actual assignments to different models count as switches.
function switches(records) {
  const pairs = new Map();
  for (const r of records) {
    let previous;
    for (const event of r.events) {
      if (event.kind !== 'assigned') continue;
      const current = modelOf(event.model);
      if (previous && previous !== UNKNOWN && current !== UNKNOWN && previous !== current) {
        const key = JSON.stringify([previous, current]);
        if (!pairs.has(key)) pairs.set(key, { from: previous, to: current, count: 0, completed: 0 });
        const pair = pairs.get(key);
        pair.count++;
        if (r.status === 'completed') pair.completed++;
      }
      previous = current;
    }
  }
  return [...pairs.values()];
}

// Compare only predictions already saved for the exact report. No API key,
// model, assignment text or network access is needed to read the observations.
async function predictions(ctx, records) {
  const dir = path.join(ctx.orchestrationHome, 'decisions');
  const files = new Set((await fs.readdir(dir, { withFileTypes: true }).catch(() => []))
    .filter(f => f.isFile() && /^[a-f0-9]{8}-\d+\.json$/.test(f.name)).map(f => f.name));
  const paired = records.filter(r => r.orchestrator === 'codex' &&
    r.comparison && r.comparisonV2 && r.comparison.outcome !== 'error' &&
    r.comparisonV2.outcome !== 'error' && r.comparison.defaulted === r.comparisonV2.defaulted);
  const local = await mapLimit(paired, 6, async r => {
    const file = r.id + '-' + r.startedMs + '.json';
    if (!files.has(file)) return;
    try {
      const row = JSON.parse(await fs.readFile(path.join(dir, file), 'utf8'));
      if (row.id !== r.id || row.startedMs !== r.startedMs || row.decision?.status !== 'ok' ||
          row.primary !== r.comparisonV2.primary || typeof row.nonDefault !== 'boolean' ||
          row.nonDefault !== r.comparisonV2.nonDefault) return;
      const choice = row.decision.model;
      if (choice !== null && (typeof choice !== 'string' || !choice.trim())) return;
      return { nonDefault: row.nonDefault, outcome: !choice ? 'abstain' :
        comparisonKey(choice) === comparisonKey(row.primary) ? 'match' : 'different' };
    } catch { return; }
  });
  const stats = (method, rows) => ({
    method, total: rows.length, matched: count(rows, r => r.outcome === 'match'),
    skipped: count(rows, r => r.outcome === 'abstain'),
    nonDefault: count(rows, r => r.nonDefault),
    otherMatched: count(rows, r => r.nonDefault && r.outcome === 'match'),
  });
  const rows = local.filter(Boolean);
  return [
    ...['comparison', 'comparisonV2'].map(key => stats(key, paired.map(r => ({
      outcome: r[key].outcome, nonDefault: r.comparisonV2.nonDefault,
    })))),
    stats('decisions', rows),
    stats('baseline', rows.map(r => ({ ...r, outcome: r.nonDefault ? 'different' : 'match' }))),
  ].filter(r => r.total);
}

function failureCode(r) {
  if (r.status !== 'failed') return null;
  if (/\bINVALID_ARGUMENT\b/i.test(r.failure)) return 'INVALID_ARGUMENT';
  const http = /\b(?:HTTP(?:\/\d(?:\.\d)?)?|status(?: code)?|code)[\s:=]+([45]\d{2})\b/i.exec(r.failure);
  return http && 'HTTP ' + http[1];
}

async function collect(ctx, includeLogs) {
  const now = ctx.now();
  const records = await periodReports(ctx, now, null);
  const [choices, recovered] = await Promise.all([
    predictions(ctx, records), includeLogs ? recoverChecks(ctx, records) : new Map(), enrichWorkers(ctx, records),
  ]);
  const sessions = Array.from(Map.groupBy(records, r => modelOf(r.model)), ([model, rows]) => {
    const codes = rows.map(failureCode).filter(Boolean);
    return {
      model, ...sessionStats(rows),
      errors: Array.from(Map.groupBy(codes, code => code), ([code, list]) => ({ code, count: list.length })),
    };
  }).sort((a, b) => b.sessions - a.sessions);
  const from = records.reduce((min, r) => Math.min(min, r.startedMs ?? r.timestampMs ?? now), now);
  return {
    from: records.length ? new Date(from).toISOString() : null, to: new Date(now).toISOString(),
    totals: sessionStats(records), sessions, work: workGroups(records),
    resources: resourceStats(records), switches: switches(records), predictions: choices,
    validation: validationStats(records, recovered, modelOf),
  };
}

export function createAnalyticsReader(envOpts) {
  const ctx = createContext(envOpts);
  const pending = new Map();
  return ({ includeLogs = true } = {}) => {
    // Share overlapping requests, then recheck the inventory on each refresh.
    if (!pending.has(includeLogs)) {
      pending.set(includeLogs, collect(ctx, includeLogs).finally(() => pending.delete(includeLogs)));
    }
    return pending.get(includeLogs);
  };
}
