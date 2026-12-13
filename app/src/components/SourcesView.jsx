import React, { useId, useRef, useState } from 'react';
import { Activity, ChevronRight, Clock3, LockKeyhole, Plus, SlidersHorizontal } from 'lucide-react';
import { SOURCE_KINDS, agentLabel, defaultModelFor, getMainLockState, modelLabel } from '../domain/catalog.js';
import {
  accountStatus, accountReserve, formatShortDate, formatShortDateTime, formatTimeHM, getSourceUsage, pluralRu, quotaPercent,
} from '../domain/format.js';
import { isEstimatedMark, leftTone, quotaView } from '../domain/limits.js';
import { queueOrder } from '../domain/queue.js';
import { RUNNERS, addBinding, availableBindings } from '../domain/selection.js';
import { LimitBars } from './LimitBars.jsx';
import { DeleteSourceButton, SourceFields } from './SourceInspector.jsx';
import { AgentGlyph, ModelGlyph, SourceGlyph } from './nodes/AgentGlyph.jsx';

const PROVIDERS = { openai: 'OpenAI', anthropic: 'Anthropic', google: 'Google', github: 'GitHub', openrouter: 'OpenRouter' };
const SOURCE_GROUPS = [
  { kind: 'subscription', label: 'Аккаунт' },
  { kind: 'api', label: 'Ключ API' },
  { kind: 'local', label: 'Сервер' },
  { kind: 'other', label: 'Другие' },
];
// The core still routes to a source without a kind, so such a source stays visible.
const groupOf = (source) => (SOURCE_GROUPS.some((group) => group.kind === source.kind) ? source.kind : 'other');
// Problems that do not stop the account from taking tasks.
const QUIET_PROBLEMS = new Set(['usage-not-reported', 'no-usage-yet']);
const RESET_HINT = 'Когда лимит кончится у всех аккаунтов Codex, подходящих для задачи, Claude Code потратит кредит сброса этого аккаунта. Ведущий Codex кредиты не тратит.';

function sourceName(source) {
  return source.name || source.id;
}

function sourceCaption(source, reading) {
  if (source.kind === 'local') return SOURCE_KINDS.local.label;
  const provider = PROVIDERS[source.vendor] || source.vendor;
  return [provider, source.kind === 'api' ? SOURCE_KINDS.api.label : reading?.plan].filter(Boolean).join(' · ');
}

function resetLabel(value, now) {
  const ms = value ? new Date(value).getTime() : NaN;
  if (!Number.isFinite(ms) || ms <= now) return null;
  const today = new Date(now);
  const day = new Date(ms);
  return today.toDateString() === day.toDateString() ? formatTimeHM(ms) : formatShortDate(ms);
}

function quotaReading(source, reading, usage, reserve, quotaGroups) {
  if (source.off === true) return { label: 'Выключен', tone: 'muted' };
  if (source.kind === 'local' && !usage.exhausted) {
    if (reading?.loaded === false) return { label: 'Модель не загружена', tone: 'warn' };
    if (reading?.ok === true) return { label: 'На связи', tone: 'ok', Icon: Activity };
    if (reading?.ok === false) return { label: 'Нет связи', tone: 'danger' };
    return { label: 'Нет данных', tone: 'muted' };
  }
  if (quotaGroups.some((group) => group.blocked) && quotaGroups.some((group) => group.available)) {
    return { label: 'Не все группы доступны', tone: 'warn', partial: true };
  }
  if (usage.exhausted || usage.percent === 100 || reserve?.reason === 'exhausted' || quotaGroups.some((group) => group.exhausted)) {
    return { label: 'Исчерпан', tone: 'danger', Icon: Clock3 };
  }
  if (reserve?.reason === 'threshold') return { label: 'В резерве', tone: 'warn', Icon: LockKeyhole };
  if (reserve?.reason === 'unknown') return { label: 'Нет свежих данных', tone: 'warn' };
  if (usage.percent !== null) {
    const remaining = 100 - usage.percent;
    return { label: remaining + '%', remaining, tone: leftTone(remaining) };
  }
  if (usage.windows.some((window) => window.unlimited)) return { label: 'Без лимита', tone: 'ok' };
  return { label: 'Нет данных', tone: 'muted' };
}

const timeOf = (value) => {
  const ms = value ? new Date(value).getTime() : NaN;
  return Number.isFinite(ms) ? ms : null;
};

// A group full in several windows is back only when the last of them resets.
function fullWindowsReset(windows) {
  const times = windows.filter((window) => quotaPercent(window) === 100).map((window) => timeOf(window.resetsAt));
  return times.length && times.every((time) => time !== null) ? Math.max(...times) : null;
}

// When subagents can use a quota group again: the later of its exhausted mark and the reset of its
// reserve or full windows. Only the mark can be the runners' guess, so only it reads as a check.
function groupFreesAt(mark, estimated, policy, observed) {
  const known = (policy?.blocked && timeOf(policy.resetsAt))
    || (observed.percent === 100 ? fullWindowsReset(observed.windows) : null);
  if (known && (!mark || known >= mark)) return { at: known, estimated: false };
  return mark ? { at: mark, estimated } : null;
}

// While every group is exhausted, the account is back as soon as its first group is; on a tie a
// known reset says more than a check.
function exhaustedGroupReset(groups) {
  if (!groups.length || !groups.every((group) => group.exhausted)) return null;
  const sooner = (next, first) => next.at < first.at || (next.at === first.at && first.estimated && !next.estimated);
  return groups.reduce((first, { freesAt }) => (freesAt && (!first || sooner(freesAt, first)) ? freesAt : first), null);
}

function checkTime(until) {
  return `проверю в ${formatTimeHM(until)}`;
}

function limitTime(until, estimated) {
  return estimated ? `· ${checkTime(until)}` : `до ${formatShortDateTime(until)}`;
}

// One word on whether subagents can use the account now; the bars show how much is left.
function accountState(source, balance, reset, reading, checkAt) {
  if (source.off === true) return { tone: 'muted', label: 'Выключен' };
  if (balance.partial) return { tone: 'warn', label: 'Не все группы доступны' };
  if (balance.label === 'Исчерпан') {
    if (checkAt) return { tone: 'danger', label: `Исчерпан · ${checkTime(checkAt)}` };
    return { tone: 'danger', label: reset ? `Исчерпан до ${reset}` : 'Исчерпан' };
  }
  if (source.kind === 'local') return { tone: balance.tone, label: balance.label };
  if (balance.label === 'В резерве') return { tone: 'warn', label: 'В резерве', title: 'Остаток оставлен для личной работы' };
  if (balance.label === 'Нет свежих данных') return { tone: 'warn', label: 'Нет свежих данных' };
  if (balance.remaining !== undefined || balance.label === 'Без лимита') return { tone: 'ok', label: 'Доступен' };
  return { tone: 'muted', label: 'Нет данных', title: reading?.error || undefined };
}

// A failed reading the core explained: the label is the one the cards show.
function problemState(source, reading, quota) {
  if (source.off || source.kind === 'local' || !reading?.problem || quota.rows?.length || quota.kind === 'exhausted') return null;
  return {
    tone: quota.tone || (QUIET_PROBLEMS.has(reading.problem) ? 'muted' : 'danger'),
    label: quota.label,
    title: reading.error || undefined,
  };
}

const isCodexAccount = (source) => source.kind === 'subscription' && source.vendor === 'openai';

// What to run when a Codex account has no folder or no login yet, one command per line.
function loginCommand(source, problem) {
  if (!isCodexAccount(source) || (problem !== 'home-missing' && problem !== 'not-logged-in')) return '';
  const home = source.home?.trim();
  if (!home) return 'codex login';
  const windows = (window.api?.platform || 'win32') === 'win32';
  const lines = windows ? [`$env:CODEX_HOME="${home}"`, 'codex login'] : [`CODEX_HOME="${home}" codex login`];
  if (problem === 'home-missing') lines.unshift(windows ? `mkdir "${home}"` : `mkdir -p "${home}"`);
  return lines.join('\n');
}

// A source may run with a larger reserve than its own: another login of the same account,
// or a Codex login the core cannot tell apart from this one.
function reserveOrigin({ source, reading }, rows) {
  const percent = reading?.reserve?.percent || 0;
  if (percent <= (source.reservePercent || 0)) return null;
  const shared = new Set(reading.reserve.accountSources || []);
  const setBy = rows.filter((row) => row.source.id !== source.id && (row.source.reservePercent || 0) === percent);
  const aliases = setBy.filter((row) => shared.has(row.source.id));
  const list = aliases.length ? aliases : setBy.filter((row) => isCodexAccount(row.source));
  if (!list.length) return null;
  return { percent, names: list.map((row) => sourceName(row.source)).join(', '), shared: aliases.length > 0 };
}

function lockText(lock, reading) {
  if (lock.isMainName) return 'Main — ваш личный аккаунт, его лимит не сбрасывается автоматически.';
  if (reading?.mainAccount === true) return 'Это тот же аккаунт, что Main: его лимит не сбрасывается автоматически.';
  return 'Не удалось узнать аккаунт этой папки, поэтому автосброс недоступен.';
}

// The card an empty account most likely needs: the default model of the first agent that runs on it.
function suggestedCard(source, scheme, catalog) {
  if (source.off || source.kind === 'api') return null;
  for (const agent of RUNNERS) {
    const model = defaultModelFor(agent, source, catalog);
    if (availableBindings(model, scheme, catalog).some((pair) => pair.agent === agent && pair.source.id === source.id)) {
      return { agent, model };
    }
  }
  return null;
}

function ReserveControl({ source, reserve, origin, onSave }) {
  const stored = source.reservePercent || 0;
  const [preview, setPreview] = useState(null);
  const pending = useRef(null);
  const heading = useId();
  const description = useId();
  const value = preview ?? stored;
  const applied = Math.max(value, origin?.percent || 0);

  function commit(next) {
    pending.current = null;
    setPreview(null);
    if (next !== stored) onSave(next);
  }

  // A drag or a run of arrow keys previews the value and saves it once, when it ends.
  function hold(next) {
    pending.current = next;
    setPreview(next);
  }

  return (
    <section className="ap-section">
      <div className="ap-row accounts-between">
        <h3 id={heading}>Оставлять для себя</h3>
        <output className="accounts-value">{value}%</output>
      </div>
      <input
        type="range"
        className="accounts-reserve"
        min={0}
        max={100}
        step={1}
        value={value}
        aria-labelledby={heading}
        aria-describedby={description}
        aria-valuetext={value + '%'}
        data-testid="source-reserve"
        style={{ '--reserve-fill': value + '%' }}
        onPointerDown={(event) => event.currentTarget.setPointerCapture(event.pointerId)}
        onPointerUp={(event) => commit(event.currentTarget.valueAsNumber)}
        onPointerCancel={() => {
          pending.current = null;
          setPreview(null);
        }}
        onKeyUp={() => {
          if (pending.current !== null) commit(pending.current);
        }}
        onBlur={() => {
          if (pending.current !== null) commit(pending.current);
        }}
        onChange={(event) => hold(event.target.valueAsNumber)}
      />
      <p id={description}>
        {applied
          ? `Если в любом окне осталось не больше ${applied}% или данных о лимите нет дольше 2 минут, субагенты пропускают этот аккаунт.`
          : 'Субагенты могут тратить весь лимит.'}
      </p>
      {origin && origin.percent > value && (
        <p className="accounts-message" data-tone={origin.shared ? undefined : 'warn'}>
          {origin.shared
            ? `Действует ${origin.percent}%, как у ${origin.names}: у них общий лимит.`
            : `Действует ${origin.percent}%, как у ${origin.names}: не удалось проверить, что это разные аккаунты.`}
        </p>
      )}
      {(reserve?.reason === 'threshold' || reserve?.reason === 'unknown') && (
        <p className="accounts-message" data-tone="warn">
          {reserve.reason === 'threshold' ? 'Достигнут личный резерв' : 'Нет свежих данных о лимите'}
        </p>
      )}
    </section>
  );
}

function QuotaDetails({ source, reading, usage, balance, now, catalog, reserve, quotaGroups, quota, aliases, onNavigate }) {
  const login = source.off ? '' : loginCommand(source, reading?.problem);
  const detail = !login && !source.off && reading?.ok === false && reading.error
    && reading.error.replace(/\.$/, '').toLowerCase() !== String(quota.label).toLowerCase() ? reading.error : '';
  if (source.kind === 'local') {
    return (
      <section className="ap-section">
        <h3>Локальный сервер</h3>
        <p className="accounts-message" data-tone={balance.tone}>
          {usage.exhausted && !source.off ? `Лимит исчерпан ${limitTime(usage.exhaustedUntil, quota.estimated)}` : balance.label}
        </p>
        {detail && <p className="accounts-muted accounts-detail">{detail}</p>}
        {reading?.model && (
          <dl className="accounts-detail-list">
            <dt>Загруженная модель</dt>
            <dd>{reading.model}</dd>
          </dl>
        )}
      </section>
    );
  }
  const until = usage.exhaustedUntil ?? (reserve?.reason === 'exhausted' && !quotaGroups.length ? reserve.resetsAt : null);
  return (
    <section className="ap-section">
      <div className="ap-row accounts-between">
        <h3>Остаток лимита</h3>
        {reading?.plan && <span className="accounts-muted">{reading.plan}</span>}
      </div>
      {until && (
        <p className="accounts-message" data-tone="danger">
          Лимит исчерпан {limitTime(until, quota.estimated)}
        </p>
      )}
      {quotaGroups.map(({ key, exhaustedUntil, estimated }) => exhaustedUntil && (
        <p className="accounts-message" key={key} data-tone="danger">
          {key === 'gemini' ? 'Gemini' : 'Claude и GPT'} · лимит исчерпан {limitTime(exhaustedUntil, estimated)}
        </p>
      ))}
      {(quota.rows?.length > 0 || !until) && <LimitBars quota={quota} size="regular" className="accounts-limits" />}
      {detail && <p className="accounts-muted accounts-detail">{detail}</p>}
      {login && (
        <>
          <p className="accounts-detail">Войдите в аккаунт в терминале:</p>
          <code className="accounts-command" data-testid="source-login">{login}</code>
        </>
      )}
      {Object.entries(reading?.models || {})
        .filter(([, state]) => state?.exhaustedUntil && new Date(state.exhaustedUntil).getTime() > now)
        .map(([model, state]) => (
          <div className="ap-row accounts-between accounts-model-limit" key={model}>
            <span>{modelLabel(model, catalog)}</span>
            <span data-tone="warn">
              {isEstimatedMark(state)
                ? `Лимит исчерпан · ${checkTime(state.exhaustedUntil)}`
                : `До ${formatShortDateTime(state.exhaustedUntil)}`}
            </span>
          </div>
        ))}
      {aliases.length > 0 && (
        <div className="ap-row accounts-shared">
          <span>Общий лимит с</span>
          {aliases.map((entry) => (
            <button key={entry.id} type="button" className="ap-link" onClick={() => onNavigate('sources', entry.id)}>
              {sourceName(entry)} <ChevronRight size={14} aria-hidden="true" />
            </button>
          ))}
        </div>
      )}
    </section>
  );
}

export function AccountDetails({ row, rows, scheme, catalog, now, onMutate, onNavigate, onEdit }) {
  const { source, reading, usage, balance, cards, leads, reserve, quotaGroups, quota } = row;
  const lock = getMainLockState(source, reading);
  const resetHeading = useId();
  const resetHint = useId();
  const showsReset = source.kind === 'subscription' && (source.vendor === 'openai' || Boolean(source.resets) || reading?.resetCredits != null);
  const credits = !lock.locked && Number.isInteger(reading?.resetCredits) ? reading.resetCredits : null;
  const aliases = (reading?.reserve?.accountSources || [])
    .filter((id) => id !== source.id)
    .map((id) => rows.find((item) => item.source.id === id)?.source)
    .filter(Boolean);
  const suggestion = cards.length || leads.length ? null : suggestedCard(source, scheme, catalog);
  const updateSource = (message, update) => onMutate(message, (draft) => {
    const entry = draft.sources.find((item) => item.id === source.id);
    if (entry) update(entry);
  });

  return (
    <aside className="ap-side" aria-label="Настройки аккаунта">
      <div className="ap-side-title" data-testid="source-detail">
        <SourceGlyph source={source} size={29} />
        <h2 className="accounts-truncate" title={sourceName(source)}>{sourceName(source)}</h2>
        <span className="ap-grow" />
        <label className="ap-row accounts-take">
          <span>Брать задачи</span>
          <button
            className="switch"
            type="button"
            role="switch"
            aria-checked={!source.off}
            aria-label="Брать задачи с этого аккаунта"
            data-testid="source-enabled"
            onClick={() => updateSource(source.off ? 'Аккаунт включён' : 'Аккаунт выключен', (entry) => {
              if (entry.off) delete entry.off;
              else entry.off = true;
            })}
          />
        </label>
      </div>
      <div className="ap-side-body">
        <QuotaDetails {...{ source, reading, usage, balance, now, catalog, reserve, quotaGroups, quota, aliases, onNavigate }} />
        {source.kind === 'subscription' && (
          <ReserveControl
            source={source}
            reserve={balance.partial ? null : reserve}
            origin={reserveOrigin(row, rows)}
            onSave={(value) => updateSource('Резерв изменён', (entry) => {
              if (value) entry.reservePercent = value;
              else delete entry.reservePercent;
            })}
          />
        )}
        {showsReset && (
          <section className="ap-section">
            <div className="ap-row accounts-between">
              <div className="ap-row accounts-heading-note">
                <h3 id={resetHeading}>Автосброс</h3>
                {credits !== null && (
                  <span className="accounts-muted">{credits} {pluralRu(credits, 'кредит', 'кредита', 'кредитов')}</span>
                )}
              </div>
              <button
                className="switch"
                type="button"
                role="switch"
                aria-checked={Boolean(source.resets)}
                disabled={lock.locked && !source.resets}
                aria-labelledby={resetHeading}
                aria-describedby={resetHint}
                data-testid="source-autoreset"
                onClick={() => updateSource(source.resets ? 'Автосброс выключен' : 'Автосброс включён', (entry) => {
                  if (entry.resets) delete entry.resets;
                  else entry.resets = true;
                })}
              />
            </div>
            {lock.locked
              ? <p id={resetHint} className="ap-row accounts-lock"><LockKeyhole size={15} aria-hidden="true" />{lockText(lock, reading)}</p>
              : <p id={resetHint}>{RESET_HINT}</p>}
            {lock.locked && source.resets && !source.off && (
              <p className="accounts-message" data-tone="danger">Выключите автосброс: пока он включён, настройки не сохраняются.</p>
            )}
          </section>
        )}
        <section className="ap-section">
          <h3>Карточки</h3>
          {cards.length || leads.length ? (
            <ul className="accounts-models">
              {cards.map(({ executor, position }) => (
                <li key={executor.id}>
                  <button type="button" className="accounts-model-link" onClick={() => onNavigate('executor', executor.id)}>
                    <ModelGlyph modelId={executor.model} agentId={executor.agent} size={19} catalog={catalog} />
                    <span>
                      {modelLabel(executor.model, catalog)}
                      <small>{agentLabel(executor.agent, catalog)} · {executor.off ? 'выключена' : `${position}-я в очереди`}</small>
                    </span>
                    <ChevronRight size={15} aria-hidden="true" />
                  </button>
                </li>
              ))}
              {leads.map((lead) => (
                <li key={lead.id}>
                  <button type="button" className="accounts-model-link" onClick={() => onEdit('orchestrator', lead.id)}>
                    <AgentGlyph agentId={lead.agent} size={19} />
                    <span>
                      {agentLabel(lead.agent, catalog)}
                      <small>{lead.off ? 'Ведущий · выключен' : 'Ведущий'}</small>
                    </span>
                    <ChevronRight size={15} aria-hidden="true" />
                  </button>
                </li>
              ))}
            </ul>
          ) : (
            <p className="accounts-muted">
              {source.kind === 'api' ? 'Карточки на ключе пока не запускаются.' : 'Карточек на этом аккаунте пока нет.'}
            </p>
          )}
          {suggestion && (
            <button
              type="button"
              className="ap-button accounts-add-card"
              onClick={() => onMutate(`Карточка ${modelLabel(suggestion.model, catalog)} добавлена`, (draft) => {
                addBinding(draft, suggestion.model, suggestion.agent, source.id, 'all');
              })}
            >
              <Plus size={16} aria-hidden="true" />
              Карточка {modelLabel(suggestion.model, catalog)} · {agentLabel(suggestion.agent, catalog)}
            </button>
          )}
        </section>
        <section className="ap-section">
          <h3>Подключение</h3>
          <SourceFields source={source} onMutate={onMutate} />
          <div className="accounts-delete">
            <DeleteSourceButton
              used={cards.length + leads.length}
              onDelete={() => onMutate(`Аккаунт «${sourceName(source)}» удалён`, (draft) => {
                draft.sources = draft.sources.filter((item) => item.id !== source.id);
              })}
            />
          </div>
        </section>
      </div>
    </aside>
  );
}

export function AccountDetailsEmpty() {
  return (
    <aside className="ap-side">
      <div className="ap-side-title"><SlidersHorizontal size={19} /><h2>Подключение</h2></div>
      <div className="ap-side-body">
        <section className="ap-section">Добавьте аккаунт, который будут использовать субагенты.</section>
      </div>
    </aside>
  );
}

function SourceTable({ entries, kind, label, activeId, onNavigate }) {
  if (entries.length === 0) return null;
  const local = kind === 'local';
  return (
    <table className="accounts-table accounts-source-table" aria-label={label}>
      <colgroup><col /><col /><col /><col /><col /></colgroup>
      <thead>
        <tr>
          <th scope="col">{label}</th>
          <th scope="col">Агент</th>
          <th scope="col">{local ? 'Модель' : 'Осталось'}</th>
          <th scope="col">Состояние</th>
          <th scope="col"><span className="accounts-sr">Открыть</span></th>
        </tr>
      </thead>
      <tbody>
        {entries.map(({ source, reading, balance, agents, quota, state, problem }) => (
          <tr
            key={source.id}
            data-selected={source.id === activeId}
            data-testid={'source-row-' + source.id}
            className="accounts-source-row"
            onClick={() => onNavigate('sources', source.id)}
          >
            <td>
              <button
                className="accounts-identity"
                type="button"
                aria-pressed={source.id === activeId}
                onClick={(event) => {
                  event.stopPropagation();
                  onNavigate('sources', source.id);
                }}
              >
                <SourceGlyph source={source} size={26} />
                <span>
                  <strong className="accounts-truncate" title={sourceName(source)}>{sourceName(source)}</strong>
                  <small className="accounts-truncate">{sourceCaption(source, reading)}</small>
                </span>
              </button>
            </td>
            <td className="accounts-secondary">{agents.length ? agents.join(' · ') : '—'}</td>
            <td className="accounts-limits-cell">
              {local || quota.kind === 'off' || problem
                ? <span className="accounts-secondary">{(local && reading?.model) || '—'}</span>
                : <LimitBars quota={quota} />}
            </td>
            <td>
              <span className="accounts-state" data-tone={state.tone} title={state.title}>
                {balance.Icon && !problem && state.tone !== 'ok' && <balance.Icon size={14} aria-hidden="true" />}
                {state.label}
              </span>
            </td>
            <td><ChevronRight size={15} className="accounts-chevron" aria-hidden="true" /></td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

/** The account tables in the order they are shown, empty groups left out. */
export function accountGroups(rows) {
  return SOURCE_GROUPS
    .map((group) => ({ ...group, entries: rows.filter((row) => groupOf(row.source) === group.kind) }))
    .filter((group) => group.entries.length > 0);
}

export function AccountTables({ rows, activeId, onNavigate }) {
  return accountGroups(rows).map(({ kind, label, entries }) => (
    <SourceTable key={kind} {...{ kind, label, entries, activeId, onNavigate }} />
  ));
}

export function matchesAccount({ source, reading, agents }, needle) {
  return [sourceName(source), source.id, sourceCaption(source, reading), ...agents]
    .some((value) => value.toLocaleLowerCase('ru').includes(needle));
}

export function accountRows(scheme, catalog, status, nowMs) {
  const order = queueOrder(scheme);
  return (scheme?.sources || []).map((source) => {
    const reading = accountStatus(source, status?.sources);
    const usage = getSourceUsage(source, reading, nowMs);
    const reserve = accountReserve(reading, nowMs);
    const quotaGroups = Object.entries(reading?.quotaGroups || {}).map(([key, group]) => {
      const observed = getSourceUsage(source, { ...reading, ...group }, nowMs);
      const policy = accountReserve(group, nowMs);
      const exhausted = observed.exhausted || observed.percent === 100 || policy?.reason === 'exhausted';
      const blocked = exhausted || Boolean(policy?.blocked);
      const available = !blocked && (observed.percent !== null || observed.windows.some((window) => window.unlimited));
      const exhaustedUntil = group.exhaustedUntil ? observed.exhaustedUntil : null;
      const estimated = isEstimatedMark(group);
      const freesAt = groupFreesAt(exhaustedUntil, estimated, policy, observed);
      return { key, exhausted, blocked, available, exhaustedUntil, estimated, freesAt };
    });
    const cards = order.flatMap((executor, index) => (executor.source === source.id ? [{ executor, position: index + 1 }] : []));
    const leads = (scheme?.orchestrators || []).filter((lead) => lead.source === source.id);
    const agents = [...new Set([...cards.map((card) => card.executor), ...leads].map((item) => agentLabel(item.agent, catalog)))];
    const groupReset = usage.exhaustedUntil ? null : exhaustedGroupReset(quotaGroups);
    const resetAt = source.off ? null : usage.exhaustedUntil ?? groupReset?.at
      ?? (reserve?.blocked ? reserve.resetsAt : usage.tightest?.resetsAt);
    const balance = quotaReading(source, reading, usage, reserve, quotaGroups);
    const reset = resetLabel(resetAt, nowMs);
    const quota = quotaView(null, source, status?.sources, nowMs);
    const problem = problemState(source, reading, quota);
    return {
      source, reading, usage, agents, cards, leads, reserve, quotaGroups, balance, reset, quota, problem,
      resetTitle: formatShortDateTime(resetAt) || undefined,
      state: problem || accountState(source, balance, reset, reading, (groupReset?.estimated ?? quota.estimated) && resetAt),
    };
  });
}
