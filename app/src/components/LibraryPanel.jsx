import React, { useMemo, useState } from 'react';
import {
  Search,
  PanelLeftClose,
  PanelLeftOpen,
  CreditCard,
  KeyRound,
  Server,
  Plus,
  X,
  ArrowUpCircle,
  Loader2,
} from 'lucide-react';
import { AgentGlyph } from './nodes/AgentGlyph.jsx';
import { VENDOR_GROUPS, inferModelVendor, modelLabel } from '../domain/catalog.js';
import { shortVersion } from '../domain/format.js';

const SOURCE_ICON = {
  subscription: CreditCard,
  api: KeyRound,
  local: Server,
};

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
  const q = query.trim().toLowerCase();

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
          <PanelLeftOpen size={16} />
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
          <PanelLeftClose size={15} />
        </button>
      </div>

      <div className="lib-search-wrap">
        <div className="search-box">
          <Search size={14} className="search-icon" aria-hidden="true" />
          <input
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Поиск…"
            aria-label="Поиск в библиотеке"
          />
          {query && (
            <button
              type="button"
              className="search-clear"
              onClick={() => setQuery('')}
              aria-label="Очистить поиск"
            >
              <X size={12} />
            </button>
          )}
        </div>
      </div>

      <div className="lib-scroll">
        {/* Агенты */}
        <section className="lib-section">
          <div className="lib-sec-head">
            <h3>Агенты</h3>
            <span>{agents.length}</span>
          </div>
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
                    onDragEnd={() => onEndDragPayload?.()}
                  >
                    <AgentGlyph agentId={agent.id} size={13} />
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
        </section>

        {/* Модели */}
        <section className="lib-section">
          <div className="lib-sec-head">
            <h3>Модели</h3>
            <span>{modelGroups.reduce((n, g) => n + g.items.length, 0)}</span>
          </div>
          {modelGroups.length === 0 ? (
            <div className="lib-empty">Ничего не найдено</div>
          ) : (
            <div className="lib-groups">
              {modelGroups.map((group) => (
                <div className="lib-group" key={group.id}>
                  <div className="lib-group-title">{group.label}</div>
                  <ul className="lib-list">
                    {group.items.map((model) => (
                      <li key={model.id}>
                        <div
                          className="lib-item"
                          draggable
                          data-testid={`lib-model-${model.id}`}
                          title={`Перетащите на исполнителя или оркестратор (${model.id})`}
                          onDragStart={(e) => beginDrag(e, { type: 'model', id: model.id, model })}
                          onDragEnd={() => onEndDragPayload?.()}
                        >
                          <span className="lib-item-name">{model.displayLabel}</span>
                          <span className="lib-item-code">{model.id}</span>
                        </div>
                      </li>
                    ))}
                  </ul>
                </div>
              ))}
            </div>
          )}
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
                      <Icon size={13} className="lib-src-icon" aria-hidden="true" />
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
