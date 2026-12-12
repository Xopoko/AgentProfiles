import React, { useEffect, useId, useMemo, useRef, useState } from 'react';
import {
  Search,
  PanelLeftClose,
  PanelLeftOpen,
  ChevronDown,
  ChevronRight,
  CreditCard,
  KeyRound,
  Server,
  Plus,
  X,
  ArrowUpCircle,
  Loader2,
} from 'lucide-react';
import { AgentGlyph, VendorGlyph } from './nodes/AgentGlyph.jsx';
import { VENDOR_GROUPS, inferModelVendor, modelLabel } from '../domain/catalog.js';
import { shortVersion } from '../domain/format.js';
import './LibraryPanel.css';

const SOURCE_ICON = {
  subscription: CreditCard,
  api: KeyRound,
  local: Server,
};
const MODEL_PREVIEW_COUNT = 4;

export function LibraryPanel({
  collapsed,
  onToggleCollapse,
  catalog,
  schemeSources,
  status,
  onStartDragPayload,
  onEndDragPayload,
  onAddSource,
  agentUpdates,
  updatingAgents,
  onUpdateAgent,
}) {
  const [query, setQuery] = useState('');
  const [agentsExpanded, setAgentsExpanded] = useState(true);
  const [modelsExpanded, setModelsExpanded] = useState(true);
  const agentsId = useId();
  const modelsId = useId();
  const searchRef = useRef(null);
  const focusSearchWhenOpen = useRef(false);
  const q = query.trim().toLowerCase();

  useEffect(() => {
    if (!collapsed && focusSearchWhenOpen.current) {
      focusSearchWhenOpen.current = false;
      searchRef.current?.focus();
    }

    const handleSearchKey = (event) => {
      if (event.key !== '/' || event.defaultPrevented || event.isComposing) return;
      if (event.ctrlKey || event.metaKey || event.altKey) return;
      if (event.target?.closest?.('input, textarea, select, [contenteditable]:not([contenteditable="false"])')) return;
      event.preventDefault();
      if (collapsed) {
        focusSearchWhenOpen.current = true;
        onToggleCollapse();
      } else {
        searchRef.current?.focus();
      }
    };
    window.addEventListener('keydown', handleSearchKey);
    return () => window.removeEventListener('keydown', handleSearchKey);
  }, [collapsed, onToggleCollapse]);

  const agents = useMemo(() => {
    const list = catalog?.agents || [];
    if (!q) return list;
    return list.filter(
      (a) => a.name.toLowerCase().includes(q) || a.id.toLowerCase().includes(q)
    );
  }, [catalog, q]);

  const modelGroups = useMemo(() => {
    const list = (catalog?.models || []).filter((m) => !m.hidden);
    const byVendor = new Map(VENDOR_GROUPS.map((g) => [g.id, { ...g, items: [] }]));
    for (const m of list) {
      const label = modelLabel(m.id, catalog);
      if (q && !label.toLowerCase().includes(q) && !m.id.toLowerCase().includes(q)) continue;
      const v = inferModelVendor(m.id, catalog);
      const group = byVendor.get(v) || byVendor.get('other');
      group.items.push({ ...m, displayLabel: label });
    }
    return [...byVendor.values()].filter((g) => g.items.length > 0);
  }, [catalog, q]);

  const mergedSources = useMemo(() => {
    const inSchemeIds = new Set((schemeSources || []).map((s) => s.id));
    const list = [
      ...(schemeSources || []).map((s) => ({ ...s, inScheme: true })),
      ...(catalog?.sources || [])
        .filter((s) => !inSchemeIds.has(s.id))
        .map((s) => ({ ...s, inScheme: false })),
    ];
    if (!q) return list;
    return list.filter(
      (s) =>
        String(s.name || '').toLowerCase().includes(q) ||
        String(s.vendor || '').toLowerCase().includes(q) ||
        String(s.kind || '').toLowerCase().includes(q)
    );
  }, [schemeSources, catalog, q]);

  const beginDrag = (e, payload) => {
    e.dataTransfer.effectAllowed = 'copy';
    e.dataTransfer.setData('application/x-orchestration-lib', JSON.stringify(payload));
    e.dataTransfer.setData('text/plain', payload.id || '');
    onStartDragPayload?.(payload);
  };

  if (collapsed) {
    return (
      <aside className="library is-collapsed" aria-label="Библиотека">
        <button
          type="button"
          className="icon-btn"
          onClick={onToggleCollapse}
          title="Развернуть библиотеку"
          aria-label="Развернуть библиотеку"
        >
          <PanelLeftOpen size={19} />
        </button>
      </aside>
    );
  }

  return (
    <aside className="library" aria-label="Библиотека">
      <div className="panel-head">
        <h2>Библиотека</h2>
        <button
          type="button"
          className="icon-btn"
          onClick={onToggleCollapse}
          title="Свернуть библиотеку"
          aria-label="Свернуть библиотеку"
        >
          <PanelLeftClose size={19} />
        </button>
      </div>

      <div className="lib-search-wrap">
        <div className="lib-search">
          <Search size={18} aria-hidden="true" />
          <input
            ref={searchRef}
            type="search"
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              if (e.target.value.trim()) {
                setAgentsExpanded(true);
                setModelsExpanded(true);
              }
            }}
            onKeyDown={(e) => { if (e.key === 'Escape' && query) setQuery(''); }}
            placeholder="Поиск"
            aria-label="Поиск в библиотеке"
            aria-keyshortcuts="/"
          />
          {query ? (
            <button
              type="button"
              className="lib-search-clear"
              onClick={() => { setQuery(''); searchRef.current?.focus(); }}
              aria-label="Очистить поиск"
            >
              <X size={14} />
            </button>
          ) : (
            <kbd aria-hidden="true">/</kbd>
          )}
        </div>
      </div>

      <div className="lib-scroll">
        <section className="lib-section">
          <LibrarySectionToggle
            label="Агенты"
            count={agents.length}
            expanded={agentsExpanded}
            controls={agentsId}
            onToggle={() => setAgentsExpanded((value) => !value)}
          />
          <div id={agentsId} hidden={!agentsExpanded}>
            {agents.length === 0 ? (
              <div className="lib-empty">Ничего не найдено</div>
            ) : (
              <ul className="lib-list">
                {agents.map((agent) => (
                  <li key={agent.id}>
                    <div
                      className={`lib-item ${!agent.installed ? 'is-dim' : ''}`}
                      draggable
                      data-testid={`lib-agent-${agent.id}`}
                      title={
                        agent.installed
                          ? `Перетащите на уровень, чтобы добавить ${agent.name}`
                          : `${agent.name} не установлен на этой машине`
                      }
                      onDragStart={(e) => beginDrag(e, { type: 'agent', id: agent.id, agent })}
                      onDragEnd={onEndDragPayload}
                    >
                      <AgentGlyph agentId={agent.id} size={22} />
                      <span className="lib-item-name">{agent.name}</span>
                      {agent.installed && (agentUpdates?.[agent.id]?.available || updatingAgents?.has(agent.id)) ? (
                        <UpdateButton
                          agent={agent}
                          update={agentUpdates?.[agent.id]}
                          busy={updatingAgents?.has(agent.id)}
                          onUpdate={onUpdateAgent}
                        />
                      ) : (
                        <span className="lib-item-meta" title={agent.version || ''}>
                          {agent.installed ? shortVersion(agent.version) || 'установлен' : 'не установлен'}
                        </span>
                      )}
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </section>

        <section className="lib-section">
          <LibrarySectionToggle
            label="Модели"
            count={modelGroups.reduce((n, group) => n + group.items.length, 0)}
            expanded={modelsExpanded}
            controls={modelsId}
            onToggle={() => setModelsExpanded((value) => !value)}
          />
          <div id={modelsId} hidden={!modelsExpanded}>
            {modelGroups.length === 0 ? (
              <div className="lib-empty">Ничего не найдено</div>
            ) : (
              <div className="lib-groups">
                {modelGroups.map((group) => (
                  <ModelGroup key={group.id} group={group} searching={Boolean(q)} onDragStart={beginDrag} onDragEnd={onEndDragPayload} />
                ))}
              </div>
            )}
          </div>
        </section>

        {/* Источники */}
        <section className="lib-section">
          <div className="lib-sec-head">
            <h3>Источники</h3>
            <button
              type="button"
              className="icon-btn xs"
              onClick={onAddSource}
              title="Добавить новый источник"
              aria-label="Добавить источник"
            >
              <Plus size={13} />
            </button>
          </div>
          {mergedSources.length === 0 ? (
            <div className="lib-empty">Нет источников</div>
          ) : (
            <ul className="lib-list">
              {mergedSources.map((src) => {
                const Icon = SOURCE_ICON[src.kind] || CreditCard;
                const st = status?.sources?.[src.id];
                const meta = !src.inScheme
                  ? 'найден'
                  : st?.plan || (src.kind === 'local' ? 'локальный' : src.kind === 'api' ? 'API' : 'подписка');
                return (
                  <li key={src.id}>
                    <div
                      className={`lib-item ${src.off ? 'is-dim' : ''}`}
                      draggable
                      data-testid={`lib-source-${src.id}`}
                      title={`Перетащите на исполнителя, чтобы сменить источник на ${src.name}`}
                      onDragStart={(e) => beginDrag(e, { type: 'source', id: src.id, source: src })}
                      onDragEnd={() => onEndDragPayload?.()}
                    >
                      <Icon size={20} className="lib-src-icon" aria-hidden="true" />
                      <span className="lib-item-name">{src.name}</span>
                      <span className="lib-item-meta">{meta}</span>
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        </section>
      </div>
    </aside>
  );
}

function LibrarySectionToggle({ label, count, expanded, controls, onToggle }) {
  const Icon = expanded ? ChevronDown : ChevronRight;
  return (
    <h3>
      <button type="button" className="lib-sec-head lib-disclosure" aria-expanded={expanded} aria-controls={controls} onClick={onToggle}>
        {label}
        <span className="lib-count">{count}</span>
        <Icon size={16} aria-hidden="true" />
      </button>
    </h3>
  );
}

function ModelGroup({ group, searching, onDragStart, onDragEnd }) {
  const groupId = useId();
  const [expanded, setExpanded] = useState(group.id === 'openai' || group.id === 'anthropic');
  const [allVisible, setAllVisible] = useState(false);
  const visible = searching || expanded;
  const previewOnly = !searching && !allVisible;
  const hiddenCount = Math.max(0, group.items.length - MODEL_PREVIEW_COUNT);
  const models = previewOnly ? group.items.slice(0, MODEL_PREVIEW_COUNT) : group.items;
  const Icon = visible ? ChevronDown : ChevronRight;

  return (
    <div className="lib-group">
      <button
        type="button"
        className="lib-group-title lib-disclosure"
        aria-controls={groupId}
        aria-expanded={visible}
        disabled={searching}
        onClick={() => setExpanded((value) => !value)}
      >
        <VendorGlyph vendor={group.id} />
        {group.label}
        <Icon size={16} aria-hidden="true" />
      </button>
      <ul className="lib-list lib-model-list" id={groupId} hidden={!visible}>
        {models.map((model) => (
          <li key={model.id}>
            <div
              className="lib-item"
              draggable
              data-testid={`lib-model-${model.id}`}
              title={`Перетащите на исполнителя или оркестратор (${model.id})`}
              onDragStart={(event) => onDragStart(event, { type: 'model', id: model.id, model })}
              onDragEnd={onDragEnd}
            >
              <span className="lib-item-name">{model.displayLabel}</span>
            </div>
          </li>
        ))}
        {!searching && hiddenCount > 0 && (
          <li>
            <button type="button" className="lib-more-models" aria-expanded={allVisible} onClick={() => setAllVisible((value) => !value)}>
              {allVisible ? 'Свернуть список' : `Ещё ${hiddenCount}`}
            </button>
          </li>
        )}
      </ul>
    </div>
  );
}

function UpdateButton({ agent, update, busy, onUpdate }) {
  const from = shortVersion(agent.version) || update?.current;
  const target = update?.latest ? ` ${from ? `${from} → ` : 'до '}${update.latest}` : '';
  const title = busy
    ? `Обновляю ${agent.name}…`
    : update?.note
      ? `${agent.name}: ${update.note} Обновить${target}`
      : `Обновить ${agent.name}${target}`;
  return (
    <button
      type="button"
      className="lib-update"
      draggable={false}
      disabled={busy}
      title={title}
      aria-label={title}
      data-testid={`lib-update-${agent.id}`}
      onMouseDown={(e) => e.stopPropagation()}
      onClick={(e) => {
        e.stopPropagation();
        onUpdate?.(agent.id, agent.name);
      }}
    >
      {busy ? <Loader2 size={12} className="is-spinning" /> : <ArrowUpCircle size={12} />}
      {busy ? 'Обновляю' : 'Обновить'}
    </button>
  );
}
