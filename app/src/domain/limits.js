import { claudeModelMark, inferModelVendor } from './catalog.js';
import {
  accountReserve, accountStatus, currentWindows, formatShortDate, formatShortDateTime, formatTimeHM, quotaPercent,
} from './format.js';

const WINDOW_NAMES = { '5h': '5 ч', week: 'неделя', month: 'месяц' };
const WINDOW_ORDER = { '5h': 0, week: 1, month: 2 };

function ms(value) {
  const time = value == null ? NaN : new Date(value).getTime();
  return Number.isFinite(time) ? time : NaN;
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

// A reset from resetText inside a sentence: «в 13:30» for a time, «17 дек» for a date.
export function resetAt(reset) {
  return reset.includes(':') ? `в ${reset}` : reset;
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
  'not-installed': { label: 'Не установлен', tone: 'danger', blocking: true },
  'not-logged-in': { label: 'Нужен вход', tone: 'danger', blocking: true },
  'home-missing': { label: 'Нет папки аккаунта', tone: 'danger', blocking: true },
  'key-missing': { label: 'Нет ключа', tone: 'danger', blocking: true },
  timeout: { label: 'Не ответил вовремя', tone: 'warn' },
  stale: { label: 'Данные устарели', tone: 'warn' },
  'no-usage-yet': { label: 'Появится после первого запуска', tone: 'muted' },
  'usage-not-reported': { label: 'Остаток не сообщается', tone: 'muted' },
};

export const isEstimatedMark = (entry) => entry?.exhaustedEstimated === true || entry?.estimated === true;

// Whether the mark ending at `until` is the runners' 30-minute guess, not a known reset.
// The mark may come from the source, another source of its account, a Claude model or an
// Antigravity quota group.
export function estimatedMark(until, source, statuses, model, nowMs) {
  const reading = statuses?.[source?.id];
  if (!Number.isFinite(until) || !reading) return false;
  const shared = Array.isArray(reading.reserve?.accountSources) ? reading.reserve.accountSources : [];
  const entries = [reading, ...shared.map((id) => statuses[id])];
  if (model) {
    if (source.vendor === 'anthropic') entries.push(claudeModelMark(reading.models, model, nowMs));
    entries.push(reading.quotaGroups?.[/^(?:claude|gpt)/i.test(model) ? 'claude-gpt' : 'gemini']);
  }
  return entries.some((entry) => isEstimatedMark(entry) && ms(entry.exhaustedUntil) === until);
}

const bareModel = (id) => String(id || '').toLowerCase().replace(/^[^/]+\//, '').replace(/:latest$/, '');

// The model a local server has loaded when it is not the card's: Strata serves one family
// (its `model` is the wire name, not the card's id), Ollama a list. Claude Code on a local
// source runs whatever the gateway serves.
export function otherLocalModel(executor, source, reading) {
  if (!executor?.model || executor.agent === 'claude-code' || reading?.ok !== true) return '';
  const want = bareModel(executor.model);
  if (source?.vendor === 'strata') {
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
  if (!source) return { kind: 'none', label: 'Нет аккаунта', rows: [] };
  if (source.off) return { kind: 'off', label: 'Аккаунт выключен', rows: [] };
  const raw = statuses?.[source.id];
  if (source.kind === 'local' && !(ms(raw?.exhaustedUntil) > nowMs)) {
    if (raw?.ok === false) return { kind: 'offline', label: 'Сервер не отвечает', title: raw.error, rows: [] };
    const other = otherLocalModel(executor, source, raw);
    if (other) {
      return { kind: 'other-model', tone: 'warn', label: 'Загружена другая модель', title: `Сейчас загружена ${other}`, rows: [] };
    }
    return { kind: 'local', label: 'Без лимита', rows: [] };
  }
  const reading = accountStatus(source, statuses, executor?.model, nowMs);
  const problem = SOURCE_PROBLEMS[raw?.problem] ? { problem: raw.problem, ...SOURCE_PROBLEMS[raw.problem] } : null;
  if (!reading) return { kind: 'unknown', label: 'Остаток неизвестен', rows: [] };

  const reserve = accountReserve(reading, nowMs);
  const reservePercent = reserve?.percent > 0 ? Math.min(100, reserve.percent) : 0;
  const rows = modelWindows(executor?.model, source, reading, nowMs)
    .filter((window) => window.unlimited || quotaPercent(window) !== null)
    .sort((a, b) => (WINDOW_ORDER[a.name] ?? 9) - (WINDOW_ORDER[b.name] ?? 9))
    .map((window) => {
      const used = quotaPercent(window);
      const left = window.unlimited ? null : 100 - used;
      const name = WINDOW_NAMES[window.name] || window.name || 'лимит';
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
    return {
      kind: 'exhausted',
      label: 'Лимит исчерпан',
      reset: resetText(at, nowMs),
      resetTitle: formatShortDateTime(at),
      estimated: until > nowMs && estimatedMark(until, source, statuses, executor?.model, nowMs),
      rows,
      reservePercent,
    };
  }
  if (!rows.length) {
    if (problem) return { kind: 'problem', ...problem, title: reading.error || undefined, rows };
    return { kind: 'unknown', label: 'Остаток неизвестен', title: reading.ok === false ? reading.error : undefined, rows };
  }
  if (rows.every((row) => row.unlimited)) return { kind: 'unlimited', label: 'Без лимита', rows };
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
