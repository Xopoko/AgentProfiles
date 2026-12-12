const MONTHS_RU = ['янв', 'фев', 'мар', 'апр', 'мая', 'июн', 'июл', 'авг', 'сен', 'окт', 'ноя', 'дек'];

const WINDOW_LABELS = {
  '5h': '5ч',
  week: 'неделя',
  month: 'месяц',
};

export function windowLabel(name, group) {
  const base = WINDOW_LABELS[name] || name || '';
  if (!group) return base;
  const shortGroup = /claude/i.test(group) ? 'Claude/GPT' : group;
  return `${base} · ${shortGroup}`;
}

export function shortVersion(raw) {
  if (!raw) return '';
  const m = /(?:^|[^\d.])v?(\d+\.\d+(?:\.\d+)?)/i.exec(String(raw));
  return m ? m[1] : String(raw).trim();
}

export function pluralRu(n, one, few, many) {
  const abs = Math.abs(Math.round(n)) % 100;
  const mod10 = abs % 10;
  if (abs > 10 && abs < 20) return many;
  if (mod10 === 1) return one;
  if (mod10 >= 2 && mod10 <= 4) return few;
  return many;
}

export function runningBadgeText(count) {
  if (!count || count <= 0) return '';
  return `${count} ${pluralRu(count, 'работает', 'работают', 'работают')}`;
}

export function formatShortDate(isoOrMs) {
  if (!isoOrMs) return '';
  const d = new Date(isoOrMs);
  if (Number.isNaN(d.getTime())) return '';
  return `${d.getDate()} ${MONTHS_RU[d.getMonth()]}`;
}

export function formatShortDateTime(isoOrMs) {
  if (!isoOrMs) return '';
  const d = new Date(isoOrMs);
  if (Number.isNaN(d.getTime())) return '';
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  return `${d.getDate()} ${MONTHS_RU[d.getMonth()]}, ${hh}:${mm}`;
}

export function formatTimeHM(isoOrMs) {
  if (!isoOrMs) return '';
  const d = new Date(isoOrMs);
  if (Number.isNaN(d.getTime())) return '';
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

export function formatResetLabel(isoOrMs, nowMs = Date.now()) {
  if (!isoOrMs) return '';
  const d = new Date(isoOrMs);
  if (Number.isNaN(d.getTime())) return '';
  const diffMs = d.getTime() - nowMs;
  if (diffMs <= 0) return 'скоро';
  const mins = Math.round(diffMs / 60000);
  if (mins < 60) return `через ${mins} м`;
  const hours = Math.floor(mins / 60);
  const remMins = mins % 60;
  if (hours < 24) return remMins > 0 ? `через ${hours} ч ${remMins} м` : `через ${hours} ч`;
  return `до ${formatShortDate(d)}`;
}

export function formatCountdown(isoOrMs, nowMs = Date.now()) {
  if (!isoOrMs) return '';
  const d = new Date(isoOrMs);
  if (Number.isNaN(d.getTime())) return '';
  const diffMs = d.getTime() - nowMs;
  if (diffMs <= 0) return 'сброс сейчас';
  const totalMin = Math.floor(diffMs / 60000);
  const days = Math.floor(totalMin / 1440);
  const hours = Math.floor((totalMin % 1440) / 60);
  const mins = totalMin % 60;
  if (days > 0) return `через ${days} д ${hours} ч · ${formatShortDateTime(d)}`;
  if (hours > 0) return `через ${hours} ч ${mins} м · ${formatTimeHM(d)}`;
  return `через ${Math.max(1, mins)} м`;
}

export function formatDurationMs(ms) {
  if (ms == null || !Number.isFinite(ms) || ms < 0) return '—';
  const totalSec = Math.round(ms / 1000);
  if (totalSec < 60) return `${totalSec} с`;
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  if (mins < 60) return secs > 0 ? `${mins} м ${secs} с` : `${mins} м`;
  const hours = Math.floor(mins / 60);
  const remMins = mins % 60;
  return remMins > 0 ? `${hours} ч ${remMins} м` : `${hours} ч`;
}

export function formatElapsed(startedAt, nowMs = Date.now()) {
  if (!startedAt) return '—';
  const start = new Date(startedAt).getTime();
  if (Number.isNaN(start)) return '—';
  const sec = Math.max(0, Math.floor((nowMs - start) / 1000));
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  if (m < 60) return `${m}:${String(s).padStart(2, '0')}`;
  const h = Math.floor(m / 60);
  const rm = m % 60;
  return `${h} ч ${String(rm).padStart(2, '0')} м`;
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

export function modelQuota(source, reading, modelId) {
  if (!reading || !modelId) return reading;
  if (source?.vendor === 'google' && reading.quotaGroups) {
    const group = /^(?:claude|gpt)/i.test(modelId) ? 'claude-gpt' : 'gemini';
    return { ...reading, ...reading.quotaGroups[group] };
  }
  if (source?.vendor === 'anthropic') {
    const model = reading.models?.[modelId.toLowerCase()] ?? reading.models?.[modelId];
    const end = model?.exhaustedUntil;
    if (end && new Date(end) > new Date(reading.exhaustedUntil || 0)) return { ...reading, exhaustedUntil: end };
  }
  return reading;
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
