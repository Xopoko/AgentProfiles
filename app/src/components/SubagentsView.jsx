import React, { useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle, ArrowRightLeft, ChevronDown, ChevronRight, GripVertical, Plus, RotateCcw,
} from 'lucide-react';
import { TASK_SCOPES, agentLabel, modelLabel, sameModel } from '../domain/catalog.js';
import { executorStatus } from '../domain/executorStatus.js';
import { formatElapsed, formatShortDateTime, formatTimeHM } from '../domain/format.js';
import { quotaView, resetText } from '../domain/limits.js';
import {
  applyQueueOrder, moveCardTo, queueOrder, routeMode, setCardOff, setRouteMode, stepCard,
} from '../domain/queue.js';
import { cardRoles, routeSummary } from '../domain/routeView.js';
import { retargetExecutor } from '../domain/selection.js';
import { InspectorPanel } from './InspectorPanel.jsx';
import { LimitBars } from './LimitBars.jsx';
import { ModelNotes } from './ModelNotes.jsx';
import { ModelPicker } from './ModelPicker.jsx';
import { AgentGlyph, ModelGlyph } from './nodes/AgentGlyph.jsx';
import './SubagentsView.css';

const MODES = [
  {
    id: 'lead',
    label: 'По тегам',
    hint: 'Ведущий агент сравнивает поручение с тегами моделей. Если подходят несколько моделей или ни одна, берёт ту, что выше.',
  },
  {
    id: 'local',
    label: 'Локальной моделью',
    hint: 'Локальная модель Strata читает поручение и выбирает модель по тегам. Если она не ответила, задачу берёт верхняя карточка.',
  },
  {
    id: 'priority',
    label: 'По порядку',
    hint: 'Задачу берёт верхняя карточка. Когда у неё кончается лимит, берёт следующая.',
  },
];

const EVENT_LABELS = { reset: 'Сброс', limit: 'Лимит', fallback: 'Переезд' };
const motion = window.matchMedia('(prefers-reduced-motion: reduce)');

function cardName(executor, catalog) {
  return modelLabel(executor.model, catalog);
}

function sourceName(source) {
  return source ? source.name || source.id : 'нет аккаунта';
}

function leadSummary(scheme, catalog) {
  return (scheme.orchestrators || [])
    .filter((lead) => lead && lead.off !== true)
    .map((lead) => ({
      id: lead.id,
      agent: lead.agent,
      name: agentLabel(lead.agent, catalog),
      chain: (lead.models || []).filter((entry) => entry && entry.off !== true).map((entry) => modelLabel(entry.model, catalog)),
    }));
}

function RouteHeadline({ summary, catalog, selectedId, onOpen }) {
  return (
    <section
      className="sa-route"
      data-tone={summary.tone}
      data-testid="queue-status"
      aria-live="polite"
      aria-busy={summary.pending ? 'true' : undefined}
    >
      {summary.lines.length ? summary.lines.map((line) => (
        <p className="sa-route-line" key={line.label}>
          <span className="sa-route-label">{line.label} </span>
          <button
            type="button"
            className="sa-route-who"
            aria-pressed={selectedId === line.id}
            title="Открыть карточку"
            onClick={() => onOpen(line.id)}
          >
            <ModelGlyph modelId={line.modelId} agentId={line.agent} size={26} catalog={catalog} />
            <span className="sa-route-name">
              <strong>{line.model}</strong>
              <span className="sa-route-via"> · {line.via}</span>
            </span>
          </button>
        </p>
      )) : <p className="sa-route-text">{summary.gap || summary.text}</p>}
      {summary.lines.length > 0 && summary.gap && <p className="sa-route-gap">{summary.gap}</p>}
      {summary.skipped.length > 0 && (
        <p className="sa-route-skipped">
          {summary.skipped.length === 1 ? 'Пропущена ' : 'Пропущены: '}{summary.skipped.join('; ')}.
        </p>
      )}
      {summary.note && <p className="sa-route-note">{summary.note}</p>}
    </section>
  );
}

function useFlip(listRef, key) {
  const positions = useRef(new Map());
  useLayoutEffect(() => {
    const list = listRef.current;
    if (!list) return;
    const rows = [...list.querySelectorAll('[data-card]')];
    const next = new Map(rows.map((row) => [row.dataset.card, row.getBoundingClientRect().top]));
    if (!motion.matches) {
      for (const row of rows) {
        const before = positions.current.get(row.dataset.card);
        const after = next.get(row.dataset.card);
        if (before === undefined || before === after) continue;
        row.animate([{ transform: `translateY(${before - after}px)` }, { transform: 'none' }], {
          duration: 180,
          easing: 'cubic-bezier(.2, .8, .2, 1)',
        });
      }
    }
    positions.current = next;
  }, [listRef, key]);
}

function QueueRow({
  card, index, catalog, mode, selected, dragging, running, picking, onSelect, onToggle, onStep, onGrab, onPickModel,
}) {
  const { executor, source, quota, role, follower } = card;
  const name = cardName(executor, catalog);
  const account = sourceName(source);
  const scope = TASK_SCOPES.find((item) => item.id === executor.tasks && item.id !== 'all');
  const tags = mode === 'priority' ? [] : card.tags;
  const off = executor.off === true;
  const altStep = (event) => {
    if (event.altKey && (event.key === 'ArrowUp' || event.key === 'ArrowDown')) {
      event.preventDefault();
      onStep(executor.id, event.key === 'ArrowUp' ? -1 : 1);
    }
  };
  return (
    <li
      className={[
        'sa-card', follower && 'is-follower', off && 'is-off', selected && 'is-selected', dragging && 'is-dragging',
      ].filter(Boolean).join(' ')}
      data-card={executor.id}
      data-testid={`card-${executor.id}`}
      data-state={card.state.kind}
      data-role={role?.kind || 'idle'}
      onClick={(event) => {
        if (!event.target.closest('button, input, a')) onSelect(executor.id);
      }}
    >
      <button
        type="button"
        className="sa-grip"
        aria-label={`Переместить ${name} · ${account}`}
        title="Перетащите или нажмите ↑ ↓"
        onPointerDown={(event) => onGrab(event, executor.id)}
        onKeyDown={(event) => {
          if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
            event.preventDefault();
            onStep(executor.id, event.key === 'ArrowUp' ? -1 : 1);
          }
        }}
      >
        <GripVertical size={17} aria-hidden="true" />
      </button>
      <span className="sa-rank" aria-hidden="true">{index + 1}</span>
      <div className="sa-identity">
        <ModelGlyph modelId={executor.model} agentId={executor.agent} size={30} catalog={catalog} />
        <div className="sa-names">
          <div className="sa-title">
            <button
              type="button"
              className="sa-model"
              aria-haspopup="dialog"
              aria-expanded={picking}
              aria-label={`Модель: ${name}. Сменить`}
              title={`${executor.model} · сменить модель`}
              onClick={(event) => onPickModel(executor.id, event.currentTarget)}
              onKeyDown={altStep}
            >
              <strong>{name}</strong>
              <ChevronDown size={15} aria-hidden="true" />
            </button>
            {tags.length > 0 && (
              <span className="sa-tags">
                {tags.slice(0, 3).map((tag) => <span className="ap-tag match" key={tag}>{tag}</span>)}
                {tags.length > 3 && <span className="sa-more">+{tags.length - 3}</span>}
              </span>
            )}
          </div>
          <button
            type="button"
            className="sa-open"
            aria-pressed={selected}
            aria-label={`Настройки карточки ${name} · ${agentLabel(executor.agent, catalog)} · ${account}`}
            onClick={() => onSelect(executor.id)}
            onKeyDown={altStep}
          >
            <AgentGlyph agentId={executor.agent} size={13} />
            <span className="sa-via">{agentLabel(executor.agent, catalog)} · {account}</span>
            {executor.effort && <span className="sa-chip">{executor.effort}</span>}
            {scope && <span className="sa-chip">{scope.label}</span>}
            <ChevronRight size={14} className="sa-open-mark" aria-hidden="true" />
          </button>
        </div>
      </div>
      <div className="sa-limits">
        <LimitBars quota={quota} />
      </div>
      <div className="sa-role">
        {role && <span className="sa-pill" data-tone={role.tone} title={role.title}>{role.label}</span>}
        {running > 0 && (
          <span className="sa-running-count" title="Субагенты этой карточки работают сейчас">
            {running > 1 ? `В работе · ${running}` : 'В работе'}
          </span>
        )}
      </div>
      <button
        type="button"
        role="switch"
        className="switch"
        aria-checked={!off}
        aria-label={`${off ? 'Включить' : 'Выключить'} ${name} · ${account}`}
        onClick={() => onToggle(executor.id, !off)}
      />
    </li>
  );
}

function RunningList({ runs, catalog, nowMs, sources, onOpenRun }) {
  return (
    <section className="ap-section sa-rail-section" aria-labelledby="sa-running">
      <h2 id="sa-running">В работе{runs.length ? ` · ${runs.length}` : ''}</h2>
      {runs.length ? (
        <ul className="sa-running" data-testid="running-list">
          {runs.map((run) => (
            <li key={run.id}>
              <button type="button" onClick={() => onOpenRun(run.id)}>
                <ModelGlyph modelId={run.model} agentId={run.agent} size={24} catalog={catalog} />
                <span>
                  <strong title={run.task}>{run.task || 'Поручение без названия'}</strong>
                  <small>{[modelLabel(run.model, catalog), sources.get(run.source)?.name || run.account || run.source].filter(Boolean).join(' · ')}</small>
                </span>
                <time dateTime={run.startedAt || undefined}>{formatElapsed(run.startedAt, nowMs)}</time>
              </button>
            </li>
          ))}
        </ul>
      ) : <p className="sa-empty">Сейчас субагенты не работают.</p>}
    </section>
  );
}

function EventList({ events, sources }) {
  return (
    <section className="ap-section sa-rail-section" aria-labelledby="sa-events">
      <h2 id="sa-events">События за сутки</h2>
      {events.length ? (
        <ul className="sa-events" data-testid="events-list">
          {events.slice(0, 12).map((event) => {
            const Icon = event.type === 'limit' ? AlertTriangle : event.type === 'reset' ? RotateCcw : ArrowRightLeft;
            const subject = event.from && event.to ? `${event.from} → ${event.to}`
              : event.source ? sources.get(event.source)?.name || event.source : event.executor;
            return (
              <li key={event.id} data-type={event.type}>
                <Icon size={15} aria-hidden="true" />
                <span>
                  <strong>{EVENT_LABELS[event.type] || 'Событие'}{subject ? `: ${subject}` : ''}</strong>
                  {event.detail && <small>{event.detail}</small>}
                </span>
                <time dateTime={event.at || undefined} title={formatShortDateTime(event.at)}>{formatTimeHM(event.at)}</time>
              </li>
            );
          })}
        </ul>
      ) : <p className="sa-empty">За сутки переездов, лимитов и сбросов не было.</p>}
    </section>
  );
}

export function SubagentsView({
  scheme, catalog, status, statusPending, statusError, routePreview, nowMs, runs, events, problems, selected, onSelect, onMutate,
  onAddCard, onOpenRun, onOpenAccount, onDuplicateExecutor, onDeleteExecutor, onDeleteSource,
}) {
  const listRef = useRef(null);
  const [drag, setDrag] = useState(null);
  const [picker, setPicker] = useState(null);
  const [announce, setAnnounce] = useState('');
  const mode = routeMode(scheme);
  const enabled = scheme.subagents?.enabled !== false;
  const sources = useMemo(() => new Map((scheme.sources || []).map((source) => [source.id, source])), [scheme.sources]);
  const order = useMemo(() => queueOrder(scheme), [scheme]);
  const profiles = scheme.rules?.selection?.models || scheme.rules?.savedSelection?.models || [];
  const tagsOf = (model) => profiles.find((profile) => sameModel(profile?.model, model))?.tags || [];
  const runningBy = new Map();
  for (const run of status.running || []) if (run.executor) runningBy.set(run.executor, (runningBy.get(run.executor) || 0) + 1);
  const resetOf = (value) => resetText(value, nowMs);

  const shown = drag ? drag.order : order;
  const cards = shown.map((executor, index) => {
    const source = sources.get(executor.source) || null;
    const state = executorStatus(executor, source, status.sources?.[executor.source], nowMs, {
      subagentsEnabled: enabled,
      gateway: status.services?.gateway,
      statuses: status.sources,
    });
    const previous = shown[index - 1];
    return {
      executor,
      source,
      state,
      quota: statusPending && source && !source.off && source.kind !== 'local'
        ? { kind: 'pending' }
        : quotaView(executor, source, status.sources, nowMs),
      tags: tagsOf(executor.model),
      follower: Boolean(previous && sameModel(previous.model, executor.model)),
    };
  });
  const roles = cardRoles(cards, { preview: routePreview, enabled, resetOf });
  for (const card of cards) card.role = roles.get(card.executor.id) || null;
  useFlip(listRef, shown.map((executor) => executor.id).join('|'));

  const leads = leadSummary(scheme, catalog);
  const summary = routeSummary(cards, roles, {
    preview: routePreview, enabled, leads: leads.length, mode, catalog, statusPending, statusError, resetOf,
  });
  const running = (runs || []).filter((run) => run.status === 'running');
  const selectedCard = selected?.type === 'executor' ? selected.id : null;
  const pickerCard = picker && order.find((executor) => executor.id === picker.id);

  function openPicker(id, anchor) {
    setPicker((current) => (current?.id === id ? null : { id, anchor, error: '' }));
  }

  function closePicker(restoreFocus) {
    const anchor = picker?.anchor;
    setPicker(null);
    if (restoreFocus) anchor?.focus();
  }

  function pickModel(model) {
    const executor = pickerCard;
    if (!executor) return;
    const result = retargetExecutor(structuredClone(scheme), executor.id, model, catalog);
    if (!result.ok) {
      setPicker({ ...picker, error: `Ни один агент из схемы не запускает «${model}».` });
      return;
    }
    closePicker(true);
    if (result.model === executor.model && !result.switched) return;
    const label = modelLabel(result.model, catalog);
    const message = result.switched
      ? `${label} запускает ${agentLabel(result.agent, catalog)}: карточка перешла на ${agentLabel(result.agent, catalog)} · ${sourceName(sources.get(result.source))}`
      : `Модель: ${label}`;
    onMutate(message, (draft) => {
      retargetExecutor(draft, executor.id, model, catalog);
    });
  }

  function commit(next, moved) {
    const ids = next.map((executor) => executor.id);
    if (ids.join('|') === order.map((executor) => executor.id).join('|')) return;
    const position = ids.indexOf(moved) + 1;
    const card = next.find((executor) => executor.id === moved);
    const text = card ? `${cardName(card, catalog)} · ${sourceName(sources.get(card.source))} — ${position}-я в очереди` : '';
    setAnnounce(text);
    onMutate(text ? `Порядок изменён: ${text}` : 'Порядок изменён', (draft) => applyQueueOrder(draft, ids));
  }

  function step(id, direction) {
    commit(stepCard(order, id, direction), id);
    requestAnimationFrame(() => listRef.current?.querySelector(`[data-card="${CSS.escape(id)}"] .sa-grip`)?.focus());
  }

  function grab(event, id) {
    if (event.button !== 0) return;
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    event.currentTarget.focus();
    setDrag({ id, pointerId: event.pointerId, order });
  }

  function pointerMove(event) {
    if (!drag || event.pointerId !== drag.pointerId) return;
    const rows = [...listRef.current.querySelectorAll('[data-card]')];
    let slot = rows.length;
    for (let index = 0; index < rows.length; index += 1) {
      const box = rows[index].getBoundingClientRect();
      if (event.clientY < box.top + box.height / 2) {
        slot = index;
        break;
      }
    }
    const next = moveCardTo(drag.order, drag.id, slot);
    if (next.map((executor) => executor.id).join('|') !== drag.order.map((executor) => executor.id).join('|')) {
      setDrag({ ...drag, order: next });
    }
  }

  function pointerUp(event) {
    if (!drag || event.pointerId !== drag.pointerId) return;
    const { order: next, id } = drag;
    setDrag(null);
    commit(next, id);
  }

  return (
    <div className="ap-page subagents-view" data-testid="subagents-view">
      <div className="ap-main sa-main">
        <header className="sa-head">
          <h1 className="sa-sr">Субагенты</h1>
          <div className="sa-head-row">
            <RouteHeadline
              summary={summary}
              catalog={catalog}
              selectedId={selectedCard}
              onOpen={(id) => onSelect(selectedCard === id ? null : { type: 'executor', id })}
            />
            <button type="button" className="ap-button" onClick={onAddCard} data-testid="add-card">
              <Plus size={17} aria-hidden="true" /> Карточка
            </button>
          </div>
          {leads.length ? leads.map((lead) => (
            <button
              key={lead.id}
              type="button"
              className="sa-lead"
              aria-pressed={selected?.type === 'orchestrator' && selected.id === lead.id}
              onClick={() => onSelect({ type: 'orchestrator', id: lead.id })}
            >
              <AgentGlyph agentId={lead.agent} size={17} />
              <span>Ведущий — {lead.name}{lead.chain.length ? ': ' : ''}<strong>{lead.chain.join(' → ')}</strong></span>
              <ChevronRight size={16} aria-hidden="true" />
            </button>
          )) : (
            <button type="button" className="sa-lead" onClick={() => onSelect({ type: 'orchestrator', id: scheme.orchestrators?.[0]?.id })}>
              <span>Ведущий агент не включён</span>
              <ChevronRight size={16} aria-hidden="true" />
            </button>
          )}
        </header>

        <div className="sa-toolbar">
          <span className="sa-modes-label" id="sa-modes-label">Как выбирать модель</span>
          <div className="sa-modes" role="radiogroup" aria-labelledby="sa-modes-label">
            {MODES.map((item) => (
              <button
                key={item.id}
                type="button"
                role="radio"
                aria-checked={mode === item.id}
                tabIndex={mode === item.id ? 0 : -1}
                onClick={() => {
                  if (mode !== item.id) onMutate(`Выбор модели: ${item.label.toLowerCase()}`, (draft) => setRouteMode(draft, item.id));
                }}
                onKeyDown={(event) => {
                  if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
                  event.preventDefault();
                  const at = MODES.findIndex((entry) => entry.id === mode);
                  const next = MODES[(at + (event.key === 'ArrowRight' ? 1 : MODES.length - 1)) % MODES.length];
                  const group = event.currentTarget.parentElement;
                  onMutate(`Выбор модели: ${next.label.toLowerCase()}`, (draft) => setRouteMode(draft, next.id));
                  requestAnimationFrame(() => group?.querySelector('[aria-checked="true"]')?.focus());
                }}
              >
                {item.label}
              </button>
            ))}
          </div>
        </div>
        <div className="sa-hint-row">
          <p className="sa-mode-hint">{MODES.find((item) => item.id === mode).hint}</p>
          {mode !== 'priority' && (
            <label className="sa-notes">
              <input
                type="checkbox"
                checked={scheme.rules?.selection?.useNotes !== false}
                onChange={(event) => {
                  const use = event.target.checked;
                  onMutate(use ? 'Заметки о моделях учитываются' : 'Заметки о моделях не учитываются', (draft) => {
                    draft.rules.selection.useNotes = use;
                  });
                }}
              />
              Учитывать заметки о моделях
            </label>
          )}
        </div>

        {cards.length ? (
          <ol
            ref={listRef}
            className={`sa-queue${drag ? ' is-sorting' : ''}`}
            aria-label="Очередь субагентов"
            data-testid="queue"
            onPointerMove={pointerMove}
            onPointerUp={pointerUp}
            onPointerCancel={() => setDrag(null)}
            onKeyDown={(event) => {
              if (event.key === 'Escape' && drag) setDrag(null);
            }}
          >
            {cards.map((card, index) => (
              <QueueRow
                key={card.executor.id}
                card={card}
                index={index}
                catalog={catalog}
                mode={mode}
                selected={selectedCard === card.executor.id}
                dragging={drag?.id === card.executor.id}
                running={runningBy.get(card.executor.id) || 0}
                picking={picker?.id === card.executor.id}
                onPickModel={openPicker}
                onSelect={(id) => onSelect(selectedCard === id ? null : { type: 'executor', id })}
                onToggle={(id, off) => onMutate(off ? 'Карточка выключена' : 'Карточка включена', (draft) => setCardOff(draft, id, off))}
                onStep={step}
                onGrab={grab}
              />
            ))}
          </ol>
        ) : (
          <div className="sa-empty-queue">
            <p>Очередь пуста. Карточка — это агент, модель и аккаунт, на котором он работает.</p>
            <button type="button" className="ap-button" onClick={onAddCard}><Plus size={17} aria-hidden="true" /> Добавить карточку</button>
          </div>
        )}
        {cards.some((card) => card.follower) && (
          <p className="sa-foot">Карточки одной модели стоят подряд: сначала выбирается модель, потом её аккаунт.</p>
        )}
        <div className="sa-live" aria-live="polite">{announce}</div>
        {pickerCard && picker.anchor?.isConnected && (
          <ModelPicker
            anchor={picker.anchor}
            scheme={scheme}
            executor={pickerCard}
            catalog={catalog}
            error={picker.error}
            onPick={pickModel}
            onClose={closePicker}
          />
        )}
      </div>

      {selected ? (
        <InspectorPanel
          scheme={scheme}
          selected={selected}
          catalog={catalog}
          status={status}
          problems={problems}
          onClearSelection={() => onSelect(null)}
          onSelect={(entity) => (entity?.type === 'source' && onOpenAccount ? onOpenAccount(entity.id) : onSelect(entity))}
          onMutate={onMutate}
          onDuplicateExecutor={onDuplicateExecutor}
          onDeleteExecutor={onDeleteExecutor}
          onDeleteSource={onDeleteSource}
          onCollapse={() => onSelect(null)}
          renderExecutorExtra={(executor) => (
            <ModelNotes key={executor.model} scheme={scheme} catalog={catalog} model={executor.model} onMutate={onMutate} />
          )}
          executorRole={selectedCard ? roles.get(selectedCard) || null : null}
          nowMs={nowMs}
        />
      ) : (
        <aside className="ap-side sa-rail" aria-label="Работа сейчас">
          <div className="ap-side-body">
            <RunningList runs={running} catalog={catalog} nowMs={nowMs} sources={sources} onOpenRun={onOpenRun} />
            <EventList events={events || []} sources={sources} />
          </div>
        </aside>
      )}
    </div>
  );
}
