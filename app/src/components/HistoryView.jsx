import React from 'react';
import { AlertTriangle, RefreshCw } from 'lucide-react';
import { RunsView } from './RunsView.jsx';
import { HistoryBreakdown, HistoryOverview } from './HistorySections.jsx';
import './HistoryView.css';

const PERIODS = [7, 30];

export function HistoryView({
  scheme, catalog, nowMs, runs, runId, onPick, onNavigate,
  days, onChangeDays, history, loading, error, onRefresh,
}) {
  const actions = (
    <>
      <div className="ap-run-filters" role="radiogroup" aria-label="Период">
        {PERIODS.map((period) => (
          <button key={period} type="button" role="radio" aria-checked={days === period}
            onClick={() => onChangeDays(period)}>
            {period} дней
          </button>
        ))}
      </div>
      <button type="button" className={`ap-button hv-refresh ${loading ? 'is-loading' : ''}`}
        disabled={loading} onClick={onRefresh} aria-label="Обновить историю">
        <RefreshCw size={16} />
        Обновить
      </button>
    </>
  );

  return (
    <RunsView
      {...{ scheme, catalog, nowMs, runs, runId, onPick, onNavigate }}
      title="История"
      actions={actions}
      before={(
        <>
          {error && (
            <p className="hv-error" role="alert">
              <AlertTriangle size={16} />
              <span>Не удалось загрузить историю: {error}</span>
            </p>
          )}
          <HistoryOverview scheme={scheme} catalog={catalog} days={days} history={history} />
        </>
      )}
      after={<HistoryBreakdown catalog={catalog} history={history} />}
    />
  );
}
