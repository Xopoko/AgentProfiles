import React, { useMemo, useRef } from 'react';
import { Activity, AlertTriangle, RefreshCw } from 'lucide-react';
import { pluralRu } from '../domain/format.js';
import { RunsView } from './RunsView.jsx';
import { HistoryBreakdown, HistoryOverview } from './HistorySections.jsx';
import { TeamUsage } from './TeamUsage.jsx';
import './HistoryView.css';

const PERIODS = [7, 30];
const PERIOD_KEYS = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 };

function LoadError({ error }) {
  return (
    <p className="hv-error" role="alert">
      <AlertTriangle size={16} aria-hidden="true" />
      <span>Не удалось загрузить историю: {error}</span>
    </p>
  );
}

// One message instead of empty figures, an empty chart and an empty details panel.
function HistoryEmpty({ days, pending, error }) {
  if (error) return <LoadError error={error} />;
  return (
    <div className="ap-run-list-empty hv-nothing" aria-busy={pending || undefined}>
      <Activity size={23} aria-hidden="true" />
      {pending ? <p>Загружаю историю…</p> : (
        <div>
          <p className="hv-nothing-title">За {days} {pluralRu(days, 'день', 'дня', 'дней')} запусков не было</p>
          <p>Здесь появятся задачи, которые ведущий агент отдаёт субагентам.</p>
        </div>
      )}
    </div>
  );
}

export function HistoryView({
  scheme, catalog, nowMs, runs = [], runId, onPick, onNavigate,
  days, onChangeDays, history, loading, error, onRefresh, onLoadMore,
}) {
  const periodRefs = useRef([]);
  const recent = history?.recentRuns;
  const activeIds = history?.activeIds;
  const known = useMemo(() => {
    const ids = new Set(activeIds);
    for (const run of recent || []) ids.add(run.id);
    return ids;
  }, [recent, activeIds]);
  // A live run whose report the last read of the history did not see yet still belongs to the period.
  const fresh = runs.filter((run) => run.status === 'running' && !known.has(run.id)).length;
  const shownDays = history?.days ?? days;
  const nothing = !(history?.total > 0) && !runs.length;
  const tabStop = PERIODS.includes(days) ? days : PERIODS[0];

  function onPeriodKey(event) {
    const at = Math.max(0, PERIODS.indexOf(days));
    const next = event.key in PERIOD_KEYS ? (at + PERIOD_KEYS[event.key] + PERIODS.length) % PERIODS.length
      : event.key === 'Home' ? 0 : event.key === 'End' ? PERIODS.length - 1 : null;
    if (next === null) return;
    event.preventDefault();
    onChangeDays(PERIODS[next]);
    periodRefs.current[next]?.focus();
  }

  const actions = (
    <>
      <div className="ap-run-filters" role="radiogroup" aria-label="Период" onKeyDown={onPeriodKey}>
        {PERIODS.map((period, i) => (
          <button key={period} type="button" role="radio" aria-checked={days === period}
            tabIndex={period === tabStop ? 0 : -1} ref={(el) => { periodRefs.current[i] = el; }}
            onClick={() => onChangeDays(period)}>
            {period} дней
          </button>
        ))}
      </div>
      <button type="button" className={`ap-button hv-refresh ${loading ? 'is-loading' : ''}`}
        aria-disabled={loading || undefined} aria-label="Обновить историю"
        onClick={() => { if (!loading) onRefresh(); }}>
        <RefreshCw size={16} aria-hidden="true" />
        Обновить историю
      </button>
    </>
  );

  return (
    <RunsView
      {...{ scheme, catalog, nowMs, runs, runId, onPick, onNavigate }}
      teams={history?.teams}
      total={(history?.total || 0) + fresh}
      period={days}
      pagingDisabled={shownDays !== days}
      onLoadMore={onLoadMore && shownDays === days ? (signal) => onLoadMore(recent.length, signal) : undefined}
      title="История"
      actions={actions}
      before={!nothing && (
        <>
          {error && <LoadError error={error} />}
          <HistoryOverview scheme={scheme} catalog={catalog} days={shownDays} history={history} />
          <TeamUsage key={shownDays} teams={history?.teams} catalog={catalog} />
        </>
      )}
      after={<HistoryBreakdown catalog={catalog} history={history} />}
      placeholder={nothing && (
        <HistoryEmpty days={shownDays} pending={history?.loaded === false} error={error} />
      )}
    />
  );
}
