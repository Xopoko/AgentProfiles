import { ChartNoAxesColumn, ChevronDown } from 'lucide-react';
import { t } from '../i18n/index.js';

function Outcomes({ label, stats }) {
  if (!stats?.n) return null;
  const { n, blocked, failed, p50s, session, effort } = stats;
  return (
    <div className="ms-group">
      <strong>{label} · {n}</strong>
      {p50s != null && <span>{t('history.statsMedian', { seconds: p50s })}</span>}
      <small>{t('history.statsOutcomes', { blocked, failed, reused: session?.reused?.n ?? 0 })}</small>
      {Object.keys(effort).length > 1 && (
        <small>{Object.entries(effort).map(([level, row]) => `${level} × ${row.n}`).join(' · ')}</small>
      )}
    </div>
  );
}

export function ModelStats({ data }) {
  if (!data) return null;
  const { read, write, benchmarks, calibration } = data;
  const { terminal, sweep, rewrite } = benchmarks ?? {};
  return (
    <details className="ms" data-testid="model-stats" onToggle={({ currentTarget }) => {
      if (currentTarget.open) currentTarget.scrollIntoView({ block: 'nearest' });
    }}>
      <summary>
        <ChartNoAxesColumn size={17} aria-hidden="true" />
        {t('history.statsTitle')}
        <ChevronDown size={16} aria-hidden="true" />
      </summary>
      <Outcomes label={t('history.statsRead')} stats={read} />
      <Outcomes label={t('history.statsWrite')} stats={write} />
      <p>{read.n + write.n ? t('history.statsScope') : t('history.statsNoRuns')}</p>
      {calibration && (
        <div className="ms-group">
          <strong>{t('history.calibrationTitle')} · {calibration.effort}</strong>
          <small>{t('history.calibrationTests', { seconds: calibration.testSeconds })}</small>
          <small>{t('history.calibrationEdit', { seconds: calibration.editSeconds })}</small>
        </div>
      )}
      {terminal && <p title={terminal.url}>Terminal-Bench 4.1 · {terminal.score}% ({terminal.effort})</p>}
      {sweep && <p title={sweep.url}>SWE-sweep · {sweep.reward}%{sweep.parallel && ` ${t('history.parallelSearch')}`}</p>}
      {rewrite && (
        <>
          <table>
            <caption title={rewrite.url}>VulcanBench · Frontier v4</caption>
            <thead><tr><th>{t('history.colEffort')}</th><th>{t('history.colPassed')}</th><th>{t('history.colCode')}</th><th>{t('history.colMinutes')}</th></tr></thead>
            <tbody>{rewrite.levels.map((level, i) => (
              <tr key={level}>
                <td>{level}</td><td>{rewrite.passed[i]}/{rewrite.n}</td>
                <td>{rewrite.quality[i].toFixed(1)}</td><td>{(rewrite.seconds[i] / 60).toFixed(1)}</td>
              </tr>
            ))}</tbody>
          </table>
          <p>{rewrite.cli} · {benchmarks.asOf}</p>
          {rewrite.opus48ReplyPct && <p>{t('history.opusReplies')}</p>}
          {rewrite.judged && <p>{t('history.judgedCode')}</p>}
        </>
      )}
      {!benchmarks && <p>{t('history.noBenchmarks')}</p>}
    </details>
  );
}
