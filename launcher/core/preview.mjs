// Where the next subagent task would go right now, for a writing and for a read-only
// task. The window shows it on the queue; nothing is started, probed or spent.
import { antigravityQuotaWindows } from './reserve.mjs';
import { routeTask } from './route.mjs';
import { readUsage } from './scheme.mjs';

const KINDS = Object.freeze({ writers: { readOnly: false }, readOnly: { readOnly: true } });
const MAX_TIME = 8.64e15;
// The runners' own guess when a used-up window gives no reset time.
const GUESS_MS = 30 * 60_000;
const QUOTA_GROUPS = ['gemini', 'claude-gpt'];

const isoTime = (value) => (Number.isFinite(value) && value > 0 && value <= MAX_TIME ? new Date(value).toISOString() : undefined);

function compactSkip(skip, guessed) {
  if (!skip || typeof skip.executor !== 'string') return null;
  const resetsAt = guessed.has(skip.source) ? undefined : isoTime(skip.resetsAt);
  return {
    executor: skip.executor,
    reason: String(skip.reason || 'unknown'),
    ...(typeof skip.model === 'string' && { model: skip.model }),
    ...(resetsAt && { resetsAt }),
    ...(typeof skip.tasks === 'string' && { tasks: skip.tasks }),
    ...(Number.isFinite(skip.remaining) && { remaining: skip.remaining }),
  };
}

function compactPlan(plan, guessed) {
  const seen = new Set();
  const skipped = [];
  for (const item of Array.isArray(plan?.skipped) ? plan.skipped : []) {
    const skip = compactSkip(item, guessed);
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
    if (source?.kind !== 'local') continue;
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
  const guessed = new Set();
  const mark = (bucket, key, sourceId, windows) => {
    const found = usedUpUntil(windows, now);
    if (found === 0) return;
    const at = found > 0 ? found : now + GUESS_MS;
    const entry = bucket[key];
    const known = typeof entry === 'number' ? entry : entry?.exhaustedUntil;
    if (Number.isFinite(known) && known >= at) return;
    bucket[key] = { ...(typeof entry === 'object' && entry), exhaustedUntil: at };
    if (found < 0) guessed.add(sourceId);
  };
  for (const source of Array.isArray(scheme?.sources) ? scheme.sources : []) {
    const reading = status?.sources?.[source?.id];
    if (!reading || source.off || !Array.isArray(reading.windows)) continue;
    if (source.vendor === 'google') {
      for (const group of QUOTA_GROUPS) {
        const windows = reading.quotaGroups?.[group]?.windows ?? antigravityQuotaWindows(reading.windows, group);
        mark(models, `antigravity:${group}`, source.id, windows);
      }
    } else if ((source.vendor === 'openai' && source.kind === 'subscription') || source.vendor === 'anthropic') {
      mark(sources, source.id, source.id, reading.windows.filter((w) => !w?.group));
    }
  }
  return { usage: { sources, models }, guessed };
}

/**
 * @param {object} scheme the scheme as the window shows it, saved or not
 * @param {{ status?: object } & Record<string, any>} [opts] core context options; `status` is the last status reading
 */
export async function previewRoutes(scheme, opts = {}) {
  const { status, ...rest } = opts;
  const gatewayUp = status?.services?.gateway?.up;
  const now = (rest.now ?? Date.now)();
  const { usage, guessed } = liveUsage(rest.usage ?? await readUsage(rest), scheme, status, now);
  const base = {
    ...rest,
    scheme,
    usage,
    skipPreRunProbe: true,
    unavailableSources: unavailableFrom(scheme, status),
    ...(typeof gatewayUp === 'boolean' && { gatewayUp }),
  };
  const entries = await Promise.all(Object.entries(KINDS).map(async ([kind, task]) => {
    try {
      return [kind, compactPlan(await routeTask(task, base), guessed)];
    } catch (err) {
      return [kind, { ok: false, reason: 'error', error: String(err?.message || err), skipped: [] }];
    }
  }));
  return { at: new Date(now).toISOString(), ...Object.fromEntries(entries) };
}
