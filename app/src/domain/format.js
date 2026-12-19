import { claudeModelMark } from './catalog.js';
import { locale, t } from '../i18n/index.js';

const WINDOW_LABELS = { '5h': 'time.shortWindow', week: 'queue.windowWeek', month: 'queue.windowMonth' };

export function windowLabel(name, group) {
  const base = Object.hasOwn(WINDOW_LABELS, name) ? t(WINDOW_LABELS[name]) : name || '';
  if (!group) return base;
  const shortGroup = /claude/i.test(group) ? 'Claude/GPT' : group;
  return `${base} · ${shortGroup}`;
}

export function shortVersion(raw) {
  if (!raw) return '';
  const m = /(?:^|[^\d.])v?(\d+\.\d+(?:\.\d+)?)/i.exec(String(raw));
  return m ? m[1] : String(raw).trim();
}

export function runningBadgeText(count) {
  return count > 0 ? t('time.running', { count }) : '';
}

// A bare YYYY-MM-DD is a day of the machine's calendar (the core counts days that way),
// while new Date() would read it as UTC midnight and show the previous day west of Greenwich.
function toDate(value) {
  const day = typeof value === 'string' && /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  return day ? new Date(Number(day[1]), Number(day[2]) - 1, Number(day[3])) : new Date(value);
}

const dateFormats = new Map();
function formats() {
  const code = locale();
  if (!dateFormats.has(code)) {
    dateFormats.set(code, {
      date: new Intl.DateTimeFormat(code, { day: 'numeric', month: 'short' }),
      time: new Intl.DateTimeFormat(code, { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }),
    });
  }
  return dateFormats.get(code);
}

export function formatShortDate(isoOrMs) {
  if (!isoOrMs) return '';
  const d = toDate(isoOrMs);
  if (Number.isNaN(d.getTime())) return '';
  const text = formats().date.format(d);
  return locale() === 'ru' ? text.replace(/\.$/, '') : text;
}

export function formatShortDateTime(isoOrMs) {
  const date = formatShortDate(isoOrMs);
  return date ? `${date}, ${formatTimeHM(toDate(isoOrMs))}` : '';
}

export function formatTimeHM(isoOrMs) {
  if (!isoOrMs) return '';
  const d = new Date(isoOrMs);
  return Number.isNaN(d.getTime()) ? '' : formats().time.format(d);
}

const minutes = (n) => t('time.minutes', { n });
const hoursAndMinutes = (h, m) => [t('time.hours', { n: h }), m !== null && minutes(m)].filter(Boolean).join(' ');
const inTime = (duration) => t('time.in', { duration });

export function formatResetLabel(isoOrMs, nowMs = Date.now()) {
  if (!isoOrMs) return '';
  const d = new Date(isoOrMs);
  if (Number.isNaN(d.getTime())) return '';
  const diffMs = d.getTime() - nowMs;
  if (diffMs < 30000) return t('time.soon');
  const mins = Math.round(diffMs / 60000);
  if (mins < 60) return inTime(minutes(mins));
  const hours = Math.floor(mins / 60);
  const remMins = mins % 60;
  if (hours < 24) return inTime(hoursAndMinutes(hours, remMins || null));
  return t('time.until', { date: formatShortDate(d) });
}

export function formatCountdown(isoOrMs, nowMs = Date.now()) {
  if (!isoOrMs) return '';
  const d = new Date(isoOrMs);
  if (Number.isNaN(d.getTime())) return '';
  const diffMs = d.getTime() - nowMs;
  if (diffMs <= 0) return t('time.now');
  const totalMin = Math.floor(diffMs / 60000);
  const days = Math.floor(totalMin / 1440);
  const hours = Math.floor((totalMin % 1440) / 60);
  const mins = totalMin % 60;
  if (days > 0) return `${inTime(t('time.days', { n: days }) + ' ' + t('time.hours', { n: hours }))} · ${formatShortDateTime(d)}`;
  if (hours > 0) return `${inTime(hoursAndMinutes(hours, mins))} · ${formatTimeHM(d)}`;
  return inTime(minutes(Math.max(1, mins)));
}

export function formatDurationMs(ms) {
  if (ms == null || !Number.isFinite(ms) || ms < 0) return '—';
  const totalSec = Math.round(ms / 1000);
  if (totalSec < 60) return t('time.seconds', { n: totalSec });
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  if (mins < 60) return secs > 0 ? minutes(mins) + ' ' + t('time.seconds', { n: secs }) : minutes(mins);
  const hours = Math.floor(mins / 60);
  const remMins = mins % 60;
  return hoursAndMinutes(hours, remMins || null);
}

// How long one run took or has been going: 2:05 under an hour, 1 ч 05 м above.
export function formatClock(ms) {
  if (ms == null || !Number.isFinite(ms) || ms < 0) return '—';
  const sec = Math.floor(ms / 1000);
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  if (m < 60) return `${m}:${String(s).padStart(2, '0')}`;
  const h = Math.floor(m / 60);
  const rm = m % 60;
  return hoursAndMinutes(h, String(rm).padStart(2, '0'));
}

export function formatElapsed(startedAt, nowMs = Date.now()) {
  if (!startedAt) return '—';
  const start = new Date(startedAt).getTime();
  if (Number.isNaN(start)) return '—';
  return formatClock(Math.max(0, nowMs - start));
}

export function shortFolderName(cwd) {
  if (!cwd) return '—';
  const parts = String(cwd).replace(/[\\/]+$/, '').split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] || cwd;
}

export function currentWindows(status, nowMs) {
  if (status?.ok === false || !Array.isArray(status?.windows)) return [];
  return status.windows.filter((w) =>
    w && (w.unlimited || !w.resetsAt || !(new Date(w.resetsAt).getTime() <= nowMs))
  );
}

// A provider can report a rounded 100% while one request is still available.
export function quotaPercent(w) {
  if (w.unlimited) return null;
  if (w.remaining === 0 && w.entitlement > 0) return 100;
  if (!Number.isFinite(w.usedPercent) || w.usedPercent < 0) return null;
  if (w.usedPercent >= 100 && !(w.remaining > 0)) return 100;
  if (w.hasQuota === false) return null;
  return Math.min(99, Math.round(w.usedPercent));
}

function markTime(value) {
  const ms = typeof value === 'number' ? value : typeof value === 'string' ? Date.parse(value) : NaN;
  return Number.isFinite(ms) ? ms : null;
}

// An exhaustion mark on any source of a shared account, even a switched-off one, blocks the whole account.
function accountMark(reading, statuses) {
  const ids = reading?.reserve?.accountSources;
  let latest = reading;
  for (const id of Array.isArray(ids) ? ids : []) {
    const candidate = statuses?.[id];
    if (markTime(candidate?.exhaustedUntil) > (markTime(latest?.exhaustedUntil) ?? 0)) latest = candidate;
  }
  const time = markTime(latest?.exhaustedUntil);
  if (time === null || (!Array.isArray(ids) && !statuses)) return latest;
  return { ...latest, exhaustedUntil: new Date(time).toISOString() };
}

export function sharedExhaustedUntil(reading, statuses) {
  return accountMark(reading, statuses)?.exhaustedUntil ?? null;
}

export const isEstimatedMark = (entry) => entry?.exhaustedEstimated === true || entry?.estimated === true;

export function modelQuota(source, reading, modelId, nowMs = Date.now(), statuses) {
  if (!reading) return reading;
  const account = accountMark(reading, statuses);
  const group = modelId && source?.vendor === 'google'
    ? reading.quotaGroups?.[/^(?:claude|gpt)/i.test(modelId) ? 'claude-gpt' : 'gemini']
    : undefined;
  const model = modelId && source?.vendor === 'anthropic'
    ? claudeModelMark(reading.models, modelId, nowMs) : group;
  // As in candidateLimit, the account wins ties, including the certainty of its reset.
  const modelWins = markTime(model?.exhaustedUntil) > Math.max(nowMs, markTime(account.exhaustedUntil) ?? 0);
  const mark = modelWins ? model : account;
  if (mark === reading && !group) return reading;
  return {
    ...reading, ...group,
    exhaustedUntil: mark.exhaustedUntil,
    exhaustedEstimated: isEstimatedMark(mark),
    estimated: mark.estimated,
    exhaustionReason: modelWins ? 'model-exhausted' : 'source-exhausted',
  };
}

// Status of a source with the freshest limits and the latest exhaustion mark of its account.
export function accountStatus(source, statuses, modelId, nowMs) {
  if (!source) return undefined;
  const reading = statuses?.[source.id];
  if (!reading) return reading;
  const accountSources = reading.reserve?.accountSources;
  if (!Array.isArray(accountSources) || accountSources.length < 2) return modelQuota(source, reading, modelId, nowMs, statuses);

  let latest = null;
  let latestAt = -Infinity;
  for (const id of accountSources) {
    const candidate = statuses[id];
    if (candidate?.ok !== true || !Array.isArray(candidate.windows)) continue;
    const at = markTime(candidate.observedAt ?? candidate.at) ?? 0;
    if (at > latestAt) {
      latest = candidate;
      latestAt = at;
    }
  }
  const merged = latest ? { ...reading, ok: true, plan: latest.plan ?? reading.plan, windows: latest.windows } : reading;
  return modelQuota(source, merged, modelId, nowMs, statuses);
}

export function accountReserve(reading, now = Date.now()) {
  const reserve = reading?.reserve;
  if (!reserve?.blocked || !reserve.resetsAt || !(new Date(reserve.resetsAt).getTime() <= now)) return reserve;
  return { ...reserve, blocked: reserve.percent > 0, reason: reserve.percent > 0 ? 'unknown' : null, resetsAt: null };
}

export function getSourceUsage(source, sourceStatus, nowMs = Date.now()) {
  const until = sourceStatus?.exhaustedUntil;
  const exhaustedUntil = until && new Date(until).getTime() > nowMs ? new Date(until).getTime() : null;
  const windows = source?.kind === 'local' ? [] : currentWindows(sourceStatus, nowMs);
  let tightest = null;
  let percent = null;
  for (const w of windows) {
    const pct = quotaPercent(w);
    if (pct !== null && (percent === null || pct > percent)) {
      tightest = w;
      percent = pct;
    }
  }
  const tone = exhaustedUntil || percent === 100 ? 'danger'
    : percent === null ? 'unknown' : percent >= 80 ? 'warn' : 'ok';
  return { tone, percent, tightest, exhausted: Boolean(exhaustedUntil), exhaustedUntil, windows };
}
