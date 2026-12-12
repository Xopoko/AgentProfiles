import React, { useMemo, useState } from 'react';
import { RefreshCw, AlertTriangle } from 'lucide-react';
import { agentLabel, executorDisplayTitle, modelLabel } from '../domain/catalog.js';
import { formatDurationMs, formatShortDate } from '../domain/format.js';

const CHART_PALETTE = [
  'var(--chart-1)',
  'var(--chart-2)',
  'var(--chart-3)',
  'var(--chart-4)',
  'var(--chart-5)',
  'var(--chart-6)',
];

export function StatsView({
  scheme,
  catalog,
  days,
  onChangeDays,
  history,
  loading,
  error,
  onRefresh,
}) {
  const [hoverDay, setHoverDay] = useState(null);

  const labelForKey = useMemo(() => {
    const execMap = new Map();
    const srcMap = new Map((scheme?.sources || []).map((s) => [s.id, s]));
    for (const lvl of scheme?.subagents?.levels || []) {
      for (const ex of lvl.executors || []) {
        const src = srcMap.get(ex.source);
        execMap.set(ex.id, executorDisplayTitle(ex, src, catalog));
      }
    }
    return (key) => execMap.get(key) || agentLabel(key, catalog) || key;
  }, [scheme, catalog]);

  const chartData = useMemo(() => {
    const byDay = history?.byDay || [];
    const totalsByKey = new Map();
    for (const day of byDay) {
      for (const [k, v] of Object.entries(day.series || {})) {
        totalsByKey.set(k, (totalsByKey.get(k) || 0) + Number(v || 0));
      }
    }
    const sortedKeys = [...totalsByKey.entries()]
      .sort((a, b) => b[1] - a[1])
      .map(([k]) => k);

    const primaryKeys = sortedKeys.slice(0, 5);
    const hasOther = sortedKeys.length > 5;
    const seriesKeys = hasOther ? [...primaryKeys, '__other__'] : primaryKeys;

    const bars = byDay.map((day) => {
      const segments = [];
      let sum = 0;
      for (const key of primaryKeys) {
        const val = Number(day.series?.[key] || 0);
        if (val > 0) {
          segments.push({ key, value: val, y0: sum, y1: sum + val });
          sum += val;
        }
      }
      if (hasOther) {
        let otherVal = 0;
        for (const [k, v] of Object.entries(day.series || {})) {
          if (!primaryKeys.includes(k)) otherVal += Number(v || 0);
        }
        if (otherVal > 0) {
          segments.push({ key: '__other__', value: otherVal, y0: sum, y1: sum + otherVal });
          sum += otherVal;
        }
      }
      const total = Math.max(sum, Number(day.total || 0));
      if (sum === 0 && total > 0) {
        segments.push({ key: '__other__', value: total, y0: 0, y1: total });
      }
      return { date: day.date, total, segments };
    });

    const maxTotal = Math.max(1, ...bars.map((b) => b.total));
    const yStep = maxTotal <= 5 ? 1 : maxTotal <= 12 ? 2 : maxTotal <= 30 ? 5 : Math.ceil(maxTotal / 5 / 5) * 5;
    const yMax = Math.ceil(maxTotal / yStep) * yStep;
    const ticks = [];
    for (let t = 0; t <= yMax; t += yStep) ticks.push(t);

    return { bars, seriesKeys, yMax, ticks };
  }, [history]);

  const total = history?.total || 0;
  const completed = history?.completed || 0;
  const successPct = total > 0 ? Math.round((completed / total) * 100) : null;
  const byModel = history?.byModel || [];
  const byProject = history?.byProject || [];
  const maxProjectCount = Math.max(1, ...byProject.map((p) => p.total || 0));

  const colorOf = (key) => {
    const idx = chartData.seriesKeys.indexOf(key);
    if (key === '__other__') return 'var(--text-3)';
    return CHART_PALETTE[Math.max(0, idx) % CHART_PALETTE.length];
  };

  const nameOf = (key) => (key === '__other__' ? 'Другие' : labelForKey(key));

  // SVG dimensions
  const svgW = 860;
  const svgH = 220;
  const padL = 36;
  const padR = 14;
  const padT = 12;
  const padB = 28;
  const plotW = svgW - padL - padR;
  const plotH = svgH - padT - padB;

  const barCount = Math.max(1, chartData.bars.length);
  const slotW = plotW / barCount;
  const barW = Math.max(6, Math.min(36, slotW * 0.62));
  const labelEvery = barCount > 14 ? Math.ceil(barCount / 10) : 1;

  return (
    <div className="page-scroll" data-testid="stats-view">
      <div className="page-container">
        <div className="page-header">
          <div>
            <h1>Статистика</h1>
            <p className="page-sub">Отчёты субагентов по всем оркестраторам</p>
          </div>
          <div className="page-actions">
            <div className="seg-inline stats-period" role="radiogroup" aria-label="Период статистики">
              <button
                type="button"
                role="radio"
                aria-checked={days === 7}
                onClick={() => onChangeDays(7)}
              >
                7 дней
              </button>
              <button
                type="button"
                role="radio"
                aria-checked={days === 30}
                onClick={() => onChangeDays(30)}
              >
                30 дней
              </button>
            </div>
            <button
              type="button"
              className={`btn btn-sm ${loading ? 'is-spinning' : ''}`}
              disabled={loading}
              onClick={onRefresh}
            >
              <RefreshCw size={13} />
              Обновить
            </button>
          </div>
        </div>

        {error && (
          <div className="notice notice-error">
            <AlertTriangle size={15} />
            <span>Не удалось загрузить статистику: {error}</span>
          </div>
        )}

        {/* KPI row */}
        <section className="kpi-grid" aria-label="Ключевые показатели">
          <div className="kpi-tile">
            <span className="kpi-label">Агентов</span>
            <strong className="kpi-value">{total}</strong>
            <span className="kpi-sub">за {days} дней</span>
          </div>
          <div className="kpi-tile">
            <span className="kpi-label">Завершено</span>
            <strong className="kpi-value">{successPct !== null ? `${successPct}%` : '—'}</strong>
            <span className="kpi-sub">
              {total > 0 ? `${completed} из ${total}` : 'нет запусков'}
            </span>
          </div>
          <div className="kpi-tile">
            <span className="kpi-label">Медиана времени</span>
            <strong className="kpi-value">{formatDurationMs(history?.medianDurationMs)}</strong>
            <span className="kpi-sub">на одного субагента</span>
          </div>
          <div className="kpi-tile">
            <span className="kpi-label">Переходы на резерв</span>
            <strong className="kpi-value">{history?.fallbacks ?? 0}</strong>
            <span className="kpi-sub">
              {history?.resets > 0 ? `сбросов: ${history.resets}` : 'при исчерпании лимита'}
            </span>
          </div>
        </section>

        {/* Stacked bars SVG */}
        <section className="mon-section" aria-label="Агенты по дням">
          <div className="sec-header">
            <h2>Запуски по дням</h2>
            <div className="chart-legend">
              {chartData.seriesKeys.map((key) => (
                <span key={key} className="legend-item">
                  <span className="legend-swatch" style={{ backgroundColor: colorOf(key) }} />
                  <span>{nameOf(key)}</span>
                </span>
              ))}
            </div>
          </div>

          <div className="panel-card chart-card">
            {chartData.bars.length === 0 || total === 0 ? (
              <div className="empty-inline">
                <span>За выбранный период нет отчётов субагентов</span>
              </div>
            ) : (
              <div className="chart-wrap">
                <svg
                  viewBox={`0 0 ${svgW} ${svgH}`}
                  className="stacked-svg"
                  role="img"
                  aria-label={`График запусков агентов за ${days} дней`}
                >
                  {/* Gridlines */}
                  {chartData.ticks.map((tick) => {
                    const y = padT + plotH - (tick / chartData.yMax) * plotH;
                    return (
                      <g key={tick}>
                        <line
                          x1={padL}
                          x2={svgW - padR}
                          y1={y}
                          y2={y}
                          className="chart-grid"
                        />
                        <text x={padL - 8} y={y + 4} textAnchor="end" className="chart-axis-text">
                          {tick}
                        </text>
                      </g>
                    );
                  })}

                  {/* Bars */}
                  {chartData.bars.map((bar, i) => {
                    const cx = padL + i * slotW + slotW / 2;
                    const x = cx - barW / 2;
                    const isHovered = hoverDay === bar.date;
                    return (
                      <g
                        key={bar.date || i}
                        onMouseEnter={() => setHoverDay(bar.date)}
                        onMouseLeave={() => setHoverDay(null)}
                      >
                        <rect
                          x={padL + i * slotW}
                          y={padT}
                          width={slotW}
                          height={plotH}
                          className={`chart-hit ${isHovered ? 'is-hovered' : ''}`}
                        />
                        {bar.segments.map((seg, si) => {
                          const yTop = padT + plotH - (seg.y1 / chartData.yMax) * plotH;
                          const h = Math.max(1, ((seg.y1 - seg.y0) / chartData.yMax) * plotH);
                          const isTop = si === bar.segments.length - 1;
                          return (
                            <rect
                              key={seg.key}
                              x={x}
                              y={yTop}
                              width={barW}
                              height={h}
                              rx={isTop ? 3 : 0}
                              fill={colorOf(seg.key)}
                            />
                          );
                        })}
                        {(i % labelEvery === 0 || i === chartData.bars.length - 1) && (
                          <text x={cx} y={svgH - 8} textAnchor="middle" className="chart-axis-text">
                            {formatShortDate(bar.date)}
                          </text>
                        )}
                      </g>
                    );
                  })}
                </svg>

                {hoverDay && (() => {
                  const bar = chartData.bars.find((b) => b.date === hoverDay);
                  if (!bar) return null;
                  return (
                    <div className="chart-readout">
                      <strong>{formatShortDate(bar.date)}</strong>
                      <span>Всего: {bar.total}</span>
                      {bar.segments.map((seg) => (
                        <span key={seg.key} className="readout-item">
                          <span className="legend-swatch" style={{ backgroundColor: colorOf(seg.key) }} />
                          {nameOf(seg.key)}: {seg.value}
                        </span>
                      ))}
                    </div>
                  );
                })()}
              </div>
            )}
          </div>
        </section>

        {/* Bottom split: Models + Projects */}
        <div className="stats-split">
          <section className="mon-section" aria-label="По моделям">
            <div className="sec-header">
              <h2>По моделям</h2>
              <span className="sec-count">{byModel.length}</span>
            </div>
            <div className="panel-card">
              {byModel.length === 0 ? (
                <div className="empty-inline">
                  <span>Нет данных по моделям</span>
                </div>
              ) : (
                <div className="table-wrap">
                  <table className="data-table">
                    <thead>
                      <tr>
                        <th>Модель</th>
                        <th className="num">Запусков</th>
                        <th className="num">Успешно</th>
                        <th className="num">Медиана</th>
                      </tr>
                    </thead>
                    <tbody>
                      {byModel.map((row) => {
                        const pct = row.count > 0 ? Math.round((row.completed / row.count) * 100) : 0;
                        const isUnknown = !row.model || row.model === 'unknown';
                        return (
                          <tr key={row.model}>
                            <td>
                              <div className="model-cell">
                                <strong>{isUnknown ? 'по умолчанию' : modelLabel(row.model, catalog)}</strong>
                                <small className={isUnknown ? 'model-cell-hint' : ''}>
                                  {isUnknown ? 'модель не записана в отчёте' : row.model}
                                </small>
                              </div>
                            </td>
                            <td className="num mono-num">{row.count}</td>
                            <td className="num mono-num">{pct}%</td>
                            <td className="num mono-num">{formatDurationMs(row.medianDurationMs)}</td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          </section>

          <section className="mon-section" aria-label="Топ проектов">
            <div className="sec-header">
              <h2>Топ проектов</h2>
              <span className="sec-count">{byProject.length}</span>
            </div>
            <div className="panel-card">
              {byProject.length === 0 ? (
                <div className="empty-inline">
                  <span>Нет данных по проектам</span>
                </div>
              ) : (
                <ul className="projects-list">
                  {byProject.slice(0, 10).map((proj) => {
                    const pct = proj.total > 0 ? Math.round((proj.completed / proj.total) * 100) : 0;
                    const barPct = Math.max(4, Math.round((proj.total / maxProjectCount) * 100));
                    return (
                      <li
                        key={proj.path || proj.project}
                        className="project-row"
                        title={proj.path || proj.project}
                      >
                        <div className="project-row-top">
                          <strong className="project-name">{proj.project}</strong>
                          <span className="project-meta mono-num">
                            {proj.total} · {pct}%
                          </span>
                        </div>
                        <div className="proj-bar">
                          <span className="proj-bar-fill" style={{ width: `${barPct}%` }} />
                        </div>
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>
          </section>
        </div>
      </div>
    </div>
  );
}
