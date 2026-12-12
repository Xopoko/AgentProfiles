import React from 'react';
import { Activity, Clock3 } from 'lucide-react';
import { accountReserve, formatShortDate, getSourceUsage, modelQuota } from '../domain/format.js';

export function accountQuotaStatus(source, statuses, modelId) {
  if (!source) return undefined;
  const reading = statuses?.[source.id];
  if (!reading) return reading;
  const accountSources = reading.reserve?.accountSources;
  if (!accountSources || accountSources.length < 2) return modelQuota(source, reading, modelId);

  let latest = null;
  let latestAt = -Infinity;
  for (const id of accountSources) {
    const candidate = statuses[id];
    if (candidate?.ok !== true || !Array.isArray(candidate.windows)) continue;
    const value = candidate.observedAt ?? candidate.at;
    const at = typeof value === 'string' ? Date.parse(value) : value;
    const order = Number.isFinite(at) ? at : 0;
    if (order > latestAt) {
      latest = candidate;
      latestAt = order;
    }
  }
  const shared = latest ? { ...reading, ok: true, plan: latest.plan ?? reading.plan, windows: latest.windows } : reading;
  return modelQuota(source, shared, modelId);
}

export function AccountBalance({ source, status, nowMs, modelId }) {
  const state = accountQuotaStatus(source, status?.sources, modelId);
  const usage = getSourceUsage(source, state, nowMs);
  const reserve = accountReserve(state, nowMs);
  if (!source || source.off) return <small className="ap-faint">{source ? 'Выкл.' : 'Нет источника'}</small>;
  if (source.kind === 'local') {
    return state?.ok && state.loaded !== false
      ? <small className="ap-row tone-ok"><Activity size={15} />На связи</small>
      : <small className="ap-faint">{state?.loaded === false ? 'Нет модели' : state ? 'Нет связи' : 'Нет данных'}</small>;
  }
  if (usage.exhausted || usage.percent === 100 || reserve?.reason === 'exhausted') {
    const date = formatShortDate(usage.exhaustedUntil || reserve?.resetsAt || usage.tightest?.resetsAt);
    return <small className="ap-row tone-warn"><Clock3 size={14} />{date ? 'до ' + date : 'Лимит'}</small>;
  }
  if (reserve?.blocked) {
    const left = reserve.remaining == null ? null : Math.floor(reserve.remaining);
    return <small className="tone-warn">
      {reserve.reason === 'unknown' ? 'Нет свежих данных' : left === null ? 'В резерве' : 'Резерв ' + left + '%'}
    </small>;
  }
  if (usage.percent == null) return <small className="ap-faint">{usage.windows.some((w) => w.unlimited) ? 'Без лимита' : 'Нет данных'}</small>;
  const left = 100 - usage.percent;
  return <small className="ap-balance" title={usage.tightest?.resetsAt ? `Сброс ${formatShortDate(usage.tightest.resetsAt)}` : undefined}><span style={{ '--percent': left + '%' }} />{left}%</small>;
}
