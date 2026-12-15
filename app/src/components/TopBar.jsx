import React, { useRef } from 'react';
import { Check, History, ListOrdered, Redo2, RotateCw, Settings2, Undo2, UsersRound } from 'lucide-react';
import './TopBar.css';

const VIEWS = [
  { id: 'subagents', label: 'Субагенты', Icon: ListOrdered },
  { id: 'accounts', label: 'Аккаунты', Icon: UsersRound },
  { id: 'history', label: 'История', Icon: History },
];

// What the window did with the settings file. Errors are announced where they
// happen; this line is not a live region.
const SAVE_STATES = {
  saving: { label: 'Сохраняю…' },
  saved: { label: 'Сохранено' },
  unwritten: { label: 'Не записано', hint: 'Настройки ещё не записаны в файл' },
  fixed: { label: 'Файл с ошибками', hint: 'Файл прочитан с исправлениями' },
  readonly: { label: 'Только просмотр', hint: 'Файл настроек нельзя перезаписать' },
  error: { label: 'Не сохранено', retry: true },
  unapplied: { label: 'Не применено', retry: true },
};

function SaveState({ saveState, saveError, savedTo, onRetrySave }) {
  const state = SAVE_STATES[saveState];
  if (!state) return null;
  const className = `topbar-save is-${saveState}`;
  if (state.retry && onRetrySave) {
    const reason = saveError || state.label;
    return (
      <button type="button" className={className} title={`${reason}\nНажмите, чтобы повторить`}
        aria-label={`${state.label}: ${reason}. Повторить`} onClick={onRetrySave} data-testid="save-state">
        <i aria-hidden="true" />
        <span>{state.label}</span>
        <RotateCw size={15} aria-hidden="true" />
      </button>
    );
  }
  const hint = saveState === 'saved' ? (savedTo ? `Записано в ${savedTo}` : state.label) : saveError || state.hint || state.label;
  return (
    <div className={className} title={hint} data-testid="save-state">
      {saveState === 'saved' ? <Check size={18} strokeWidth={2} aria-hidden="true" /> : <i aria-hidden="true" />}
      <span>{state.label}</span>
    </div>
  );
}

function AppSwitch({ on, onToggle, blocked }) {
  const hint = blocked || (on
    ? 'Выключить AgentProfiles и вернуть штатные средства Claude и Codex'
    : 'Включить AgentProfiles и восстановить очередь');
  return (
    <span className="topbar-app" data-on={on ? 'true' : 'false'}>
      <button
        type="button"
        role="switch"
        className="switch"
        aria-checked={on}
        aria-label="AgentProfiles"
        title={hint}
        disabled={!onToggle}
        onClick={onToggle}
        data-testid="app-switch"
      />
      {!on && <span className="topbar-app-off" aria-hidden="true">Выключен</span>}
    </span>
  );
}

export function TopBar({
  view,
  onChangeView,
  onRefresh,
  refreshing,
  refreshHint,
  onOpenSettings,
  settingsOpen,
  runningCount,
  saveState,
  saveError,
  savedTo,
  onRetrySave,
  canUndo,
  canRedo,
  onUndo,
  onRedo,
  appOn = true,
  onToggleApp,
  appBlocked = '',
}) {
  const active = view;
  const tabsRef = useRef(null);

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
        <AppSwitch on={appOn} onToggle={onToggleApp} blocked={appBlocked} />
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
            {id === 'subagents' && runningCount > 0 && <small title="Субагентов в работе"><i className="ap-dot" />{runningCount}</small>}
          </button>
        ))}
      </nav>

      <div className="topbar-controls">
        <button type="button" className={`btn topbar-refresh${refreshing ? ' is-spinning' : ''}`}
          title={refreshHint || 'Обновить все данные'} aria-busy={refreshing}
          aria-disabled={refreshing || undefined} disabled={!onRefresh} onClick={onRefresh}>
          <RotateCw size={16} aria-hidden="true" />
          {refreshing ? 'Обновляю…' : 'Обновить'}
        </button>
        <SaveState saveState={saveState} saveError={saveError} savedTo={savedTo} onRetrySave={onRetrySave} />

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
          title="Настройки"
          aria-label="Настройки"
          aria-expanded={settingsOpen}
          data-testid="open-settings"
        >
          <Settings2 size={20} aria-hidden="true" />
        </button>
      </div>
    </header>
  );
}
