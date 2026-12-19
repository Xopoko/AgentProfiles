import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Activity, AlertTriangle, ChartColumn, RefreshCw } from 'lucide-react';
import { navigationKey, t } from '../i18n/index.js';
import { RunsView } from './RunsView.jsx';
import { HistoryBreakdown, HistoryOverview } from './HistorySections.jsx';
import { TeamUsage } from './TeamUsage.jsx';
import { FeedbackHistory } from './FeedbackHistory.jsx';
import { AnalyticsView } from './AnalyticsView.jsx';
import './HistoryView.css';

const PERIODS = [7, 30];
const PERIOD_KEYS = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 };

function LoadError({ error }) {
  return (
    <p className="hv-error" role="alert">
      <AlertTriangle size={16} aria-hidden="true" />
      <span>{t('history.loadFailed', { error })}</span>
    </p>
  );
}

// One message instead of empty figures, an empty chart and an empty details panel.
function HistoryEmpty({ days, pending, error }) {
  if (error) return <LoadError error={error} />;
  return (
    <div className="ap-run-list-empty hv-nothing" aria-busy={pending || undefined}>
      <Activity size={23} aria-hidden="true" />
      {pending ? <p>{t('history.loading')}</p> : (
        <div>
          <p className="hv-nothing-title">{t('history.noRuns', { count: days })}</p>
          <p>{t('history.emptyHint')}</p>
        </div>
      )}
    </div>
  );
}

export default function HistoryView({
  scheme, catalog, nowMs, runs = [], runId, findRuns, onPick, onNavigate,
  days, onChangeDays, history, loading, error, onRefresh, onLoadMore,
}) {
  const periodRefs = useRef([]);
  const [analytics, setAnalytics] = useState(false);
  useEffect(() => { setAnalytics(false); }, [findRuns, runId]);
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
    const key = navigationKey(event.key);
    const next = key in PERIOD_KEYS ? (at + PERIOD_KEYS[key] + PERIODS.length) % PERIODS.length
      : event.key === 'Home' ? 0 : event.key === 'End' ? PERIODS.length - 1 : null;
    if (next === null) return;
    event.preventDefault();
    onChangeDays(PERIODS[next]);
    periodRefs.current[next]?.focus();
  }

  if (analytics) {
    return <AnalyticsView catalog={catalog} snapshot={history?.snapshot} onBack={() => setAnalytics(false)} />;
  }

  const actions = (
    <>
      {window.api?.analytics && (
        <button type="button" className="ap-button" data-testid="open-analytics"
          onClick={() => setAnalytics(true)}>
          <ChartColumn size={16} aria-hidden="true" />
          {t('analytics.title')}
        </button>
      )}
      <div className="ap-run-filters" role="radiogroup" aria-label={t('history.period')} onKeyDown={onPeriodKey}>
        {PERIODS.map((period, i) => (
          <button key={period} type="button" role="radio" aria-checked={days === period}
            tabIndex={period === tabStop ? 0 : -1} ref={(el) => { periodRefs.current[i] = el; }}
            onClick={() => onChangeDays(period)}>
            {t('history.periodDays', { count: period })}
          </button>
        ))}
      </div>
      <button type="button" className={`ap-button hv-refresh ${loading ? 'is-loading' : ''}`}
        aria-disabled={loading || undefined} aria-label={t('history.refresh')}
        onClick={() => { if (!loading) onRefresh(); }}>
        <RefreshCw size={16} aria-hidden="true" />
        {t('history.refresh')}
      </button>
    </>
  );

  return (
    <RunsView
      {...{ scheme, catalog, nowMs, runs, runId, findRuns, onPick, onNavigate, history }}
      teams={history?.teams}
      total={(history?.total || 0) + fresh}
      period={days}
      pagingDisabled={shownDays !== days}
      onLoadMore={shownDays === days ? onLoadMore : undefined} onRefresh={onRefresh}
      title={t('history.title')}
      actions={actions}
      before={(
        <>
          {!nothing && error && <LoadError error={error} />}
          {!nothing && <HistoryOverview scheme={scheme} catalog={catalog} days={shownDays} history={history} />}
          <FeedbackHistory key={'feedback-' + shownDays} feedback={history?.feedback} days={shownDays} catalog={catalog} />
          {!nothing && <TeamUsage key={shownDays} teams={history?.teams} catalog={catalog} />}
        </>
      )}
      after={<HistoryBreakdown catalog={catalog} history={history} />}
      placeholder={nothing && (
        <HistoryEmpty days={shownDays} pending={history?.loaded === false} error={error} />
      )}
    />
  );
}
