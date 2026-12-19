import { t } from '../i18n/index.js';
import { inferModelVendor } from './catalog.js';
import {
  accountReserve, accountStatus, currentWindows, formatShortDate, formatShortDateTime, formatTimeHM, isEstimatedMark, quotaPercent,
} from './format.js';

const WINDOW_NAMES = {
  get '5h'() { return t('queue.window5h'); },
  get week() { return t('queue.windowWeek'); },
  get month() { return t('queue.windowMonth'); },
};
const WINDOW_ORDER = { '5h': 0, week: 1, month: 2 };

function ms(value) {
  const time = value == null ? NaN : new Date(value).getTime();
  return Number.isFinite(time) ? time : NaN;
}

// Wake up at an actual deadline between status polls, including per-model marks.
export function nextLimitChange(sources, nowMs) {
  let next = Infinity;
  function consider(value) {
    const at = ms(value);
    if (at > nowMs && at < next) next = at;
  }
  function check(reading) {
    consider(reading?.exhaustedUntil);
    consider(reading?.reserve?.resetsAt);
    if (Array.isArray(reading?.windows)) {
      for (const window of reading.windows) consider(window?.resetsAt);
    }
  }
  for (const source of Object.values(sources)) {
    check(source);
    for (const group of Object.values(source?.quotaGroups || {})) check(group);
    // Local servers list installed models as strings, without quota information.
    if (source?.models && !Array.isArray(source.models)) {
      for (const model of Object.values(source.models)) consider(model?.exhaustedUntil);
    }
  }
  return next;
}

// Google keeps one quota for Gemini and a grouped one for Claude and GPT models;
// without a model every window of the account counts.
export function modelWindows(model, source, reading, nowMs) {
  const vendor = inferModelVendor(model);
  return currentWindows(reading, nowMs).filter((window) => {
    if (source?.vendor !== 'google' || !model) return true;
    if (vendor === 'google') return !window.group;
    if (vendor === 'anthropic' || vendor === 'openai') return /claude.*gpt/i.test(window.group || '');
    return false;
  });
}

// A reset later today reads as a time, a later one as a date.
export function resetText(value, nowMs) {
  const at = ms(value);
  if (!Number.isFinite(at) || at <= nowMs) return '';
  return new Date(nowMs).toDateString() === new Date(at).toDateString() ? formatTimeHM(at) : formatShortDate(at);
}

// A guessed reset is the runners' next check, minutes away: always a time, even past midnight.
export function checkText(value, nowMs) {
  const at = ms(value);
  return Number.isFinite(at) && at > nowMs ? formatTimeHM(at) : '';
}

// A reset from resetText inside a sentence: «в 13:30» for a time, «17 дек» for a date.
export function resetAt(reset) {
  return /^\p{Number}{1,2}[:.]\p{Number}{2}$/u.test(reset) ? t('queue.atTime', { time: reset }) : reset;
}

export function leftTone(left) {
  if (left == null) return 'muted';
  return left <= 10 ? 'danger' : left <= 25 ? 'warn' : 'ok';
}

function groupName(group) {
  if (!group) return '';
  return /claude/i.test(group) ? 'Claude/GPT' : group;
}

// What the core says went wrong with a reading (`status.sources[id].problem`).
// Blocking problems stop the card from running; the rest only hide what is left.
export const SOURCE_PROBLEMS = {
  'not-installed': { get label() { return t('queue.notInstalled'); }, tone: 'danger', blocking: true },
  'not-logged-in': { get label() { return t('queue.loginNeeded'); }, tone: 'danger', blocking: true },
  'home-missing': { get label() { return t('queue.homeMissing'); }, tone: 'danger', blocking: true },
  'key-missing': { get label() { return t('queue.keyMissing'); }, tone: 'danger', blocking: true },
  timeout: { get label() { return t('queue.timedOut'); }, tone: 'warn' },
  stale: { get label() { return t('queue.dataStale'); }, tone: 'warn' },
  'no-usage-yet': { get label() { return t('queue.afterFirstRun'); }, tone: 'muted' },
  'usage-not-reported': { get label() { return t('queue.usageNotReported'); }, tone: 'muted' },
};

export { isEstimatedMark };

export function estimatedMark(until, source, statuses, model, nowMs) {
  const reading = accountStatus(source, statuses, model, nowMs);
  return Number.isFinite(until) && ms(reading?.exhaustedUntil) === until && isEstimatedMark(reading);
}

const bareModel = (id) => String(id || '').toLowerCase().replace(/^[^/]+\//, '').replace(/:latest$/, '');

// The model a local server has loaded when it is not the card's: Strata serves one family
// (its `model` is the wire name, not the card's id), Ollama a list. Claude Code on a local
// source runs whatever the gateway serves.
export function otherLocalModel(executor, source, reading) {
  if (!executor?.model || executor.agent === 'claude-code' || reading?.ok !== true) return '';
  const want = bareModel(executor.model);
  if (source?.vendor === 'strata') {
    // FreeHand names the served model (qwen4-35b-a3b), not its family (qwen4).
    if (executor.agent === 'freehand') {
      if (reading.model) return bareModel(reading.model) === want ? '' : String(reading.model);
      if (reading.family && want.startsWith(`${bareModel(reading.family)}-`)) return '';
    }
    return reading.family && bareModel(reading.family) !== want ? String(reading.model || reading.family) : '';
  }
  if (Array.isArray(reading.models) && reading.models.length) {
    return reading.models.some((name) => bareModel(name) === want) ? '' : reading.models.join(', ');
  }
  return '';
}

/**
 * The limits a card runs on (or, without a card, the whole account): one row per quota
 * window, what is left of it and when it resets.
 * kind: windows | exhausted | unlimited | local | other-model | offline | problem | off | none | unknown.
 * `tone` is set where the kind alone does not decide it; `problem` carries the core's code.
 */
export function quotaView(executor, source, statuses, nowMs) {
  if (!source) return { kind: 'none', label: t('queue.noAccount'), rows: [] };
  if (source.off) return { kind: 'off', label: t('queue.accountOff'), rows: [] };
  const raw = statuses?.[source.id];
  if (source.kind === 'local' && !(ms(raw?.exhaustedUntil) > nowMs)) {
    if (raw?.ok === false) return { kind: 'offline', label: t('queue.serverNotResponding'), title: raw.error, rows: [] };
    const other = otherLocalModel(executor, source, raw);
    if (other) {
      return { kind: 'other-model', tone: 'warn', label: t('queue.otherModelLoaded'), title: t('queue.loadedNow', { model: other }), rows: [] };
    }
    return { kind: 'local', label: t('queue.unlimited'), rows: [] };
  }
  const reading = accountStatus(source, statuses, executor?.model, nowMs);
  const problem = SOURCE_PROBLEMS[raw?.problem] ? { problem: raw.problem, ...SOURCE_PROBLEMS[raw.problem] } : null;
  if (!reading) return { kind: 'unknown', label: t('queue.remainingUnknown'), rows: [] };

  const reserve = accountReserve(reading, nowMs);
  const reservePercent = reserve?.percent > 0 ? Math.min(100, reserve.percent) : 0;
  const rows = modelWindows(executor?.model, source, reading, nowMs)
    .filter((window) => window.unlimited || quotaPercent(window) !== null)
    .sort((a, b) => (WINDOW_ORDER[a.name] ?? 9) - (WINDOW_ORDER[b.name] ?? 9))
    .map((window) => {
      const used = quotaPercent(window);
      const left = window.unlimited ? null : 100 - used;
      const name = WINDOW_NAMES[window.name] || window.name || t('queue.windowOther');
      return {
        key: `${window.name}:${window.group || ''}`,
        label: executor?.model || !window.group ? name : `${name} · ${groupName(window.group)}`,
        left,
        tone: leftTone(left),
        reset: resetText(window.resetsAt, nowMs),
        resetTitle: formatShortDateTime(window.resetsAt),
        resetsAt: ms(window.resetsAt),
        unlimited: Boolean(window.unlimited),
      };
    });

  const until = ms(reading.exhaustedUntil);
  if (until > nowMs || reserve?.reason === 'exhausted') {
    const at = until > nowMs ? until : reserve.resetsAt;
    const estimated = until > nowMs && isEstimatedMark(reading);
    return {
      kind: 'exhausted',
      label: t('queue.limitExhausted'),
      reset: (estimated ? checkText : resetText)(at, nowMs),
      resetTitle: formatShortDateTime(at),
      estimated,
      rows,
      reservePercent,
    };
  }
  if (!rows.length) {
    if (problem) return { kind: 'problem', ...problem, title: reading.error || undefined, rows };
    return { kind: 'unknown', label: t('queue.remainingUnknown'), title: reading.ok === false ? reading.error : undefined, rows };
  }
  if (rows.every((row) => row.unlimited)) return { kind: 'unlimited', label: t('queue.unlimited'), rows };
  const tightest = rows.reduce((low, row) => (row.left != null && (low == null || row.left < low.left) ? row : low), null);
  return {
    kind: 'windows',
    rows,
    reservePercent,
    reserved: reserve?.blocked === true && reserve.reason === 'threshold',
    tone: tightest ? tightest.tone : 'muted',
    ...(problem && { problem: problem.problem, note: problem.label, noteTone: problem.tone }),
  };
}
