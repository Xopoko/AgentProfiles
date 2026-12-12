import React from 'react';
import { Activity, Clock3 } from 'lucide-react';
import { formatShortDate, getSourceUsage } from '../domain/format.js';

export function AccountBalance({ source, status, nowMs }) {
  const state = status?.sources?.[source?.id];
  const usage = getSourceUsage(source, state, nowMs);
  if (!source || source.off) return <small className="ap-faint">{source ? 'Выкл.' : 'Нет источника'}</small>;
  if (source.kind === 'local') {
    return state?.ok && state.loaded !== false
      ? <small className="ap-row tone-ok"><Activity size={15} />На связи</small>
      : <small className="ap-faint">{state?.loaded === false ? 'Нет модели' : state ? 'Нет связи' : 'Нет данных'}</small>;
  }
  if (usage.exhausted || usage.percent === 100) {
    const date = formatShortDate(usage.exhaustedUntil || usage.tightest?.resetsAt);
    return <small className="ap-row tone-warn"><Clock3 size={14} />{date ? 'до ' + date : 'Лимит'}</small>;
  }
  if (usage.percent == null) return <small className="ap-faint">{usage.windows.some((w) => w.unlimited) ? 'Без лимита' : 'Нет данных'}</small>;
  const left = 100 - usage.percent;
  const reserve = Math.max(source.reservePercent || 0, state?.reserve?.percent || 0);
  if (left <= reserve || state?.reserve?.blocked) {
    return <small className="tone-warn">{state?.reserve?.reason === 'unknown' ? 'Нет данных' : 'Резерв ' + left + '%'}</small>;
  }
  return <small className="ap-balance" title={usage.tightest?.resetsAt ? `Сброс ${formatShortDate(usage.tightest.resetsAt)}` : undefined}><span style={{ '--percent': left + '%' }} />{left}%</small>;
}
