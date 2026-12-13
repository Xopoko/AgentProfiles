import React, { useLayoutEffect, useMemo, useRef, useState } from 'react';
import { agentLabel, executorDisplayTitle, modelLabel } from '../domain/catalog.js';
import { formatDurationMs, formatShortDate } from '../domain/format.js';

const PALETTE = ['var(--chart-1)', 'var(--chart-2)', 'var(--chart-3)', 'var(--chart-4)', 'var(--chart-5)', 'var(--chart-6)'];
const OTHER = '__other__';
const NONE = '__none__';
const PRIMARY = 5;
const CHART_H = 160;
const PAD = { left: 36, right: 8, top: 10, bottom: 26 };

function niceStep(max) {
  if (max <= 4) return 1;
  const raw = max / 4;
  const pow = 10 ** Math.floor(Math.log10(raw));
  return [1, 2, 5, 10].map((m) => m * pow).find((step) => step >= raw);
}

// Stacked daily bars. A day's total also counts runs that ended before any
// executor was assigned; they get their own segment instead of being dropped.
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
    return { date: day.date, total: sum, segments };
  });

  const keys = [...primary];
  if (hasOther) keys.push(OTHER);
  if (bars.some((bar) => bar.segments.some((seg) => seg.key === NONE))) keys.push(NONE);

  const maxTotal = Math.max(1, ...bars.map((bar) => bar.total));
  const step = niceStep(maxTotal);
  const yMax = Math.ceil(maxTotal / step) * step;
  const ticks = [];
  for (let t = 0; t <= yMax; t += step) ticks.push(t);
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

function DailyChart({ history, days, labelOf }) {
  const [hoverDay, setHoverDay] = useState(null);
  const [bodyRef, width] = useWidth();
  const chart = useMemo(() => buildChart(history?.byDay), [history]);
  const colorOf = (key) => (key === NONE ? 'var(--edge-strong)' : key === OTHER ? 'var(--text-3)'
    : PALETTE[Math.max(0, chart.keys.indexOf(key)) % PALETTE.length]);
  const nameOf = (key) => (key === NONE ? 'Не назначено' : key === OTHER ? 'Другие' : labelOf(key));
  const empty = !chart.bars.length || !(history?.total > 0);

  const plotW = Math.max(0, width - PAD.left - PAD.right);
  const plotH = CHART_H - PAD.top - PAD.bottom;
  const slotW = plotW / Math.max(1, chart.bars.length);
  const barW = Math.max(4, Math.min(34, slotW * 0.6));
  const labelEvery = Math.max(1, Math.ceil(46 / Math.max(1, slotW)));
  const yOf = (value) => PAD.top + plotH - (value / chart.yMax) * plotH;
  const shown = chart.bars.find((bar) => bar.date === hoverDay) || chart.bars[chart.bars.length - 1];

  return (
    <section className="hv-card hv-chart" aria-label="Запуски по дням">
      <header className="hv-card-head">
        <h3>Запуски по дням</h3>
        {!empty && (
          <ul className="hv-legend">
            {chart.keys.map((key) => (
              <li key={key}><span className="hv-swatch" style={{ backgroundColor: colorOf(key) }} />{nameOf(key)}</li>
            ))}
          </ul>
        )}
      </header>
      <div className="hv-chart-body" ref={bodyRef}>
        {empty ? (
          <p className="hv-empty">За выбранный период запусков нет</p>
        ) : width > 0 && (
          <svg width={width} height={CHART_H} role="img" aria-label={`Запуски по дням за ${days} дней`}>
            {chart.ticks.map((tick) => (
              <g key={tick}>
                <line x1={PAD.left} x2={width - PAD.right} y1={yOf(tick)} y2={yOf(tick)} className="hv-grid" />
                <text x={PAD.left - 8} y={yOf(tick) + 4} textAnchor="end" className="hv-axis">{tick}</text>
              </g>
            ))}
            {chart.bars.map((bar, i) => {
              const cx = PAD.left + i * slotW + slotW / 2;
              const last = chart.bars.length - 1;
              return (
                <g key={bar.date || i} onMouseEnter={() => setHoverDay(bar.date)} onMouseLeave={() => setHoverDay(null)}>
                  <rect x={PAD.left + i * slotW} y={PAD.top} width={slotW} height={plotH}
                    className={`hv-hit ${hoverDay === bar.date ? 'is-hovered' : ''}`} />
                  {bar.segments.map((seg, si) => (
                    <rect key={seg.key} x={cx - barW / 2} y={yOf(seg.y1)} width={barW}
                      height={Math.max(1, ((seg.y1 - seg.y0) / chart.yMax) * plotH)}
                      rx={si === bar.segments.length - 1 ? 2 : 0} fill={colorOf(seg.key)} />
                  ))}
                  {((last - i) % labelEvery === 0) && (
                    <text x={cx} y={CHART_H - 7} textAnchor="middle" className="hv-axis">{formatShortDate(bar.date)}</text>
                  )}
                </g>
              );
            })}
          </svg>
        )}
      </div>
      {!empty && shown && (
        <p className="hv-readout">
          <strong>{formatShortDate(shown.date)}</strong>
          <span>Всего: {shown.total}</span>
          {shown.segments.map((seg) => (
            <span key={seg.key}>
              <span className="hv-swatch" style={{ backgroundColor: colorOf(seg.key) }} />
              {nameOf(seg.key)}: {seg.value}
            </span>
          ))}
        </p>
      )}
    </section>
  );
}

export function HistoryOverview({ scheme, catalog, days, history }) {
  const labelOf = useMemo(() => {
    const sources = new Map((scheme?.sources || []).map((source) => [source.id, source]));
    const executors = new Map();
    for (const level of scheme?.subagents?.levels || []) {
      for (const ex of level.executors || []) {
        executors.set(ex.id, executorDisplayTitle(ex, sources.get(ex.source), catalog));
      }
    }
    return (key) => executors.get(key) || agentLabel(key, catalog) || key;
  }, [scheme, catalog]);

  const total = history?.total || 0;
  const completed = history?.completed || 0;
  const kpis = [
    { label: 'Запусков', value: total, sub: `за ${days} дней`, testId: 'history-total' },
    {
      label: 'Завершено',
      value: total > 0 ? `${Math.round((completed / total) * 100)}%` : '—',
      sub: total > 0 ? `${completed} из ${total}` : 'нет запусков',
    },
    { label: 'Медиана времени', value: formatDurationMs(history?.medianDurationMs), sub: 'на одного субагента' },
    {
      label: 'Переходы на резерв',
      value: history?.fallbacks ?? 0,
      sub: history?.resets > 0 ? `сбросов: ${history.resets}` : 'при исчерпании лимита',
    },
  ];

  return (
    <div className="hv-overview" data-testid="stats-view">
      <dl className="hv-card hv-kpis" aria-label="Ключевые показатели">
        {kpis.map((kpi) => (
          <div className="hv-kpi" key={kpi.label}>
            <dt>{kpi.label}<small>{kpi.sub}</small></dt>
            <dd data-testid={kpi.testId}>{kpi.value}</dd>
          </div>
        ))}
      </dl>
      <DailyChart history={history} days={days} labelOf={labelOf} />
    </div>
  );
}

export function HistoryBreakdown({ catalog, history }) {
  const byModel = history?.byModel || [];
  const byProject = (history?.byProject || []).slice(0, 10);
  const maxProject = Math.max(1, ...byProject.map((p) => p.total || 0));

  return (
    <div className="hv-breakdown">
      <section className="hv-section" aria-label="По моделям">
        <header className="hv-section-head">
          <h2>По моделям</h2>
          <span className="hv-count">{byModel.length}</span>
        </header>
        <div className="hv-card">
          {!byModel.length ? <p className="hv-empty">Нет данных по моделям</p> : (
            <table className="hv-table">
              <thead>
                <tr>
                  <th scope="col">Модель</th>
                  <th scope="col" className="num">Запусков</th>
                  <th scope="col" className="num">Успешно</th>
                  <th scope="col" className="num">Медиана</th>
                </tr>
              </thead>
              <tbody>
                {byModel.map((row) => {
                  const unknown = !row.model || row.model === 'unknown';
                  const name = unknown ? 'по умолчанию' : modelLabel(row.model, catalog);
                  return (
                    <tr key={row.model}>
                      <td>
                        <strong title={name}>{name}</strong>
                        <small className={unknown ? 'hv-hint' : undefined} title={unknown ? undefined : row.model}>{unknown ? 'модель не записана в отчёте' : row.model}</small>
                      </td>
                      <td className="num">{row.count}</td>
                      <td className="num">{row.count > 0 ? Math.round((row.completed / row.count) * 100) : 0}%</td>
                      <td className="num">{formatDurationMs(row.medianDurationMs)}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}
        </div>
      </section>
      <section className="hv-section" aria-label="Топ проектов">
        <header className="hv-section-head">
          <h2>Топ проектов</h2>
          <span className="hv-count">{history?.byProject?.length || 0}</span>
        </header>
        <div className="hv-card">
          {!byProject.length ? <p className="hv-empty">Нет данных по проектам</p> : (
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
          )}
        </div>
      </section>
    </div>
  );
}
