import React, { useEffect, useRef, useState } from 'react';
import { Plus, Search } from 'lucide-react';
import { AccountDetails, AccountDetailsEmpty, AccountTables, accountGroups, accountRows, matchesAccount } from './SourcesView.jsx';
import { ProgramsSection, ServicesSection, StatusLine } from './AccountsSections.jsx';
import './AccountsViews.css';

export function AccountsView({
  scheme, catalog, status, nowMs = Date.now(), statusUpdatedAt, statusLoading, statusError, onRefreshStatus,
  sourceId, onNavigate, onEdit, onMutate, onAddSource, agentUpdates, updatingAgents, onUpdateAgent,
}) {
  const [query, setQuery] = useState('');
  const list = useRef(null);
  const rows = accountRows(scheme, catalog, status, nowMs);
  const selected = rows.find((row) => row.source.id === sourceId) || accountGroups(rows)[0]?.entries[0];
  const needle = query.trim().toLocaleLowerCase('ru');
  const filtered = rows.filter((row) => matchesAccount(row, needle));
  useEffect(() => {
    if (!sourceId) return;
    if (!filtered.some((row) => row.source.id === sourceId)) setQuery('');
    const frame = requestAnimationFrame(() => {
      list.current?.querySelector('.accounts-source-row[data-selected="true"]')?.scrollIntoView({ block: 'nearest' });
    });
    return () => cancelAnimationFrame(frame);
  }, [sourceId]);

  return (
    <div className="ap-page accounts-view" data-testid="sources-view">
      <div ref={list} className="ap-main accounts-main">
        <header className="accounts-page-title">
          <div className="accounts-heading">
            <h1>Аккаунты</h1>
            <StatusLine {...{ statusUpdatedAt, statusLoading, statusError, nowMs, onRefreshStatus }} />
          </div>
          <div className="accounts-tools">
            <label className="accounts-search">
              <Search size={16} aria-hidden="true" />
              <input
                type="search"
                placeholder="Поиск по аккаунтам и агентам"
                aria-label="Поиск по аккаунтам и агентам"
                value={query}
                onChange={(event) => setQuery(event.target.value)}
              />
            </label>
            <button type="button" className="ap-button" aria-label="Добавить аккаунт" disabled={!onAddSource} onClick={() => onAddSource()}>
              <Plus size={17} aria-hidden="true" /> Аккаунт
            </button>
          </div>
        </header>
        <AccountTables rows={filtered} activeId={selected?.source.id} onNavigate={onNavigate} />
        {!filtered.length && <p className="accounts-empty">{needle ? 'Ничего не найдено.' : 'Нет настроенных аккаунтов.'}</p>}
        <ServicesSection status={status} sources={scheme?.sources || []} />
        <ProgramsSection {...{ scheme, catalog, agentUpdates, updatingAgents, onUpdateAgent, onMutate, onEdit }} />
      </div>
      {selected
        ? <AccountDetails key={selected.source.id} row={selected} rows={rows} now={nowMs} onLogin={onAddSource} {...{ scheme, catalog, onMutate, onNavigate, onEdit }} />
        : <AccountDetailsEmpty />}
    </div>
  );
}
