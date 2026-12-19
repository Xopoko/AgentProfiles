import React, { useEffect, useRef, useState } from 'react';
import { ArrowLeft, Plus, Search, X } from 'lucide-react';
import { AccountDetails, AccountList, accountRows, matchesAccount, sourceCaption, sourceName } from './SourcesView.jsx';
import { ProgramsSection, ServicesSection, StatusLine } from './AccountsSections.jsx';
import { SourceGlyph } from './nodes/AgentGlyph.jsx';
import { t, locale } from '../i18n/index.js';
import './AccountsViews.css';

/** The right-side account panel: the list without a sourceId, one account's settings with it. */
export default function AccountsView({
  scheme, catalog, status, nowMs = Date.now(), statusUpdatedAt, statusLoading, statusError, onRefreshStatus,
  sourceId, onNavigate, onEdit, onMutate, onAddSource, onAddAgent, onClose, agentUpdates, updatingAgents, onUpdateAgent,
}) {
  const [query, setQuery] = useState('');
  const panel = useRef(null);
  // undefined until the panel first takes focus, then the account shown last (null for the list).
  const shown = useRef(undefined);
  const rows = accountRows(scheme, catalog, status, nowMs);
  // An id that is gone (deleted or undone) falls back to the list.
  const selected = rows.find((row) => row.source.id === sourceId);
  const activeId = selected?.source.id ?? null;
  const needle = query.trim().toLocaleLowerCase(locale());
  const filtered = rows.filter((row) => matchesAccount(row, needle));
  const back = () => onNavigate('accounts', null);

  // Focus follows the level: the title on the way in, the row of the account just left on the way back.
  useEffect(() => {
    if (activeId && !filtered.some((row) => row.source.id === activeId)) setQuery('');
    const frame = requestAnimationFrame(() => {
      const root = panel.current;
      const left = shown.current;
      const focused = document.activeElement;
      shown.current = activeId;
      if (!root) return;
      // Arrow keys in the top bar keep their place, and so does work elsewhere when an account disappears.
      if (left === undefined && focused?.matches('[role="tab"]:focus-visible')) return;
      if (left && !activeId && focused && focused !== document.body && !root.contains(focused)) return;
      const row = !activeId && left && root.querySelector(`[data-account="${CSS.escape(left)}"]`);
      if (row) row.focus();
      else root.querySelector('[data-panel-title]')?.focus({ preventScroll: true });
    });
    return () => cancelAnimationFrame(frame);
  }, [activeId]);

  // Escape goes one level up: the search text, then the account, then the panel. A field with
  // a draft takes its own Escape first; any other focused field is left, so its value is saved.
  function keyDown(event) {
    if (event.key !== 'Escape' || event.defaultPrevented) return;
    if (selected) {
      event.preventDefault();
      if (event.currentTarget.contains(document.activeElement)) document.activeElement.blur();
      back();
    } else if (query) {
      event.preventDefault();
      setQuery('');
    } else if (onClose) {
      event.preventDefault();
      onClose();
    }
  }

  const closeButton = onClose && (
    <button type="button" className="icon-btn" aria-label={t('accounts.closeAccounts')} title={t('accounts.close')} data-testid="accounts-close" onClick={onClose}>
      <X size={18} aria-hidden="true" />
    </button>
  );
  const statusLine = <StatusLine {...{ statusUpdatedAt, statusLoading, statusError, nowMs, onRefreshStatus }} />;

  return (
    <aside
      ref={panel}
      className="ap-side accounts-view"
      aria-label={selected ? t('accounts.settings') : t('accounts.title')}
      data-testid="sources-view"
      onKeyDown={keyDown}
    >
      {selected ? (
        <>
          <header className="ap-side-title" data-testid="source-detail">
            <button type="button" className="icon-btn" aria-label={t('accounts.allAccounts')} title={t('accounts.allAccounts')} data-testid="accounts-back" onClick={back}>
              <ArrowLeft size={18} aria-hidden="true" />
            </button>
            <SourceGlyph source={selected.source} size={26} />
            <div className="accounts-title">
              <h2 className="accounts-truncate" title={sourceName(selected.source)} tabIndex={-1} data-panel-title="">
                {sourceName(selected.source)}
              </h2>
              <small className="accounts-truncate">{sourceCaption(selected.source, selected.reading)}</small>
            </div>
            {closeButton}
          </header>
          <div key={activeId} className="ap-side-body">
            {statusLine}
            <AccountDetails
              row={selected}
              rows={rows}
              now={nowMs}
              onLogin={onAddSource}
              {...{ scheme, catalog, onMutate, onNavigate, onEdit, onAddAgent }}
            />
          </div>
        </>
      ) : (
        <>
          <header className="ap-side-title">
            <div className="accounts-title">
              <h2 tabIndex={-1} data-panel-title="">{t('accounts.title')}</h2>
            </div>
            <button type="button" className="ap-button" aria-label={t('accounts.addAccount')} disabled={!onAddSource} onClick={() => onAddSource()}>
              <Plus size={16} aria-hidden="true" /> {t('accounts.add')}
            </button>
            {closeButton}
          </header>
          <div className="ap-side-body">
            {statusLine}
            {rows.length > 0 && (
              <label className="accounts-search">
                <Search size={15} aria-hidden="true" />
                <input
                  type="search"
                  placeholder={t('accounts.searchAccounts')}
                  aria-label={t('accounts.searchAccounts')}
                  value={query}
                  onChange={(event) => setQuery(event.target.value)}
                />
              </label>
            )}
            <AccountList rows={filtered} onNavigate={onNavigate} />
            {!filtered.length && (
              <p className="accounts-empty">
                {rows.length ? t('accounts.nothingFound') : t('accounts.empty')}
              </p>
            )}
            <ServicesSection status={status} sources={scheme?.sources || []} />
            <ProgramsSection {...{ scheme, catalog, agentUpdates, updatingAgents, onUpdateAgent, onMutate, onEdit }} />
          </div>
        </>
      )}
    </aside>
  );
}
