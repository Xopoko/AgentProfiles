import React, { useId, useRef, useState } from 'react';
import { Activity, ChevronRight, Clock3, LockKeyhole, Plus } from 'lucide-react';
import { SOURCE_KINDS, agentLabel, getMainLockState, modelLabel } from '../domain/catalog.js';
import {
  accountStatus, accountReserve, formatShortDate, formatShortDateTime, formatTimeHM, getSourceUsage, quotaPercent,
} from '../domain/format.js';
import { isEstimatedMark, leftTone, quotaView } from '../domain/limits.js';
import { queueOrder } from '../domain/queue.js';
import { LimitBars } from './LimitBars.jsx';
import { DeleteSourceButton, SourceFields } from './SourceInspector.jsx';
import { AgentGlyph, ModelGlyph, SourceGlyph } from './nodes/AgentGlyph.jsx';
import { t, locale } from '../i18n/index.js';

const PROVIDERS = { openai: 'OpenAI', anthropic: 'Anthropic', google: 'Google', github: 'GitHub', openrouter: 'OpenRouter' };
const SOURCE_GROUPS = [
  { kind: 'subscription', get label() { return t('accounts.groupSubscriptions'); } },
  { kind: 'api', get label() { return t('accounts.groupKeys'); } },
  { kind: 'local', get label() { return t('accounts.groupServers'); } },
  { kind: 'other', get label() { return t('accounts.groupOther'); } },
];
// The core still routes to a source without a kind, so such a source stays visible.
const groupOf = (source) => (SOURCE_GROUPS.some((group) => group.kind === source.kind) ? source.kind : 'other');
// Problems that do not stop the account from taking tasks.
const QUIET_PROBLEMS = new Set(['usage-not-reported', 'no-usage-yet']);

export function sourceName(source) {
  return source.name || source.id;
}

export function sourceCaption(source, reading) {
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
  if (source.off === true) return { label: t('accounts.off'), tone: 'muted' };
  if (source.kind === 'local' && !usage.exhausted) {
    if (reading?.loaded === false) return { label: t('accounts.modelNotLoaded'), tone: 'warn' };
    if (reading?.ok === true) return { label: t('accounts.online'), tone: 'ok', Icon: Activity };
    if (reading?.ok === false) return { label: t('accounts.offline'), tone: 'danger' };
    return { label: t('accounts.noData'), tone: 'muted' };
  }
  if (quotaGroups.some((group) => group.blocked) && quotaGroups.some((group) => group.available)) {
    return { label: t('accounts.groupsLimited'), tone: 'warn', partial: true };
  }
  if (usage.exhausted || usage.percent === 100 || reserve?.reason === 'exhausted' || quotaGroups.some((group) => group.exhausted)) {
    return { state: 'exhausted', label: t('accounts.exhausted'), tone: 'danger', Icon: Clock3 };
  }
  if (reserve?.reason === 'threshold') return { state: 'reserved', label: t('accounts.reserved'), tone: 'warn', Icon: LockKeyhole };
  if (reserve?.reason === 'unknown') return { state: 'noFreshData', label: t('accounts.noFreshData'), tone: 'warn' };
  if (usage.percent !== null) {
    const remaining = 100 - usage.percent;
    return { label: remaining + '%', remaining, tone: leftTone(remaining) };
  }
  if (usage.windows.some((window) => window.unlimited)) return { state: 'unlimited', label: t('accounts.unlimited'), tone: 'ok' };
  return { label: t('accounts.noData'), tone: 'muted' };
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

function limitText(until, estimated) {
  return estimated
    ? t('accounts.limitExhaustedCheck', { time: formatTimeHM(until) })
    : t('accounts.limitExhaustedUntil', { time: formatShortDateTime(until) });
}

function groupLimitText(group, until, estimated) {
  return estimated
    ? t('accounts.groupExhaustedCheck', { group, time: formatTimeHM(until) })
    : t('accounts.groupExhaustedUntil', { group, time: formatShortDateTime(until) });
}

// One word on whether subagents can use the account now; the bars show how much is left.
function accountState(source, balance, reset, reading, checkAt) {
  if (source.off === true) return { tone: 'muted', label: t('accounts.off') };
  if (balance.partial) return { tone: 'warn', label: t('accounts.groupsLimited') };
  if (balance.state === 'exhausted') {
    if (checkAt) return { tone: 'danger', label: t('accounts.exhaustedCheck', { time: formatTimeHM(checkAt) }) };
    return { tone: 'danger', label: reset ? t('accounts.exhaustedUntil', { time: reset }) : t('accounts.exhausted') };
  }
  if (source.kind === 'local') return { tone: balance.tone, label: balance.label };
  if (balance.state === 'reserved') return { tone: 'warn', label: t('accounts.reserved'), title: t('accounts.reservedHint') };
  if (balance.state === 'noFreshData') return { tone: 'warn', label: t('accounts.noFreshData') };
  if (balance.remaining !== undefined || balance.state === 'unlimited') return { tone: 'ok', label: t('accounts.available') };
  return { tone: 'muted', label: t('accounts.noData'), title: reading?.error || undefined };
}

// A failed reading the core explained: the label is the one the queue shows.
function problemState(source, reading, quota) {
  if (source.off || source.kind === 'local' || !reading?.problem || quota.rows?.length || quota.kind === 'exhausted') return null;
  return {
    tone: quota.tone || (QUIET_PROBLEMS.has(reading.problem) ? 'muted' : 'danger'),
    label: quota.label,
    title: reading.error || undefined,
  };
}

const isCodexAccount = (source) => source.kind === 'subscription' && source.vendor === 'openai';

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
  if (lock.isMainName) return t('accounts.lockMain');
  if (reading?.mainAccount === true) return t('accounts.lockShared');
  return t('accounts.lockUnknown');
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
        <h3 id={heading}>{t('accounts.keepForSelf')}</h3>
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
          ? t('accounts.reserveHint', { percent: applied })
          : t('accounts.reserveNone')}
      </p>
      {origin && origin.percent > value && (
        <p className="accounts-message" data-tone={origin.shared ? undefined : 'warn'}>
          {origin.shared
            ? t('accounts.reserveShared', { percent: origin.percent, names: origin.names })
            : t('accounts.reserveUnverified', { percent: origin.percent, names: origin.names })}
        </p>
      )}
      {(reserve?.reason === 'threshold' || reserve?.reason === 'unknown') && (
        <p className="accounts-message" data-tone="warn">
          {reserve.reason === 'threshold' ? t('accounts.reserveReached') : t('accounts.reserveNoData')}
        </p>
      )}
    </section>
  );
}

function QuotaDetails({ source, reading, usage, balance, now, catalog, reserve, quotaGroups, quota, aliases, onNavigate, onLogin }) {
  const login = !source.off && isCodexAccount(source) && onLogin
    && ['not-logged-in', 'home-missing'].includes(reading?.problem);
  const detail = !login && !source.off && reading?.ok === false && reading.error
    && reading.error.replace(/\.$/, '').toLowerCase() !== String(quota.label).toLowerCase() ? reading.error : '';
  if (source.kind === 'local') {
    return (
      <section className="ap-section">
        <h3>{t('accounts.localServer')}</h3>
        <p className="accounts-message" data-tone={balance.tone}>
          {usage.exhausted && !source.off ? limitText(usage.exhaustedUntil, quota.estimated) : balance.label}
        </p>
        {detail && <p className="accounts-muted accounts-detail">{detail}</p>}
        {reading?.model && (
          <dl className="accounts-detail-list">
            <dt>{t('accounts.loadedModel')}</dt>
            <dd>{reading.model}</dd>
          </dl>
        )}
      </section>
    );
  }
  const until = usage.exhaustedUntil ?? (reserve?.reason === 'exhausted' && !quotaGroups.length ? reserve.resetsAt : null);
  return (
    <section className="ap-section">
      <h3>{t('accounts.limitLeft')}</h3>
      {until && (
        <p className="accounts-message" data-tone="danger">
          {limitText(until, quota.estimated)}
        </p>
      )}
      {quotaGroups.map(({ key, exhaustedUntil, estimated }) => exhaustedUntil && (
        <p className="accounts-message" key={key} data-tone="danger">
          {groupLimitText(key === 'gemini' ? 'Gemini' : t('accounts.claudeAndGpt'), exhaustedUntil, estimated)}
        </p>
      ))}
      {(quota.rows?.length > 0 || !until) && <LimitBars quota={quota} size="regular" className="accounts-limits" />}
      {detail && <p className="accounts-muted accounts-detail">{detail}</p>}
      {login && (
        <button type="button" className="ap-button accounts-login" onClick={() => onLogin(source)}>{t('accounts.signInWith', { service: 'ChatGPT' })}</button>
      )}
      {Object.entries(reading?.models || {})
        .filter(([, state]) => state?.exhaustedUntil && new Date(state.exhaustedUntil).getTime() > now)
        .map(([model, state]) => (
          <div className="ap-row accounts-between accounts-model-limit" key={model}>
            <span>{modelLabel(model, catalog)}</span>
            <span data-tone="warn">
              {isEstimatedMark(state)
                ? limitText(state.exhaustedUntil, true)
                : t('accounts.until', { time: formatShortDateTime(state.exhaustedUntil) })}
            </span>
          </div>
        ))}
      {aliases.length > 0 && (
        <div className="ap-row accounts-shared">
          <span>{t('accounts.sharedWith')}</span>
          {aliases.map((entry) => (
            <button key={entry.id} type="button" className="ap-link" onClick={() => onNavigate('accounts', entry.id)}>
              {sourceName(entry)} <ChevronRight size={14} aria-hidden="true" />
            </button>
          ))}
        </div>
      )}
    </section>
  );
}

/** The settings of one account; the panel around it owns the title. */
export function AccountDetails({ row, rows, scheme, catalog, now, onMutate, onNavigate, onEdit, onLogin, onAddAgent }) {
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
  const canAdd = Boolean(onAddAgent) && source.kind !== 'api' && !source.off;

  const updateSource = (message, update) => onMutate(message, (draft) => {
    const entry = draft.sources.find((item) => item.id === source.id);
    if (entry) update(entry);
  });

  return (
    <>
      <div className="ap-row accounts-between accounts-take">
        <span>{t('accounts.takeTasks')}</span>
        <button
          className="switch"
          type="button"
          role="switch"
          aria-checked={!source.off}
          aria-label={t('accounts.takeTasksLabel')}
          data-testid="source-enabled"
          onClick={() => updateSource(source.off ? t('accounts.accountOn') : t('accounts.accountOff'), (entry) => {
            if (entry.off) delete entry.off;
            else entry.off = true;
          })}
        />
      </div>
      <QuotaDetails {...{ source, reading, usage, balance, now, catalog, reserve, quotaGroups, quota, aliases, onNavigate, onLogin }} />
      <section className="ap-section">
        <h3>{t('accounts.subagents')}</h3>
        {cards.length || leads.length ? (
          <ul className="accounts-models">
            {cards.map(({ executor, position }) => (
              <li key={executor.id}>
                <button type="button" className="accounts-model-link" onClick={() => onNavigate('executor', executor.id)}>
                  <ModelGlyph modelId={executor.model} agentId={executor.agent} size={19} catalog={catalog} />
                  <span>
                    {modelLabel(executor.model, catalog)}
                    <small>{agentLabel(executor.agent, catalog)} · {executor.off ? t('accounts.subagentOff') : t('accounts.queuePosition', { position })}</small>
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
                    <small>{lead.off ? t('accounts.primaryAgentOff') : t('accounts.primaryAgent')}</small>
                  </span>
                  <ChevronRight size={15} aria-hidden="true" />
                </button>
              </li>
            ))}
          </ul>
        ) : (
          <p className="accounts-muted">
            {canAdd ? t('accounts.addSubagentHint')
              : source.kind === 'api' ? t('accounts.keySubagentsUnavailable') : t('accounts.noSubagents')}
          </p>
        )}
        {canAdd && (
          <button type="button" className="ap-button accounts-add-agent" onClick={() => onAddAgent(source.id)} data-testid="source-add-agent">
            <Plus size={16} aria-hidden="true" /> {t('accounts.addSubagent')}
          </button>
        )}
      </section>
      {source.kind === 'subscription' && (
        <ReserveControl
          source={source}
          reserve={balance.partial ? null : reserve}
          origin={reserveOrigin(row, rows)}
          onSave={(value) => updateSource(t('accounts.reserveChanged'), (entry) => {
            if (value) entry.reservePercent = value;
            else delete entry.reservePercent;
          })}
        />
      )}
      {showsReset && (
        <section className="ap-section">
          <div className="ap-row accounts-between">
            <div className="ap-row accounts-heading-note">
              <h3 id={resetHeading}>{t('accounts.autoReset')}</h3>
              {credits !== null && (
                <span className="accounts-muted">{t('accounts.credits', { count: credits })}</span>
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
              onClick={() => updateSource(source.resets ? t('accounts.autoResetOff') : t('accounts.autoResetOn'), (entry) => {
                if (entry.resets) delete entry.resets;
                else entry.resets = true;
              })}
            />
          </div>
          {lock.locked
            ? <p id={resetHint} className="ap-row accounts-lock"><LockKeyhole size={15} aria-hidden="true" />{lockText(lock, reading)}</p>
            : <p id={resetHint}>{t('accounts.autoResetHint')}</p>}
          {lock.locked && source.resets && !source.off && (
            <p className="accounts-message" data-tone="danger">{t('accounts.turnOffAutoReset')}</p>
          )}
        </section>
      )}
      <section className="ap-section">
        <h3>{t('accounts.connection')}</h3>
        {onLogin && source.kind === 'subscription' && ['anthropic', 'google', 'github'].includes(source.vendor) && (
          <button type="button" className="ap-button accounts-login" onClick={() => onLogin(source)}>
            {t('accounts.signInWith', { service: source.vendor === 'anthropic' ? 'Claude' : PROVIDERS[source.vendor] })}
          </button>
        )}
        <SourceFields source={source} onMutate={onMutate} />
        <div className="accounts-delete">
          <DeleteSourceButton
            used={cards.length + leads.length}
            onDelete={() => {
              onMutate(t('accounts.accountDeleted', { name: sourceName(source) }), (draft) => {
                draft.sources = draft.sources.filter((item) => item.id !== source.id);
              });
              onNavigate('accounts', null);
            }}
          />
        </div>
      </section>
    </>
  );
}

function AccountRow({ row, onNavigate }) {
  const { source, reading, balance, agents, quota, state, problem } = row;
  const local = source.kind === 'local';
  const open = () => onNavigate('accounts', source.id);
  const caption = [sourceCaption(source, reading), ...agents].filter(Boolean).join(' · ');
  return (
    <li className="accounts-source-row" data-testid={'source-row-' + source.id} onClick={open}>
      <SourceGlyph source={source} size={26} />
      <div className="accounts-source-main">
        <button
          type="button"
          className="accounts-source-open"
          data-account={source.id}
          onClick={(event) => {
            event.stopPropagation();
            open();
          }}
        >
          <strong className="accounts-truncate" title={sourceName(source)}>{sourceName(source)}</strong>
          <ChevronRight size={15} aria-hidden="true" />
        </button>
        <div className="accounts-source-meta">
          <small className="accounts-truncate" title={caption}>{caption}</small>
          <span className="accounts-state" data-tone={state.tone} title={state.title}>
            {balance.Icon && !problem && state.tone !== 'ok' && <balance.Icon size={13} aria-hidden="true" />}
            {state.label}
          </span>
        </div>
        {local
          ? reading?.model && <small className="accounts-truncate" title={reading.model}>{reading.model}</small>
          : quota.kind !== 'off' && !problem && <LimitBars quota={quota} />}
      </div>
    </li>
  );
}

/** Accounts grouped by how they connect, empty groups left out. */
export function AccountList({ rows, onNavigate }) {
  return SOURCE_GROUPS.map(({ kind, label }) => {
    const entries = rows.filter((row) => groupOf(row.source) === kind);
    if (!entries.length) return null;
    return (
      <section className="accounts-group" key={kind}>
        <h3 id={'accounts-group-' + kind}>{label}</h3>
        <ul aria-labelledby={'accounts-group-' + kind}>
          {entries.map((row) => <AccountRow key={row.source.id} row={row} onNavigate={onNavigate} />)}
        </ul>
      </section>
    );
  });
}

export function matchesAccount({ source, reading, agents }, needle) {
  return [sourceName(source), source.id, sourceCaption(source, reading), ...agents]
    .some((value) => value.toLocaleLowerCase(locale()).includes(needle));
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
