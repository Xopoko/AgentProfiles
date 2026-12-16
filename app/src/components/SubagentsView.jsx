import React, { useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle, ArrowRightLeft, Check, ChevronDown, ChevronRight, Cpu, GripVertical, ListOrdered,
  Pencil, Plus, RotateCcw, ShieldAlert, Sparkles, Tags, UsersRound,
} from 'lucide-react';
import { cardAccess } from '../domain/access.js';
import { TASK_SCOPES, agentLabel, effortName, liveModelLabel, modelLabel, sameModel } from '../domain/catalog.js';
import { executorStatus, startsQwen4 } from '../domain/executorStatus.js';
import { formatElapsed, formatShortDateTime, formatTimeHM } from '../domain/format.js';
import { checkText, quotaView, resetText } from '../domain/limits.js';
import {
  applyQueueOrder, moveCardTo, queueOrder, routeMode, setCardOff, setRouteMode, stepCard,
} from '../domain/queue.js';
import { cardRoles, routeSummary } from '../domain/routeView.js';
import { appEnabled } from '../domain/appSwitch.js';
import { buildProfiles, choiceTags, isAgentChoice, replacedModel, retargetExecutor } from '../domain/selection.js';
import { radioKey } from './ExecutorInspector.jsx';
import { InspectorPanel } from './InspectorPanel.jsx';
import { LimitBars } from './LimitBars.jsx';
import { ModelNotes } from './ModelNotes.jsx';
import { ModelPicker } from './ModelPicker.jsx';
import { ModelStats } from './ModelStats.jsx';
import { AgentGlyph, ModelGlyph } from './nodes/AgentGlyph.jsx';
import './SubagentsView.css';

const MODES = [
  {
    id: 'lead',
    label: 'По тегам',
    Icon: Tags,
    hint: 'Primary Agent сверяет задачу с тегами. При равном совпадении решает порядок в очереди.',
  },
  {
    id: 'smart',
    label: 'Интеллектуальный',
    Icon: Sparkles,
    hint: 'Primary Agent сам выбирает модель и effort под задачу.',
  },
  {
    id: 'local',
    label: 'Локальной моделью',
    Icon: Cpu,
    hint: 'Strata подбирает модель по тегам. Если нет ответа, действует очередь.',
  },
  {
    id: 'priority',
    label: 'По порядку',
    Icon: ListOrdered,
    hint: 'Задачу берёт первый доступный субагент. Когда лимит исчерпан, очередь переходит к следующему.',
  },
];

const SMART_FACTORS = [
  ['Теги', 'для каких задач подходит модель'],
  ['Измерения', 'бенчмарки для той же модели и CLI'],
  ['История', 'сбои, блокировки и время для чтения и записи'],
  ['Переиспользование', 'для связанных задач предпочтительно продолжать сессию'],
  ['Проверка', 'чем выше риск задачи, тем строже проверка результата'],
  ['Экономия', 'из подходящих вариантов выбирается менее затратный'],
];

const EVENT_LABELS = { reset: 'Сброс', limit: 'Лимит', fallback: 'Переезд' };
const MINUTE = 60_000;
const motion = window.matchMedia('(prefers-reduced-motion: reduce)');

function sourceName(source) {
  return source ? source.name || source.id : 'нет аккаунта';
}

// A tag mode needs something to compare a task with, and «Локальной моделью» needs Strata.
// Without them the task goes to the top card, as in «По порядку».
function modeGap(mode, scheme, status, profiles) {
  if (mode === 'priority') return '';
  if (mode === 'local') {
    const strata = (scheme.sources || []).filter((source) => source?.kind === 'local' && source.vendor === 'strata' && source.off !== true);
    if (!strata.length) return 'Нужен локальный сервер Strata, а среди аккаунтов его нет. Пока задачи идут по порядку.';
    if (strata.every((source) => status.sources?.[source.id]?.ok === false)) return 'Strata не отвечает: пока задачи идут по порядку.';
  }
  const notes = scheme.rules?.selection?.useNotes !== false;
  const told = profiles.some((profile) => profile.available && (profile.tags.length || (notes && (profile.strong || profile.avoid))));
  if (told) return '';
  return `Тегов нет ни у одной модели в активной очереди. ${mode === 'smart' ? 'С ними выбор точнее: добавьте' : 'Добавьте'} их под названием модели.`;
}

// What a running report says about the subagent: the core reports how long it has been quiet.
function quietMark(run) {
  const quiet = Number(run.quietMs);
  if (!Number.isFinite(quiet) || quiet <= 3 * MINUTE) return null;
  if (quiet > 30 * MINUTE) return { tone: 'danger', text: 'похоже, прервался' };
  return { tone: 'warn', text: `нет вестей ${Math.floor(quiet / MINUTE)} мин` };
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

function HeaderAgent({ label, model, via, alternates, children, ...props }) {
  return (
    <button type="button" className="sa-head-agent" {...props}>
      {children}
      <span className="sa-head-agent-body">
        <span className="sa-head-agent-label">{label} <ChevronRight size={14} aria-hidden="true" /></span>
        <span className="sa-head-agent-name">
          <strong>{model}</strong>
          {via && <span className="sa-head-agent-via"><span aria-hidden="true"> · </span>{via}</span>}
        </span>
        {alternates?.length > 0 && (
          <span className="sa-head-chain">
            {alternates.map((name, index) => <span key={index}>→ {name}</span>)}
          </span>
        )}
      </span>
    </button>
  );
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
      <div className="sa-destinations">
        {summary.lines.length ? summary.lines.map((line) => (
          <HeaderAgent
            key={line.label}
            label={line.label}
            model={line.model}
            via={line.via}
            data-destination={line.id}
            aria-pressed={selectedId === line.id}
            title="Открыть субагента"
            onClick={() => onOpen(line.id)}
          >
            <ModelGlyph modelId={line.modelId} agentId={line.agent} size={32} catalog={catalog} />
          </HeaderAgent>
        )) : <p className="sa-route-text">{summary.gap || summary.text}</p>}
      </div>
      <div className="sa-route-details">
        {summary.lines.length > 0 && summary.gap && <p className="sa-route-gap">{summary.gap}</p>}
        {summary.next.map((line) => <p key={line}>{line}</p>)}
        {summary.skipped.length > 0 && (
          <p>{summary.skipped.length === 1 ? 'Пропущена ' : 'Пропущены: '}{summary.skipped.join('; ')}.</p>
        )}
        {summary.warnings.map((line) => <p className="sa-route-warning" key={line}>{line}</p>)}
      </div>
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
  card, index, catalog, mode, selected, dragging, running, picking, onSelect, onEditTags, onToggle, onStep, onMoveTo, onGrab, onPickModel,
}) {
  const { executor, source, quota, role, follower } = card;
  const name = liveModelLabel(executor.model, catalog, card.reading);
  const agent = agentLabel(executor.agent, catalog);
  const account = sourceName(source);
  const via = agent === account ? agent : `${agent} · ${account}`;
  const scope = TASK_SCOPES.find((item) => item.id === executor.tasks && item.id !== 'all');
  const details = [executor.effort && `рассуждение: ${effortName(executor.effort)}`, scope?.label.toLowerCase()]
    .filter(Boolean).join(' · ');
  const tags = card.profile?.tags || [];
  const showTags = mode !== 'priority' && (tags.length > 0 || !executor.off);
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
        aria-describedby="sa-keys"
        title="Перетащите или нажмите ↑ ↓"
        onPointerDown={(event) => onGrab(event, executor.id)}
        onKeyDown={(event) => {
          if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
            event.preventDefault();
            onStep(executor.id, event.key === 'ArrowUp' ? -1 : 1);
          } else if (event.key === 'Home' || event.key === 'End') {
            event.preventDefault();
            onMoveTo(executor.id, event.key === 'Home');
          }
        }}
      >
        <GripVertical size={16} aria-hidden="true" />
        <span className="sa-rank" aria-hidden="true">{index + 1}</span>
      </button>
      <div className="sa-identity">
        <span className="sa-mark">
          <ModelGlyph modelId={executor.model} agentId={executor.agent} size={26} catalog={catalog} />
        </span>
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
            {card.fullAccess && (
              <span className="sa-access" title="Любые файлы и команды без запросов, в том числе вне проекта">
                <ShieldAlert size={14} aria-hidden="true" /> Полный доступ
              </span>
            )}
          </div>
          <span className="sa-via" title={[`${agent} · ${account}`, details].filter(Boolean).join(' · ')}>
            {via}
            {executor.effort && <span className="sa-details"> · effort {executor.effort}</span>}
            {scope && <span className="sa-details"> · {scope.label.toLowerCase()}</span>}
          </span>
        </div>
      </div>
      <div className="sa-limits">
        <LimitBars quota={quota} />
      </div>
      <div className="sa-role">
        {role && <span className="sa-pill" data-tone={role.tone} title={role.title}>{role.label}</span>}
        {role?.note && <span className="sa-role-note">{role.note}</span>}
        {role?.title && !role.note && <span className="sa-sr">{role.title}</span>}
        {running > 0 && (
          <span className="sa-running-count" title="Активные запуски субагента">
            {running > 1 ? `В работе · ${running}` : 'В работе'}
          </span>
        )}
      </div>
      <button
        type="button"
        role="switch"
        className="switch"
        aria-checked={!off}
        aria-label={`${name} · ${account} берёт задачи`}
        title={off ? 'Включить субагента' : 'Выключить субагента'}
        onClick={() => onToggle(executor.id, !off)}
      />
      <button
        type="button"
        className="sa-open"
        aria-pressed={selected}
        aria-label={`Настройки субагента ${name} · ${agent} · ${account}`}
        title="Настройки субагента"
        onClick={() => onSelect(executor.id)}
        onKeyDown={altStep}
      >
        <ChevronRight size={17} aria-hidden="true" />
      </button>
      {showTags && (
        <button
          type="button"
          className="sa-tags"
          aria-label={`Изменить теги модели ${name}`}
          title={[tags.join(', '), card.profile?.strong, card.profile?.avoid && `Ограничения — ${card.profile.avoid}`].filter(Boolean).join('\n') || 'Добавить теги'}
          onClick={() => onEditTags(executor.id)}
        >
          {tags.length ? <>
            <span className="sa-tag-strip">
              {tags.slice(0, 5).map((tag) => <span className="ap-tag" key={tag}><span>{tag}</span></span>)}
              {tags.length > 5 && <span>+{tags.length - 5}</span>}
            </span>
            <Pencil size={14} aria-hidden="true" />
          </> : <><Tags size={15} aria-hidden="true" /> Добавить теги</>}
        </button>
      )}
    </li>
  );
}

// Why the model was chosen: smart mode rests on the reason, the tag mode on its tags.
function choiceBasis({ selection }) {
  const tags = choiceTags(selection).join(' · ');
  return selection.mode === 'smart' ? selection.reason || tags : tags || selection.reason;
}

function RecentChoices({ runs, catalog, onOpenRun }) {
  const choices = runs.filter((run) => isAgentChoice(run.selection) && run.status !== 'running' && choiceBasis(run)).slice(0, 3);
  if (!choices.length) return null;
  return (
    <section className="ap-section sa-rail-section" aria-labelledby="sa-choices">
      <h2 id="sa-choices">Последние решения</h2>
      <ul className="sa-running sa-choices">
        {choices.map((run) => (
          <li key={run.id}>
            <button type="button" onClick={() => onOpenRun(run.id)} title={run.selection.reason || run.task}>
              <ModelGlyph modelId={run.model} agentId={run.agent} size={24} catalog={catalog} />
              <span>
                <strong>{modelLabel(run.model, catalog)}</strong>
                <small>{run.task}</small>
                <small className="sa-basis">{replacedModel(run) ? 'Замена по очереди' : choiceBasis(run)}</small>
              </span>
              <ChevronRight size={15} aria-hidden="true" />
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}

function RunningList({ runs, catalog, nowMs, sources, pending, error, onOpenRun }) {
  const empty = pending ? 'Проверяю, кто работает…' : error ? `Не удалось узнать: ${error}` : 'Сейчас субагенты не работают.';
  return (
    <section className="ap-section sa-rail-section" aria-labelledby="sa-running">
      <h2 id="sa-running">В работе{runs.length ? ` · ${runs.length}` : ''}</h2>
      {runs.length ? (
        <ul className="sa-running" data-testid="running-list">
          {runs.map((run) => {
            const quiet = quietMark(run);
            return (
              <li key={run.id}>
                <button type="button" onClick={() => onOpenRun(run.id)}>
                  <ModelGlyph modelId={run.model} agentId={run.agent} size={24} catalog={catalog} />
                  <span>
                    <strong title={run.task}>{run.task || 'Поручение без названия'}</strong>
                    <small>{[modelLabel(run.model, catalog), sources.get(run.source)?.name || run.account || run.source].filter(Boolean).join(' · ')}</small>
                    {quiet && <small className="sa-quiet" data-tone={quiet.tone}>{quiet.text}</small>}
                  </span>
                  <time dateTime={run.startedAt || undefined}>{formatElapsed(run.startedAt, nowMs)}</time>
                </button>
              </li>
            );
          })}
        </ul>
      ) : <p className="sa-empty">{empty}</p>}
    </section>
  );
}

// A move names both cards by model and account; between accounts of one model the accounts are enough.
function moveSubject(event, executors, sources, catalog) {
  const describe = (id) => {
    const executor = executors.get(id);
    if (!executor) return { model: '', account: id };
    return { model: modelLabel(executor.model, catalog), account: sources.get(executor.source)?.name || executor.source || id };
  };
  const from = describe(event.from);
  const to = describe(event.to);
  if (from.model && from.model === to.model) return `${from.account} → ${to.account}`;
  const name = (card) => [card.model, card.account].filter(Boolean).join(' · ');
  return `${name(from)} → ${name(to)}`;
}

function EventList({ events, executors, sources, catalog }) {
  return (
    <section className="ap-section sa-rail-section" aria-labelledby="sa-events">
      <h2 id="sa-events">События за сутки</h2>
      {events.length ? (
        <ul className="sa-events" data-testid="events-list">
          {events.slice(0, 12).map((event) => {
            const Icon = event.type === 'limit' ? AlertTriangle : event.type === 'reset' ? RotateCcw : ArrowRightLeft;
            const subject = event.from && event.to ? moveSubject(event, executors, sources, catalog)
              : event.source ? sources.get(event.source)?.name || event.source : event.executor;
            const title = `${EVENT_LABELS[event.type] || 'Событие'}${subject ? `: ${subject}` : ''}`;
            return (
              <li key={event.id} data-type={event.type}>
                <Icon size={15} aria-hidden="true" />
                <span>
                  <strong title={title}>{title}</strong>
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
  scheme, catalog, status, statusPending, statusError, statusStale, routePreview, previousPreview, nowMs, runs, events, problems, selected,
  accountsPanel, onSelect, onMutate, onAddCard, onOpenRun, onOpenAccount, onDuplicateExecutor, onDeleteExecutor, onDeleteSource,
}) {
  const rootRef = useRef(null);
  const listRef = useRef(null);
  const [drag, setDrag] = useState(null);
  const [picker, setPicker] = useState(null);
  const [announce, setAnnounce] = useState('');
  const mode = routeMode(scheme);
  // A switched-off app keeps the queue on screen but names no taker and no next card.
  const appOff = !appEnabled(scheme);
  const enabled = scheme.subagents?.enabled !== false && !appOff;
  const readOnlyAccess = scheme.subagents?.sandbox === 'read-only';
  const sources = useMemo(() => new Map((scheme.sources || []).map((source) => [source.id, source])), [scheme.sources]);
  const order = useMemo(() => queueOrder(scheme), [scheme]);
  const executorsById = useMemo(() => new Map(order.map((executor) => [executor.id, executor])), [order]);
  const profiles = useMemo(() => buildProfiles(scheme), [scheme]);
  const runningBy = new Map();
  for (const run of status.running || []) if (run.executor) runningBy.set(run.executor, (runningBy.get(run.executor) || 0) + 1);
  const resetOf = (value, estimated = false) => (estimated ? checkText : resetText)(value, nowMs);
  // Rules by model reach the Primary Agent only in «По порядку»; the other modes replace them.
  const ruleCount = (scheme.rules?.models || []).filter((rule) => typeof rule?.model === 'string' && rule.model).length;

  const shown = drag ? drag.order : order;
  // A repeated id must not break the list: the core refuses to save it, the row stays visible.
  const seen = new Map();
  const cards = shown.map((executor, index) => {
    const source = sources.get(executor.source) || null;
    const state = executorStatus(executor, source, status.sources?.[executor.source], nowMs, {
      subagentsEnabled: enabled,
      autoStartQwen4: startsQwen4(scheme),
      appOff,
      gateway: status.services?.gateway,
      statuses: status.sources,
      catalog,
    });
    const previous = shown[index - 1];
    const repeat = seen.get(executor.id) || 0;
    seen.set(executor.id, repeat + 1);
    return {
      key: repeat ? `${executor.id}#${repeat}` : executor.id,
      executor,
      source,
      state,
      quota: statusPending && source && !source.off && source.kind !== 'local'
        ? { kind: 'pending' }
        : quotaView(executor, source, status.sources, nowMs),
      profile: profiles.find((profile) => sameModel(profile.model, executor.model)),
      fullAccess: cardAccess(executor, scheme.subagents?.sandbox).active,
      reading: status.sources?.[executor.source],
      follower: Boolean(previous && sameModel(previous.model, executor.model)),
    };
  });
  const roles = cardRoles(cards, { preview: routePreview, enabled, resetOf, readOnlyAccess, mode });
  for (const card of cards) {
    if (mode !== 'priority' && enabled && card.state.kind === 'ready' && !roles.has(card.executor.id)) {
      const profile = card.profile;
      const notes = scheme.rules.selection.useNotes !== false && (profile?.strong || profile?.avoid);
      if (profile?.tags.length || notes) roles.set(card.executor.id, {
        kind: 'candidate', tone: 'muted', label: mode === 'smart' ? 'На выбор' : profile.tags.length ? 'По тегам' : 'По заметкам',
        title: 'Может получить подходящую задачу независимо от места в очереди',
      });
    }
    card.role = roles.get(card.executor.id) || null;
  }
  useFlip(listRef, shown.map((executor) => executor.id).join('|'));

  const leads = leadSummary(scheme, catalog);
  const summary = routeSummary(cards, roles, {
    preview: routePreview, previousPreview, enabled, appOff, leads, mode, catalog, statusPending, statusError, statusStale,
    services: status.services, resetOf, readOnlyAccess,
  });
  const running = (runs || []).filter((run) => run.status === 'running');
  const selectedCard = selected?.type === 'executor' ? selected.id : null;
  const selectedLead = selected?.type === 'orchestrator' ? selected.id : null;
  const pickerCard = picker && order.find((executor) => executor.id === picker.id);
  const gap = modeGap(mode, scheme, status, profiles);
  // An older window left a choice by tags switched to order: it still keeps the rules from the lead.
  const leftover = mode === 'priority' && Boolean(scheme.rules?.selection);
  let hint = MODES.find((item) => item.id === mode).hint;
  if (mode === 'priority' && ruleCount) {
    hint += leftover
      ? ' Правила по моделям сейчас не доходят до Primary Agent: нажмите «По порядку», чтобы их включить.'
      : ` Primary Agent может сам назвать модель по правилам в «Указаниях для Primary Agent» (${ruleCount}).`;
  }

  // If the route changed while editing, the queue entry is still a valid focus target.
  function focusLater(selector) {
    requestAnimationFrame(() => rootRef.current?.querySelector(selector)?.focus());
  }

  const cardButton = (id) => `[data-card="${CSS.escape(id)}"] .sa-open`;

  function editTags(id) {
    onSelect({ type: 'executor', id });
    requestAnimationFrame(() => {
      const section = rootRef.current?.querySelector('.mn');
      section?.scrollIntoView({ block: 'start' });
      section?.querySelector('input, textarea')?.focus({ preventScroll: true });
    });
  }

  function closePanel() {
    const current = selected;
    onSelect(null);
    if (current?.type === 'executor') {
      const destination = current.fromHeader ? `[data-destination="${CSS.escape(current.id)}"], ` : '';
      focusLater(destination + cardButton(current.id));
    } else if (current?.type === 'orchestrator' && current.id) focusLater(`[data-lead="${CSS.escape(current.id)}"]`);
  }

  function deleteExecutor(id) {
    const at = order.findIndex((executor) => executor.id === id);
    const next = order.slice(at + 1).find((executor) => executor.id !== id) || order.slice(0, at).reverse().find((executor) => executor.id !== id);
    onDeleteExecutor(id);
    focusLater(next ? cardButton(next.id) : '[data-add-card]');
  }

  function chooseMode(id) {
    const item = MODES.find((entry) => entry.id === id);
    const lost = id !== 'priority' && ruleCount ? `. Правила по моделям (${ruleCount}) в этом режиме не действуют` : '';
    onMutate(`Выбор модели: ${item.label.toLowerCase()}${lost}`, (draft) => setRouteMode(draft, id));
  }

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
      ? `${label} запускает ${agentLabel(result.agent, catalog)}: субагент переключён на ${agentLabel(result.agent, catalog)} · ${sourceName(sources.get(result.source))}`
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
    const text = card ? `${liveModelLabel(card.model, catalog, status.sources?.[card.source])} · ${sourceName(sources.get(card.source))} — ${position}-я в очереди` : '';
    setAnnounce(text);
    onMutate(text ? `Порядок изменён: ${text}` : 'Порядок изменён', (draft) => applyQueueOrder(draft, ids));
  }

  function restoreGrip(id) {
    requestAnimationFrame(() => {
      // Moving the focused DOM node can drop focus. Never take it back
      // after the user has already moved on to a different control.
      if (document.activeElement === document.body) {
        listRef.current?.querySelector(`[data-card="${CSS.escape(id)}"] .sa-grip`)?.focus();
      }
    });
  }

  function step(id, direction) {
    commit(stepCard(order, id, direction), id);
    restoreGrip(id);
  }

  function moveTo(id, start) {
    commit(moveCardTo(order, id, start ? 0 : order.length), id);
    restoreGrip(id);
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
    <div className="ap-page subagents-view" data-testid="subagents-view" ref={rootRef}>
      <div className="ap-main sa-main">
        <header className="sa-head">
          <h1 className="sa-sr">Субагенты</h1>
          <div className="sa-leads">
            {leads.length ? leads.map((lead) => (
              <HeaderAgent
                key={lead.id}
                label="Primary Agent"
                model={lead.chain[0] || lead.name}
                alternates={lead.chain.slice(1)}
                via={lead.chain.length ? lead.name : null}
                data-lead={lead.id}
                aria-pressed={selectedLead === lead.id}
                onClick={() => onSelect(selectedLead === lead.id ? null : { type: 'orchestrator', id: lead.id })}
              >
                <AgentGlyph agentId={lead.agent} size={32} />
              </HeaderAgent>
            )) : (
              <HeaderAgent
                label="Primary Agent"
                model="выключен"
                data-lead={scheme.orchestrators?.[0]?.id}
                aria-pressed={selectedLead === scheme.orchestrators?.[0]?.id}
                onClick={() => onSelect(selectedLead ? null : { type: 'orchestrator', id: scheme.orchestrators?.[0]?.id })}
              />
            )}
          </div>
          <RouteHeadline
            summary={summary}
            catalog={catalog}
            selectedId={selectedCard}
            onOpen={(id) => onSelect(selectedCard === id ? null : { type: 'executor', id, fromHeader: true })}
          />
          <div className="sa-actions">
            <button type="button" className="ap-button" data-accounts="" aria-label="Аккаунты"
              aria-expanded={Boolean(accountsPanel)} onClick={() => accountsPanel ? onSelect(null) : onOpenAccount()}>
              <UsersRound size={17} aria-hidden="true" /> Аккаунты <span>{scheme.sources.length}</span>
            </button>
            <button type="button" className="ap-button sa-create" disabled={!onAddCard}
              onClick={onAddCard} data-testid="add-card" data-add-card="">
              <Plus size={17} aria-hidden="true" /> Добавить субагента
            </button>
          </div>
        </header>

        <section className="sa-routing" aria-labelledby="sa-modes-label">
          <div className="sa-toolbar">
            <span className="sa-modes-label" id="sa-modes-label">Выбор модели</span>
            <div className="sa-modes" role="radiogroup" aria-labelledby="sa-modes-label">
              {MODES.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  role="radio"
                  aria-checked={mode === item.id}
                  tabIndex={mode === item.id ? 0 : -1}
                  onClick={() => {
                    if (mode !== item.id || (item.id === 'priority' && leftover)) chooseMode(item.id);
                  }}
                  onKeyDown={(event) => {
                    const next = MODES[radioKey(event, MODES.findIndex((entry) => entry.id === mode), MODES.length)];
                    if (!next) return;
                    const group = event.currentTarget.parentElement;
                    if (next.id !== mode) chooseMode(next.id);
                    requestAnimationFrame(() => group?.querySelector('[aria-checked="true"]')?.focus());
                  }}
                >
                  <item.Icon size={16} aria-hidden="true" />
                  {item.label}
                </button>
              ))}
            </div>
          </div>
          <div className="sa-hint-row">
            <div className="sa-mode-hint">
              {mode === 'smart' ? (
                <details className="sa-factors">
                  <summary>
                    {hint}
                    <span>Критерии <ChevronDown size={14} aria-hidden="true" /></span>
                  </summary>
                  <dl>
                    {SMART_FACTORS.map(([name, text]) => <div key={name}><dt>{name}</dt><dd>{text}</dd></div>)}
                  </dl>
                  <p>Если Primary Agent не указал модель или она недоступна, действует порядок субагентов.</p>
                </details>
              ) : <p>{hint}</p>}
              {gap && <p className="sa-mode-gap">{gap}</p>}
            </div>
            {mode !== 'priority' && (
              <label className="sa-notes">
                <input
                  type="checkbox"
                  checked={scheme.rules?.selection?.useNotes !== false}
                  onChange={(event) => {
                    const use = event.target.checked;
                    const message = use ? 'Сильные стороны и ограничения учитываются' : 'Сильные стороны и ограничения не учитываются';
                    onMutate(message, (draft) => {
                      draft.rules.selection.useNotes = use;
                    });
                  }}
                />
                <Check size={13} strokeWidth={3} aria-hidden="true" />
                Учитывать сильные стороны и ограничения
              </label>
            )}
          </div>
        </section>

        {cards.length ? (
          <div className="sa-list">
            <div className="sa-columns">
              <span aria-hidden="true">№</span>
              <span className="sa-column-name">
                Субагенты
                {enabled && <span>Включено {cards.filter((card) => card.executor.off !== true).length} из {cards.length}</span>}
              </span>
              <span className="sa-column-quota">Остаток лимита <span>Сброс</span></span>
              <span className="sa-column-status">Статус</span>
            </div>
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
                  key={card.key}
                  card={card}
                  index={index}
                  catalog={catalog}
                  mode={mode}
                  selected={selectedCard === card.executor.id}
                  dragging={drag?.id === card.executor.id}
                  running={runningBy.get(card.executor.id) || 0}
                  picking={picker?.id === card.executor.id}
                  onPickModel={openPicker}
                  onEditTags={editTags}
                  onSelect={(id) => onSelect(selectedCard === id ? null : { type: 'executor', id })}
                  onToggle={(id, off) => onMutate(off ? 'Субагент выключен' : 'Субагент включён', (draft) => setCardOff(draft, id, off))}
                  onStep={step}
                  onMoveTo={moveTo}
                  onGrab={grab}
                />
              ))}
            </ol>
          </div>
        ) : (
          <div className="sa-empty-queue">
            <p>Очередь пуста.</p>
          </div>
        )}
        {cards.length > 0 && <p className="sa-keys" id="sa-keys">↑ ↓ — переместить субагента, Home и End — в начало и в конец очереди.</p>}
        {cards.some((card) => card.follower) && (
          <p className="sa-foot">Субагенты одной модели стоят подряд. Сначала выбирается модель, затем аккаунт.</p>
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

      {accountsPanel ? accountsPanel : selected ? (
        <InspectorPanel
          scheme={scheme}
          selected={selected}
          catalog={catalog}
          status={status}
          problems={problems}
          onClearSelection={closePanel}
          onSelect={(entity) => (entity?.type === 'source' && onOpenAccount ? onOpenAccount(entity.id) : onSelect(entity))}
          onMutate={onMutate}
          onDuplicateExecutor={onDuplicateExecutor}
          onDeleteExecutor={deleteExecutor}
          onDeleteSource={onDeleteSource}
          onCollapse={closePanel}
          onEscape={closePanel}
          renderExecutorExtra={(executor) => (
            <>
              <ModelNotes key={executor.model} scheme={scheme} catalog={catalog} model={executor.model} onMutate={onMutate} />
              {mode === 'smart' && <ModelStats data={routePreview?.smart?.[executor.id]} />}
            </>
          )}
          executorRole={selectedCard ? roles.get(selectedCard) || null : null}
          executorRunning={selectedCard ? runningBy.get(selectedCard) || 0 : 0}
          nowMs={nowMs}
        />
      ) : (
        <aside className="ap-side sa-rail" aria-label="Работа сейчас">
          <div className="ap-side-body">
            <RunningList
              runs={running}
              catalog={catalog}
              nowMs={nowMs}
              sources={sources}
              pending={statusPending}
              error={statusError}
              onOpenRun={onOpenRun}
            />
            {(mode === 'lead' || mode === 'smart') && <RecentChoices runs={runs || []} catalog={catalog} onOpenRun={onOpenRun} />}
            <EventList events={events || []} executors={executorsById} sources={sources} catalog={catalog} />
          </div>
        </aside>
      )}
    </div>
  );
}
