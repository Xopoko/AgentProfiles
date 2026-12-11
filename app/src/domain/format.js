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

/**
 * Returns tightest usage window and severity tone for a source.
 * tone: 'ok' (<80%) | 'warn' (>=80%) | 'danger' (exhausted or 100%) | 'unknown'
 */
export function getSourceUsage(source, sourceStatus, nowMs = Date.now()) {
  if (!sourceStatus || sourceStatus.ok === false) {
    return {
      tone: 'unknown',
      percent: null,
      tightest: null,
      exhausted: false,
      exhaustedUntil: null,
      summary: source?.kind === 'local' ? 'нет связи' : 'нет данных',
    };
  }

  const exhaustedUntil = sourceStatus.exhaustedUntil ? new Date(sourceStatus.exhaustedUntil).getTime() : null;
  const exhausted = Boolean(exhaustedUntil && exhaustedUntil > nowMs);

  const windows = Array.isArray(sourceStatus.windows) ? sourceStatus.windows : [];
  let tightest = null;
  for (const w of windows) {
    if (typeof w?.usedPercent !== 'number') continue;
    if (!tightest || w.usedPercent > tightest.usedPercent) tightest = w;
  }

  if (source?.kind === 'local') {
    const model = sourceStatus.model || sourceStatus.family || 'готов';
    return {
      tone: 'ok',
      percent: null,
      tightest: null,
      exhausted: false,
      exhaustedUntil: null,
      summary: model,
    };
  }

  const pct = tightest ? Math.max(0, Math.min(100, Math.round(tightest.usedPercent))) : null;
  let tone = 'unknown';
  if (exhausted || (pct !== null && pct >= 100)) tone = 'danger';
  else if (pct !== null && pct >= 80) tone = 'warn';
  else if (pct !== null) tone = 'ok';

  let summary = 'нет данных';
  if (exhausted) {
    summary = `исчерпан · ${formatResetLabel(exhaustedUntil, nowMs)}`;
  } else if (tightest) {
    const wName = windowLabel(tightest.name);
    const reset = formatResetLabel(tightest.resetsAt, nowMs);
    summary = reset ? `${wName} ${pct}% · ${reset}` : `${wName} ${pct}%`;
  } else if (sourceStatus.plan) {
    summary = sourceStatus.plan;
  }

  return { tone, percent: pct, tightest, exhausted, exhaustedUntil, summary };
}

export function usageToneColor(tone) {
  switch (tone) {
    case 'ok':
      return 'var(--ok)';
    case 'warn':
      return 'var(--warn)';
    case 'danger':
      return 'var(--danger)';
    default:
      return 'var(--line-strong)';
  }
}
