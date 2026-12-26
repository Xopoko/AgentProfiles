import React, { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity, ArrowLeft, ArrowRight, ArrowUpRight, Ban, Check, CircleAlert, CircleHelp,
  Copy, Eye, ListOrdered, Pause, PencilLine, ShieldAlert, Unplug, X,
} from 'lucide-react';
import { agentLabel, effortLabel, modelLabel, sameModel } from '../domain/catalog.js';
import { formatClock, formatShortDate, formatShortDateTime, formatTimeHM, shortFolderName } from '../domain/format.js';
import { queueExecutors } from '../domain/queue.js';
import { choiceTags, isAgentChoice, replacedModel } from '../domain/selection.js';
import { EVENT_KINDS, fallbackText, parseFallback, reasonText } from '../domain/reasons.js';
import { normalizePermissions, normalizeUsage } from '../domain/normalize.js';
import { AgentGlyph, ModelGlyph } from './nodes/AgentGlyph.jsx';
import { denialsOf, formatTokens, isUnlinkedTeam, phaseLabel } from './usageText.js';
import { locale, t } from '../i18n/index.js';
import { isIssue } from '../../../launcher/core/run-search.mjs';
import { useElapsedClock } from '../hooks/usePageVisible.js';
import { useRunSearch } from '../hooks/useRunSearch.js';
import { sessionForRun } from '../domain/sessions.js';
import { findShortcut, SearchField } from './SearchField.jsx';
import './RunsView.css';

const EMPTY_RUNS = [];
const PAGE_SIZE = 15;
const QUIET_MS = 3 * 60_000;
const LOST_MS = 30 * 60_000;
const LONG_SUMMARY = 280;
const MAX_TURNS = 6;
const LAST_TURNS = 4;

// One format per language: the window can switch it while it is open.
const timeFormats = new Map();
function timeFormat() {
  const tag = locale();
  if (!timeFormats.has(tag)) {
    timeFormats.set(tag, new Intl.DateTimeFormat(tag, { hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' }));
  }
  return timeFormats.get(tag);
}

const STATUS_LABELS = {
  get running() { return t('runs.running'); },
  get completed() { return t('runs.completed'); },
  get failed() { return t('runs.failed'); },
  get blocked() { return t('runs.blocked'); },
  get cutOff() { return t('runs.cutOff'); },
  get abandoned() { return t('runs.abandoned'); },
  get stale() { return t('runs.stale'); },
  get native() { return t('runs.native'); },
  get other() { return t('runs.statusUnknown'); },
};

const SELECTION_LABELS = {
  get lead() { return t('runs.choseLead'); },
  get smart() { return t('runs.choseSmart'); },
  get local() { return t('runs.choseLocal'); },
  get priority() { return t('runs.chosePriority'); },
  get explicit() { return t('runs.choseExplicit'); },
};

function parseTime(value) {
  return value == null ? NaN : new Date(value).getTime();
}

function timeLabel(value) {
  const timestamp = parseTime(value);
  return Number.isFinite(timestamp) ? timeFormat().format(timestamp) : '—';
}

function elapsedMs(run, nowMs) {
  if (run.status !== 'running' && Number.isFinite(run.durationMs)) return run.durationMs;
  return (run.status === 'running' ? nowMs : parseTime(run.finishedAt)) - parseTime(run.startedAt);
}

const lowerFirst = (text) => (text ? text[0].toLocaleLowerCase(locale()) + text.slice(1) : text);

const upperFirst = (text) => text[0].toLocaleUpperCase(locale()) + text.slice(1);

// A live run whose report has not been rewritten for a while may have died silently.
function quietOf(run) {
  if (run?.status !== 'running' || !Number.isFinite(run.quietMs)) return null;
  if (run.quietMs > LOST_MS) return { tone: 'danger', label: t('runs.lost') };
  if (run.quietMs > QUIET_MS) return { tone: 'warn', label: t('runs.quiet', { minutes: Math.floor(run.quietMs / 60_000) }) };
  return null;
}

function statusTitle(run) {
  const quiet = quietOf(run);
  if (quiet?.tone === 'danger') return quiet.label;
  if (quiet) return `${STATUS_LABELS.running}, ${lowerFirst(quiet.label)}`;
  return STATUS_LABELS[run.status] || STATUS_LABELS.other;
}

function routeNames(scheme) {
  const sources = new Map((scheme?.sources || []).map((source) => [source.id, source.name]));
  const executors = new Map(
    (scheme?.subagents?.levels || []).flatMap((level) =>
      (level.executors || []).map((executor) => [executor.id, executor])
    )
  );
  const local = new Set((scheme?.sources || []).filter((source) => source.kind === 'local').map((source) => source.id));
  return { sources, executors, local };
}

// A live run reports its card but not always the account; the card's account is the one in use now.
function sourceOf(run, names) {
  return run.source || (run.status === 'running' ? names.executors.get(run.executor)?.source : null);
}

function accountOf(run, names) {
  const source = sourceOf(run, names);
  return names.sources.get(source) || run.account || source || null;
}

function routeTitle(item, names, catalog) {
  const agentId = item.agent || names.executors.get(item.executor)?.agent;
  const agent = agentId ? agentLabel(agentId, catalog) : item.executor;
  const source = accountOf(item, names);
  return [agent, source && source.toLocaleLowerCase() !== agent?.toLocaleLowerCase() ? source : null]
    .filter(Boolean)
    .join(' · ');
}

// Where the task was before it moved: the account it left or, on the same account, the model.
function movedFrom(run, names, catalog) {
  const left = (run.events || []).find((event) => event.kind === 'fallback' && (event.source || event.executor));
  const move = left ? null : parseFallback(run.fallback);
  const card = left || (move && !move.model ? names.executors.get(move.executor) : null);
  if (!card) return null;
  const source = card.source || names.executors.get(card.executor)?.source;
  const account = names.sources.get(source) || source;
  if (account && account !== accountOf(run, names)) return account;
  return card.model && card.model !== run.model ? modelLabel(card.model, catalog) : null;
}

// What the Primary Agent based its choice on. The tags and the reason describe the model it
// proposed, so a run that went to another model also says which one was replaced and why.
function leadChoice(run, catalog) {
  const { selection } = run;
  if (!isAgentChoice(selection)) return null;
  const smart = selection.mode === 'smart';
  const tags = choiceTags(selection);
  const reason = reasonText(selection.reason);
  const proposed = replacedModel(run);
  const replaced = proposed && modelLabel(proposed, catalog);
  const left = replaced && (run.events || []).find((event) =>
    (event.kind === 'skipped' || event.kind === 'fallback') && event.reason && sameModel(event.model, proposed));
  return {
    smart,
    basis: smart ? [t('runs.smartMode'), reason, tags.join(', '), ...comparisonLines(run, catalog)].filter(Boolean).join(' · ')
      : tags.length ? t('runs.byTags', { tags: tags.join(', ') }) : reason && t('runs.leadReason', { reason }),
    title: [tags.join(', '), reason].filter(Boolean).join('\n'),
    replaced,
    cause: left ? reasonText(left.reason) : replaced ? fallbackText(run.fallback) : '',
  };
}

const isDefaultEffort = (effort) => effort == null || effort === 'default';
const effortText = (effort) => (isDefaultEffort(effort) ? t('runs.effortDefault') : effortLabel(effort));
const turnsOf = (run) => (Array.isArray(run.effortTurns) ? run.effortTurns.filter(Boolean) : []);

// The effort chosen last, or null when the report says nothing about it.
function chosenEffort(run) {
  const last = turnsOf(run).at(-1);
  if (last) return last.requested ?? 'default';
  return run.effort || null;
}

// How often the session was used and which phases it went through, in order.
function sessionFacts(run) {
  const turns = turnsOf(run);
  const phases = turns.map((turn) => phaseLabel(turn.phase)).filter(Boolean)
    .filter((phase, i, list) => phase !== list[i - 1]);
  return [
    turns.length > 1 && t('runs.turns', { count: turns.length }),
    phases.join(' → '),
  ].filter(Boolean).join(' · ');
}

// Reports written before metrics existed have none of these fields, not even empty ones.
const hasMetrics = (run) => [run.usage, run.permissions, run.parentThreadId].some((value) => value !== undefined)
  || turnsOf(run).some((turn) => turn.phase !== undefined);

function RunUsage({ run, teams, names, catalog }) {
  const recorded = hasMetrics(run);
  const active = run.status === 'running';
  if (active && !recorded) return null;
  const usage = normalizeUsage(run.usage);
  const denials = denialsOf(normalizePermissions(run.permissions));
  const team = run.parentThreadId ? teams.find((item) => item.id === run.parentThreadId && !isUnlinkedTeam(item)) : null;
  const worker = routeTitle(run, names, catalog);
  return (
    <section className="ap-section ap-run-usage" data-testid="run-usage">
      <h3>{t('runs.usageTitle')}</h3>
      {worker && <p className="ap-run-note">{t('runs.worker', { worker })}</p>}
      {team && <p className="ap-run-note">{t('runs.chat', { chat: [team.project, formatShortDateTime(team.startedAt)].filter(Boolean).join(', ') })}</p>}
      {!recorded ? <p className="ap-run-note">{t('runs.noMetrics')}</p> : (
        <>
          {usage ? (
            <dl>
              {[['fresh', t('runs.freshInput')], ['cached', t('runs.cachedInput')], ['output', t('runs.output')]].map(([key, label]) => (
                <div key={key}><dt>{label}</dt><dd>{usage[key] === null ? t('runs.noData') : formatTokens(usage[key])}</dd></div>
              ))}
            </dl>
          ) : <p className="ap-run-note">{active ? t('runs.usagePending') : t('runs.usageMissing')}</p>}
          {usage && run.usageEstimated && <p className="ap-run-note">{t('runs.usageEstimated')}</p>}
          {usage && run.incompleteUsage && <p className="ap-run-note">{t('runs.usagePartial')}</p>}
          <p className="ap-run-note" data-tone={denials?.tone}>{upperFirst(denials?.text || t('runs.noDenialData'))}</p>
        </>
      )}
    </section>
  );
}

function StatusMark({ run }) {
  const { status } = run;
  const title = statusTitle(run);
  const Icon = status === 'completed' ? Check : status === 'failed' ? CircleAlert : status === 'blocked' ? Ban
    : status === 'cutOff' ? Pause : status === 'abandoned' ? Unplug : status === 'native' ? ArrowUpRight : CircleHelp;
  return (
    <span className={`ap-run-status is-${status}`} data-tone={quietOf(run)?.tone} role="img" aria-label={title} title={title}>
      {status === 'running' ? <span className="ap-dot" /> : <Icon size={15} />}
    </span>
  );
}

// Each card that held the task is one step with the time it worked there. A step that ends
// with a move says why; cards passed over on the way are marked as skipped.
function resetDetail({ resetsAt, estimated }, nowMs) {
  const reset = formatShortDateTime(resetsAt);
  if (!reset) return '';
  if (estimated !== true) return t('runs.resets', { reset });
  const today = new Date(resetsAt).toDateString() === new Date(nowMs).toDateString();
  const time = formatTimeHM(resetsAt);
  return today ? t('runs.checkAtTime', { time }) : t('runs.checkAtDate', { time, date: formatShortDate(resetsAt) });
}

const movedText = (why) => (why ? t('runs.moved', { reason: lowerFirst(why) }) : t('runs.movedNext'));

function timelineSteps(run, names, catalog, nowMs) {
  const steps = [];
  const quiet = quietOf(run);
  const ended = Boolean(run.finishedAt);
  const holdingDetail = () => (run.status === 'running' ? quiet?.label || t('runs.working')
    : ended ? t('runs.tookTask') : STATUS_LABELS[run.status] || STATUS_LABELS.other);
  if (run.startedAt && run.orchestrator) {
    steps.push({ at: run.startedAt, title: agentLabel(run.orchestrator, catalog), detail: t('runs.runStart') });
  }

  let holder = null;
  const took = (from, to) => {
    const ms = parseTime(to) - parseTime(from);
    return Number.isFinite(ms) && ms >= 0 ? formatClock(ms) : null;
  };
  for (const event of run.events || []) {
    const title = routeTitle(event, names, catalog);
    const why = [event.reason && reasonText(event.reason), resetDetail(event, nowMs)].filter(Boolean).join(' · ');
    if (event.kind === 'assigned') {
      holder = { at: event.at, title: title || EVENT_KINDS.assigned, executor: event.executor, model: event.model, kind: 'assigned' };
      steps.push(holder);
      continue;
    }
    if (holder && event.executor && event.executor === holder.executor) {
      // The card that held the task gave it up: a move says so, a limit or an error says why.
      holder.detail = event.kind === 'fallback' ? movedText(why)
        : why || EVENT_KINDS[event.kind];
      holder.tone = event.kind === 'failed' ? 'danger' : undefined;
      holder.took = took(holder.at, event.at);
      holder = null;
    } else if (event.kind === 'skipped') {
      steps.push({ at: event.at, title: title || EVENT_KINDS.skipped, model: event.model, kind: 'skipped',
        detail: why ? t('runs.skipped', { reason: lowerFirst(why) }) : EVENT_KINDS.skipped });
    } else if (event.kind === 'failed') {
      steps.push({ at: event.at, title: title || EVENT_KINDS.failed, detail: why || EVENT_KINDS.failed, tone: 'danger' });
    } else if (title) {
      steps.push({ at: event.at, title, model: event.model, detail: movedText(why) });
    } else {
      steps.push({ at: event.at, title: event.model ? modelLabel(event.model, catalog) : EVENT_KINDS.fallback, detail: why || EVENT_KINDS.fallback });
    }
  }
  if (holder) {
    holder.detail = holdingDetail();
    holder.took = took(holder.at, run.status === 'running' ? nowMs : run.finishedAt);
    holder.live = run.status === 'running';
    holder.tone = holder.live ? quiet?.tone : undefined;
  }

  if (!run.events?.length) {
    const move = parseFallback(run.fallback);
    if (move) {
      const card = names.executors.get(move.executor);
      steps.push(move.model
        ? { title: modelLabel(move.model, catalog), detail: fallbackText(run.fallback) }
        : { title: card ? routeTitle(card, names, catalog) : EVENT_KINDS.fallback,
          detail: card ? movedText(fallbackText(run.fallback)) : fallbackText(run.fallback) });
    }
    const title = routeTitle(run, names, catalog);
    if (title) {
      const ms = run.status === 'running' ? nowMs - parseTime(run.startedAt) : run.durationMs;
      steps.push({
        title,
        detail: holdingDetail(),
        took: Number.isFinite(ms) && ms >= 0 ? formatClock(ms) : null,
        live: run.status === 'running',
        tone: run.status === 'running' ? quiet?.tone : undefined,
      });
    }
  }
  if (ended) {
    steps.push({
      at: run.finishedAt,
      title: STATUS_LABELS[run.status] || STATUS_LABELS.other,
      tone: run.status === 'failed' ? 'danger' : isIssue(run) ? 'warn' : undefined,
    });
  }
  return steps;
}

function RunTimeline({ run, names, catalog, nowMs }) {
  const steps = timelineSteps(run, names, catalog, nowMs);
  if (!steps.length) return null;

  return (
    <section className="ap-section">
      <h3>{t('runs.route')}</h3>
      <ol className="ap-run-timeline" data-testid="run-timeline">
        {steps.map((step, index) => (
          <li
            key={`${step.at || ''}-${index}`}
            className={[step.live && 'is-live', step.kind === 'skipped' && 'is-skipped'].filter(Boolean).join(' ')}
            data-tone={step.tone}
          >
            <time dateTime={step.at || undefined} title={formatShortDateTime(step.at) || undefined}>
              {step.at ? timeLabel(step.at) : ''}
            </time>
            <span className="ap-run-track" aria-hidden="true" />
            <div>
              <div className="ap-run-step-head">
                <strong>{step.title}</strong>
                {step.took && <span className="ap-run-took" title={t('runs.heldFor')}>{step.took}</span>}
              </div>
              {step.model && step.model !== run.model && <small>{modelLabel(step.model, catalog)}</small>}
              {step.detail && <p>{step.detail}</p>}
            </div>
          </li>
        ))}
      </ol>
    </section>
  );
}

// The answer is the first thing people look for; a long one starts folded.
function RunSummary({ text, title = t('runs.result') }) {
  const [open, setOpen] = useState(false);
  const long = text.length > LONG_SUMMARY;
  return (
    <section className="ap-section ap-run-result">
      <h3>{title}</h3>
      <p className={long && !open ? 'is-folded' : undefined}>{text}</p>
      {long && (
        <button type="button" className="ap-link ap-run-unfold" aria-expanded={open} onClick={() => setOpen(!open)}>
          {open ? t('runs.collapse') : t('runs.showFull')}
        </button>
      )}
    </section>
  );
}

function EffortTurn({ turn, index, showModel, catalog }) {
  const chosen = !isDefaultEffort(turn.requested);
  const differs = !isDefaultEffort(turn.applied) && turn.applied !== turn.requested;
  return (
    <>
      <div className="ap-run-step-head">
        <strong>{index ? t('runs.followUp', { index }) : t('runs.firstTurn')}</strong>
        <time dateTime={turn.at || undefined}>{formatShortDate(turn.at)}, {timeLabel(turn.at)}</time>
      </div>
      {turn.status && <p>{[turn.reused && t('runs.sessionContinued'),
        turn.status === 'unavailable' ? t('runs.workerUnavailable') : STATUS_LABELS[turn.status],
        Number.isFinite(turn.ms) && t('runs.seconds', { seconds: (turn.ms / 1000).toFixed(1) }),
      ].filter(Boolean).join(' · ')}</p>}
      {turn.phase && <p>{t('runs.phase', { phase: phaseLabel(turn.phase) })}</p>}
      <p>{t('runs.effortChosen', { effort: effortText(turn.requested) })}</p>
      {chosen && turn.applied === null && <p data-tone="warn">{t('runs.unsupported')}</p>}
      {differs && <p data-tone={chosen ? 'warn' : undefined}>{t('runs.effortApplied', { effort: effortText(turn.applied) })}</p>}
      {showModel && turn.model && <small>{modelLabel(turn.model, catalog)}</small>}
    </>
  );
}

// A long conversation keeps its first and latest turns in sight; the rest unfolds.
function RunEffort({ run, catalog }) {
  const [open, setOpen] = useState(false);
  const turns = turnsOf(run);
  if (!turns.length && !run.effort) return null;
  const long = turns.length > MAX_TURNS;
  const lastFrom = turns.length - LAST_TURNS;
  const showModel = turns.some((turn) => turn.model && !sameModel(turn.model, run.model));
  return (
    <section className="ap-section ap-run-effort">
      <h3>{t('runs.effortTitle')}</h3>
      {turns.length ? (
        <ol data-testid="run-effort-turns">
          {turns.map((turn, index) => (!long || open || index === 0 || index >= lastFrom) && (
            <li key={index} className={long && !open && index === lastFrom ? 'is-after-gap' : undefined}>
              <EffortTurn {...{ turn, index, showModel, catalog }} />
            </li>
          ))}
        </ol>
      ) : <p className="ap-run-note">{t('runs.effortReported', { effort: effortText(run.effort) })}</p>}
      {long && (
        <button type="button" className="ap-link ap-run-unfold" aria-expanded={open} onClick={() => setOpen(!open)}>
          {open ? t('runs.collapse') : t('runs.showAllTurns', { total: turns.length })}
        </button>
      )}
    </section>
  );
}

const COMPARE_OUTCOMES = {
  match: 'runs.compareAgreed', different: 'runs.compareSuggested', abstain: 'runs.compareAbstained', error: 'runs.compareError',
};
const ABSTENTIONS = {
  unknown: 'runs.compareUnknown', unsupported: 'runs.compareUnsupported',
  unavailable: 'runs.compareUnavailable', tie: 'runs.compareTie',
};

function comparisonLines(run, catalog, details = false) {
  return [run.comparison, run.comparisonV2].flatMap((check, i) => {
    const key = COMPARE_OUTCOMES[check?.outcome];
    if (!key) return [];
    const label = t(key, { model: modelLabel(check.model, catalog) });
    const prefix = run.comparisonV2 || check.reason ? `v${i + 1} · ` : '';
    const parts = [prefix + label];
    if (details) {
      if (ABSTENTIONS[check.reason]) parts.push(t(ABSTENTIONS[check.reason]));
      for (const skill of check.signals ?? []) {
        const tag = 'catalog.tag.' + skill;
        if (t(tag) !== tag) parts.push(t(tag));
      }
      if (check.reason === 'tie') parts.push(...(check.leaders ?? []).map(model => modelLabel(model, catalog)));
    }
    return [parts.join(' · ')];
  });
}

// The primary choice stays separate from a replacement made during execution.
function RunComparison({ run, catalog }) {
  const comparison = run.comparison ?? run.comparisonV2;
  const lines = comparisonLines(run, catalog, true);
  if (!lines.length || !comparison?.primary) return null;
  return (
    <section className="ap-section ap-run-comparison" data-testid="run-comparison">
      <h3>{t('runs.compareTitle')}</h3>
      <p className="ap-run-note">
        {t(comparison.defaulted ? 'runs.compareDefault' : 'runs.compareLead', { model: modelLabel(comparison.primary, catalog) })}
      </p>
      {lines.map(line => <p key={line} className="ap-run-note">{line}</p>)}
      {replacedModel(run) && <p className="ap-run-note">{t('runs.compareRan', { model: modelLabel(run.model, catalog) })}</p>}
    </section>
  );
}

function RunId({ id }) {
  const [feedback, setFeedback] = useState('');
  useEffect(() => {
    if (!feedback) return;
    const timer = setTimeout(() => setFeedback(''), 1800);
    return () => clearTimeout(timer);
  }, [feedback]);

  async function copy() {
    try {
      await navigator.clipboard.writeText(id);
      setFeedback('runs.idCopied');
    } catch {
      setFeedback('runs.copyFailed');
    }
  }

  return (
    <button type="button" className="ap-run-id" onClick={copy} title={t('runs.copyId')}
      aria-label={t('runs.copyId') + ' ' + id}>
      <bdi>{id}</bdi>
      {feedback === 'runs.idCopied' ? <Check size={14} /> : <Copy size={13} />}
      <span role="status">{feedback && t(feedback)}</span>
    </button>
  );
}

function RunDetails({ runs, run, teams, onPick, onNavigate, onClose, names, catalog, nowMs, cardIds }) {
  const active = run.status === 'running';
  const blocked = run.status === 'blocked';
  const quiet = quietOf(run);
  const index = runs.indexOf(run);
  const title = active && !run.agent ? t('runs.picking') : STATUS_LABELS[run.status] || STATUS_LABELS.other;
  const selection = run.selection;
  const lead = leadChoice(run, catalog);
  const requested = selection?.requestedModel && selection.requestedModel !== run.model
    && (!lead || !run.model || lead.replaced) ? selection.requestedModel : null;
  const mode = SELECTION_LABELS[selection?.mode];
  const tags = choiceTags(selection);
  const hasSelection = mode || selection?.reason || tags.length > 0;
  const ScopeIcon = run.readOnly ? Eye : run.fullAccess ? ShieldAlert : PencilLine;
  const session = sessionForRun(run);
  const parent = sessionForRun(run, true);
  const summary = typeof run.summary === 'string' ? run.summary.trim() : '';
  const error = typeof run.error === 'string' ? run.error.trim() : '';

  return (
    <aside className="ap-side ap-run-inspector" aria-label={t('runs.details')} data-testid="run-inspector">
      <header className="ap-side-title">
        <Activity size={21} />
        <h2>{title}</h2>
        <span className="ap-grow" />
        {runs.length > 1 && (
          <div className="ap-run-pager" aria-label={t('runs.pager')}>
            <button type="button" className="icon-btn" aria-label={t('runs.previous')}
              disabled={index <= 0} onClick={() => onPick(runs[index - 1].id)}>
              <ArrowLeft size={16} />
            </button>
            <span>{index + 1} / {runs.length}</span>
            <button type="button" className="icon-btn" aria-label={t('runs.nextRun')}
              disabled={index >= runs.length - 1} onClick={() => onPick(runs[index + 1].id)}>
              <ArrowRight size={16} />
            </button>
          </div>
        )}
        {onClose && (
          <button type="button" className="icon-btn" aria-label={t('runs.closeDetails')} onClick={onClose}>
            <X size={20} />
          </button>
        )}
      </header>
      <div className="ap-side-body">
        <section className="ap-section ap-run-intro">
          <div className="ap-row ap-run-meta">
            <StatusMark run={run} />
            <span title={run.cwd || undefined}>{run.cwd ? shortFolderName(run.cwd) : t('runs.task')}</span>
            <span className="ap-grow" />
            <span className="ap-run-elapsed">{formatClock(elapsedMs(run, nowMs))}</span>
          </div>
          <h3>{run.task || t('runs.untitled')}</h3>
          <RunId key={run.id} id={run.id} />
          {window.api?.sessions && (session || parent) && (
            <div className="ap-run-sessions">
              {session && <button className="ap-link" onClick={() => onNavigate('sessions', session)}>
                <Activity size={15} />{t('sessions.open')}
              </button>}
              {parent && <button className="ap-link" onClick={() => onNavigate('sessions', parent)}>
                <ArrowUpRight size={15} />{t('sessions.parent')}
              </button>}
            </div>
          )}
          {typeof run.readOnly === 'boolean' && (
            <div className="ap-row ap-run-access">
              <ScopeIcon size={16} />
              {run.readOnly ? t('runs.readOnly') : run.fullAccess ? t('runs.fullAccess') : t('runs.editsAllowed')}
            </div>
          )}
          {quiet && <p className="ap-run-note" data-tone={quiet.tone}>{quiet.label}</p>}
          {(run.status === 'stale' || run.status === 'abandoned') && run.updatedAt && (
            <p className="ap-run-note">{t('runs.lastEntry', { time: formatShortDateTime(run.updatedAt) })}</p>
          )}
        </section>
        {error && (
          <section className="ap-section ap-run-result">
            <h3>{blocked ? t('runs.whyBlocked') : isIssue(run) ? t('runs.whyFailed') : t('runs.error')}</h3>
            <p className={blocked ? undefined : 'ap-run-error'}>{error}</p>
          </section>
        )}
        {summary && <RunSummary key={run.id} text={summary} title={blocked ? t('runs.partial') : undefined} />}
        {(run.model || hasSelection) && (
          <section className="ap-section ap-run-model">
            <h3>{selection?.reason && !requested ? t('runs.whyModel') : hasSelection ? t('runs.modelChoice') : t('runs.model')}</h3>
            {run.model && (
              <button type="button" className="ap-link ap-run-model-link" onClick={() => onNavigate('models', run.model)}>
                <ModelGlyph modelId={run.model} agentId={run.agent} size={27} catalog={catalog} />
                <strong>{modelLabel(run.model, catalog)}</strong>
                <ArrowUpRight size={16} />
              </button>
            )}
            {requested && !run.comparison && !run.comparisonV2 && (
              <p className="ap-run-note">
                {t(lead?.smart ? 'runs.leadChose' : selection.mode === 'explicit' ? 'runs.requested' : 'runs.proposed', { model: modelLabel(requested, catalog) })}
              </p>
            )}
            {lead?.smart && !requested && !run.comparison && !run.comparisonV2 && <p className="ap-run-note">{mode}</p>}
            {lead?.replaced && (
              <p className="ap-run-note" data-tone="warn">{lead.cause ? t('runs.replacedWhy', { reason: lowerFirst(lead.cause) }) : t('runs.replaced')}</p>
            )}
            {lead && tags.length > 0 && (
              <p className="ap-run-note">
                {lead.replaced ? t('runs.proposedTags') : lead.smart ? t('runs.matchedTags') : t('runs.leadByTags')}
              </p>
            )}
            {tags.length > 0 && (
              <ul className="ap-run-tags" aria-label={t('runs.usedTags')}>
                {tags.map((tag) => <li className="ap-tag match" key={tag}>{tag}</li>)}
              </ul>
            )}
            {selection?.reason ? <p className="ap-run-note">{reasonText(selection.reason)}</p>
              : mode && !lead?.smart && !(lead && tags.length) &&<p className="ap-run-note">{mode}</p>}
          </section>
        )}
        <RunComparison run={run} catalog={catalog} />
        <RunUsage {...{ run, teams, names, catalog }} />
        <RunEffort key={`effort-${run.id}`} run={run} catalog={catalog} />
        <RunTimeline run={run} names={names} catalog={catalog} nowMs={nowMs} />
      </div>
      {run.executor && cardIds.has(run.executor) && (
        <footer className="ap-run-footer">
          <button type="button" className="ap-button" onClick={() => onNavigate('executor', run.executor)}>
            <ListOrdered size={17} aria-hidden="true" /> {t('runs.openSubagent')}
          </button>
        </footer>
      )}
    </aside>
  );
}

// `total` counts every run of the period, loaded or not; `onLoadMore` brings the next page.
// `placeholder` replaces the list and the details when there is nothing to show.
// A clock tick changes elapsed time only for live rows. Language is an
// explicit prop so a locale change also refreshes otherwise unchanged rows.
const RunRow = memo(function RunRow({ run, names, catalog, pick, selected, nowMs, today }) {
  const task = run.task || t('runs.untitled');
  const subtitle = [run.orchestrator && agentLabel(run.orchestrator, catalog),
    run.cwd && shortFolderName(run.cwd)].filter(Boolean).join(' · ');
  const name = modelLabel(run.model, catalog);
  const effort = chosenEffort(run);
  const account = accountOf(run, names) || '—';
  const lead = leadChoice(run, catalog);
  const left = movedFrom(run, names, catalog);
  // The model cell already names the replaced model.
  const from = lead?.replaced && left === lead.replaced ? null : left;
  const quiet = quietOf(run);
  const facts = sessionFacts(run);
  const denials = denialsOf(normalizePermissions(run.permissions));
  const started = parseTime(run.startedAt);
  const earlier = Number.isFinite(started)
    && new Date(started).toDateString() !== today;
  return (
    <tr className={selected ? 'is-selected' : ''} data-testid={`run-row-${run.id}`}
      data-run-id={run.id} onClick={() => pick(run.id)}>
      <td>
        <button type="button" className="ap-run-pick" aria-current={selected ? 'true' : undefined}
          onClick={(event) => { event.stopPropagation(); pick(run.id); }}>
          <StatusMark run={run} />
          <span className="ap-run-summary">
            <strong title={task}>{task}</strong>
            {subtitle && <small title={subtitle}>{subtitle}</small>}
            {lead?.basis && <small className="ap-run-basis" title={lead.title}>{lead.basis}</small>}
            {facts && <small className="ap-run-facts" title={facts}>{facts}</small>}
            {denials && !denials.none && (
              <small className="ap-run-denials" data-tone={denials.tone} title={denials.text}>{upperFirst(denials.text)}</small>
            )}
          </span>
        </button>
      </td>
      <td><span className="ap-row ap-run-model-cell" title={name}>
        {run.model && <ModelGlyph modelId={run.model} agentId={run.agent} size={21} catalog={catalog} />}
        <span>{name}</span>
      </span>
        {lead?.replaced && (
          <small className="ap-run-replaced" data-tone="warn" title={lead.cause || undefined}>
            {t('runs.insteadOf', { model: lead.replaced })}
          </small>
        )}
        {effort && (
          <small className="ap-run-effort-cell" title={run.effortTurns?.length
            ? t('runs.effortHistory', { total: run.effortTurns.length, effort: effortText(effort) })
            : t('runs.effortReported', { effort: effortText(effort) })}>
            {t('runs.effortCell', { effort: isDefaultEffort(effort) ? effortText(effort) : effort })}
          </small>
        )}
      </td>
      <td className="ap-run-source" title={from ? t('runs.accountMoved', { account, from }) : account}>
        {account}
        {/* Several agents share one local server, so the row names the one that ran. */}
        {run.agent && names.local.has(sourceOf(run, names)) && (
          <small className="ap-run-agent"><AgentGlyph agentId={run.agent} size={12} /> {agentLabel(run.agent, catalog)}</small>
        )}
        {from && <small>{t('runs.movedFrom', { from })}</small>}
      </td>
      <td>
        <time dateTime={run.startedAt || undefined} title={formatShortDateTime(run.startedAt) || undefined}>
          {timeLabel(run.startedAt)}
        </time>
        {earlier && <small>{formatShortDate(started)}</small>}
      </td>
      <td title={quiet?.label}>
        {formatClock(elapsedMs(run, nowMs))}
        {quiet && <small data-tone={quiet.tone}>{quiet.label}</small>}
      </td>
    </tr>
  );
});

export function RunsView({
  runs = EMPTY_RUNS, total, history, period, pagingDisabled = false, onLoadMore, onRefresh, runId, findRuns, onPick, onNavigate, onClose, scheme, catalog, nowMs = Date.now(),
  teams = EMPTY_RUNS, title = t('runs.title'), actions, before, after, placeholder,
}) {
  const [scope, setScope] = useState('all');
  const [query, setQuery] = useState('');
  const inputRef = useRef(null);
  const [inspectorOpen, setInspectorOpen] = useState(true);
  const [selection, setSelection] = useState({ period, reveal: true });
  const [limit, setLimit] = useState(PAGE_SIZE);
  const [loadingMore, setLoadingMore] = useState(false);
  const [moreError, setMoreError] = useState(null);
  const pageRequest = useRef(null);
  const listRef = useRef(null);
  const mounted = useRef(false);
  const names = useMemo(() => routeNames(scheme), [scheme]);
  const cardIds = useMemo(() => new Set(queueExecutors(scheme).map((executor) => executor.id)), [scheme]);
  const { visible, count: visibleCount, counts, pending, error, retry, remoteMore, loadMore } = useRunSearch({
    query, scope, limit, runs, history, scheme, catalog, total, onLoadMore, onRefresh,
  });
  const activeOnly = scope === 'running';
  const today = new Date(nowMs).toDateString();
  const picked = visible.find((run) => run.id === runId) || visible[0];
  if (selection.period !== period) setSelection({ period, reveal: false });
  const pickedEnd = selection.reveal ? visible.indexOf(picked) + 1 : 0;
  const shown = visible.slice(0, Math.max(limit, pickedEnd));
  const clock = useElapsedClock(nowMs, shown.some(run => run.status === 'running'));
  const moreDisabled = pending || loadingMore || pagingDisabled;
  const hidden = visible.length - shown.length;
  const unloaded = visibleCount - visible.length;
  const canLoad = Boolean(loadMore || remoteMore) && unloaded > 0;
  const next = Math.min(PAGE_SIZE, hidden + (canLoad ? unloaded : 0));
  const withDetails = inspectorOpen && Boolean(picked) && !placeholder;

  useEffect(() => {
    setLimit(PAGE_SIZE);
    setLoadingMore(false);
    setMoreError(null);
    return () => pageRequest.current?.abort();
  }, [period, query, scope]);

  // A run picked from the details pager or opened from another section may sit
  // below the fold; the first default pick must not scroll the overview away.
  useEffect(() => {
    const first = !mounted.current;
    mounted.current = true;
    if (!picked || (first && !runId) || document.activeElement === inputRef.current) return;
    listRef.current?.querySelector(`[data-run-id="${CSS.escape(picked.id)}"]`)
      ?.scrollIntoView({ block: 'nearest' });
  }, [picked?.id]); // eslint-disable-line react-hooks/exhaustive-deps

  const pick = useCallback((id) => {
    setSelection({ period, reveal: true });
    setInspectorOpen(true);
    onPick(id);
  }, [onPick, period]);

  const find = useCallback(() => {
    const field = inputRef.current;
    field?.focus({ preventScroll: true });
    field?.select();
    field?.scrollIntoView({ block: 'center' });
  }, []);
  // A later poll filling an empty period must not replay a past shortcut.
  useEffect(() => {
    if (history?.loaded && findRuns) find();
  }, [findRuns, history?.loaded, find]);

  function focusRow(id) {
    listRef.current?.querySelector(`[data-run-id="${CSS.escape(id)}"] .ap-run-pick`)?.focus();
  }

  function closeDetails() {
    setInspectorOpen(false);
    onClose?.();
    if (picked) focusRow(picked.id);
  }

  function keyDown(event) {
    if (event.defaultPrevented || event.nativeEvent.isComposing) return;
    const inSearch = event.target === inputRef.current;
    if (event.key === 'Escape') {
      event.preventDefault();
      if (inSearch && query) setQuery('');
      else if (withDetails) closeDetails();
      else if (inSearch) inputRef.current.blur();
    } else if (inSearch && (event.key === 'Enter' || event.key === 'ArrowDown')) {
      event.preventDefault();
      if (shown[0]) { pick(shown[0].id); focusRow(shown[0].id); }
    } else if (event.target.closest('.ap-run-pick') && ['ArrowDown', 'ArrowUp'].includes(event.key)) {
      event.preventDefault();
      const id = event.target.closest('tr').dataset.runId;
      const index = shown.findIndex(run => run.id === id);
      const next = shown[index + (event.key === 'ArrowDown' ? 1 : -1)];
      if (next) { pick(next.id); focusRow(next.id); }
      else if (index === 0 && event.key === 'ArrowUp') find();
    }
  }

  // The button stays focusable while the next page loads, so the keyboard keeps its place.
  async function showMore() {
    if (moreDisabled) return;
    if (error && remoteMore) { retry(); return; }
    const target = shown.length + PAGE_SIZE;
    setLimit(target);
    setMoreError(null);
    if (!loadMore || !canLoad || target <= visible.length) return;
    const request = new AbortController();
    pageRequest.current = request;
    setLoadingMore(true);
    try {
      await loadMore(request.signal);
    } catch (err) {
      if (!request.signal.aborted) setMoreError({ message: err?.message });
    } finally {
      if (!request.signal.aborted) setLoadingMore(false);
    }
  }

  return (
    <div className={`ap-page ap-runs ${withDetails ? '' : 'is-wide'}`} data-testid="runs-view" onKeyDown={keyDown}>
      <div className="ap-main ap-run-list">
        <header className="ap-run-page-head">
          <h1>{title}</h1>
          {actions && <div className="ap-run-actions">{actions}</div>}
        </header>
        {before}
        {placeholder || (
          <section className="ap-run-section" aria-label={t('runs.listLabel')} aria-busy={pending} ref={listRef}>
            <header className="ap-run-list-head">
              <h2>{t('runs.title')}</h2>
              <SearchField inputRef={inputRef} label={t('runs.search')} placeholder={t('runs.searchHint')}
                value={query} onChange={setQuery} hint={findShortcut()} />
              <div className="ap-run-filters" role="group" aria-label={t('runs.filterLabel')}>
                {['all', 'running', 'issues'].map(key => (
                  <button type="button" key={key} aria-pressed={scope === key} onClick={() => setScope(key)}
                    title={key === 'issues' ? t('runs.issuesHint') : undefined}>
                    {t('runs.' + key)} <span>· {counts[key]}</span>
                  </button>
                ))}
              </div>
            </header>
            {error && (
              <p className="ap-run-more-error" role="alert">
                {t('runs.loadFailed', { error: error.message || t('runs.readError') })}
                <button type="button" className="ap-link" onClick={retry}>{t('app.retry')}</button>
              </p>
            )}
            {!visible.length ? !error && (
              <div className="ap-run-list-empty">
                <Activity size={23} />
                <p role="status">{pending ? t('runs.loading') : query.trim() ? t('runs.noMatches')
                  : activeOnly ? t('runs.noneActive') : scope === 'issues' ? t('runs.noIssues') : t('runs.empty')}</p>
              </div>
            ) : (
              <table className="ap-run-table">
                <colgroup><col /><col /><col /><col /><col /></colgroup>
                <thead>
                  <tr><th scope="col">{t('runs.task')}</th><th scope="col">{t('runs.model')}</th><th scope="col">{t('runs.account')}</th>
                    <th scope="col">{t('runs.started')}</th><th scope="col">{t('runs.duration')}</th></tr>
                </thead>
                <tbody>
                  {shown.map(run => (
                    <RunRow key={run.id} {...{ run, names, catalog, pick }} language={locale()}
                      selected={withDetails && picked?.id === run.id}
                      today={today} nowMs={run.status === 'running' ? clock : undefined} />
                  ))}
                </tbody>
              </table>
            )}
            {(hidden > 0 || unloaded > 0) && (
              <div className="ap-run-more">
                <span data-testid="runs-count">{t('runs.shown', { shown: shown.length, total: visibleCount })}</span>
                {moreError && <span className="ap-run-more-error" role="alert">{t('runs.loadFailed', { error: moreError.message || t('runs.readError') })}</span>}
                {next > 0 && (
                  <button type="button" className="ap-button" aria-disabled={moreDisabled || undefined} onClick={showMore}>
                    {loadingMore || (pending && remoteMore) ? t('runs.loading') : t('runs.showMore', { next })}
                  </button>
                )}
              </div>
            )}
          </section>
        )}
        {!placeholder && after}
      </div>
      {withDetails && (
        <RunDetails
          runs={visible}
          run={picked}
          teams={teams}
          onPick={pick}
          onClose={closeDetails}
          nowMs={clock}
          {...{ onNavigate, names, catalog, cardIds }}
        />
      )}
    </div>
  );
}
