import { localStartEnabled } from '../../../launcher/core/parallel.mjs';
import { runMatcher, termMatcher } from '../../../launcher/core/run-search.mjs';
import React, { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle, ArrowRightLeft, Check, ChevronDown, ChevronRight, ChevronUp, Cpu, GripVertical, ListOrdered,
  Pencil, Plus, Radio, RotateCcw, Search, ShieldAlert, Sparkles, Tags, UsersRound, X,
} from 'lucide-react';
import { cardAccess } from '../domain/access.js';
import { sessionForRun } from '../domain/sessions.js';
import { TASK_SCOPES, agentLabel, effortName, liveModelLabel, modelLabel, sameModel } from '../domain/catalog.js';
import { executorStatus } from '../domain/executorStatus.js';
import { formatElapsed, formatShortDateTime, formatTimeHM } from '../domain/format.js';
import { checkText, quotaView, resetText } from '../domain/limits.js';
import {
  moveCardTo, queueOrder, routeMode, setCardOff, setRouteMode, stepCard,
} from '../domain/queue.js';
import { cardRoles, routeSummary } from '../domain/routeView.js';
import { appEnabled } from '../domain/appSwitch.js';
import { buildProfiles, choiceTags, createRetargetPlanner, isAgentChoice, replacedModel, retargetExecutor } from '../domain/selection.js';
import { useElapsedClock } from '../hooks/usePageVisible.js';
import { useQueueDrag } from '../hooks/useQueueDrag.js';
import { isRTL, t, locale } from '../i18n/index.js';
import { radioKey } from './ExecutorInspector.jsx';
import { InspectorPanel } from './InspectorPanel.jsx';
import { LimitBars } from './LimitBars.jsx';
import { ModelNotes } from './ModelNotes.jsx';
import { ModelPicker } from './ModelPicker.jsx';
import { ModelStats } from './ModelStats.jsx';
import { AgentGlyph, ModelGlyph } from './nodes/AgentGlyph.jsx';
import { SearchField, findShortcut, useFindShortcut } from './SearchField.jsx';
import './SubagentsView.css';

const BenchmarkPanel = React.lazy(() => import('./BenchmarkPanel.jsx'));

const MODES = [
  {
    id: 'lead',
    get label() { return t('queue.modeLead'); },
    Icon: Tags,
    get hint() { return t('queue.modeLeadHint'); },
  },
  {
    id: 'smart',
    get label() { return t('queue.modeSmart'); },
    Icon: Sparkles,
    get hint() { return t('queue.modeSmartHint'); },
  },
  {
    id: 'local',
    get label() { return t('queue.modeLocal'); },
    Icon: Cpu,
    get hint() { return t('queue.modeLocalHint'); },
  },
  {
    id: 'priority',
    get label() { return t('queue.modePriority'); },
    Icon: ListOrdered,
    get hint() { return t('queue.modePriorityHint'); },
  },
];

const SMART_FACTORS = [
  { id: 'tags', get name() { return t('queue.factorTags'); }, get text() { return t('queue.factorTagsText'); } },
  { id: 'benchmarks', get name() { return t('queue.factorBenchmarks'); }, get text() { return t('bench.title') + ' · ' + t('queue.factorBenchmarksText'); } },
  { id: 'history', get name() { return t('queue.factorHistory'); }, get text() { return t('queue.factorHistoryText'); } },
  { id: 'reuse', get name() { return t('queue.factorReuse'); }, get text() { return t('queue.factorReuseText'); } },
  { id: 'review', get name() { return t('queue.factorReview'); }, get text() { return t('queue.factorReviewText'); } },
  { id: 'savings', get name() { return t('queue.factorSavings'); }, get text() { return t('queue.factorSavingsText'); } },
];

const EVENT_LABELS = {
  get reset() { return t('queue.eventReset'); },
  get limit() { return t('queue.eventLimit'); },
  get fallback() { return t('queue.eventFallback'); },
};
const MINUTE = 60_000;

const lower = (text) => text.toLocaleLowerCase(locale());

function sourceName(source) {
  return source ? source.name || source.id : t('queue.noAccountInline');
}

// A tag mode needs something to compare a task with, and «Локальной моделью» needs Strata.
// Without them the task goes to the top card, as in «По порядку».
function modeGap(mode, scheme, status, profiles) {
  if (mode === 'priority') return '';
  if (mode === 'local') {
    const strata = (scheme.sources || []).filter((source) => source?.kind === 'local' && source.vendor === 'strata' && source.off !== true);
    if (!strata.length) return t('queue.gapNoStrata');
    if (strata.every((source) => status.sources?.[source.id]?.ok === false)) return t('queue.gapStrataDown');
  }
  const notes = scheme.rules?.selection?.useNotes !== false;
  const told = profiles.some((profile) => profile.available && (profile.tags.length || (notes && (profile.strong || profile.avoid))));
  if (told) return '';
  return mode === 'smart' ? t('queue.gapNoTagsSmart') : t('queue.gapNoTags');
}

// Where a moved card landed. Kept as data, so the announcement follows the language.
function moveText(move) {
  return move ? t('queue.position', { name: move.name, account: sourceName(move.source), position: move.position }) : '';
}

// What a running report says about the subagent: the core reports how long it has been quiet.
function quietMark(run) {
  const quiet = Number(run.quietMs);
  if (!Number.isFinite(quiet) || quiet <= 3 * MINUTE) return null;
  if (quiet > 30 * MINUTE) return { tone: 'danger', text: t('queue.quietDead') };
  return { tone: 'warn', text: t('queue.quietFor', { minutes: Math.floor(quiet / MINUTE) }) };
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
            {alternates.map((name, index) => <span key={index}>{isRTL() ? '←' : '→'} <bdi>{name}</bdi></span>)}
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
            title={t('queue.openSubagent')}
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
          <p>
            {summary.skipped.length === 1
              ? t('queue.skippedOne', { list: summary.skipped[0] })
              : t('queue.skippedMany', { list: summary.skipped.join('; ') })}
          </p>
        )}
        {summary.warnings.map((line) => <p className="sa-route-warning" key={line}>{line}</p>)}
      </div>
    </section>
  );
}

// Find in place so positions, groups, drag targets and routing stay identical.
function QueueHeader({ cards, enabled, catalog, listRef, onMatch }) {
  const [query, setQuery] = useState(null);
  const [cursor, setCursor] = useState(0);
  const inputRef = useRef(null);
  const button = useRef(null);
  const open = useCallback(() => {
    if (inputRef.current) {
      inputRef.current.focus();
      inputRef.current.select();
    } else setQuery('');
  }, []);
  useFindShortcut(open);

  const hits = useMemo(() => {
    if (!query?.trim()) return [];
    const match = termMatcher(query);
    const indices = [];
    cards.forEach(({ executor, source, reading, profile, role, fullAccess }, index) => {
      if (match([
        executor.id, executor.model, executor.agent, executor.source, executor.effort,
        liveModelLabel(executor.model, catalog, reading), agentLabel(executor.agent, catalog),
        sourceName(source), role?.label, profile?.tags, fullAccess && t('queue.fullAccess'),
      ])) indices.push(index);
    });
    return indices;
  }, [cards, catalog, query]);
  const position = Math.min(cursor, hits.length - 1);
  const current = hits[position];
  const shown = query !== null;
  useLayoutEffect(() => {
    if (shown) inputRef.current?.focus();
  }, [shown]);
  useLayoutEffect(() => {
    onMatch(current);
    const row = listRef.current?.children[current];
    if (!row) return;
    // A distant match can move as nearby cards take their actual heights.
    // Leave room on both sides on a long jump and keep local steps small.
    const bounds = row.getBoundingClientRect();
    const distant = bounds.bottom < 0 || bounds.top > window.innerHeight;
    row.scrollIntoView({ block: distant ? 'center' : 'nearest' });
  }, [current, listRef, onMatch]);

  function close() {
    setQuery(null);
    setCursor(0);
    const row = listRef.current?.children[current];
    requestAnimationFrame(() => (row?.querySelector('.sa-grip') || button.current)?.focus());
  }
  function step(delta) {
    if (hits.length) setCursor((position + delta + hits.length) % hits.length);
  }
  function keyDown(event) {
    if (event.nativeEvent.isComposing) return;
    if (event.key === 'Escape') close();
    else if (event.target !== inputRef.current) return;
    else if (event.key === 'Enter') step(event.shiftKey ? -1 : 1);
    else if (event.key === 'ArrowUp') step(-1);
    else if (event.key === 'ArrowDown') step(1);
    else return;
    event.preventDefault();
  }
  if (shown) return (
    <div className="sa-find" onKeyDown={keyDown}>
      <SearchField inputRef={inputRef} label={t('queue.find')} placeholder={t('queue.findHint')}
        value={query} onChange={(value) => { setCursor(0); setQuery(value); }}>
        <span role="status">{query.trim() && (hits.length ? String(position + 1) + ' / ' + hits.length : t('queue.noMatches'))}</span>
      </SearchField>
      <button type="button" className="icon-btn" disabled={hits.length < 2}
        title={t('search.previous')} aria-label={t('search.previous')} onClick={() => step(-1)}><ChevronUp size={17} /></button>
      <button type="button" className="icon-btn" disabled={hits.length < 2}
        title={t('search.next')} aria-label={t('search.next')} onClick={() => step(1)}><ChevronDown size={17} /></button>
      <button type="button" className="icon-btn" onClick={close}
        title={t('app.close')} aria-label={t('app.close')}><X size={17} /></button>
    </div>
  );
  return (
    <div className="sa-columns">
      <span aria-hidden="true">{t('queue.columnNumber')}</span>
      <span className="sa-column-name">
        {t('queue.subagents')}
        {enabled && <span>{t('queue.enabledOf', {
          enabled: cards.filter((card) => card.executor.off !== true).length, total: cards.length,
        })}</span>}
      </span>
      <span className="sa-column-quota">{t('queue.columnLimit')} <span>{t('queue.columnReset')}</span></span>
      <span className="sa-column-status">{t('queue.columnStatus')}</span>
      <button type="button" className="icon-btn sa-find-button" ref={button} onClick={open}
        title={t('queue.find') + ' (' + findShortcut() + ')'} aria-label={t('queue.find')}>
        <Search size={16} aria-hidden="true" />
      </button>
    </div>
  );
}

// Keep the drag preview local. Only rows with a new position, offset or
// highlight need to render when the pointer crosses a boundary.
function QueueList({ order, cards, catalog, enabled, mode, runningBy, selectedCard, picking, commit, ...actions }) {
  const listRef = useRef(null);
  const [found, setFound] = useState();
  const { preview, grab, move } = useQueueDrag(listRef, order, commit);
  const keyboardMove = useCallback((card, direction) => {
    const next = direction === 'Home' || direction === 'End'
      ? moveCardTo(order, card, direction === 'Home' ? 0 : order.length)
      : stepCard(order, card, direction);
    move(next, card);
    requestAnimationFrame(() => {
      if (document.activeElement === document.body) {
        listRef.current?.children[next.indexOf(card)]?.querySelector('.sa-grip')?.focus();
      }
    });
  }, [order, move]);

  return (
    <div className="sa-list">
      <QueueHeader {...{ cards, catalog, enabled, listRef }} onMatch={setFound} />
      <ol ref={listRef} className={`sa-queue${cards.length > 24 ? ' is-long' : ''}${preview ? ' is-sorting' : ''}`}
        aria-label={t('queue.queueLabel')} data-testid="queue">
        {cards.map((card, index) => (
          <QueueRow
            key={card.key}
            {...{ card, index, catalog, mode }}
            {...preview?.get(card.executor)}
            found={index === found}
            selected={selectedCard === card.executor.id}
            running={runningBy.get(card.executor.id) || 0}
            picking={picking === card.executor.id}
            onStep={keyboardMove}
            onGrab={grab}
            {...actions}
          />
        ))}
      </ol>
    </div>
  );
}

const QueueRow = memo(function QueueRow({
  card, index, catalog, mode, selected, found, shift, dragging, grouped, running, picking, onSelect, onEditTags, onToggle, onStep, onGrab, onPickModel,
}) {
  const { executor, source, quota, role, follower } = card;
  const name = liveModelLabel(executor.model, catalog, card.reading);
  const agent = agentLabel(executor.agent, catalog);
  const account = sourceName(source);
  const via = agent === account ? agent : `${agent} · ${account}`;
  const scope = TASK_SCOPES.find((item) => item.id === executor.tasks && item.id !== 'all');
  const details = [executor.effort && t('queue.reasoning', { effort: effortName(executor.effort) }), scope && lower(scope.label)]
    .filter(Boolean).join(' · ');
  const tags = card.profile?.tags || [];
  const showTags = mode !== 'priority' && (tags.length > 0 || !executor.off);
  const off = executor.off === true;
  const altStep = (event) => {
    if (event.altKey && (event.key === 'ArrowUp' || event.key === 'ArrowDown')) {
      event.preventDefault();
      onStep(executor, event.key === 'ArrowUp' ? -1 : 1);
    }
  };
  return (
    <li
      className={[
        'sa-card', follower && 'is-follower', off && 'is-off', selected && 'is-selected',
        dragging && 'is-dragging', grouped && 'is-moving-group',
      ].filter(Boolean).join(' ')}
      style={shift && !dragging ? { translate: `0 ${shift}px` } : undefined}
      data-found={found || undefined}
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
        aria-label={t('queue.moveCard', { name, account })}
        aria-describedby="sa-keys"
        title={t('queue.moveHint')}
        onPointerDown={onGrab}
        onKeyDown={(event) => {
          if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
            event.preventDefault();
            onStep(executor, event.key === 'ArrowUp' ? -1 : 1);
          } else if (event.key === 'Home' || event.key === 'End') {
            event.preventDefault();
            onStep(executor, event.key);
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
              aria-label={t('queue.modelChange', { model: name })}
              title={t('queue.modelChangeHint', { model: executor.model })}
              onClick={(event) => onPickModel(executor.id, event.currentTarget)}
              onKeyDown={altStep}
            >
              <strong>{name}</strong>
              <ChevronDown size={15} aria-hidden="true" />
            </button>
            {card.fullAccess && (
              <span className="sa-access" title={t('queue.fullAccessHint')}>
                <ShieldAlert size={14} aria-hidden="true" /> {t('queue.fullAccess')}
              </span>
            )}
          </div>
          <span className="sa-via" title={[`${agent} · ${account}`, details].filter(Boolean).join(' · ')}>
            {via}
            {executor.effort && <span className="sa-details"> · {t('queue.effort', { effort: executor.effort })}</span>}
            {scope && <span className="sa-details"> · {lower(scope.label)}</span>}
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
          <span className="sa-running-count" title={t('queue.activeRuns')}>
            {running > 1 ? t('queue.runningTotal', { total: running }) : t('queue.running')}
          </span>
        )}
      </div>
      <button
        type="button"
        role="switch"
        className="switch"
        aria-checked={!off}
        aria-label={t('queue.takesTasks', { name, account })}
        title={off ? t('queue.turnOn') : t('queue.turnOff')}
        onClick={() => onToggle(executor.id, !off)}
      />
      <button
        type="button"
        className="sa-open"
        aria-pressed={selected}
        aria-label={t('queue.settingsFor', { name, agent, account })}
        title={t('queue.settings')}
        onClick={() => onSelect(executor.id)}
        onKeyDown={altStep}
      >
        <ChevronRight size={17} aria-hidden="true" />
      </button>
      {showTags && (
        <button
          type="button"
          className="sa-tags"
          aria-label={t('queue.editTags', { name })}
          title={[tags.join(', '), card.profile?.strong, card.profile?.avoid && t('queue.limitations', { text: card.profile.avoid })].filter(Boolean).join('\n') || t('queue.addTags')}
          onClick={() => onEditTags(executor.id)}
        >
          {tags.length ? <>
            <span className="sa-tag-strip">
              {tags.slice(0, 5).map((tag) => <span className="ap-tag" key={tag}><span>{tag}</span></span>)}
              {tags.length > 5 && <span>+{tags.length - 5}</span>}
            </span>
            <Pencil size={14} aria-hidden="true" />
          </> : <><Tags size={15} aria-hidden="true" /> {t('queue.addTags')}</>}
        </button>
      )}
    </li>
  );
});

// Why the model was chosen: smart mode rests on the reason, the tag mode on its tags.
function choiceBasis({ selection, comparison }) {
  const tags = choiceTags(selection).join(' · ');
  if (comparison && !tags && !selection.reason) {
    return comparison.defaulted ? t('runs.compareDefaultNone') : t('runs.smartMode');
  }
  return selection.mode === 'smart' ? selection.reason || tags : tags || selection.reason;
}

function RecentChoices({ runs, catalog, onOpenRun }) {
  const choices = runs.filter((run) => isAgentChoice(run.selection) && run.status !== 'running' && choiceBasis(run)).slice(0, 3);
  if (!choices.length) return null;
  return (
    <section className="ap-section sa-rail-section" aria-labelledby="sa-choices">
      <h2 id="sa-choices">{t('queue.recentChoices')}</h2>
      <ul className="sa-running sa-choices">
        {choices.map((run) => (
          <li key={run.id}>
            <button type="button" onClick={() => onOpenRun(run.id)} title={run.selection.reason || run.task}>
              <ModelGlyph modelId={run.model} agentId={run.agent} size={24} catalog={catalog} />
              <span>
                <strong>{modelLabel(run.model, catalog)}</strong>
                <small>{run.task}</small>
                <small className="sa-basis">{replacedModel(run) ? t('queue.replaced') : choiceBasis(run)}</small>
              </span>
              <ChevronRight size={15} aria-hidden="true" />
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}

const RUNNING_PREVIEW = 6;

function RunningList({ runs, catalog, nowMs, sources, pending, error, onOpenRun, onOpenSession }) {
  const inputRef = useRef(null);
  const [query, setQuery] = useState('');
  const [expanded, setExpanded] = useState(false);
  const matched = useMemo(() => query.trim() ? runs.filter(runMatcher({
    query,
    sources: Object.fromEntries([...sources].map(([id, source]) => [id, source.name])),
    models: Object.fromEntries(catalog.models.map(model => [model.id, model.label])),
  })) : runs, [query, runs, sources, catalog]);
  const shown = expanded ? matched : matched.slice(0, RUNNING_PREVIEW);
  function keyDown(event) {
    if (event.nativeEvent.isComposing || event.target !== inputRef.current) return;
    if (event.key === 'Enter' && matched.length) onOpenRun(matched[0].id);
    else if (event.key === 'Escape' && query) setQuery('');
    else return;
    event.preventDefault();
  }

  const clock = useElapsedClock(nowMs, shown.length > 0);
  const empty = pending ? t('queue.checkingRunning') : error ? t('queue.runningFailed', { error }) : t('queue.noneRunning');
  return (
    <section className="ap-section sa-rail-section" aria-labelledby="sa-running">
      <h2 id="sa-running">{runs.length ? t('queue.runningTotal', { total: runs.length }) : t('queue.running')}</h2>
      {(runs.length > RUNNING_PREVIEW || query) && (
        <SearchField inputRef={inputRef} label={t('runs.search')} placeholder={t('runs.searchHint')}
          value={query} onChange={(value) => { setExpanded(false); setQuery(value); }} onKeyDown={keyDown} />
      )}
      {matched.length ? (
        <ul className="sa-running sa-live-list" data-testid="running-list">
          {shown.map((run) => {
            const quiet = quietMark(run);
            const session = window.api?.sessions && sessionForRun(run);
            return (
              <li key={run.id}>
                <button type="button" onClick={() => onOpenRun(run.id)}>
                  <ModelGlyph modelId={run.model} agentId={run.agent} size={24} catalog={catalog} />
                  <span>
                    <strong title={run.task}>{run.task || t('queue.untitledTask')}</strong>
                    <small>{[modelLabel(run.model, catalog), sources.get(run.source)?.name || run.account || run.source].filter(Boolean).join(' · ')}</small>
                    {quiet && <small className="sa-quiet" data-tone={quiet.tone}>{quiet.text}</small>}
                  </span>
                  <span className="sa-live-meta">
                    <time dateTime={run.startedAt || undefined}>{formatElapsed(run.startedAt, clock)}</time>
                    <bdi title={run.id}>{run.id}</bdi>
                  </span>
                </button>
                {session && (
                  <button type="button" className="icon-btn sa-watch" title={t('sessions.open')}
                    aria-label={t('sessions.open') + ' · ' + run.id} onClick={() => onOpenSession(session)}>
                    <Radio size={17} />
                  </button>
                )}
              </li>
            );
          })}
        </ul>
      ) : <p role="status" className="sa-empty">{query.trim() ? t('runs.noMatches') : empty}</p>}
      {matched.length > RUNNING_PREVIEW && (
        <button type="button" className="ap-link" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
          {expanded ? t('queue.showLess') : t('queue.showRunning', { count: matched.length })}
          {expanded ? <ChevronUp size={15} /> : <ChevronDown size={15} />}
        </button>
      )}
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
      <h2 id="sa-events">{t('queue.events')}</h2>
      {events.length ? (
        <ul className="sa-events" data-testid="events-list">
          {events.slice(0, 12).map((event) => {
            const Icon = event.type === 'limit' ? AlertTriangle : event.type === 'reset' ? RotateCcw : ArrowRightLeft;
            const subject = event.from && event.to ? moveSubject(event, executors, sources, catalog)
              : event.source ? sources.get(event.source)?.name || event.source : event.executor;
            const title = `${EVENT_LABELS[event.type] || t('queue.eventOther')}${subject ? `: ${subject}` : ''}`;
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
      ) : <p className="sa-empty">{t('queue.noEvents')}</p>}
    </section>
  );
}

export function SubagentsView({
  scheme, catalog, status, statusPending, statusError, statusStale, routePreview, previousPreview, nowMs, runs, events, problems, selected,
  accountsPanel, onSelect, onMutate, onAddCard, onOpenRun, onOpenSession, onOpenAccount, onDuplicateExecutor, onDeleteExecutor, onDeleteSource,
}) {
  const rootRef = useRef(null);
  const [picker, setPicker] = useState(null);
  const [announce, setAnnounce] = useState(null);
  const mode = routeMode(scheme);
  // A switched-off app keeps the queue on screen but names no taker and no next card.
  const appOff = !appEnabled(scheme);
  const enabled = scheme.subagents?.enabled !== false && !appOff;
  const readOnlyAccess = scheme.subagents?.sandbox === 'read-only';
  const sources = useMemo(() => new Map((scheme.sources || []).map((source) => [source.id, source])), [scheme.sources]);
  const order = useMemo(() => queueOrder(scheme), [scheme]);
  const executorsById = useMemo(() => new Map(order.map((executor) => [executor.id, executor])), [order]);
  const profiles = useMemo(() => buildProfiles(scheme), [scheme]);
  const profilesByCard = useMemo(() => new Map(profiles.flatMap(profile =>
    profile.executors.map(card => [card, profile]))), [profiles]);
  const language = locale();
  const runningBy = useMemo(() => {
    const counts = new Map();
    for (const run of status.running) if (run.executor) counts.set(run.executor, (counts.get(run.executor) || 0) + 1);
    return counts;
  }, [status.running]);
  const resetOf = useCallback((value, estimated = false) => (estimated ? checkText : resetText)(value, nowMs), [nowMs]);
  // Rules by model reach the Primary Agent only in «По порядку»; the other modes replace them.
  const ruleCount = (scheme.rules?.models || []).filter((rule) => typeof rule?.model === 'string' && rule.model).length;

  // The picker, inspector and save feedback can change independently of the queue.
  const { cards, roles } = useMemo(() => {
    // A repeated id must not break the list: the core refuses to save it, the row stays visible.
    const seen = new Map();
    const cards = order.map((executor, index) => {
      const source = sources.get(executor.source) || null;
      const state = executorStatus(executor, source, status.sources?.[executor.source], nowMs, {
        subagentsEnabled: enabled,
        autoStartLocal: status.services?.localStart && localStartEnabled(scheme),
        appOff,
        gateway: status.services?.gateway,
        statuses: status.sources,
        catalog,
      });
      const previous = order[index - 1];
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
        profile: profilesByCard.get(executor),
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
          kind: 'candidate', tone: 'muted', label: mode === 'smart' ? t('queue.candidateSmart') : profile.tags.length ? t('queue.modeLead') : t('queue.candidateNotes'),
          title: t('queue.candidateHint'),
        });
      }
      card.role = roles.get(card.executor.id) || null;
    }
    return { cards, roles };
  }, [order, sources, status, nowMs, enabled, scheme, appOff, catalog, statusPending, profilesByCard,
    routePreview, resetOf, readOnlyAccess, mode, language]);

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
    hint += ` ${leftover ? t('queue.rulesLeftover') : t('queue.rulesActive', { total: ruleCount })}`;
  }

  // If the route changed while editing, the queue entry is still a valid focus target.
  const focusLater = useCallback(selector => {
    requestAnimationFrame(() => rootRef.current?.querySelector(selector)?.focus());
  }, []);

  const cardButton = (id) => `[data-card="${CSS.escape(id)}"] .sa-open`;

  const editTags = useCallback(id => {
    onSelect({ type: 'executor', id, tab: 'tags' });
    focusLater('.mn input');
  }, [onSelect, focusLater]);

  const selectCard = useCallback(id => {
    onSelect(current => current?.type === 'executor' && current.id === id ? null : { type: 'executor', id });
  }, [onSelect]);

  const toggleCard = useCallback((id, off) => {
    onMutate(off ? t('queue.subagentOff') : t('queue.subagentOn'), draft => setCardOff(draft, id, off));
  }, [onMutate]);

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
    const name = lower(item.label);
    const message = id !== 'priority' && ruleCount
      ? t('queue.modeChangedRules', { mode: name, total: ruleCount })
      : t('queue.modeChanged', { mode: name });
    onMutate(message, (draft) => setRouteMode(draft, id));
  }

  const openPicker = useCallback((id, anchor) => {
    setPicker((current) => (current?.id === id ? null : { id, anchor, failedModel: '' }));
  }, []);

  function closePicker(restoreFocus) {
    const anchor = picker?.anchor;
    setPicker(null);
    if (restoreFocus) anchor?.focus();
  }

  function pickModel(model) {
    const executor = pickerCard;
    if (!executor) return;
    const result = createRetargetPlanner(scheme, executor.id, catalog)(model);
    if (!result.ok) {
      setPicker({ ...picker, failedModel: model });
      return;
    }
    closePicker(true);
    if (result.model === executor.model && !result.switched) return;
    const label = modelLabel(result.model, catalog);
    const message = result.switched
      ? t('queue.modelSwitched', {
        model: label, agent: agentLabel(result.agent, catalog), account: sourceName(sources.get(result.source)),
      })
      : t('queue.modelSet', { model: label });
    onMutate(message, (draft) => {
      retargetExecutor(draft, executor.id, model, catalog);
    });
  }

  const commit = useCallback((next, card) => {
    const move = {
      name: liveModelLabel(card.model, catalog, status.sources?.[card.source]),
      source: sources.get(card.source), position: next.indexOf(card) + 1,
    };
    const text = moveText(move);
    setAnnounce(move);
    const positions = new Map(order.map((executor, index) => [executor, index]));
    onMutate(text ? t('queue.orderChangedTo', { text }) : t('queue.orderChanged'), (draft) => {
      const current = queueOrder(draft);
      return next.map(executor => current[positions.get(executor)]);
    });
  }, [catalog, status.sources, sources, order, onMutate]);

  return (
    <div className="ap-page subagents-view" data-testid="subagents-view" ref={rootRef}>
      <div className="ap-main sa-main">
        <header className="sa-head">
          <h1 className="sa-sr">{t('queue.subagents')}</h1>
          <div className="sa-leads">
            {leads.length ? leads.map((lead) => (
              <HeaderAgent
                key={lead.id}
                label={t('accounts.primaryAgent')}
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
                label={t('accounts.primaryAgent')}
                model={t('queue.leadOff')}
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
            <button type="button" className="ap-button" data-accounts="" aria-label={t('queue.accounts')}
              aria-expanded={Boolean(accountsPanel)} onClick={() => accountsPanel ? onSelect(null) : onOpenAccount()}>
              <UsersRound size={17} aria-hidden="true" /> {t('queue.accounts')} <span>{scheme.sources.length}</span>
            </button>
            <button type="button" className="ap-button sa-create" disabled={!onAddCard}
              onClick={onAddCard} data-testid="add-card" data-add-card="">
              <Plus size={17} aria-hidden="true" /> {t('queue.addSubagent')}
            </button>
          </div>
        </header>

        <section className="sa-routing" aria-labelledby="sa-modes-label">
          <div className="sa-toolbar">
            <span className="sa-modes-label" id="sa-modes-label">{t('queue.modelSelection')}</span>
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
                    <span>{t('queue.criteria')} <ChevronDown size={14} aria-hidden="true" /></span>
                  </summary>
                  <dl>
                    {SMART_FACTORS.map((factor) => <div key={factor.id}><dt>{factor.name}</dt><dd>{factor.text}</dd></div>)}
                  </dl>
                  <p>{t('queue.smartFallback')}</p>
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
                    const message = use ? t('queue.notesUsed') : t('queue.notesIgnored');
                    onMutate(message, (draft) => {
                      draft.rules.selection.useNotes = use;
                    });
                  }}
                />
                <Check size={13} strokeWidth={3} aria-hidden="true" />
                {t('queue.useNotes')}
              </label>
            )}
          </div>
        </section>

        {cards.length ? (
          <QueueList
            {...{ order, cards, catalog, enabled, mode, runningBy, selectedCard, commit }}
            picking={picker?.id}
            onPickModel={openPicker}
            onEditTags={editTags}
            onSelect={selectCard}
            onToggle={toggleCard}
          />
        ) : (
          <div className="sa-empty-queue">
            <p>{t('queue.emptyQueue')}</p>
          </div>
        )}
        {cards.length > 0 && <p className="sa-keys" id="sa-keys">{t('queue.keysHint')}</p>}
        {cards.some((card) => card.follower) && (
          <p className="sa-foot">{t('queue.followersHint')}</p>
        )}
        <div className="sa-live" aria-live="polite">{moveText(announce)}</div>
        {pickerCard && picker.anchor?.isConnected && (
          <ModelPicker
            anchor={picker.anchor}
            scheme={scheme}
            executor={pickerCard}
            catalog={catalog}
            error={picker.failedModel ? t('queue.pickFailed', { model: picker.failedModel }) : ''}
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
              <React.Suspense fallback={null}>
                <BenchmarkPanel key={executor.model} model={executor.model} />
              </React.Suspense>
              {mode === 'smart' && <ModelStats data={routePreview?.smart?.[executor.id]} />}
            </>
          )}
          executorRole={selectedCard ? roles.get(selectedCard) || null : null}
          executorRunning={selectedCard ? runningBy.get(selectedCard) || 0 : 0}
          nowMs={nowMs}
        />
      ) : (
        <aside className="ap-side sa-rail" aria-label={t('queue.workNow')}>
          <div className="ap-side-body">
            <RunningList
              runs={running}
              catalog={catalog}
              nowMs={nowMs}
              sources={sources}
              pending={statusPending}
              error={statusError}
              onOpenRun={onOpenRun}
              onOpenSession={onOpenSession}
            />
            {(mode === 'lead' || mode === 'smart') && <RecentChoices runs={runs || []} catalog={catalog} onOpenRun={onOpenRun} />}
            <EventList events={events || []} executors={executorsById} sources={sources} catalog={catalog} />
          </div>
        </aside>
      )}
    </div>
  );
}
