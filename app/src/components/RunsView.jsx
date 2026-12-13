import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity, ArrowLeft, ArrowRight, ArrowUpRight, Check, CircleAlert, CircleHelp,
  Eye, ListOrdered, Pause, PencilLine, X,
} from 'lucide-react';
import { agentLabel, modelLabel } from '../domain/catalog.js';
import { formatShortDate, formatShortDateTime, shortFolderName } from '../domain/format.js';
import { queueExecutors } from '../domain/queue.js';
import { ModelGlyph } from './nodes/AgentGlyph.jsx';
import './RunsView.css';

const EMPTY_RUNS = [];
const PAGE_SIZE = 15;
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
  cutOff: 'Прервано',
  stale: 'Статус не обновлён',
  native: 'Передано ведущему агенту',
  other: 'Статус неизвестен',
};

const SELECTION_LABELS = {
  lead: 'Выбрал ведущий агент',
  local: 'Выбрала локальная модель',
  priority: 'Выбор по порядку',
  explicit: 'Модель указана в поручении',
};

const EVENT_LABELS = {
  assigned: 'Назначена карточка',
  skipped: 'Пропущен',
  fallback: 'Переход на резерв',
  failed: 'Ошибка',
};

const REASON_LABELS = {
  'source-exhausted': 'Лимит аккаунта исчерпан',
  'model-exhausted': 'Лимит модели исчерпан',
  'local-unavailable': 'Локальная модель недоступна',
  'local-no-match': 'Локальная модель не нашла совпадения',
  'source-unavailable': 'Аккаунт недоступен',
  'model-unavailable': 'Предпочтительная модель недоступна',
  'execution-failed': 'Ошибка выполнения',
  'exhausted': 'Лимиты исчерпаны',
  'no-eligible': 'Нет подходящих карточек',
  'model-not-offered': 'Модель недоступна у подходящих карточек',
  'preference-unavailable': 'Предпочтительная модель недоступна',
  'no-match': 'Нет подходящей модели',
  'model-not-on-scheme': 'Запрошенной модели нет среди карточек',
  'no-available-executor': 'Нет доступных карточек',
  'executor-failed': 'Агент завершился с ошибкой',
  'reserve': 'Достигнут личный резерв',
  'reserve-threshold': 'Достигнут личный резерв',
  'reserve-unknown': 'Нет свежих данных для проверки резерва',
  'tasks-mismatch': 'Не подходит по доступу к файлам',
  'source-off': 'Аккаунт выключен',
  'executor-off': 'Карточка выключена',
  'missing-source': 'Аккаунт не найден',
  'unsupported-agent': 'Агент не подключён к маршрутизатору',
  'gateway-down': 'Шлюз недоступен',
  'fallback': 'Переход на резерв',
};

function parseTime(value) {
  return value == null ? NaN : new Date(value).getTime();
}

function timeLabel(value) {
  const timestamp = parseTime(value);
  return Number.isFinite(timestamp) ? TIME_FORMAT.format(timestamp) : '—';
}

function elapsedLabel(run, nowMs) {
  const start = parseTime(run.startedAt);
  const end = run.status === 'running' ? nowMs : parseTime(run.finishedAt);
  const ms = run.status !== 'running' && Number.isFinite(run.durationMs)
    ? run.durationMs
    : end - start;
  if (!Number.isFinite(ms) || ms < 0) return '—';

  const seconds = Math.floor(ms / 1000);
  const hours = Math.floor(seconds / 3600);
  const mm = String(Math.floor(seconds / 60) % 60).padStart(2, '0');
  const ss = String(seconds % 60).padStart(2, '0');
  return hours ? `${hours}:${mm}:${ss}` : `${mm}:${ss}`;
}

function routeNames(scheme) {
  const sources = new Map((scheme?.sources || []).map((source) => [source.id, source.name]));
  const executors = new Map(
    (scheme?.subagents?.levels || []).flatMap((level) =>
      (level.executors || []).map((executor) => [executor.id, executor.agent])
    )
  );
  return { sources, executors };
}

function routeTitle(run, names, catalog) {
  const agentId = run.agent || names.executors.get(run.executor);
  const agent = agentId ? agentLabel(agentId, catalog) : run.executor;
  const source = names.sources.get(run.source) || run.account || run.source;
  return [agent, source && source.toLocaleLowerCase() !== agent?.toLocaleLowerCase() ? source : null]
    .filter(Boolean)
    .join(' · ');
}

function StatusMark({ status }) {
  const title = STATUS_LABELS[status] || STATUS_LABELS.other;
  const Icon = status === 'completed' ? Check : status === 'failed' ? CircleAlert
    : status === 'cutOff' ? Pause : status === 'native' ? ArrowUpRight : CircleHelp;
  return (
    <span className={`ap-run-status is-${status}`} role="img" aria-label={title} title={title}>
      {status === 'running' ? <span className="ap-dot" /> : <Icon size={15} />}
    </span>
  );
}

function RunTimeline({ run, names, catalog }) {
  const steps = [];
  if (run.startedAt && run.orchestrator) {
    steps.push({ at: run.startedAt, title: agentLabel(run.orchestrator, catalog), detail: 'Начало запуска' });
  }
  for (const event of run.events || []) {
    const reset = formatShortDateTime(event.resetsAt);
    steps.push({
      at: event.at,
      title: routeTitle(event, names, catalog) || EVENT_LABELS[event.kind],
      detail: [REASON_LABELS[event.reason] || event.reason || EVENT_LABELS[event.kind],
        reset ? `Сброс ${reset}` : null].filter(Boolean).join(' · '),
      model: event.model,
      kind: event.kind,
    });
  }
  if (!run.events?.length) {
    const title = routeTitle(run, names, catalog);
    if (run.fallback) steps.push({ title: 'Переход на резерв', detail: run.fallback });
    if (title) steps.push({
      title,
      detail: run.status === 'running' ? 'Выполняет задачу' : STATUS_LABELS[run.status],
      kind: 'assigned',
    });
  }
  if (run.finishedAt) {
    steps.push({ at: run.finishedAt, title: STATUS_LABELS[run.status] || STATUS_LABELS.other });
  }
  if (!steps.length) return null;

  return (
    <section className="ap-section">
      <h3>Маршрут задачи</h3>
      <ol className="ap-run-timeline" data-testid="run-timeline">
        {steps.map((step, index) => (
          <li
            key={`${step.at || ''}-${index}`}
            className={index === steps.length - 1 && run.status === 'running' && step.kind === 'assigned'
              ? 'is-live' : ''}
          >
            <time dateTime={step.at || undefined} title={formatShortDateTime(step.at) || undefined}>
              {step.at ? timeLabel(step.at) : ''}
            </time>
            <span className="ap-run-track" aria-hidden="true" />
            <div>
              <strong>{step.title}</strong>
              {step.model && step.model !== run.model && <small>{modelLabel(step.model, catalog)}</small>}
              {step.detail && <p>{step.detail}</p>}
            </div>
          </li>
        ))}
      </ol>
    </section>
  );
}

function RunDetails({ runs, run, onPick, onNavigate, onClose, names, catalog, nowMs, cardIds }) {
  const active = run?.status === 'running';
  const peers = runs;
  const index = run ? peers.indexOf(run) : -1;
  const title = active && !run.agent ? 'Подбор карточки'
    : run ? STATUS_LABELS[run.status] || STATUS_LABELS.other : 'В работе';
  const selection = run?.selection;
  const requested = selection?.requestedModel && selection.requestedModel !== run.model
    ? selection.requestedModel : null;
  const mode = SELECTION_LABELS[selection?.mode];
  const tags = selection?.tags || [];
  const hasSelection = mode || selection?.reason || tags.length > 0;
  const ScopeIcon = run?.readOnly ? Eye : PencilLine;

  return (
    <aside className="ap-side ap-run-inspector" aria-label="Подробности запуска" data-testid="run-inspector">
      <header className="ap-side-title">
        <Activity size={21} />
        <h2>{title}</h2>
        <span className="ap-grow" />
        {run && peers.length > 1 && (
          <div className="ap-run-pager" aria-label="Навигация по запускам">
            <button type="button" className="icon-btn" aria-label="Предыдущий запуск"
              disabled={index <= 0} onClick={() => onPick(peers[index - 1].id)}>
              <ArrowLeft size={16} />
            </button>
            <span>{index + 1} / {peers.length}</span>
            <button type="button" className="icon-btn" aria-label="Следующий запуск"
              disabled={index >= peers.length - 1} onClick={() => onPick(peers[index + 1].id)}>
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
        {!run ? (
          <p className="ap-run-empty">
            Выберите запуск в списке.
          </p>
        ) : (
          <>
            <section className="ap-section ap-run-intro">
              <div className="ap-row ap-run-meta">
                <StatusMark status={run.status} />
                <span title={run.cwd || undefined}>{run.cwd ? shortFolderName(run.cwd) : 'Поручение'}</span>
                <span className="ap-grow" />
                <span className="ap-run-elapsed">{elapsedLabel(run, nowMs)}</span>
              </div>
              <h3>{run.task || 'Поручение без названия'}</h3>
              {typeof run.readOnly === 'boolean' && (
                <div className="ap-row ap-run-access">
                  <ScopeIcon size={16} />
                  {run.readOnly ? 'Только чтение' : 'Правки разрешены'}
                </div>
              )}
              {run.status === 'stale' && run.updatedAt && (
                <p className="ap-run-note">Последняя запись {formatShortDateTime(run.updatedAt)}</p>
              )}
            </section>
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
                    {selection.mode === 'explicit' ? 'Запрошена' : 'Изначально предложена'} {modelLabel(requested, catalog)}
                  </p>
                )}
                {tags.length > 0 && (
                  <ul className="ap-run-tags" aria-label="Учтённые теги">
                    {tags.map((tag) => <li className="ap-tag match" key={tag}>{tag}</li>)}
                  </ul>
                )}
                {selection?.reason ? <p className="ap-run-note">{REASON_LABELS[selection.reason] || selection.reason}</p>
                  : mode && <p className="ap-run-note">{mode}</p>}
              </section>
            )}
            <RunTimeline run={run} names={names} catalog={catalog} />
          </>
        )}
      </div>
      {run?.executor && cardIds.has(run.executor) && (
        <footer className="ap-run-footer">
          <button type="button" className="ap-button" onClick={() => onNavigate('executor', run.executor)}>
            <ListOrdered size={17} aria-hidden="true" /> Открыть карточку
          </button>
        </footer>
      )}
    </aside>
  );
}

export function RunsView({
  runs = EMPTY_RUNS, runId, onPick, onNavigate, onClose, scheme, catalog, nowMs = Date.now(),
  title = 'Запуски', actions, before, after,
}) {
  const [activeOnly, setActiveOnly] = useState(false);
  const [inspectorOpen, setInspectorOpen] = useState(true);
  const [limit, setLimit] = useState(PAGE_SIZE);
  const listRef = useRef(null);
  const mounted = useRef(false);
  const names = useMemo(() => routeNames(scheme), [scheme]);
  const cardIds = useMemo(() => new Set(queueExecutors(scheme).map((executor) => executor.id)), [scheme]);
  const activeRuns = runs.filter((run) => run.status === 'running');
  const visible = activeOnly ? activeRuns : runs;
  const picked = visible.find((run) => run.id === runId) || visible[0];
  const shown = visible.slice(0, Math.max(limit, visible.indexOf(picked) + 1));
  const rest = visible.length - shown.length;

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
    setInspectorOpen(true);
    onPick(id);
  }

  return (
    <div className={`ap-page ap-runs ${inspectorOpen ? '' : 'is-wide'}`} data-testid="runs-view">
      <div className="ap-main ap-run-list">
        <header className="ap-run-page-head">
          <h1>{title}</h1>
          {actions && <div className="ap-run-actions">{actions}</div>}
        </header>
        {before}
        <section className="ap-run-section" aria-label="Запуски субагентов" ref={listRef}>
          <header className="ap-run-list-head">
            <h2>Запуски</h2>
            <div className="ap-run-filters" role="group" aria-label="Фильтр запусков">
              <button type="button" aria-pressed={!activeOnly} onClick={() => setActiveOnly(false)}>
                Все <span>· {runs.length}</span>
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
                  const source = names.sources.get(run.source) || run.account || run.source || '—';
                  const started = parseTime(run.startedAt);
                  const earlier = Number.isFinite(started)
                    && new Date(started).toDateString() !== new Date(nowMs).toDateString();
                  const selected = inspectorOpen && picked?.id === run.id;
                  return (
                    <tr key={run.id} className={selected ? 'is-selected' : ''} data-testid={`run-row-${run.id}`}
                      data-run-id={run.id} onClick={() => pick(run.id)}>
                      <td>
                        <button type="button" className="ap-run-pick" aria-current={selected ? 'true' : undefined}
                          onClick={(event) => { event.stopPropagation(); pick(run.id); }}>
                          <StatusMark status={run.status} />
                          <span className="ap-run-summary">
                            <strong title={task}>{task}</strong>
                            {subtitle && <small title={subtitle}>{subtitle}</small>}
                          </span>
                        </button>
                      </td>
                      <td><span className="ap-row ap-run-model-cell" title={name}>
                        {run.model && <ModelGlyph modelId={run.model} agentId={run.agent} size={21} catalog={catalog} />}
                        <span>{name}</span>
                      </span></td>
                      <td className="ap-run-source" title={source}>{source}</td>
                      <td>
                        <time dateTime={run.startedAt || undefined} title={formatShortDateTime(run.startedAt) || undefined}>
                          {timeLabel(run.startedAt)}
                        </time>
                        {earlier && <small>{formatShortDate(started)}</small>}
                      </td>
                      <td>{elapsedLabel(run, nowMs)}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}
          {rest > 0 && (
            <div className="ap-run-more">
              <span>Показано {shown.length} из {visible.length}</span>
              <button type="button" className="ap-button" onClick={() => setLimit(shown.length + PAGE_SIZE)}>
                Показать ещё {Math.min(PAGE_SIZE, rest)}
              </button>
            </div>
          )}
        </section>
        {after}
      </div>
      {inspectorOpen && (
        <RunDetails
          runs={visible}
          run={picked}
          onPick={pick}
          onClose={() => { setInspectorOpen(false); onClose?.(); }}
          {...{ onNavigate, names, catalog, nowMs, cardIds }}
        />
      )}
    </div>
  );
}
