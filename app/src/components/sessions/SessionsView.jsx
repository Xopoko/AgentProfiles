import React, { useCallback, useEffect, useImperativeHandle, useRef, useState } from 'react';
import { Archive, Folder, Route } from 'lucide-react';
import { t } from '../../i18n/index.js';
import { formatShortDateTime } from '../../domain/format.js';
import { findShortcut, SearchField, useFindShortcut } from '../SearchField.jsx';
import { AgentGlyph } from '../nodes/AgentGlyph.jsx';
import { SessionPlayer } from './SessionPlayer.jsx';
import './SessionsView.css';

const PAGE = 60;
// Concurrent pages share the same directory scan and ordering in the main process.
async function listSessions(provider, limit) {
  const pages = [];
  for (let offset = 0; offset < limit; offset += 300) {
    pages.push(window.api.sessions.list({ provider: provider || undefined, offset, limit: Math.min(300, limit - offset) }));
  }
  const results = await Promise.all(pages);
  return { sessions: results.flatMap(page => page.sessions), more: results.at(-1).more };
}

const providerName = (id) => id === 'codex' ? 'Codex' : 'Claude Code';
const recent = (entry) => !entry.archived && Date.now() - entry.updatedAt < 5 * 60_000;

function SessionList({ items, selected, running, choose, more, pending, loadMore, provider, filter }) {
  const [query, setQuery] = useState('');
  const inputRef = useRef(null);
  useFindShortcut(() => inputRef.current?.focus());
  const term = query.trim().toLowerCase();
  const shown = term ? items.filter(entry => [
    entry.title, entry.model, entry.threadId, entry.project, providerName(entry.provider),
  ].some(text => text?.toLowerCase().includes(term))) : items;

  return (
    <aside className="sv-catalog" aria-label={t('sessions.title')}>
      <header>
        <h1>{t('sessions.title')}</h1>
        <SearchField {...{ inputRef }} label={t('sessions.search')} placeholder={t('sessions.search')}
          value={query} onChange={setQuery} hint={findShortcut()} />
        <div className="sv-filters">
          {['', 'codex', 'claude'].map(key => (
            <button type="button" key={key} aria-pressed={provider === key}
              onClick={() => filter(key)}>{key ? providerName(key) : t('runs.all')}</button>
          ))}
        </div>
      </header>
      <div className="sv-items" key={provider + query} aria-busy={pending}>
        {!shown.length && <p>{pending ? t('runs.loading') : t('accounts.nothingFound')}</p>}
        {shown.map(entry => {
          const { id, title, threadId, project, archived, updatedAt } = entry;
          const live = running.some(run => run.threadId === threadId || run.parentThreadId === threadId);
          return (
            <button type="button" key={id} className="sv-item" aria-current={id === selected?.id}
              title={[title, project, entry.model, threadId].filter(Boolean).join('\n')} onClick={() => choose(entry)}>
              <span>
                <AgentGlyph agentId={entry.provider === 'claude' ? 'claude-code' : 'codex'} size={16} />
                <bdi>{project || providerName(entry.provider)}</bdi>
                {live && <i className="ap-dot" title={t('runs.running')} />}
                {archived && <Archive size={13} aria-label={t('sessions.archive')} />}
                <time>{formatShortDateTime(updatedAt)}</time>
              </span>
              <strong dir="auto">{title || [entry.model || providerName(entry.provider), threadId.slice(-8)].join(' · ')}</strong>
            </button>
          );
        })}
        {more && <button className="ap-link" type="button" disabled={pending} onClick={loadMore}>
          {pending ? t('runs.loading') : t('sessions.more')}
        </button>}
      </div>
    </aside>
  );
}

export default function SessionsView({ ref, target, running, visible }) {
  const [provider, setProvider] = useState('');
  const [limit, setLimit] = useState(PAGE);
  const [catalog, setCatalog] = useState({ sessions: [], pending: true });
  const [selected, setSelected] = useState(null);
  const requested = useRef(target);
  const request = useRef(0);
  const player = useRef(null);

  const refresh = useCallback(async () => {
    const number = ++request.current;
    try {
      const lookup = requested.current;
      const [list, exact] = await Promise.all([
        listSessions(provider, limit),
        lookup ? window.api.sessions.list({ threadId: lookup.threadId, provider: lookup.provider, limit: 1 }) : null,
      ]);
      if (number !== request.current) return false;
      const match = exact?.sessions[0];
      if (match) requested.current = null;
      setCatalog({ ...list, pending: false, missing: Boolean(exact && !match) });
      setSelected(old => {
        if (old) return list.sessions.find(item => item.id === old.id) || old;
        return lookup ? match ?? null : list.sessions[0] ?? null;
      });
      return true;
    } catch {
      if (number === request.current) setCatalog(old => ({ ...old, pending: false, error: true }));
      return false;
    }
  }, [limit, provider]);

  useImperativeHandle(ref, () => ({
    async refresh() {
      const listed = await refresh();
      return listed && (await player.current?.refresh() ?? true);
    },
  }), [refresh]);
  useEffect(() => {
    if (!visible) return;
    refresh();
    const timer = setInterval(refresh, 15000);
    return () => { ++request.current; clearInterval(timer); };
  }, [visible, refresh]);
  useEffect(() => () => { window.api?.sessions?.close(); }, []);

  const { sessions, pending, error, missing, more } = catalog;
  const items = selected && (!provider || provider === selected.provider) && !sessions.some(item => item.id === selected.id)
    ? [selected, ...sessions] : sessions;
  const live = selected && (recent(selected) || running.some(run =>
    run.threadId === selected.threadId || run.parentThreadId === selected.threadId) ||
    (target?.threadId === selected.threadId && target.live));

  return (
    <div className="ap-page sv" data-testid="sessions-view">
      <SessionList {...{ items, selected, running, more, pending, provider }} choose={entry => {
        requested.current = null;
        setSelected(entry);
      }}
        filter={key => {
          if (key === provider) return;
          requested.current = null;
          if (key && key !== selected?.provider) setSelected(null);
          setProvider(key);
          setLimit(PAGE);
          setCatalog({ sessions: [], pending: true });
        }}
        loadMore={() => {
          setCatalog(old => ({ ...old, pending: true }));
          setLimit(n => n + PAGE);
        }} />
      <div className="sv-workspace">
        {error && <p className="sv-warning" role="alert">{t('sessions.readError')}
          <button className="ap-link" onClick={refresh}>{t('app.retry')}</button>
        </p>}
        {selected ? (
          <SessionPlayer key={selected.id} ref={player} session={selected} visible={visible} live={live}
            heading={(
              <div className="sv-heading">
                <h2 title={selected.title || selected.threadId} dir="auto">{selected.title || selected.project || selected.threadId}</h2>
                <p title={selected.threadId}>
                  <Folder size={14} />
                  <bdi>{[selected.title && selected.project, providerName(selected.provider), selected.model,
                    formatShortDateTime(selected.updatedAt), selected.threadId.slice(-8)].filter(Boolean).join(' · ')}</bdi>
                </p>
              </div>
            )} />
        ) : !error && (
          <div className="sv-empty" role="status">
            <Route size={28} />
            <p>{t(pending ? 'runs.loading' : missing ? 'sessions.missing' : provider ? 'accounts.nothingFound' : 'sessions.empty')}</p>
            {missing && <button className="ap-link" onClick={refresh}>{t('app.retry')}</button>}
          </div>
        )}
      </div>
    </div>
  );
}
