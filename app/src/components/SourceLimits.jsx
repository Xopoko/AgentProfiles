import React from 'react';
import { AlertCircle, ChevronRight, Plus } from 'lucide-react';
import { getMainLockState } from '../domain/catalog.js';
import { formatCountdown, formatShortDate, getSourceUsage, windowLabel } from '../domain/format.js';
import { SourceGlyph } from './nodes/AgentGlyph.jsx';

const PREVIEW_COUNT = 6;
const TONE_PRIORITY = { danger: 0, warn: 1, ok: 2, unknown: 3 };

function sourceReading(source, sourceStatus, nowMs) {
  if (source.off) return { tone: 'unknown', label: 'Выключен' };
  const exhaustedUntil = sourceStatus?.exhaustedUntil && new Date(sourceStatus.exhaustedUntil).getTime();
  if (exhaustedUntil > nowMs && sourceStatus?.ok === false) {
    return { tone: 'danger', label: 'Исчерпан', reset: exhaustedUntil };
  }
  if (sourceStatus?.loaded === false && source.kind === 'local') {
    return { tone: 'unknown', label: 'Нет модели' };
  }
  if (sourceStatus?.ok && source.kind === 'local') return { tone: 'ok', label: 'На связи' };
  if (!sourceStatus || sourceStatus.error === 'нет данных') return { tone: 'unknown', label: 'Нет данных' };
  if (sourceStatus.ok === false) {
    return { tone: 'unknown', label: source.kind === 'local' ? 'Нет связи' : 'Недоступен' };
  }

  const usage = getSourceUsage(source, sourceStatus, nowMs);
  const reading = {
    tone: usage.tone,
    percent: usage.percent,
    reset: usage.exhausted ? usage.exhaustedUntil : usage.tightest?.resetsAt,
    period: usage.tightest && windowLabel(usage.tightest.name, usage.tightest.group),
  };
  if (usage.exhausted && usage.percent !== 100) return { ...reading, label: 'Исчерпан' };
  if (usage.percent !== null) return { ...reading, label: `${usage.percent}%` };
  if (usage.windows.some((window) => window?.unlimited)) return { tone: 'ok', label: 'Без лимита' };
  return { tone: 'unknown', label: 'Нет данных' };
}

function SourceLimitRow({ source, sourceStatus, reading, nowMs, highlighted, onSelect, onHover }) {
  const { tone, percent, reset, period, label } = reading;
  const lock = getMainLockState(source, sourceStatus);
  const resetMode = source.kind !== 'subscription' || source.off
    ? ''
    : lock.locked ? lock.label : source.resets ? 'ресеты: авто' : 'ресеты: вручную';
  const resetInfo = formatCountdown(reset, nowMs);
  const title = [
    source.name || source.id,
    period ? `${period} · ${label}` : label,
    resetInfo,
    resetMode,
    sourceStatus?.error,
  ].filter(Boolean).join('\n');

  return (
    <li>
      <button
        type="button"
        className="settings-source"
        data-testid={`source-${source.id}`}
        data-tone={tone}
        data-highlighted={highlighted || undefined}
        title={title}
        onClick={() => {
          onHover?.(null);
          onSelect({ type: 'source', id: source.id });
        }}
        onMouseEnter={() => onHover?.(source.id)}
        onMouseLeave={() => onHover?.(null)}
        onFocus={() => onHover?.(source.id)}
        onBlur={() => onHover?.(null)}
      >
        <span className="settings-source-name">
          <SourceGlyph source={source} />
          <span>{source.name || source.id}</span>
        </span>
        <span className="settings-source-usage">
          {percent != null && (
            <span className="settings-meter" aria-hidden="true">
              <span style={{ width: `${percent}%` }} />
            </span>
          )}
          <span className="settings-source-reading">{label}</span>
        </span>
        <span className="settings-source-reset">
          {formatShortDate(reset) || <span aria-hidden="true">—</span>}
        </span>
      </button>
    </li>
  );
}

export function SourceLimits({
  sources,
  status,
  nowMs,
  onSelect,
  onAddSource,
  hoveredSourceId,
  onHoverSource,
  showAll,
  onToggle,
}) {
  const rows = sources
    .map((source) => ({
      source,
      sourceStatus: status?.[source.id],
      reading: sourceReading(source, status?.[source.id], nowMs),
    }))
    .sort((a, b) => {
      if (a.source.kind === 'subscription' && b.source.kind !== 'subscription') return -1;
      if (b.source.kind === 'subscription' && a.source.kind !== 'subscription') return 1;
      return TONE_PRIORITY[a.reading.tone] - TONE_PRIORITY[b.reading.tone]
        || (b.reading.percent ?? -1) - (a.reading.percent ?? -1);
    });
  const canExpand = rows.length > PREVIEW_COUNT;
  const visible = showAll ? rows : rows.slice(0, PREVIEW_COUNT);

  return (
    <section className="settings-limits" aria-labelledby="limits-heading">
      <div className="settings-limits-title">
        <h3 id="limits-heading">Лимиты</h3>
        {canExpand && (
          <button
            type="button"
            className="settings-limits-toggle"
            aria-controls="settings-source-limits"
            aria-expanded={showAll}
            onClick={onToggle}
          >
            {showAll ? 'Свернуть' : `Все ${rows.length}`}
            <ChevronRight size={15} aria-hidden="true" />
          </button>
        )}
      </div>
      {rows.length ? (
        <>
          <div className="settings-source-columns" aria-hidden="true">
            <span>Источник</span>
            <span>Использовано</span>
            <span>Сброс</span>
          </div>
          <ul id="settings-source-limits">
            {visible.map(({ source, sourceStatus, reading }) => (
              <SourceLimitRow
                key={source.id}
                source={source}
                sourceStatus={sourceStatus}
                reading={reading}
                nowMs={nowMs}
                highlighted={hoveredSourceId === source.id}
                onSelect={onSelect}
                onHover={onHoverSource}
              />
            ))}
          </ul>
        </>
      ) : (
        <p className="settings-limits-empty">
          <AlertCircle size={16} aria-hidden="true" />
          В схеме пока нет источников.
        </p>
      )}
      <button type="button" className="btn btn-full settings-add-source" onClick={onAddSource}>
        <Plus size={17} aria-hidden="true" />
        Добавить источник
      </button>
    </section>
  );
}
