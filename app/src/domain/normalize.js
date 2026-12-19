import { ISSUE_STATUSES } from '../../../launcher/core/run-search.mjs';
import { AGENT_META, KNOWN_MODELS, inferModelVendor } from './catalog.js';
import { shortFolderName } from './format.js';
import { locale, t } from '../i18n/index.js';
import { fallbackText, isLimitReason, reasonText } from './reasons.js';

function isNestedAgentModelMap(obj) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return false;
  const values = Object.values(obj);
  if (!values.length) return false;
  // Core shape: models[agentId][sourceId] = Array<Model>
  return values.some(
    (v) =>
      v &&
      typeof v === 'object' &&
      !Array.isArray(v) &&
      Object.values(v).some((arr) => Array.isArray(arr))
  );
}

function vendorFromSourceOrId(sourceId, modelId, agentId) {
  const s = String(sourceId || '').toLowerCase();
  if (s.includes('openai')) return 'openai';
  if (s.includes('anthropic') || s.includes('claude')) return 'anthropic';
  if (s.includes('google') || s.includes('gemini')) return 'google';
  if (s.includes('strata') || s.includes('ollama') || s.includes('local')) return 'local';
  if (agentId === 'codex') return 'openai';
  if (agentId === 'claude-code' && modelId !== 'local') return 'anthropic';
  return inferModelVendor(modelId);
}

export function normalizeCatalog(raw) {
  const agentsRaw = raw?.agents;
  let agents = [];
  if (Array.isArray(agentsRaw)) {
    agents = agentsRaw.filter((a) => a && typeof a === 'object' && a.id).map((a) => ({
      id: a.id,
      name: a.name || a.label || AGENT_META[a.id]?.label || a.id,
      installed: Boolean(a.installed ?? a.path ?? a.version),
      version: a.version || null,
      path: a.path || null,
      vendors: a.vendors || AGENT_META[a.id]?.vendors || null,
    }));
  } else if (agentsRaw && typeof agentsRaw === 'object') {
    agents = Object.entries(agentsRaw).map(([id, a]) => ({
      id,
      name: a?.name || a?.label || AGENT_META[id]?.label || id,
      installed: Boolean(a?.installed ?? a?.path ?? a?.version),
      version: a?.version || null,
      path: a?.path || null,
      vendors: a?.vendors || AGENT_META[id]?.vendors || null,
    }));
  }
  const probed = agents.length > 0;
  if (!probed) {
    agents = Object.values(AGENT_META).map((a) => ({
      id: a.id,
      name: a.label,
      installed: false,
      version: null,
      path: null,
      vendors: a.vendors,
    }));
  }
  agents.sort((a, b) => Number(b.installed) - Number(a.installed) || a.name.localeCompare(b.name, locale()));

  const modelsRaw = raw?.models;
  const modelsByAgentSource = {};
  const modelMap = new Map();

  const registerModel = (item, agentId = null, sourceId = null) => {
    const id = typeof item === 'string' ? item : item?.id;
    if (!id) return;
    const known = KNOWN_MODELS.find((k) => k.id === id);
    const ownLabel = typeof item === 'object' && (item.name || item.label || item.displayName);
    const vendor =
      (typeof item === 'object' && item.vendor) ||
      known?.vendor ||
      vendorFromSourceOrId(sourceId, id, agentId);
    const efforts =
      (typeof item === 'object' && Array.isArray(item.efforts) && item.efforts.length
        ? item.efforts
        : known?.efforts) || [];
    const hidden = Boolean(typeof item === 'object' && item.hidden);

    const existing = modelMap.get(id);
    if (!existing) {
      modelMap.set(id, {
        id,
        get label() { return ownLabel || known?.label || id; },
        vendor: vendor === 'strata' || vendor === 'ollama' ? 'local' : vendor,
        efforts,
        hidden,
        agents: agentId ? [agentId] : (typeof item === 'object' && Array.isArray(item.agents) ? item.agents : known?.agents || null),
      });
    } else {
      if (!hidden) existing.hidden = false;
      if (efforts.length > existing.efforts.length) existing.efforts = efforts;
      if (agentId) {
        if (!Array.isArray(existing.agents)) existing.agents = [agentId];
        else if (!existing.agents.includes(agentId)) existing.agents.push(agentId);
      }
    }
  };

  if (Array.isArray(modelsRaw)) {
    for (const m of modelsRaw) registerModel(m);
  } else if (isNestedAgentModelMap(modelsRaw)) {
    for (const [agentId, bySource] of Object.entries(modelsRaw)) {
      if (!bySource || typeof bySource !== 'object') continue;
      modelsByAgentSource[agentId] = {};
      for (const [sourceId, list] of Object.entries(bySource)) {
        if (!Array.isArray(list)) continue;
        modelsByAgentSource[agentId][sourceId] = list.filter((m) => m && typeof m === 'object' && m.id).map((m) => {
          registerModel(m, agentId, sourceId);
          return {
            id: m.id,
            label: m.name || m.label || m.displayName || m.id,
            efforts: Array.isArray(m.efforts) ? m.efforts : [],
            hidden: Boolean(m.hidden),
          };
        });
      }
    }
  } else if (modelsRaw && typeof modelsRaw === 'object') {
    for (const [id, m] of Object.entries(modelsRaw)) {
      registerModel({ id, ...(typeof m === 'object' ? m : {}) });
    }
  }

  let models = [...modelMap.values()];
  if (!models.length) {
    models = KNOWN_MODELS.map((m) => ({ ...m, get label() { return m.label; } }));
  }

  const sourcesRaw = raw?.sources;
  let sources = [];
  if (Array.isArray(sourcesRaw)) {
    sources = sourcesRaw.filter((s) => s && typeof s === 'object').map((s) => ({ ...s }));
  } else if (sourcesRaw && typeof sourcesRaw === 'object') {
    sources = Object.entries(sourcesRaw).map(([id, s]) => ({ id, ...s }));
  }

  // Keep the index already built by registerModel for lookups in large pickers.
  const modelsById = modelMap.size ? modelMap : new Map(models.map(model => [model.id, model]));
  return { agents, probed, models, modelsById, modelsByAgentSource, sources };
}

// Keep the inspector in sync with a freshly queried login, including models
// that haven't made it into the CLI's on-disk cache yet.
export function withAccountModels(catalog, sourceId, { agent, models }) {
  const fresh = normalizeCatalog({ models: { [agent]: { [sourceId]: models } } });
  const merged = new Map(catalog.models.map((m) => [m.id, m]));
  for (const model of fresh.models) {
    const old = merged.get(model.id);
    if (!old) merged.set(model.id, model);
    else merged.set(model.id, {
      ...old, get label() { return old.label; }, hidden: false, agents: [...new Set([...(old.agents || []), agent])],
    });
  }
  const byAgent = catalog.modelsByAgentSource;
  return {
    ...catalog, models: [...merged.values()], modelsById: merged,
    modelsByAgentSource: { ...byAgent, [agent]: { ...byAgent[agent], ...fresh.modelsByAgentSource[agent] } },
  };
}

export function normalizeStatus(raw) {
  if (!raw || typeof raw !== 'object') {
    return { at: null, sources: {}, services: {}, running: [] };
  }
  return {
    at: raw.at || new Date().toISOString(),
    sources: raw.sources && typeof raw.sources === 'object' ? raw.sources : {},
    services: raw.services && typeof raw.services === 'object' ? raw.services : {},
    running: Array.isArray(raw.running) ? raw.running : [],
  };
}

function medianOf(values) {
  const nums = values.filter((v) => typeof v === 'number' && Number.isFinite(v) && v >= 0).sort((a, b) => a - b);
  if (!nums.length) return null;
  const mid = Math.floor(nums.length / 2);
  return nums.length % 2 ? nums[mid] : (nums[mid - 1] + nums[mid]) / 2;
}

function toMs(entry) {
  if (typeof entry?.medianDurationMs === 'number') return entry.medianDurationMs;
  if (typeof entry?.medianMs === 'number') return entry.medianMs;
  if (typeof entry?.durationMs === 'number') return entry.durationMs;
  if (typeof entry?.medianDurationSec === 'number') return entry.medianDurationSec * 1000;
  if (typeof entry?.medianSec === 'number') return entry.medianSec * 1000;
  if (typeof entry?.durationSec === 'number') return entry.durationSec * 1000;
  return null;
}

// The core counts runs that never got a card under `unassigned`; the chart shows them
// as the remainder of the day's total instead of a card called "unassigned".
function daySeries(d) {
  const { unassigned, ...series } = d?.byExecutor || d?.executors || d?.byAgent || d?.agents || d?.series || {};
  return series;
}

const DAY_KEY = /^\d{4}-\d{2}-\d{2}$/;
const dayKey = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const parseDay = (key) => {
  const [y, m, d] = key.split('-').map(Number);
  return new Date(y, m - 1, d);
};

// The core lists only days that had runs. The chart needs every day of the period,
// at least `days` of them up to today (the core's `to`), so a quiet day is a gap and
// not a neighbour of the next busy one.
function fillDays(byDay, days, to) {
  if (!byDay.length || !byDay.every((d) => DAY_KEY.test(d.date))) return byDay;
  const sorted = [...byDay].sort((a, b) => a.date.localeCompare(b.date));
  const toMs = Date.parse(to);
  const today = dayKey(new Date(Number.isFinite(toMs) ? toMs : Date.now()));
  const last = sorted.at(-1).date > today ? sorted.at(-1).date : today;
  const start = parseDay(last);
  start.setDate(start.getDate() - Math.max(0, Math.min(Number(days) || 0, 366) - 1));
  const first = sorted[0].date < dayKey(start) ? sorted[0].date : dayKey(start);
  const known = new Map(sorted.map((d) => [d.date, d]));
  const filled = [];
  for (const d = parseDay(first); dayKey(d) <= last && filled.length < 400; d.setDate(d.getDate() + 1)) {
    const key = dayKey(d);
    filled.push(known.get(key) || { date: key, total: 0, failed: 0, series: {} });
  }
  return filled;
}

// "Second (reset)" from a report's `Usage resets` line names the account that was reset.
function resetDetail(detail) {
  const account = String(detail || '').replace(/\s*\([^)]*\)\s*$/, '').trim();
  return account ? t('catalog.history.account', { name: account }) : t('catalog.history.limitReset');
}

// Details are getters: normalized history stays in state while the language may change.
// Fallbacks and limits come from the routing events of each run, with their own time.
// A limit seen by several runs is shown once, at the moment it was first met.
function routingEvents(runs) {
  const events = [];
  const limits = new Map();
  runs.forEach((run, r) => {
    if (!run || typeof run !== 'object') return;
    const list = Array.isArray(run.events) ? run.events.filter((e) => e && typeof e === 'object' && e.at) : [];
    list.forEach((e, i) => {
      const base = { source: e.source || null, executor: e.executor || null, from: null, to: null };
      if (e.kind === 'fallback') {
        events.push({ id: `fb-${run.id || r}-${i}`, at: e.at, type: 'fallback', ...base, get detail() { return reasonText(e.reason); } });
      } else if (e.kind === 'skipped' && isLimitReason(e.reason)) {
        const key = [e.source, e.reason, e.resetsAt || ''].join('|');
        const seen = limits.get(key);
        if (!seen || Date.parse(e.at) < Date.parse(seen.at)) {
          limits.set(key, { id: `lm-${key}`, at: e.at, type: 'limit', ...base, get detail() { return reasonText(e.reason); } });
        }
      }
    });
    const at = run.startedAt || run.updatedAt;
    if (run.fallback && at && !list.some((e) => e.kind === 'fallback')) {
      events.push({
        id: `fb-${run.id || r}`, at, type: 'fallback', source: run.source || null, executor: run.executor || null,
        from: null, to: null, get detail() { return fallbackText(run.fallback); },
      });
    }
  });
  return [...events, ...limits.values()];
}

const isRecord = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
// A metric the report does not carry stays null: zero would claim that it was measured.
const metric = (value) => (typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null);

function metrics(raw, keys) {
  if (!isRecord(raw)) return null;
  const values = Object.fromEntries(keys.map((key) => [key, metric(raw[key])]));
  return keys.some((key) => values[key] !== null) ? values : null;
}

export const normalizeUsage = (raw) => metrics(raw, ['fresh', 'cached', 'output']);
export const normalizePermissions = (raw) => metrics(raw, ['denied', 'recovered', 'unresolved', 'unknown']);

function normalizeTeams(raw) {
  if (!Array.isArray(raw)) return [];
  const startOf = (team) => Date.parse(team.startedAt) || 0;
  return raw.filter(isRecord).map((team, i) => ({
    id: team.id ?? `team-${i}`,
    model: team.model || null,
    startedAt: team.startedAt || null,
    project: team.project || (team.cwd ? shortFolderName(team.cwd) : null),
    cwd: team.cwd || null,
    usage: normalizeUsage(team.usage),
    compactions: metric(team.compactions),
    compactionUsage: normalizeUsage(team.compactionUsage),
    workers: (Array.isArray(team.workers) ? team.workers : []).filter(isRecord).map((worker) => {
      const measured = metric(worker.measured);
      return {
        model: worker.model || null,
        count: metric(worker.count),
        measured,
        // Sums over no measured agents are not a zero spend.
        usage: measured === 0 ? null : normalizeUsage(worker.usage),
        ...(worker.usageEstimated === true && { usageEstimated: true }),
        ...(worker.incompleteUsage === true && { incompleteUsage: true }),
      };
    }),
    total: metric(team.total),
    reused: metric(team.reused),
    followUps: metric(team.followUps),
    permissions: normalizePermissions(team.permissions),
    phases: (Array.isArray(team.phases) ? team.phases : []).filter((item) => isRecord(item) && metric(item.count) > 0)
      .map((item) => ({ phase: item.phase || null, count: item.count })),
  })).sort((a, b) => startOf(b) - startOf(a));
}

const isCompleted = (run) => run.ok !== false && !['failed', 'error', 'blocked'].includes(run.status);

// Background classifier checks of the model choice; null when the period has none.
function comparisonCounts(raw) {
  const count = (value) => (Number.isFinite(value) && value > 0 ? Math.floor(value) : 0);
  return { matched: count(raw?.matched), different: count(raw?.different), abstained: count(raw?.abstained) };
}

export function normalizeComparisons(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const counts = comparisonCounts(raw);
  if (!(counts.matched + counts.different + counts.abstained)) return null;
  return { ...counts, defaults: comparisonCounts(raw.defaults) };
}

// The two versions must have evaluated the same number of assignments.
export function normalizePairedComparisons(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const version = (value) => ({
    ...comparisonCounts(value),
    defaults: comparisonCounts(value?.defaults),
    nonDefault: comparisonCounts(value?.nonDefault),
  });
  const v1 = version(raw.v1);
  const v2 = version(raw.v2);
  const sum = (c) => c.matched + c.different + c.abstained;
  if (!sum(v1) || sum(v1) !== sum(v2)) return null;
  return { v1, v2 };
}

export function normalizeHistory(raw, days = 7) {
  if (!raw || typeof raw !== 'object') {
    return {
      loaded: false,
      days,
      total: 0,
      completed: 0,
      failed: 0,
      medianDurationMs: null,
      fallbacks: 0,
      resets: 0,
      byDay: [],
      byModel: [],
      byProject: [],
      events: [],
      activeIds: [],
      recentRuns: [],
      teams: [],
      feedback: null,
      comparisons: null,
      pairedComparisons: null,
    };
  }

  const runs = Array.isArray(raw.runs)
    ? raw.runs
    : Array.isArray(raw.reports)
      ? raw.reports
      : Array.isArray(raw.items)
        ? raw.items
        : null;

  // Daily breakdown
  let byDay = [];
  const rawDays = raw.byDay || raw.daily || (Array.isArray(raw.days) ? raw.days : null);
  if (Array.isArray(rawDays)) {
    byDay = rawDays
      .filter((d) => d && d.date !== 'unknown')
      .map((d) => ({
        date: d.date || d.day || '',
        total: Number(d.total ?? d.count ?? 0),
        failed: Number(d.failed ?? 0),
        series: daySeries(d),
      }));
  } else if (rawDays && typeof rawDays === 'object') {
    byDay = Object.entries(rawDays).map(([date, d]) => ({
      date,
      total: typeof d === 'number' ? d : Number(d?.total ?? d?.count ?? 0),
      failed: Number(d?.failed ?? 0),
      series: daySeries(d),
    }));
  } else if (runs) {
    const map = new Map();
    for (const r of runs) {
      const date = String(r.startedAt || r.at || r.date || '').slice(0, 10);
      if (!date) continue;
      if (!map.has(date)) map.set(date, { date, total: 0, failed: 0, series: {} });
      const row = map.get(date);
      row.total += 1;
      if (r.status === 'failed') row.failed += 1;
      const key = r.executor || r.agent;
      if (key) row.series[key] = (row.series[key] || 0) + 1;
    }
    byDay = [...map.values()].sort((a, b) => a.date.localeCompare(b.date));
  }
  byDay = fillDays(byDay, days, raw.to);

  // Models table
  let byModel = [];
  const rawModels = raw.byModel || raw.models;
  if (Array.isArray(rawModels)) {
    byModel = rawModels.map((m) => ({
      model: m.model || m.id || 'unknown',
      count: Number(m.count ?? m.total ?? 0),
      completed: Number(m.completed ?? m.ok ?? m.succeeded ?? 0),
      medianDurationMs: toMs(m),
    }));
  } else if (rawModels && typeof rawModels === 'object') {
    byModel = Object.entries(rawModels).map(([model, m]) => ({
      model,
      count: typeof m === 'number' ? m : Number(m?.count ?? m?.total ?? 0),
      completed: typeof m === 'number' ? m : Number(m?.completed ?? m?.ok ?? m?.succeeded ?? 0),
      medianDurationMs: typeof m === 'object' ? toMs(m) : null,
    }));
  } else if (runs) {
    const map = new Map();
    for (const r of runs) {
      const model = r.model || 'unknown';
      if (!map.has(model)) map.set(model, { model, count: 0, completed: 0, durations: [] });
      const row = map.get(model);
      row.count += 1;
      if (isCompleted(r)) row.completed += 1;
      const dur = toMs(r);
      if (dur !== null) row.durations.push(dur);
    }
    byModel = [...map.values()].map((m) => ({
      model: m.model,
      count: m.count,
      completed: m.completed,
      medianDurationMs: medianOf(m.durations),
    }));
  }
  byModel.sort((a, b) => b.count - a.count);

  // Projects table: supports core shape [{ project, path, total, completed, failed }]
  let byProject = [];
  const rawProjects = raw.byProject || raw.projects;
  if (Array.isArray(rawProjects)) {
    byProject = rawProjects.map((p) => {
      const fullPath = p.path || p.cwd || p.folder || '';
      const totalVal = Number(p.total ?? p.count ?? 0);
      const completedVal = Number(p.completed ?? p.ok ?? p.succeeded ?? totalVal);
      const failedVal = Number(p.failed ?? Math.max(0, totalVal - completedVal));
      return {
        project: p.project || p.name || shortFolderName(fullPath),
        path: fullPath,
        total: totalVal,
        completed: completedVal,
        failed: failedVal,
      };
    });
  } else if (rawProjects && typeof rawProjects === 'object') {
    byProject = Object.entries(rawProjects).map(([fullPath, p]) => {
      const totalVal = typeof p === 'number' ? p : Number(p?.total ?? p?.count ?? 0);
      const completedVal = typeof p === 'number' ? p : Number(p?.completed ?? p?.ok ?? p?.succeeded ?? totalVal);
      const failedVal = typeof p === 'number' ? 0 : Number(p?.failed ?? Math.max(0, totalVal - completedVal));
      return {
        project: (typeof p === 'object' && (p?.project || p?.name)) || shortFolderName(fullPath),
        path: (typeof p === 'object' && p?.path) || fullPath,
        total: totalVal,
        completed: completedVal,
        failed: failedVal,
      };
    });
  } else if (runs) {
    const map = new Map();
    for (const r of runs) {
      const fullPath = r.cwd || r.path || r.project || '';
      if (!fullPath) continue;
      if (!map.has(fullPath)) {
        map.set(fullPath, {
          project: shortFolderName(fullPath),
          path: fullPath,
          total: 0,
          completed: 0,
          failed: 0,
        });
      }
      const row = map.get(fullPath);
      row.total += 1;
      if (isCompleted(r)) row.completed += 1;
      else if (r.status !== 'blocked') row.failed += 1;
    }
    byProject = [...map.values()];
  }
  byProject.sort((a, b) => b.total - a.total);

  // Totals & KPIs (supports both core shape { byStatus, duration, fallbacks: { total }, resets: { total, events } } and flat fixtures)
  const summary = raw.summary || raw;
  const byStatus = raw.byStatus || {};
  const totalFromDays = byDay.reduce((acc, d) => acc + d.total, 0);
  const total = Number(summary.total ?? summary.agents ?? summary.count ?? (runs ? runs.length : totalFromDays));
  const completed = Number(
    summary.completed ??
      byStatus.completed ??
      summary.ok ??
      summary.succeeded ??
      (runs ? runs.filter((r) => isCompleted(r)).length : 0)
  );
  const blocked = Number(byStatus.blocked ?? (runs ? runs.filter((r) => r.status === 'blocked').length : 0));
  const failed = Number(
    summary.failed ??
      byStatus.failed ??
      summary.errors ??
      Math.max(0, total - completed - blocked)
  );
  const medianDurationMs =
    toMs(summary) ??
    toMs(raw.duration) ??
    (runs ? medianOf(runs.map((r) => toMs(r))) : null);

  const fallbacksVal = summary.fallbacks ?? raw.fallbacks;
  const fallbacks = Array.isArray(fallbacksVal)
    ? fallbacksVal.length
    : typeof fallbacksVal === 'object' && fallbacksVal !== null
      ? Number(fallbacksVal.total ?? 0)
      : Number(fallbacksVal ?? 0);

  const resetsVal = summary.resets ?? raw.resets;
  const resets = Array.isArray(resetsVal)
    ? resetsVal.length
    : typeof resetsVal === 'object' && resetsVal !== null
      ? Number(resetsVal.total ?? 0)
      : Number(resetsVal ?? 0);

  // Events for Monitoring
  const events = [];
  if (Array.isArray(raw.events)) {
    for (let i = 0; i < raw.events.length; i++) {
      const e = raw.events[i];
      if (!e || typeof e !== 'object') continue;
      events.push({
        id: e.id || `ev-${i}`,
        at: e.at || e.ts || e.time || null,
        type: e.type || e.kind || 'event',
        source: e.source || null,
        executor: e.executor || null,
        from: e.from || null,
        to: e.to || null,
        detail: e.detail || e.message || '',
      });
    }
  } else {
    if (Array.isArray(raw.resets?.events)) {
      // One report can confirm several resets, and each carries the report's id.
      for (let i = 0; i < raw.resets.events.length; i++) {
        const e = raw.resets.events[i];
        events.push({
          id: `rs-${e.id || ''}:${i}`,
          at: e.at || null,
          type: 'reset',
          source: null,
          executor: null,
          from: null,
          to: null,
          get detail() { return resetDetail(e.detail); },
        });
      }
    } else if (Array.isArray(raw.resets)) {
      for (let i = 0; i < raw.resets.length; i++) {
        const e = raw.resets[i];
        events.push({
          id: `rs-${i}`,
          at: e.at || e.ts || null,
          type: 'reset',
          source: e.source || null,
          executor: null,
          from: null,
          to: null,
          detail: e.outcome || e.detail || '',
        });
      }
    }

    if (Array.isArray(raw.fallbacks)) {
      for (let i = 0; i < raw.fallbacks.length; i++) {
        const e = raw.fallbacks[i];
        events.push({
          id: `fb-${i}`,
          at: e.at || e.ts || null,
          type: 'fallback',
          source: e.source || null,
          executor: e.executor || null,
          from: e.from || null,
          to: e.to || null,
          detail: e.detail || e.reason || '',
        });
      }
    } else if (Array.isArray(raw.recentRuns)) {
      events.push(...routingEvents(raw.recentRuns));
    } else if (raw.fallbacks?.byReason && typeof raw.fallbacks.byReason === 'object') {
      // Old reports carry only counts: show them without an invented time.
      let idx = 0;
      for (const [reason, count] of Object.entries(raw.fallbacks.byReason)) {
        events.push({
          id: `fbr-${idx++}`,
          at: null,
          type: 'fallback',
          source: null,
          executor: null,
          from: null,
          to: null,
          get detail() { return `${fallbackText(reason)} (${count})`; },
        });
      }
    }

    if (Array.isArray(raw.limits)) {
      for (let i = 0; i < raw.limits.length; i++) {
        const e = raw.limits[i];
        events.push({
          id: `lm-${i}`,
          at: e.at || e.ts || null,
          type: 'limit',
          source: e.source || null,
          executor: e.executor || null,
          from: null,
          to: null,
          detail: e.detail || '',
        });
      }
    }
  }
  events.sort((a, b) => new Date(b.at || 0).getTime() - new Date(a.at || 0).getTime());

  return {
    loaded: true,
    snapshot: raw.snapshot,
    issueCount: raw.byStatus ? ISSUE_STATUSES.reduce((sum, key) =>
      sum + (Number(raw.byStatus[key]) || 0), 0) : null,
    days,
    total,
    completed,
    failed,
    blocked,
    medianDurationMs,
    fallbacks,
    resets,
    byDay,
    byModel,
    byProject,
    activeIds: Array.isArray(raw.activeIds) ? raw.activeIds : [],
    recentRuns: Array.isArray(raw.recentRuns) ? raw.recentRuns : [],
    teams: normalizeTeams(raw.teams),
    feedback: Array.isArray(raw.feedback?.rows) ? raw.feedback : null,
    comparisons: normalizeComparisons(raw.comparisons),
    pairedComparisons: normalizePairedComparisons(raw.pairedComparisons),
    events,
  };
}
