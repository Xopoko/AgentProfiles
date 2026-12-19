// Where the next subagent task would go right now, for a writing and for a read-only
// task. The window shows it on the queue; nothing is started, probed or spent.
import { antigravityQuotaGroup, antigravityQuotaWindows, assembleReserveSnapshot, resolveReserveAccounts } from './reserve.mjs';
import { createContext } from './paths.mjs';
import { smartSnapshot, routeEvidence } from './smart.mjs';
import { executorNeedsGateway, launchAccess, orchestrationDisabled, planRoute, planningState } from './route.mjs';
import { startsLocal } from './local-agents.mjs';
import { readUsage } from './scheme.mjs';

const KINDS = Object.freeze({ writers: { readOnly: false }, readOnly: { readOnly: true } });
const MAX_TIME = 8.64e15;
// The runners' own guess when a used-up window gives no reset time.
const GUESS_MS = 30 * 60_000;
const QUOTA_GROUPS = ['gemini', 'claude-gpt'];

const isoTime = (value) => (Number.isFinite(value) && value > 0 && value <= MAX_TIME ? new Date(value).toISOString() : undefined);

function compactSkip(skip) {
  if (!skip || typeof skip.executor !== 'string') return null;
  const resetsAt = skip.unknownReset ? undefined : isoTime(skip.resetsAt);
  return {
    executor: skip.executor,
    reason: String(skip.reason || 'unknown'),
    ...(typeof skip.model === 'string' && { model: skip.model }),
    ...(resetsAt && { resetsAt }),
    ...(skip.estimated && { estimated: true }),
    ...(typeof skip.tasks === 'string' && { tasks: skip.tasks }),
    ...(Number.isFinite(skip.remaining) && { remaining: skip.remaining }),
  };
}

function compactPlan(plan) {
  const seen = new Set();
  const skipped = [];
  for (const item of Array.isArray(plan?.skipped) ? plan.skipped : []) {
    const skip = compactSkip(item);
    const key = skip && `${skip.executor}\n${skip.reason}\n${skip.model || ''}`;
    if (!skip || seen.has(key)) continue;
    seen.add(key);
    skipped.push(skip);
  }
  if (!plan?.ok) {
    return { ok: false, reason: String(plan?.reason || 'unknown'), error: String(plan?.error || ''), skipped };
  }
  return {
    ok: true,
    executor: plan.executor,
    source: plan.source,
    model: plan.model,
    ...(plan.effort && { effort: plan.effort }),
    substituted: Boolean(plan.substituted),
    skipped,
  };
}

// Local sources the last status saw down are skipped like the runtime probe would skip them.
function unavailableFrom(scheme, status) {
  const ids = new Set();
  const strataDown = status?.services?.strata?.up === false;
  for (const source of Array.isArray(scheme?.sources) ? scheme.sources : []) {
    if (source?.kind !== 'local' || (status?.services?.localStart && startsLocal(scheme, source))) continue;
    if (status?.sources?.[source.id]?.ok === false || (strataDown && source.vendor === 'strata')) ids.add(source.id);
  }
  return ids;
}

// When the windows of a reading are used up: the last of their resets, or -1 when none is known.
function usedUpUntil(windows, now) {
  const full = (Array.isArray(windows) ? windows : []).filter((w) => {
    if (w?.unlimited || !Number.isFinite(w?.usedPercent) || w.usedPercent < 100) return false;
    const at = Date.parse(w.resetsAt);
    return !Number.isFinite(at) || at > now;
  });
  if (full.length === 0) return 0;
  const resets = full.map((w) => Date.parse(w.resetsAt)).filter((at) => Number.isFinite(at) && at <= MAX_TIME);
  return resets.length === full.length ? Math.max(...resets) : -1;
}

// A window the last status read as used up closes the account the way the runner's pre-run
// probe would: Codex accounts and Claude windows as a whole, Antigravity per quota group.
// Copilot is left alone, since free models still run after the premium requests run out.
function liveUsage(usage, scheme, status, now) {
  const sources = { ...usage.sources };
  const models = { ...usage.models };
  const mark = (bucket, key, windows) => {
    const found = usedUpUntil(windows, now);
    if (found === 0) return;
    const at = found > 0 ? found : now + GUESS_MS;
    const entry = bucket[key];
    const known = typeof entry === 'number' ? entry : entry?.exhaustedUntil;
    if (Number.isFinite(known) && known >= at) return;
    bucket[key] = { exhaustedUntil: at, ...(found < 0 && { estimated: true, unknownReset: true }) };
  };
  for (const source of Array.isArray(scheme?.sources) ? scheme.sources : []) {
    const reading = status?.sources?.[source?.id];
    if (!reading || reading.problem === 'stale' || source.off || !Array.isArray(reading.windows)) continue;
    if (source.vendor === 'google') {
      for (const group of QUOTA_GROUPS) {
        const windows = reading.quotaGroups?.[group]?.windows ?? antigravityQuotaWindows(reading.windows, group);
        mark(models, `antigravity:${group}`, windows);
      }
    } else if ((source.vendor === 'openai' && source.kind === 'subscription') || source.vendor === 'anthropic') {
      mark(sources, source.id, reading.windows.filter((w) => !w?.group));
    }
  }
  return { sources, models };
}

function nextPlan(scheme, task, state, plan, status) {
  const { usage, now } = state;
  const source = status?.sources?.[plan.source];
  const reading = source?.problem === 'stale' ? null : source;
  const group = plan.agent === 'antigravity' ? antigravityQuotaGroup(plan.model) : null;
  const windows = Array.isArray(reading?.windows) ? reading.windows : [];
  const relevant = group
    ? reading?.quotaGroups?.[group]?.windows ?? antigravityQuotaWindows(windows, group)
    : windows.filter((w) => w && !w.group);
  const last = Math.max(0, ...relevant.filter((w) => !w.unlimited)
    .map((w) => Date.parse(w.resetsAt)).filter((at) => at > now));
  const mark = { exhaustedUntil: last || now + GUESS_MS };
  const simulated = group
    ? { ...usage, models: { ...usage.models, ['antigravity:' + group]: mark } }
    : { ...usage, sources: { ...usage.sources, [plan.source]: mark } };
  const next = planRoute(scheme, task, { ...state, usage: simulated });
  return {
    ...(next.ok ? { ok: true, executor: next.executor, source: next.source, model: next.model }
      : { ok: false, reason: next.reason }),
    ...(last && { takerResetsAt: isoTime(last) }),
  };
}

/**
 * @param {object} scheme the scheme as the window shows it, saved or not
 * @param {{ status?: object } & Record<string, any>} [opts] core context options; `status` is the last status reading
 */
export async function previewRoutes(scheme, opts = {}) {
  const { status, ...rest } = opts;
  const gatewayUp = status?.services?.gateway?.up;
  const now = (rest.now ?? Date.now)();
  const usage = liveUsage(rest.usage ?? await readUsage(rest), scheme, status, now);
  const base = {
    ...rest,
    scheme,
    usage,
    skipPreRunProbe: true,
    unavailableSources: unavailableFrom(scheme, status),
    gatewayUp: (gatewayUp ?? rest.gatewayUp) === true,
    localStatus: status?.sources,
    missingAgents: rest.missingAgents ?? status?.missingAgents ?? (rest.resolveAgentBinary ? undefined : []),
  };
  const ctx = createContext(base);
  const prepared = planningState(scheme, ctx, base).then(async (state) => {
    state.reserveSnapshot ??= assembleReserveSnapshot(await resolveReserveAccounts(ctx, scheme.sources ?? []), null);
    return state;
  });
  const entries = await Promise.all(Object.entries(KINDS).map(async ([kind, scope]) => {
    try {
      const state = await prepared;
      const task = scope.readOnly && launchAccess(scheme).mixedAccess ? { ...scope, excludeFullAccess: true } : scope;
      const plan = planRoute(scheme, task, state);
      const result = compactPlan(plan);
      if (plan.ok) result.next = nextPlan(scheme, task, state, plan, status);
      return [kind, result];
    } catch (err) {
      return [kind, { ok: false, reason: 'error', error: String(err?.message || err), skipped: [] }];
    }
  }));
  const result = { at: new Date(now).toISOString(), ...Object.fromEntries(entries) };
  if (scheme.rules?.selection?.mode === 'smart' && !orchestrationDisabled(scheme) && scheme.subagents?.enabled !== false) {
    const data = await smartSnapshot(ctx, scheme);
    result.smart = Object.fromEntries((scheme.subagents?.levels ?? []).flatMap(level =>
      (level.executors ?? []).filter(card => !card.off).map(card => {
        const tags = scheme.rules.selection.models?.find(p => p.model === card.model)?.tags;
        const source = scheme.sources?.find(s => s.id === card.source);
        const route = executorNeedsGateway(card, source) ? { ...card, model: 'local' } : card;
        return [card.id, routeEvidence(data, route, tags)];
      })));
  }
  return result;
}
