import React, { useId, useRef, useState } from 'react';
import { Activity, ChevronRight, Clock3, LockKeyhole, Plus, Search, Settings2, SlidersHorizontal } from 'lucide-react';
import { SOURCE_KINDS, agentLabel, getMainLockState, inferModelVendor, modelLabel } from '../domain/catalog.js';
import { accountReserve, formatShortDate, formatShortDateTime, formatTimeHM, getSourceUsage, quotaPercent, windowLabel } from '../domain/format.js';
import { accountQuotaStatus } from './AccountBalance.jsx';
import { SourceGlyph, VendorGlyph } from './nodes/AgentGlyph.jsx';
import './AccountsViews.css';

const PROVIDERS = { openai: 'OpenAI', anthropic: 'Anthropic', google: 'Google', github: 'GitHub', openrouter: 'OpenRouter' };
const SOURCE_GROUPS = [
  { kind: 'subscription', label: 'Аккаунт' },
  { kind: 'api', label: 'Ключ API' },
  { kind: 'local', label: 'Сервер' },
];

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
  if (source.kind === 'local') {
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
    return { label: remaining + '%', remaining, tone: usage.tone };
  }
  if (usage.windows.some((window) => window.unlimited)) return { label: 'Без лимита', tone: 'ok' };
  return { label: 'Нет данных', tone: 'muted' };
}

function Gauge({ value, tone = 'ok' }) {
  return (
    <span className="accounts-gauge" data-tone={tone} aria-hidden="true">
      <span style={{ width: value + '%' }} />
    </span>
  );
}

function ReserveControl({ source, reserve, onSave }) {
  const stored = source.reservePercent || 0;
  const [preview, setPreview] = useState(null);
  const dragging = useRef(false);
  const heading = useId();
  const description = useId();
  const value = preview ?? stored;

  function commit(next) {
    setPreview(null);
    if (next !== stored) onSave(next);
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
        data-testid="source-reserve"
        style={{ '--reserve-fill': value + '%' }}
        onPointerDown={(event) => {
          dragging.current = true;
          event.currentTarget.setPointerCapture(event.pointerId);
        }}
        onPointerUp={(event) => {
          dragging.current = false;
          commit(event.currentTarget.valueAsNumber);
        }}
        onPointerCancel={() => {
          dragging.current = false;
          setPreview(null);
        }}
        onChange={(event) => {
          const next = event.target.valueAsNumber;
          if (dragging.current) setPreview(next);
          else commit(next);
        }}
      />
      <p id={description}>
        {value
          ? 'При остатке до порога или без свежих данных субагенты пропускают источник.'
          : 'Резерв для этого входа отключён.'}
      </p>
      {(reserve?.reason === 'threshold' || reserve?.reason === 'unknown') && (
        <p className="accounts-message" data-tone="warn">
          {reserve.reason === 'threshold' ? 'Достигнут личный резерв' : 'Нет свежих данных о лимите'}
        </p>
      )}
    </section>
  );
}

function QuotaDetails({ source, reading, usage, balance, now, catalog, reserve, quotaGroups }) {
  if (source.kind === 'local') {
    return (
      <section className="ap-section">
        <h3>Локальный сервер</h3>
        <p className="accounts-message" data-tone={balance.tone}>{balance.label}</p>
        {reading?.model && (
          <dl className="accounts-detail-list">
            <dt>Загруженная модель</dt>
            <dd>{reading.model}</dd>
          </dl>
        )}
      </section>
    );
  }
  const windows = usage.windows.filter((window) => window.unlimited || quotaPercent(window) !== null);
  const until = usage.exhaustedUntil ?? (reserve?.reason === 'exhausted' && !quotaGroups.length ? reserve.resetsAt : null);
  return (
    <section className="ap-section">
      <div className="ap-row accounts-between">
        <h3>Остаток лимита</h3>
        {reading?.plan && <span className="accounts-muted">{reading.plan}</span>}
      </div>
      {until && (
        <p className="accounts-message" data-tone="danger">
          Лимит исчерпан до {formatShortDateTime(until)}
        </p>
      )}
      {quotaGroups.map(({ key, exhaustedUntil }) => exhaustedUntil && (
        <p className="accounts-message" key={key} data-tone="danger">
          {key === 'gemini' ? 'Gemini' : 'Claude и GPT'} · лимит исчерпан до {formatShortDateTime(exhaustedUntil)}
        </p>
      ))}
      {windows.length ? windows.map((window, index) => {
        const used = quotaPercent(window);
        const reset = resetLabel(window.resetsAt, now);
        return (
          <div className="accounts-quota" key={window.name + ':' + (window.group || '') + ':' + index}>
            <div className="ap-row accounts-between">
              <span>{windowLabel(window.name, window.group) || 'Лимит'}</span>
              <strong>{window.unlimited ? 'Без лимита' : (100 - used) + '%'}</strong>
            </div>
            {used !== null && <Gauge value={100 - used} tone={used >= 100 ? 'danger' : used >= 80 ? 'warn' : 'ok'} />}
            {reset && <small>Сброс {reset}</small>}
          </div>
        );
      }) : !until && <p className="accounts-muted">{source.off ? 'Источник выключен.' : reserve?.reason === 'exhausted' ? 'Лимит исчерпан.' : 'Нет данных о лимитах.'}</p>}
      {Object.entries(reading?.models || {})
        .filter(([, state]) => state?.exhaustedUntil && new Date(state.exhaustedUntil).getTime() > now)
        .map(([model, state]) => (
          <div className="ap-row accounts-between accounts-model-limit" key={model}>
            <span>{modelLabel(model, catalog)}</span>
            <span data-tone="warn">До {formatShortDateTime(state.exhaustedUntil)}</span>
          </div>
        ))}
    </section>
  );
}

function SourceDetails({ row, rows, catalog, now, onMutate, onNavigate, onEdit }) {
  const { source, reading, usage, balance, models, leads, reserve, quotaGroups } = row;
  const lock = getMainLockState(source, reading);
  const showsReset = source.kind === 'subscription' && (source.vendor === 'openai' || Boolean(source.resets) || reading?.resetCredits != null);
  const aliases = (reading?.reserve?.accountSources || [])
    .filter((id) => id !== source.id)
    .map((id) => rows.find((item) => item.source.id === id)?.source)
    .filter(Boolean);
  const updateSource = (message, update) => onMutate(message, (draft) => {
    const entry = draft.sources.find((item) => item.id === source.id);
    if (entry) update(entry);
  });

  return (
    <aside className="ap-side" aria-label="Настройки источника">
      <div className="ap-side-title" data-testid="source-detail">
        <SourceGlyph source={source} size={29} />
        <h2 className="accounts-truncate" title={sourceName(source)}>{sourceName(source)}</h2>
        <span className="ap-grow" />
        <button className="icon-btn" type="button" aria-label="Параметры подключения" title="Параметры подключения" onClick={() => onEdit('source', source.id)}>
          <Settings2 size={18} />
        </button>
        <button
          className="switch"
          type="button"
          role="switch"
          aria-checked={!source.off}
          aria-label="Использовать источник"
          data-testid="source-enabled"
          onClick={() => updateSource(source.off ? 'Источник включён' : 'Источник выключен', (entry) => {
            if (entry.off) delete entry.off;
            else entry.off = true;
          })}
        />
      </div>
      <div className="ap-side-body">
        <QuotaDetails {...{ source, reading, usage, balance, now, catalog, reserve, quotaGroups }} />
        {source.kind === 'subscription' && (
          <ReserveControl source={source} reserve={balance.partial ? null : reserve} onSave={(value) => updateSource('Резерв изменён', (entry) => {
            if (value) entry.reservePercent = value;
            else delete entry.reservePercent;
          })} />
        )}
        {(aliases.length > 0 || showsReset) && (
          <section className="ap-section">
            {aliases.length > 0 && <h3>Общий лимит</h3>}
            {aliases.length > 0 && (
              <>
                <ul className="accounts-related">
                  {aliases.map((entry) => (
                    <li key={entry.id}>
                      <button type="button" className="ap-link" onClick={() => onNavigate('sources', entry.id)}>
                        {sourceName(entry)} <ChevronRight size={14} />
                      </button>
                    </li>
                  ))}
                </ul>
                {reading?.reserve?.percent > (source.reservePercent || 0) && (
                  <p>Для общего лимита действует резерв {reading.reserve.percent}%.</p>
                )}
              </>
            )}
            {lock.locked && <p className="ap-row accounts-lock"><LockKeyhole size={15} />{lock.hint}</p>}
            {reading?.resetCredits != null && !lock.locked && <p>Кредитов сброса {reading.resetCredits}</p>}
            {showsReset && (
              <div className="ap-row accounts-between accounts-control">
                <span>Автосброс</span>
                <button
                  className="switch"
                  type="button"
                  role="switch"
                  aria-checked={!lock.locked && Boolean(source.resets)}
                  disabled={lock.locked}
                  aria-label="Автосброс"
                  data-testid="source-autoreset"
                  onClick={() => updateSource('Автосброс изменён', (entry) => {
                    if (entry.resets) delete entry.resets;
                    else entry.resets = true;
                  })}
                />
              </div>
            )}
          </section>
        )}
        <section className="ap-section">
          <h3>Модели на схеме</h3>
          {models.length || leads.length ? (
            <ul className="accounts-related accounts-models">
              {models.map((model) => (
                <li key={model}>
                  <button type="button" className="accounts-model-link" onClick={() => onNavigate('models', model)}>
                    <VendorGlyph vendor={inferModelVendor(model, catalog)} size={19} />
                    <span>{modelLabel(model, catalog)}</span>
                    <ChevronRight size={15} />
                  </button>
                </li>
              ))}
              {leads.map((lead) => (
                <li key={lead.id}>
                  <button type="button" className="accounts-model-link" onClick={() => onEdit('orchestrator', lead.id)}>
                    <span>{agentLabel(lead.agent, catalog)}</span>
                    <small>Ведущий</small>
                    <ChevronRight size={15} />
                  </button>
                </li>
              ))}
            </ul>
          ) : <p className="accounts-muted">Источнику пока не назначены модели.</p>}
        </section>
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
        <tr><th scope="col">{label}</th><th scope="col">Агент</th><th scope="col">{local ? 'Состояние' : 'Осталось'}</th><th scope="col">{local ? '' : 'Сброс'}</th><th scope="col">{kind === 'subscription' ? 'Резерв' : ''}</th></tr>
      </thead>
      <tbody>
        {entries.map(({ source, reading, balance, agents, reset, resetTitle }) => (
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
            <td>
              <span className="accounts-balance" data-tone={balance.tone}>
                {balance.Icon && <balance.Icon size={15} />}
                {balance.remaining !== undefined && <Gauge value={balance.remaining} tone={balance.tone} />}
                {balance.label}
              </span>
            </td>
            <td className="accounts-secondary" title={resetTitle}>{reset || '—'}</td>
            <td>
              <div className="ap-row accounts-between">
                <span className="accounts-secondary">{source.kind === 'subscription' ? (reading?.reserve?.percent ?? source.reservePercent ?? 0) + '%' : '—'}</span>
                <ChevronRight size={15} className="accounts-chevron" aria-hidden="true" />
              </div>
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

export function SourcesView({ scheme, catalog, status, nowMs = Date.now(), sourceId, onNavigate, onMutate, onEdit, onAddSource }) {
  const [query, setQuery] = useState('');
  const executors = (scheme?.subagents?.levels || []).flatMap((level) => level.executors || []);
  const rows = (scheme?.sources || []).map((source) => {
    const reading = accountQuotaStatus(source, status?.sources);
    const usage = getSourceUsage(source, reading, nowMs);
    const reserve = accountReserve(reading, nowMs);
    const quotaGroups = Object.entries(reading?.quotaGroups || {}).map(([key, group]) => {
      const observed = getSourceUsage(source, { ...reading, ...group }, nowMs);
      const policy = accountReserve(group, nowMs);
      const exhausted = observed.exhausted || observed.percent === 100 || policy?.reason === 'exhausted';
      const blocked = exhausted || Boolean(policy?.blocked);
      const available = !blocked && (observed.percent !== null || observed.windows.some((window) => window.unlimited));
      return { key, exhausted, blocked, available, exhaustedUntil: observed.exhaustedUntil };
    });
    const assigned = executors.filter((ex) => ex.source === source.id);
    const leads = (scheme?.orchestrators || []).filter((lead) => lead.source === source.id);
    const agents = [...new Set([...assigned, ...leads].map((item) => agentLabel(item.agent, catalog)))];
    const models = [...new Set(assigned.map((ex) => ex.model).filter(Boolean))];
    const resetAt = source.off ? null : usage.exhaustedUntil ?? (reserve?.blocked ? reserve.resetsAt : usage.tightest?.resetsAt);
    return {
      source, reading, usage, agents, models, leads, reserve, quotaGroups,
      balance: quotaReading(source, reading, usage, reserve, quotaGroups),
      reset: resetLabel(resetAt, nowMs),
      resetTitle: formatShortDateTime(resetAt) || undefined,
    };
  });
  const selected = rows.find((row) => row.source.id === sourceId) || rows[0];
  const needle = query.trim().toLocaleLowerCase('ru');
  const filtered = rows.filter(({ source, reading, agents }) =>
    [sourceName(source), source.id, sourceCaption(source, reading), ...agents].some((value) => value.toLocaleLowerCase('ru').includes(needle)),
  );

  return (
    <div className="ap-page accounts-view" data-testid="sources-view">
      <div className="ap-main accounts-main">
        <div className="accounts-page-title">
          <h1>Источники</h1>
          <div className="accounts-tools">
            <label className="accounts-search">
              <Search size={16} aria-hidden="true" />
              <input
                type="search"
                placeholder="Поиск по аккаунтам и агентам"
                aria-label="Поиск по аккаунтам и агентам"
                value={query}
                onChange={(event) => setQuery(event.target.value)}
              />
            </label>
            <button type="button" className="ap-button accounts-add" aria-label="Добавить источник" title="Добавить источник" onClick={onAddSource}>
              <Plus size={18} />
            </button>
          </div>
        </div>
        {SOURCE_GROUPS.map(({ kind, label }) => (
          <SourceTable key={kind} {...{ kind, label, onNavigate }} entries={filtered.filter((row) => row.source.kind === kind)} activeId={selected?.source.id} />
        ))}
        {!filtered.length && <p className="accounts-empty">{needle ? 'Ничего не найдено.' : 'Нет настроенных источников.'}</p>}
      </div>
      {selected ? <SourceDetails key={selected.source.id} row={selected} rows={rows} now={nowMs} {...{ catalog, onMutate, onNavigate, onEdit }} /> : (
        <aside className="ap-side">
          <div className="ap-side-title"><SlidersHorizontal size={19} /><h2>Подключение</h2></div>
          <div className="ap-side-body">
            <section className="ap-section">Добавьте аккаунт, который будут использовать субагенты.</section>
          </div>
        </aside>
      )}
    </div>
  );
}
