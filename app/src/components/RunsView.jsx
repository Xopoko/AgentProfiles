import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity, ArrowLeft, ArrowRight, ArrowUpRight, Ban, Check, CircleAlert, CircleHelp,
  Eye, ListOrdered, Pause, PencilLine, ShieldAlert, Unplug, X,
} from 'lucide-react';
import { agentLabel, effortLabel, modelLabel, sameModel } from '../domain/catalog.js';
import { formatClock, formatShortDate, formatShortDateTime, formatTimeHM, shortFolderName } from '../domain/format.js';
import { queueExecutors } from '../domain/queue.js';
import { choiceTags, isAgentChoice, replacedModel } from '../domain/selection.js';
import { EVENT_KINDS, fallbackText, parseFallback, reasonText } from '../domain/reasons.js';
import { normalizePermissions, normalizeUsage } from '../domain/normalize.js';
import { AgentGlyph, ModelGlyph } from './nodes/AgentGlyph.jsx';
import { counted, denialsOf, formatTokens, isUnlinkedTeam, phaseLabel } from './usageText.js';
import './RunsView.css';

const EMPTY_RUNS = [];
const PAGE_SIZE = 15;
const QUIET_MS = 3 * 60_000;
const LOST_MS = 30 * 60_000;
const LONG_SUMMARY = 280;
const MAX_TURNS = 6;
const LAST_TURNS = 4;
const TIME_FORMAT = new Intl.DateTimeFormat('ru-RU', {
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hourCycle: 'h23',
});

const STATUS_LABELS = {
  running: 'В работе',
  completed: 'Завершено',
  failed: 'Ошибка',
  blocked: 'Заблокирован',
  cutOff: 'Прервано',
  abandoned: 'Прервался',
  stale: 'Статус не обновлён',
  native: 'Передано Primary Agent',
  other: 'Статус неизвестен',
};

const SELECTION_LABELS = {
  lead: 'Выбрал Primary Agent',
  smart: 'Модель и effort выбрал Primary Agent',
  local: 'Выбрала локальная модель',
  priority: 'Выбор по порядку',
  explicit: 'Модель указана в поручении',
};

const ENDED_BADLY = new Set(['failed', 'blocked', 'cutOff', 'abandoned']);

function parseTime(value) {
  return value == null ? NaN : new Date(value).getTime();
}

function timeLabel(value) {
  const timestamp = parseTime(value);
  return Number.isFinite(timestamp) ? TIME_FORMAT.format(timestamp) : '—';
}

function elapsedMs(run, nowMs) {
  if (run.status !== 'running' && Number.isFinite(run.durationMs)) return run.durationMs;
  return (run.status === 'running' ? nowMs : parseTime(run.finishedAt)) - parseTime(run.startedAt);
}

const lowerFirst = (text) => (text ? text[0].toLocaleLowerCase('ru') + text.slice(1) : text);

const upperFirst = (text) => text[0].toLocaleUpperCase('ru') + text.slice(1);

// A live run whose report has not been rewritten for a while may have died silently.
function quietOf(run) {
  if (run?.status !== 'running' || !Number.isFinite(run.quietMs)) return null;
  if (run.quietMs > LOST_MS) return { tone: 'danger', label: 'Похоже, прервался' };
  if (run.quietMs > QUIET_MS) return { tone: 'warn', label: `Нет вестей ${Math.floor(run.quietMs / 60_000)}\u00a0мин` };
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
    basis: smart ? ['Интеллектуальный', reason, tags.join(', ')].filter(Boolean).join(' · ')
      : tags.length ? `По тегам · ${tags.join(', ')}` : reason && `Выбор Primary Agent · ${reason}`,
    title: [tags.join(', '), reason].filter(Boolean).join('\n'),
    replaced,
    cause: left ? reasonText(left.reason) : replaced ? fallbackText(run.fallback) : '',
  };
}

const isDefaultEffort = (effort) => effort == null || effort === 'default';
const effortText = (effort) => (isDefaultEffort(effort) ? 'по умолчанию' : effortLabel(effort));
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
    turns.length > 1 && counted(turns.length, 'обращение', 'обращения', 'обращений'),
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
      <h3>Расход и доступ</h3>
      {worker && <p className="ap-run-note">Исполнитель — {worker}</p>}
      {team && <p className="ap-run-note">Чат — {[team.project, formatShortDateTime(team.startedAt)].filter(Boolean).join(', ')}</p>}
      {!recorded ? <p className="ap-run-note">В отчёте нет расхода и отказов, вероятно, он старый</p> : (
        <>
          {usage ? (
            <dl>
              {[['fresh', 'Новый ввод'], ['cached', 'Из кэша'], ['output', 'Ответ']].map(([key, label]) => (
                <div key={key}><dt>{label}</dt><dd>{usage[key] === null ? 'нет данных' : formatTokens(usage[key])}</dd></div>
              ))}
            </dl>
          ) : <p className="ap-run-note">{active ? 'Расход пока неизвестен' : 'Расход не измерен'}</p>}
          {usage && run.usageEstimated && <p className="ap-run-note">Расход при продолжении сессии оценён по счётчикам исполнителя</p>}
          {usage && run.incompleteUsage && <p className="ap-run-note">Расход известен только для части обращений</p>}
          <p className="ap-run-note" data-tone={denials?.tone}>{upperFirst(denials?.text || 'данных об отказах нет')}</p>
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
  if (estimated !== true) return `сброс ${reset}`;
  const today = new Date(resetsAt).toDateString() === new Date(nowMs).toDateString();
  return `проверю в ${formatTimeHM(resetsAt)}${today ? '' : ` (${formatShortDate(resetsAt)})`}`;
}

function timelineSteps(run, names, catalog, nowMs) {
  const steps = [];
  const quiet = quietOf(run);
  const ended = Boolean(run.finishedAt);
  const holdingDetail = () => (run.status === 'running' ? quiet?.label || 'Выполняет задачу'
    : ended ? 'Взяла задачу' : STATUS_LABELS[run.status] || STATUS_LABELS.other);
  if (run.startedAt && run.orchestrator) {
    steps.push({ at: run.startedAt, title: agentLabel(run.orchestrator, catalog), detail: 'Начало запуска' });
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
      holder.detail = event.kind === 'fallback' ? `Переезд: ${lowerFirst(why) || 'к следующему субагенту'}`
        : why || EVENT_KINDS[event.kind];
      holder.tone = event.kind === 'failed' ? 'danger' : undefined;
      holder.took = took(holder.at, event.at);
      holder = null;
    } else if (event.kind === 'skipped') {
      steps.push({ at: event.at, title: title || EVENT_KINDS.skipped, model: event.model, kind: 'skipped',
        detail: why ? `Пропущен: ${lowerFirst(why)}` : EVENT_KINDS.skipped });
    } else if (event.kind === 'failed') {
      steps.push({ at: event.at, title: title || EVENT_KINDS.failed, detail: why || EVENT_KINDS.failed, tone: 'danger' });
    } else if (title) {
      steps.push({ at: event.at, title, model: event.model, detail: `Переезд: ${lowerFirst(why) || 'к следующему субагенту'}` });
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
          detail: card ? `Переезд: ${lowerFirst(fallbackText(run.fallback))}` : fallbackText(run.fallback) });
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
      tone: run.status === 'failed' ? 'danger' : ENDED_BADLY.has(run.status) ? 'warn' : undefined,
    });
  }
  return steps;
}

function RunTimeline({ run, names, catalog, nowMs }) {
  const steps = timelineSteps(run, names, catalog, nowMs);
  if (!steps.length) return null;

  return (
    <section className="ap-section">
      <h3>Маршрут задачи</h3>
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
                {step.took && <span className="ap-run-took" title="Сколько задача была у этого субагента">{step.took}</span>}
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
function RunSummary({ text, title = 'Итог' }) {
  const [open, setOpen] = useState(false);
  const long = text.length > LONG_SUMMARY;
  return (
    <section className="ap-section ap-run-result">
      <h3>{title}</h3>
      <p className={long && !open ? 'is-folded' : undefined}>{text}</p>
      {long && (
        <button type="button" className="ap-link ap-run-unfold" aria-expanded={open} onClick={() => setOpen(!open)}>
          {open ? 'Свернуть' : 'Показать полностью'}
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
        <strong>{index ? `Продолжение ${index}` : 'Первое обращение'}</strong>
        <time dateTime={turn.at || undefined}>{formatShortDate(turn.at)}, {timeLabel(turn.at)}</time>
      </div>
      {turn.status && <p>{[turn.reused && 'Продолжение сессии',
        turn.status === 'unavailable' ? 'Исполнитель недоступен' : STATUS_LABELS[turn.status],
        Number.isFinite(turn.ms) && `${(turn.ms / 1000).toFixed(1)} с`,
      ].filter(Boolean).join(' · ')}</p>}
      {turn.phase && <p>Этап — {phaseLabel(turn.phase)}</p>}
      <p>Выбрано — {effortText(turn.requested)}</p>
      {chosen && turn.applied === null && <p data-tone="warn">Не поддерживается</p>}
      {differs && <p data-tone={chosen ? 'warn' : undefined}>Применено — {effortText(turn.applied)}</p>}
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
      <h3>Рассуждение (effort)</h3>
      {turns.length ? (
        <ol data-testid="run-effort-turns">
          {turns.map((turn, index) => (!long || open || index === 0 || index >= lastFrom) && (
            <li key={index} className={long && !open && index === lastFrom ? 'is-after-gap' : undefined}>
              <EffortTurn {...{ turn, index, showModel, catalog }} />
            </li>
          ))}
        </ol>
      ) : <p className="ap-run-note">В отчёте — {effortText(run.effort)}</p>}
      {long && (
        <button type="button" className="ap-link ap-run-unfold" aria-expanded={open} onClick={() => setOpen(!open)}>
          {open ? 'Свернуть' : `Показать все обращения · ${turns.length}`}
        </button>
      )}
    </section>
  );
}

function RunDetails({ runs, run, teams, onPick, onNavigate, onClose, names, catalog, nowMs, cardIds }) {
  const active = run.status === 'running';
  const blocked = run.status === 'blocked';
  const quiet = quietOf(run);
  const index = runs.indexOf(run);
  const title = active && !run.agent ? 'Подбор субагента' : STATUS_LABELS[run.status] || STATUS_LABELS.other;
  const selection = run.selection;
  const lead = leadChoice(run, catalog);
  const requested = selection?.requestedModel && selection.requestedModel !== run.model
    && (!lead || !run.model || lead.replaced) ? selection.requestedModel : null;
  const mode = SELECTION_LABELS[selection?.mode];
  const tags = choiceTags(selection);
  const hasSelection = mode || selection?.reason || tags.length > 0;
  const ScopeIcon = run.readOnly ? Eye : run.fullAccess ? ShieldAlert : PencilLine;
  const summary = typeof run.summary === 'string' ? run.summary.trim() : '';
  const error = typeof run.error === 'string' ? run.error.trim() : '';

  return (
    <aside className="ap-side ap-run-inspector" aria-label="Подробности запуска" data-testid="run-inspector">
      <header className="ap-side-title">
        <Activity size={21} />
        <h2>{title}</h2>
        <span className="ap-grow" />
        {runs.length > 1 && (
          <div className="ap-run-pager" aria-label="Навигация по запускам">
            <button type="button" className="icon-btn" aria-label="Предыдущий запуск"
              disabled={index <= 0} onClick={() => onPick(runs[index - 1].id)}>
              <ArrowLeft size={16} />
            </button>
            <span>{index + 1} / {runs.length}</span>
            <button type="button" className="icon-btn" aria-label="Следующий запуск"
              disabled={index >= runs.length - 1} onClick={() => onPick(runs[index + 1].id)}>
              <ArrowRight size={16} />
            </button>
          </div>
        )}
        {onClose && (
          <button type="button" className="icon-btn" aria-label="Закрыть сведения о запуске" onClick={onClose}>
            <X size={20} />
          </button>
        )}
      </header>
      <div className="ap-side-body">
        <section className="ap-section ap-run-intro">
          <div className="ap-row ap-run-meta">
            <StatusMark run={run} />
            <span title={run.cwd || undefined}>{run.cwd ? shortFolderName(run.cwd) : 'Поручение'}</span>
            <span className="ap-grow" />
            <span className="ap-run-elapsed">{formatClock(elapsedMs(run, nowMs))}</span>
          </div>
          <h3>{run.task || 'Поручение без названия'}</h3>
          {typeof run.readOnly === 'boolean' && (
            <div className="ap-row ap-run-access">
              <ScopeIcon size={16} />
              {run.readOnly ? 'Только чтение' : run.fullAccess ? 'Полный доступ' : 'Правки разрешены'}
            </div>
          )}
          {quiet && <p className="ap-run-note" data-tone={quiet.tone}>{quiet.label}</p>}
          {(run.status === 'stale' || run.status === 'abandoned') && run.updatedAt && (
            <p className="ap-run-note">Последняя запись {formatShortDateTime(run.updatedAt)}</p>
          )}
        </section>
        {error && (
          <section className="ap-section ap-run-result">
            <h3>{blocked ? 'Почему заблокирован' : ENDED_BADLY.has(run.status) ? 'Почему не получилось' : 'Ошибка'}</h3>
            <p className={blocked ? undefined : 'ap-run-error'}>{error}</p>
          </section>
        )}
        {summary && <RunSummary key={run.id} text={summary} title={blocked ? 'Частичный результат' : undefined} />}
        {(run.model || hasSelection) && (
          <section className="ap-section ap-run-model">
            <h3>{selection?.reason && !requested ? 'Почему эта модель' : hasSelection ? 'Выбор модели' : 'Модель'}</h3>
            {run.model && (
              <button type="button" className="ap-link ap-run-model-link" onClick={() => onNavigate('models', run.model)}>
                <ModelGlyph modelId={run.model} agentId={run.agent} size={27} catalog={catalog} />
                <strong>{modelLabel(run.model, catalog)}</strong>
                <ArrowUpRight size={16} />
              </button>
            )}
            {requested && (
              <p className="ap-run-note">
                {lead?.smart ? 'Primary Agent выбрал' : selection.mode === 'explicit' ? 'Запрошена' : 'Изначально предложена'} {modelLabel(requested, catalog)}
              </p>
            )}
            {lead?.smart && !requested && <p className="ap-run-note">{mode}</p>}
            {lead?.replaced && (
              <p className="ap-run-note" data-tone="warn">Модель заменена{lead.cause && `: ${lowerFirst(lead.cause)}`}</p>
            )}
            {lead && tags.length > 0 && (
              <p className="ap-run-note">
                {lead.replaced ? 'Теги предложенной модели' : lead.smart ? 'Совпавшие теги' : 'Primary Agent выбрал по тегам'}
              </p>
            )}
            {tags.length > 0 && (
              <ul className="ap-run-tags" aria-label="Учтённые теги">
                {tags.map((tag) => <li className="ap-tag match" key={tag}>{tag}</li>)}
              </ul>
            )}
            {selection?.reason ? <p className="ap-run-note">{reasonText(selection.reason)}</p>
              : mode && !lead?.smart && !(lead && tags.length) &&<p className="ap-run-note">{mode}</p>}
          </section>
        )}
        <RunUsage {...{ run, teams, names, catalog }} />
        <RunEffort key={`effort-${run.id}`} run={run} catalog={catalog} />
        <RunTimeline run={run} names={names} catalog={catalog} nowMs={nowMs} />
      </div>
      {run.executor && cardIds.has(run.executor) && (
        <footer className="ap-run-footer">
          <button type="button" className="ap-button" onClick={() => onNavigate('executor', run.executor)}>
            <ListOrdered size={17} aria-hidden="true" /> Открыть субагента
          </button>
        </footer>
      )}
    </aside>
  );
}

// `total` counts every run of the period, loaded or not; `onLoadMore` brings the next page.
// `placeholder` replaces the list and the details when there is nothing to show.
export function RunsView({
  runs = EMPTY_RUNS, total, period, pagingDisabled = false, onLoadMore, runId, onPick, onNavigate, onClose, scheme, catalog, nowMs = Date.now(),
  teams = EMPTY_RUNS, title = 'Запуски', actions, before, after, placeholder,
}) {
  const [activeOnly, setActiveOnly] = useState(false);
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
  const activeRuns = runs.filter((run) => run.status === 'running');
  const allCount = Math.max(runs.length, Number.isFinite(total) ? total : 0);
  const visible = activeOnly ? activeRuns : runs;
  const visibleCount = activeOnly ? activeRuns.length : allCount;
  const picked = visible.find((run) => run.id === runId) || visible[0];
  if (selection.period !== period) setSelection({ period, reveal: false });
  const pickedEnd = selection.reveal ? visible.indexOf(picked) + 1 : 0;
  const shown = visible.slice(0, Math.max(limit, pickedEnd));
  const moreDisabled = loadingMore || pagingDisabled;
  const hidden = visible.length - shown.length;
  const unloaded = visibleCount - visible.length;
  const canLoad = Boolean(onLoadMore) && unloaded > 0;
  const next = Math.min(PAGE_SIZE, hidden + (canLoad ? unloaded : 0));
  const withDetails = inspectorOpen && Boolean(picked) && !placeholder;

  useEffect(() => {
    setLimit(PAGE_SIZE);
    setLoadingMore(false);
    setMoreError(null);
    return () => pageRequest.current?.abort();
  }, [period]);

  // A run picked from the details pager or opened from another section may sit
  // below the fold; the first default pick must not scroll the overview away.
  useEffect(() => {
    const first = !mounted.current;
    mounted.current = true;
    if (!picked || (first && !runId)) return;
    listRef.current?.querySelector(`[data-run-id="${CSS.escape(picked.id)}"]`)
      ?.scrollIntoView({ block: 'nearest' });
  }, [picked?.id]); // eslint-disable-line react-hooks/exhaustive-deps

  function pick(id) {
    setSelection({ period, reveal: true });
    setInspectorOpen(true);
    onPick(id);
  }

  // The button stays focusable while the next page loads, so the keyboard keeps its place.
  async function showMore() {
    if (moreDisabled) return;
    const target = shown.length + PAGE_SIZE;
    setLimit(target);
    setMoreError(null);
    if (!canLoad || target <= visible.length) return;
    const request = new AbortController();
    pageRequest.current = request;
    setLoadingMore(true);
    try {
      await onLoadMore(request.signal);
    } catch (err) {
      if (!request.signal.aborted) setMoreError(err?.message || 'ошибка чтения');
    } finally {
      if (!request.signal.aborted) setLoadingMore(false);
    }
  }

  return (
    <div className={`ap-page ap-runs ${withDetails ? '' : 'is-wide'}`} data-testid="runs-view">
      <div className="ap-main ap-run-list">
        <header className="ap-run-page-head">
          <h1>{title}</h1>
          {actions && <div className="ap-run-actions">{actions}</div>}
        </header>
        {before}
        {placeholder || (
          <section className="ap-run-section" aria-label="Запуски субагентов" ref={listRef}>
            <header className="ap-run-list-head">
              <h2>Запуски</h2>
              <div className="ap-run-filters" role="group" aria-label="Фильтр запусков">
                <button type="button" aria-pressed={!activeOnly} onClick={() => setActiveOnly(false)}>
                  Все <span>· {allCount}</span>
                </button>
                <button type="button" aria-pressed={activeOnly} onClick={() => setActiveOnly(true)}>
                  В работе <span>· {activeRuns.length}</span>
                </button>
              </div>
            </header>
            {!visible.length ? (
              <div className="ap-run-list-empty">
                <Activity size={23} />
                <p>{activeOnly ? 'Сейчас субагенты не запущены.' : 'Пока нет запусков субагентов.'}</p>
              </div>
            ) : (
              <table className="ap-run-table">
                <colgroup><col /><col /><col /><col /><col /></colgroup>
                <thead>
                  <tr><th scope="col">Поручение</th><th scope="col">Модель</th><th scope="col">Аккаунт</th>
                    <th scope="col">Начало</th><th scope="col">Время</th></tr>
                </thead>
                <tbody>
                  {shown.map((run) => {
                    const task = run.task || 'Поручение без названия';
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
                      && new Date(started).toDateString() !== new Date(nowMs).toDateString();
                    const selected = withDetails && picked?.id === run.id;
                    return (
                      <tr key={run.id} className={selected ? 'is-selected' : ''} data-testid={`run-row-${run.id}`}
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
                              Вместо {lead.replaced}
                            </small>
                          )}
                          {effort && (
                            <small className="ap-run-effort-cell" title={run.effortTurns?.length
                              ? `Обращений — ${run.effortTurns.length}. Последний выбор — ${effortText(effort)}`
                              : `В отчёте — ${effortText(effort)}`}>
                              Effort · {isDefaultEffort(effort) ? effortText(effort) : effort}
                            </small>
                          )}
                        </td>
                        <td className="ap-run-source" title={from ? `${account}, переезд с ${from}` : account}>
                          {account}
                          {/* Several agents share one local server, so the row names the one that ran. */}
                          {run.agent && names.local.has(sourceOf(run, names)) && (
                            <small className="ap-run-agent"><AgentGlyph agentId={run.agent} size={12} /> {agentLabel(run.agent, catalog)}</small>
                          )}
                          {from && <small>переезд с {from}</small>}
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
                  })}
                </tbody>
              </table>
            )}
            {(hidden > 0 || unloaded > 0) && (
              <div className="ap-run-more">
                <span data-testid="runs-count">Показаны {shown.length} из {visibleCount}</span>
                {moreError && <span className="ap-run-more-error" role="alert">Не удалось загрузить: {moreError}</span>}
                {next > 0 && (
                  <button type="button" className="ap-button" aria-disabled={moreDisabled || undefined} onClick={showMore}>
                    {loadingMore ? 'Загружаю…' : `Показать ещё ${next}`}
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
          onClose={() => { setInspectorOpen(false); onClose?.(); }}
          {...{ onNavigate, names, catalog, nowMs, cardIds }}
        />
      )}
    </div>
  );
}
