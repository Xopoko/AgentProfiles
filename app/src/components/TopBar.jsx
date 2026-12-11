import React from 'react';
import { Undo2, Redo2 } from 'lucide-react';
import { getSourceUsage } from '../domain/format.js';

const VIEWS = [
  { id: 'scheme', label: 'Схема' },
  { id: 'monitoring', label: 'Мониторинг' },
  { id: 'stats', label: 'Статистика' },
];

export function TopBar({
  view,
  onChangeView,
  sources,
  status,
  saveState,
  saveError,
  canUndo,
  canRedo,
  onUndo,
  onRedo,
  onSelectSource,
  nowMs,
}) {
  const subSources = (sources || []).filter((s) => s.kind === 'subscription' && !s.off);

  const saveLabel =
    saveState === 'saving'
      ? 'Сохраняю…'
      : saveState === 'error'
        ? 'Не сохранено'
        : saveState === 'saved'
          ? 'Сохранено'
          : 'Готово';

  return (
    <header className="titlebar" role="banner">
      <div className="brand">
        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <rect x="9" y="2.5" width="6" height="5.5" rx="1.4" />
          <rect x="2.5" y="15.5" width="6" height="5.5" rx="1.4" />
          <rect x="15.5" y="15.5" width="6" height="5.5" rx="1.4" />
          <path d="M12 8v3.5M5.5 15.5V14a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1.5" />
        </svg>
        <span>Оркестрация</span>
      </div>

      <nav className="segmented" role="tablist" aria-label="Разделы">
        {VIEWS.map((item) => (
          <button
            key={item.id}
            type="button"
            role="tab"
            aria-selected={view === item.id}
            onClick={() => onChangeView(item.id)}
          >
            {item.label}
          </button>
        ))}
      </nav>

      <div className="titlebar-right">
        <div className="usage-chips" aria-label="Использование подписок">
          {subSources.map((src) => {
            const st = status?.sources?.[src.id];
            const usage = getSourceUsage(src, st, nowMs);
            const pctText = usage.exhausted
              ? '100%'
              : usage.percent !== null
                ? `${usage.percent}%`
                : '—';
            return (
              <button
                key={src.id}
                type="button"
                className={`usage-chip tone-${usage.tone}`}
                title={`${src.name}: ${usage.summary}`}
                onClick={() => onSelectSource(src.id)}
              >
                <span className="usage-chip-dot" aria-hidden="true" />
                <span className="usage-chip-name">{src.name}</span>
                <span className="usage-chip-pct">{pctText}</span>
              </button>
            );
          })}
        </div>

        <div
          className={`save-state is-${saveState}`}
          title={saveError || saveLabel}
          role="status"
          aria-live="polite"
        >
          <span className="save-dot" aria-hidden="true" />
          <span>{saveLabel}</span>
        </div>

        <div className="history-btns">
          <button
            type="button"
            className="icon-btn"
            disabled={!canUndo}
            onClick={onUndo}
            title="Отменить (Ctrl+Z)"
            aria-label="Отменить"
          >
            <Undo2 size={15} />
          </button>
          <button
            type="button"
            className="icon-btn"
            disabled={!canRedo}
            onClick={onRedo}
            title="Повторить (Ctrl+Shift+Z)"
            aria-label="Повторить"
          >
            <Redo2 size={15} />
          </button>
        </div>
      </div>
    </header>
  );
}
