import React, { useLayoutEffect, useMemo, useRef, useState } from 'react';
import { agentLabel, executorDisplayTitle, modelLabel } from '../domain/catalog.js';
import { formatClock, formatShortDate } from '../domain/format.js';
import { t, locale } from '../i18n/index.js';

// Card colours stay clear of green and amber: in this window they mean outcomes.
const PALETTE = ['var(--chart-1)', 'var(--chart-4)', 'var(--chart-5)', 'var(--chart-6)'];
const OTHER = '__other__';
const NONE = '__none__';
const PRIMARY = PALETTE.length;
const CHART_H = 128;
const PAD = { left: 36, right: 8, top: 8, bottom: 24 };

function niceStep(max) {
  if (max <= 4) return 1;
  const raw = max / 4;
  const pow = 10 ** Math.floor(Math.log10(raw));
  return [1, 2, 5, 10].map((m) => m * pow).find((step) => step >= raw);
}

// Stacked daily bars. A day's total also counts runs that ended before any
// card was assigned; they get their own segment instead of being dropped.
export function buildChart(byDay = []) {
  const totals = new Map();
  for (const day of byDay) {
    for (const [key, value] of Object.entries(day.series || {})) {
      totals.set(key, (totals.get(key) || 0) + Number(value || 0));
    }
  }
  const sorted = [...totals.entries()].filter(([, v]) => v > 0).sort((a, b) => b[1] - a[1]).map(([key]) => key);
  const primary = sorted.slice(0, PRIMARY);
  const hasOther = sorted.length > PRIMARY;

  const bars = byDay.map((day) => {
    const segments = [];
    let sum = 0;
    const add = (key, value) => {
      if (value <= 0) return;
      segments.push({ key, value, y0: sum, y1: sum + value });
      sum += value;
    };
    for (const key of primary) add(key, Number(day.series?.[key] || 0));
    if (hasOther) {
      add(OTHER, Object.entries(day.series || {})
        .filter(([key]) => !primary.includes(key))
        .reduce((acc, [, value]) => acc + Number(value || 0), 0));
    }
    add(NONE, Number(day.total || 0) - sum);
    return { date: day.date, total: sum, failed: Number(day.failed || 0), segments };
  });

  const keys = [...primary];
  if (hasOther) keys.push(OTHER);
  if (bars.some((bar) => bar.segments.some((seg) => seg.key === NONE))) keys.push(NONE);

  const maxTotal = Math.max(1, ...bars.map((bar) => bar.total));
  const step = niceStep(maxTotal);
  const yMax = Math.ceil(maxTotal / step) * step;
  const ticks = [];
  for (let tick = 0; tick <= yMax; tick += step) ticks.push(tick);
  return { bars, keys, yMax, ticks };
}

function useWidth() {
  const ref = useRef(null);
  const [width, setWidth] = useState(0);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return undefined;
    setWidth(Math.round(el.getBoundingClientRect().width));
    const observer = new ResizeObserver(([entry]) => setWidth(Math.round(entry.contentRect.width)));
    observer.observe(el);
    return () => observer.disconnect();
  }, []);
  return [ref, width];
}

// Days are reachable from the keyboard as one stop: arrows, Home and End move between them.
function DailyChart({ history, days, labelOf }) {
  const [pointer, setPointer] = useState(null);
  const [focusDay, setFocusDay] = useState(null);
  const [focused, setFocused] = useState(false);
  const [bodyRef, width] = useWidth();
  const barRefs = useRef([]);
  const chart = useMemo(() => buildChart(history?.byDay), [history]);
  const colorOf = (key) => (key === NONE ? 'var(--edge-strong)' : key === OTHER ? 'var(--text-3)'
    : PALETTE[Math.max(0, chart.keys.indexOf(key)) % PALETTE.length]);
  const nameOf = (key) => (key === NONE ? t('history.noSubagent') : key === OTHER ? t('history.others') : labelOf(key));
  const valueOf = (bar, key) => bar.segments.find((seg) => seg.key === key)?.value || 0;

  const plotW = Math.max(0, width - PAD.left - PAD.right);
  const plotH = CHART_H - PAD.top - PAD.bottom;
  const slotW = plotW / Math.max(1, chart.bars.length);
  const barW = Math.max(4, Math.min(34, slotW * 0.6));
  const labelEvery = Math.max(1, Math.ceil(68 / Math.max(1, slotW)));
  const yOf = (value) => PAD.top + plotH - (value / chart.yMax) * plotH;
  const last = chart.bars.length - 1;
  const focusIndex = chart.bars.findIndex((bar) => bar.date === focusDay);
  const current = focusIndex >= 0 ? focusIndex : last;
  const activeDay = pointer ?? (focused ? focusDay : null);
  const shown = chart.bars.find((bar) => bar.date === activeDay) || chart.bars[last];

  const describe = (bar) => [
    `${formatShortDate(bar.date)}: ${t('history.runs', { count: bar.total })}`,
    bar.failed > 0 ? t('history.failedInline', { count: bar.failed }) : null,
    ...bar.segments.map((seg) => `${nameOf(seg.key)} ${seg.value}`),
  ].filter(Boolean).join(', ');

  function onKeyDown(event) {
    const target = { ArrowLeft: current - 1, ArrowRight: current + 1, Home: 0, End: last }[event.key];
    if (target === undefined) return;
    event.preventDefault();
    barRefs.current[Math.min(last, Math.max(0, target))]?.focus();
  }

  return (
    <>
      <div className="hv-chart-body" ref={bodyRef} hidden={!chart.bars.length}>
        {width > 0 && chart.bars.length > 0 && (
          <svg width={width} height={CHART_H} role="group" onKeyDown={onKeyDown}
            aria-label={t('history.chartLabel', { count: days })}>
            <g aria-hidden="true">
              {chart.ticks.map((tick) => (
                <g key={tick}>
                  <line x1={PAD.left} x2={width - PAD.right} y1={yOf(tick)} y2={yOf(tick)} className="hv-grid" />
                  <text x={PAD.left - 8} y={yOf(tick) + 4} textAnchor="end" className="hv-axis">{tick}</text>
                </g>
              ))}
            </g>
            {chart.bars.map((bar, i) => {
              const cx = PAD.left + i * slotW + slotW / 2;
              return (
                <g key={bar.date || i} className="hv-bar" role="img" aria-label={describe(bar)}
                  tabIndex={i === current ? 0 : -1} ref={(el) => { barRefs.current[i] = el; }}
                  onFocus={() => { setFocusDay(bar.date); setFocused(true); }}
                  onBlur={() => setFocused(false)}
                  onMouseEnter={() => setPointer(bar.date)} onMouseLeave={() => setPointer(null)}>
                  <rect x={PAD.left + i * slotW + 1} y={PAD.top} width={Math.max(0, slotW - 2)} height={plotH} rx={4}
                    className={`hv-hit ${activeDay === bar.date ? 'is-hovered' : ''}`} />
                  {bar.segments.map((seg, si) => (
                    <rect key={seg.key} x={cx - barW / 2} y={yOf(seg.y1)} width={barW}
                      height={Math.max(1, ((seg.y1 - seg.y0) / chart.yMax) * plotH)}
                      rx={si === bar.segments.length - 1 ? 2 : 0} fill={colorOf(seg.key)} />
                  ))}
                  {((last - i) % labelEvery === 0) && (
                    <text x={cx} y={CHART_H - 6} textAnchor="middle" className="hv-axis">{formatShortDate(bar.date)}</text>
                  )}
                </g>
              );
            })}
          </svg>
        )}
      </div>
      {shown && (
        <p className="hv-readout">
          <strong>{formatShortDate(shown.date)}</strong>
          <span>{t('history.dayTotal', { value: shown.total })}</span>
          {shown.failed > 0 && <span>{t('history.dayFailed', { value: shown.failed })}</span>}
          {chart.keys.map((key) => (
            <span key={key}>
              <span className="hv-swatch" style={{ backgroundColor: colorOf(key) }} />
              {nameOf(key)}: {valueOf(shown, key)}
            </span>
          ))}
        </p>
      )}
    </>
  );
}

// Both versions see the same sample. Non-default recall includes abstentions.
function PairedComparisonSummary({ paired }) {
  const count = paired.v1.matched + paired.v1.different + paired.v1.abstained;
  return (
    <span className="hv-compare-pairs" data-testid="history-comparisons">
      <span className="hv-compare-heading">{t('runs.compareTitle')} v1 + v2 · {t('history.runs', { count })}</span>
      {['v1', 'v2'].map((key) => {
        const counts = paired[key];
        const other = counts.nonDefault;
        const otherTotal = other.matched + other.different + other.abstained;
        return (
          <span key={key} className="hv-compare-row" data-testid={`history-comparisons-${key}`} title={t('history.compareTitle', counts.defaults)}>
            <span className="hv-compare-version">{key}</span>
            <span className="hv-compare-text">
              {counts.matched + counts.different ? t('history.comparePair', {
                matched: counts.matched, total: counts.matched + counts.different, abstained: counts.abstained,
              }) : t('history.compareAbstained', { count: counts.abstained })}
              {otherTotal > 0 && (
                <span data-testid={`history-comparisons-${key}-other`}>
                  {' · '}{t('history.compareOther', { matched: other.matched, total: otherTotal, abstained: other.abstained })}
                </span>
              )}
            </span>
          </span>
        );
      })}
    </span>
  );
}

function ComparisonSummary({ comparisons, paired }) {
  if (paired) return <PairedComparisonSummary paired={paired} />;
  if (!comparisons) return null;
  const { matched, different, abstained } = comparisons;
  const comparable = matched + different;
  return (
    <span data-testid="history-comparisons" title={t('history.compareTitle', comparisons.defaults)}>
      {comparable > 0 && t('history.compareMatched', { matched, total: comparable })}
      {comparable > 0 && abstained > 0 && ', '}
      {abstained > 0 && t('history.compareAbstained', { count: abstained })}
    </span>
  );
}

// The period in one line instead of four big figures: the runs list is what people come for.
function HistorySummary({ days, history }) {
  const total = history?.total || 0;
  const completed = history?.completed || 0;
  const fallbacks = history?.fallbacks || 0;
  const resets = history?.resets || 0;
  const median = formatClock(history?.medianDurationMs);
  return (
    <p className="hv-summary">
      <span>
        <strong data-testid="history-total">{total}</strong> {t('history.runsNoun', { count: total })} {t('history.inDays', { count: days })}
      </span>
      {total > 0 && <span><strong>{Math.round((completed / total) * 100)}%</strong> {t('history.completed')}</span>}
      {median !== '—' && <span>{t('history.median')} <strong>{median}</strong></span>}
      {(total > 0 || fallbacks > 0) && <span><strong>{fallbacks}</strong> {t('history.fallbacksNoun', { count: fallbacks })}</span>}
      {resets > 0 && <span><strong>{resets}</strong> {t('history.resetsNoun', { count: resets })}</span>}
      <ComparisonSummary comparisons={history?.comparisons} paired={history?.pairedComparisons} />
    </p>
  );
}

export function HistoryOverview({ scheme, catalog, days, history }) {
  const language = locale();
  const labelOf = useMemo(() => {
    const sources = new Map((scheme?.sources || []).map((source) => [source.id, source]));
    const executors = new Map();
    for (const level of scheme?.subagents?.levels || []) {
      for (const ex of level.executors || []) {
        executors.set(ex.id, executorDisplayTitle(ex, sources.get(ex.source), catalog));
      }
    }
    return (key) => executors.get(key) || agentLabel(key, catalog) || key;
  }, [scheme, catalog, language]);

  return (
    <section className="hv-card hv-overview" data-testid="stats-view" aria-label={t('history.runsByDay')}>
      <HistorySummary days={days} history={history} />
      <DailyChart history={history} days={days} labelOf={labelOf} />
    </section>
  );
}

export function HistoryBreakdown({ catalog, history }) {
  const byModel = history?.byModel || [];
  const projects = history?.byProject || [];
  const byProject = projects.slice(0, 10);
  const maxProject = Math.max(1, ...byProject.map((p) => p.total || 0));
  if (!byModel.length && !byProject.length) return null;

  return (
    <div className="hv-breakdown">
      {byModel.length > 0 && (
        <section className="hv-section" aria-label={t('history.byModel')}>
          <header className="hv-section-head">
            <h2>{t('history.byModel')}</h2>
            <span className="hv-count">{byModel.length}</span>
          </header>
          <div className="hv-card">
            <table className="hv-table">
              <thead>
                <tr>
                  <th scope="col">{t('history.colModel')}</th>
                  <th scope="col" className="num">{t('history.colRuns')}</th>
                  <th scope="col" className="num">{t('history.colSuccess')}</th>
                  <th scope="col" className="num">{t('history.colMedian')}</th>
                </tr>
              </thead>
              <tbody>
                {byModel.map((row) => {
                  const unknown = !row.model || row.model === 'unknown';
                  const name = unknown ? t('history.defaultModel') : modelLabel(row.model, catalog);
                  return (
                    <tr key={row.model}>
                      <td>
                        <strong title={name}>{name}</strong>
                        <small className={unknown ? 'hv-hint' : undefined} title={unknown ? undefined : row.model}>{unknown ? t('history.modelNotRecorded') : row.model}</small>
                      </td>
                      <td className="num">{row.count}</td>
                      <td className="num">{row.count > 0 ? Math.round((row.completed / row.count) * 100) : 0}%</td>
                      <td className="num">{formatClock(row.medianDurationMs)}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </section>
      )}
      {byProject.length > 0 && (
        <section className="hv-section" aria-label={t('history.topProjects')}>
          <header className="hv-section-head">
            <h2>{t('history.topProjects')}</h2>
            <span className="hv-count">{projects.length}</span>
          </header>
          <div className="hv-card">
            <ul className="hv-projects">
              {byProject.map((project) => (
                <li key={project.path || project.project} title={project.path || project.project}>
                  <div className="hv-project-top">
                    <strong>{project.project}</strong>
                    <span>{project.total} · {project.total > 0 ? Math.round((project.completed / project.total) * 100) : 0}%</span>
                  </div>
                  <span className="hv-project-bar">
                    <span style={{ width: `${Math.max(3, Math.round((project.total / maxProject) * 100))}%` }} />
                  </span>
                </li>
              ))}
            </ul>
          </div>
        </section>
      )}
    </div>
  );
}
