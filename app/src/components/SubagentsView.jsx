import React, { useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle, ArrowRightLeft, ChevronRight, GripVertical, Plus, RotateCcw,
} from 'lucide-react';
import { TASK_SCOPES, agentLabel, modelLabel, sameModel } from '../domain/catalog.js';
import { executorStatus } from '../domain/executorStatus.js';
import {
  accountStatus, accountReserve, formatElapsed, formatShortDate, formatShortDateTime, formatTimeHM, getSourceUsage,
} from '../domain/format.js';
import {
  applyQueueOrder, moveCardTo, queueOrder, routeMode, setCardOff, setRouteMode, stepCard,
} from '../domain/queue.js';
import { InspectorPanel } from './InspectorPanel.jsx';
import { ModelNotes } from './ModelNotes.jsx';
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

function resetLabel(value, nowMs) {
  const ms = value ? new Date(value).getTime() : NaN;
  if (!Number.isFinite(ms) || ms <= nowMs) return null;
  return new Date(nowMs).toDateString() === new Date(ms).toDateString() ? formatTimeHM(ms) : formatShortDate(ms);
}

function cardBalance(executor, source, statuses, nowMs) {
  if (!source) return { label: 'Нет аккаунта', tone: 'muted' };
  if (source.off) return { label: 'Аккаунт выключен', tone: 'muted' };
  // A local model has no quota; whether it answers is the card's state.
  if (source.kind === 'local') return { label: 'Без лимита', tone: 'muted' };
  const reading = accountStatus(source, statuses, executor.model);
  const usage = getSourceUsage(source, reading, nowMs);
  const reserve = accountReserve(reading, nowMs);
  const resetAt = usage.exhaustedUntil ?? (reserve?.blocked ? reserve.resetsAt : usage.tightest?.resetsAt);
  const reset = resetLabel(resetAt, nowMs);
  const resetTitle = formatShortDateTime(resetAt) || undefined;
  if (usage.exhausted || usage.percent === 100 || reserve?.reason === 'exhausted') {
    return { label: '0%', remaining: 0, tone: 'danger', reset, resetTitle };
  }
  if (usage.percent == null) {
    return { label: usage.windows.some((window) => window.unlimited) ? 'Без лимита' : 'Нет данных', tone: 'muted', reset, resetTitle };
  }
  const remaining = 100 - usage.percent;
  return { label: remaining + '%', remaining, tone: remaining <= 10 ? 'danger' : remaining <= 25 ? 'warn' : 'ok', reset, resetTitle };
}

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

function statusSentence(cards, scheme, catalog, statusPending) {
  if (scheme.subagents?.enabled === false) {
    return { tone: 'warn', text: 'Субагенты выключены: поручения выполняет сам ведущий агент.' };
  }
  const taker = cards.find((card) => card.state.kind === 'ready');
  // Until the first limits arrive, no card is known to be ready yet: that is not an alarm.
  if (!taker && cards.length && statusPending) return { tone: 'default', text: 'Проверяю лимиты аккаунтов…' };
  if (!taker) {
    return cards.length
      ? { tone: 'danger', text: 'Сейчас задачу взять некому: у всех карточек нет лимита, связи или они выключены.' }
      : { tone: 'warn', text: 'Добавьте первую карточку: агент, модель и аккаунт.' };
  }
  const skipped = cards
    .slice(0, cards.indexOf(taker))
    .filter((card) => card.state.kind === 'exhausted' || card.state.kind === 'reserved')
    .slice(0, 2)
    .map((card) => {
      const who = card.source?.name || cardName(card.executor, catalog);
      if (card.state.kind === 'reserved') return `${who} бережёт резерв`;
      return card.balance.reset ? `${who} исчерпан до ${card.balance.reset}` : `${who} исчерпан`;
    });
  const who = [cardName(taker.executor, catalog), agentLabel(taker.executor.agent, catalog), taker.source?.name]
    .filter(Boolean).join(' · ');
  return { tone: 'default', text: [`Задачи берёт ${who}.`, ...skipped.map((line) => line + '.')].join(' ') };
}

function Gauge({ value, tone }) {
  return (
    <span className="sa-gauge" data-tone={tone} aria-hidden="true">
      <span style={{ width: value + '%' }} />
    </span>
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
  card, index, catalog, mode, selected, dragging, running, onSelect, onToggle, onStep, onGrab,
}) {
  const { executor, source, state, balance, follower } = card;
  const name = cardName(executor, catalog);
  const scope = TASK_SCOPES.find((item) => item.id === executor.tasks && item.id !== 'all');
  const tags = mode === 'priority' ? [] : card.tags;
  const off = executor.off === true;
  const badge = running > 0
    ? { tone: 'run', label: running > 1 ? `В работе · ${running}` : 'В работе' }
    : { tone: state.tone, label: state.label };
  return (
    <li
      className={[
        'sa-card', follower && 'is-follower', off && 'is-off', selected && 'is-selected', dragging && 'is-dragging',
      ].filter(Boolean).join(' ')}
      data-card={executor.id}
      data-testid={`card-${executor.id}`}
      data-state={state.kind}
    >
      <button
        type="button"
        className="sa-grip"
        aria-label={`Переместить ${name} · ${sourceName(source)}`}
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
      <button
        type="button"
        className="sa-identity"
        aria-pressed={selected}
        onClick={() => onSelect(executor.id)}
        onKeyDown={(event) => {
          if (event.altKey && (event.key === 'ArrowUp' || event.key === 'ArrowDown')) {
            event.preventDefault();
            onStep(executor.id, event.key === 'ArrowUp' ? -1 : 1);
          }
        }}
      >
        <ModelGlyph modelId={executor.model} agentId={executor.agent} size={30} catalog={catalog} />
        <span className="sa-names">
          <strong title={executor.model}>{name}</strong>
          <small>
            <AgentGlyph agentId={executor.agent} size={13} />
            {agentLabel(executor.agent, catalog)} · {sourceName(source)}
            {executor.effort && <span className="sa-effort">{executor.effort}</span>}
            {scope && <span className="sa-scope">{scope.label}</span>}
          </small>
        </span>
      </button>
      <span className="sa-tags">
        {tags.slice(0, 3).map((tag) => <span className="ap-tag match" key={tag}>{tag}</span>)}
        {tags.length > 3 && <span className="sa-more">+{tags.length - 3}</span>}
      </span>
      <span className="sa-balance" data-tone={balance.tone} title={balance.resetTitle && `Сброс ${balance.resetTitle}`}>
        {balance.remaining !== undefined && <Gauge value={balance.remaining} tone={balance.tone} />}
        <span className="sa-balance-label">{balance.label}</span>
        {balance.reset && <small>{balance.reset}</small>}
      </span>
      <span className="sa-state" data-tone={badge.tone} title={state.title}>{badge.label}</span>
      <button
        type="button"
        role="switch"
        className="switch"
        aria-checked={!off}
        aria-label={`${off ? 'Включить' : 'Выключить'} ${name} · ${sourceName(source)}`}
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
  scheme, catalog, status, statusPending, nowMs, runs, events, problems, selected, onSelect, onMutate, onAddCard, onOpenRun,
  onDuplicateExecutor, onDeleteExecutor, onDeleteSource,
}) {
  const listRef = useRef(null);
  const [drag, setDrag] = useState(null);
  const [announce, setAnnounce] = useState('');
  const mode = routeMode(scheme);
  const sources = useMemo(() => new Map((scheme.sources || []).map((source) => [source.id, source])), [scheme.sources]);
  const order = useMemo(() => queueOrder(scheme), [scheme]);
  const profiles = scheme.rules?.selection?.models || scheme.rules?.savedSelection?.models || [];
  const tagsOf = (model) => profiles.find((profile) => sameModel(profile?.model, model))?.tags || [];
  const runningBy = new Map();
  for (const run of status.running || []) if (run.executor) runningBy.set(run.executor, (runningBy.get(run.executor) || 0) + 1);

  const shown = drag ? drag.order : order;
  const cards = shown.map((executor, index) => {
    const source = sources.get(executor.source) || null;
    const state = executorStatus(executor, source, status.sources?.[executor.source], nowMs, {
      subagentsEnabled: scheme.subagents?.enabled !== false,
      gateway: status.services?.gateway,
      statuses: status.sources,
    });
    const previous = shown[index - 1];
    return {
      executor,
      source,
      state,
      balance: cardBalance(executor, source, status.sources, nowMs),
      tags: tagsOf(executor.model),
      follower: Boolean(previous && sameModel(previous.model, executor.model)),
    };
  });
  useFlip(listRef, shown.map((executor) => executor.id).join('|'));

  const summary = statusSentence(cards, scheme, catalog, statusPending);
  const leads = leadSummary(scheme, catalog);
  const running = (runs || []).filter((run) => run.status === 'running');
  const selectedCard = selected?.type === 'executor' ? selected.id : null;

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
          <h1>Субагенты</h1>
          <p className="sa-status" data-tone={summary.tone} data-testid="queue-status">{summary.text}</p>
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
          <div className="sa-modes" role="radiogroup" aria-label="Как выбирать модель">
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
          <span className="ap-grow" />
          <button type="button" className="ap-button" onClick={onAddCard} data-testid="add-card">
            <Plus size={17} aria-hidden="true" /> Карточка
          </button>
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
      </div>

      {selected ? (
        <InspectorPanel
          scheme={scheme}
          selected={selected}
          catalog={catalog}
          status={status}
          problems={problems}
          onClearSelection={() => onSelect(null)}
          onSelect={onSelect}
          onMutate={onMutate}
          onDuplicateExecutor={onDuplicateExecutor}
          onDeleteExecutor={onDeleteExecutor}
          onDeleteSource={onDeleteSource}
          onCollapse={() => onSelect(null)}
          renderExecutorExtra={(executor) => (
            <ModelNotes key={executor.model} scheme={scheme} catalog={catalog} model={executor.model} onMutate={onMutate} />
          )}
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
