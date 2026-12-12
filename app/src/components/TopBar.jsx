import React, { useRef } from 'react';
import { Activity, Box, ChartColumn, CloudCheck, Monitor, Redo2, Server, Settings2, SquareTerminal, Undo2, Workflow } from 'lucide-react';
import './TopBar.css';

const VIEWS = [
  { id: 'graph', label: 'Схема', Icon: Workflow },
  { id: 'models', label: 'Модели', Icon: Box },
  { id: 'sources', label: 'Источники', Icon: Server },
  { id: 'agents', label: 'Агенты', Icon: SquareTerminal },
  { id: 'runs', label: 'Запуски', Icon: Activity },
  { id: 'monitoring', label: 'Мониторинг', Icon: Monitor },
  { id: 'stats', label: 'Статистика', Icon: ChartColumn },
];

export function TopBar({
  view,
  onChangeView,
  onOpenSettings,
  runningCount,
  saveState,
  saveError,
  canUndo,
  canRedo,
  onUndo,
  onRedo,
}) {
  const active = view === 'scheme' ? 'graph' : view;
  const tabsRef = useRef(null);

  const saveLabel =
    saveState === 'saving'
      ? 'Сохраняю…'
      : saveState === 'error'
        ? 'Не сохранено'
        : saveState === 'saved'
          ? 'Сохранено'
          : 'Готово';

  const handleTabKey = (event, index) => {
    let next;
    switch (event.key) {
      case 'ArrowLeft': next = (index - 1 + VIEWS.length) % VIEWS.length; break;
      case 'ArrowRight': next = (index + 1) % VIEWS.length; break;
      case 'Home': next = 0; break;
      case 'End': next = VIEWS.length - 1; break;
      default: return;
    }
    event.preventDefault();
    onChangeView(VIEWS[next].id);
    tabsRef.current.children[next].focus();
  };

  return (
    <header className="titlebar">
      <div className="topbar-brand">
        <svg width="34" height="30" viewBox="0 0 34 30" aria-hidden="true">
          <path d="M17 7v4c0 8-12 4-12 13m12-13c0 8 12 4 12 13" fill="none" stroke="currentColor" strokeWidth="3.3" strokeLinecap="round" />
          <rect x="12" y="0" width="10" height="10" rx="2.7" fill="var(--titlebar-mark)" />
          <rect y="19" width="10" height="10" rx="2.7" fill="currentColor" />
          <rect x="24" y="19" width="10" height="10" rx="2.7" fill="currentColor" />
        </svg>
        <span>AgentProfiles</span>
      </div>

      <nav ref={tabsRef} className="topbar-tabs" role="tablist" aria-label="Разделы">
        {VIEWS.map(({ id, label, Icon }, index) => (
          <button
            key={id}
            type="button"
            role="tab"
            aria-label={label}
            title={label}
            aria-selected={active === id}
            tabIndex={active === id ? 0 : -1}
            onClick={() => onChangeView(id)}
            onKeyDown={(event) => handleTabKey(event, index)}
          >
            <Icon size={20} strokeWidth={1.85} aria-hidden="true" />
            <span>{label}</span>
            {id === 'runs' && runningCount > 0 && <small><i className="ap-dot" />{runningCount}</small>}
          </button>
        ))}
      </nav>

      <div className="topbar-controls">
        <div
          className={`topbar-save is-${saveState}`}
          title={saveError || saveLabel}
          role="status"
          aria-live="polite"
        >
          {saveState === 'saved' ? <CloudCheck size={21} strokeWidth={1.8} aria-hidden="true" /> : <i aria-hidden="true" />}
          <span>{saveLabel}</span>
        </div>

        <div className="topbar-history">
          <button
            type="button"
            className="icon-btn"
            disabled={!canUndo}
            onClick={onUndo}
            title="Отменить (Ctrl+Z)"
            aria-label="Отменить"
          >
            <Undo2 size={19} aria-hidden="true" />
          </button>
          <button
            type="button"
            className="icon-btn"
            disabled={!canRedo}
            onClick={onRedo}
            title="Повторить (Ctrl+Shift+Z)"
            aria-label="Повторить"
          >
            <Redo2 size={19} aria-hidden="true" />
          </button>
        </div>
        <button
          type="button"
          className="icon-btn"
          onClick={onOpenSettings}
          title={view === 'scheme' ? 'Настройки схемы' : 'Настроить автовыбор'}
          aria-label={view === 'scheme' ? 'Настройки схемы' : 'Настроить автовыбор'}
        >
          <Settings2 size={20} aria-hidden="true" />
        </button>
      </div>
    </header>
  );
}
