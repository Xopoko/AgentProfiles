import React from 'react';
import { ArrowDownCircle, LoaderCircle, RefreshCw, Settings2 } from 'lucide-react';
import { agentLabel } from '../domain/catalog.js';
import { pluralRu, shortVersion } from '../domain/format.js';
import { RUNNERS } from '../domain/selection.js';
import { AgentGlyph } from './nodes/AgentGlyph.jsx';

const SERVICE_NAMES = { gateway: 'Шлюз лимитов', strata: 'Strata', ollama: 'Ollama' };
const LEAD_AGENTS = new Set(['claude-code', 'codex']);
const DISPLAY_ORDER = ['claude-code', 'codex', 'antigravity', 'copilot', 'freehand', 'opencode', 'qwen'];

function agoLabel(updatedAt, nowMs) {
  const seconds = Math.max(0, Math.floor((nowMs - updatedAt) / 1000));
  if (seconds < 10) return 'только что';
  if (seconds < 60) return seconds + ' с назад';
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return minutes + ' мин назад';
  return 'в ' + new Date(updatedAt).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
}

export function StatusLine({ statusUpdatedAt, statusLoading, statusError, nowMs, onRefreshStatus }) {
  return (
    <div className="accounts-status">
      <p className="ap-row">
        <span>{statusUpdatedAt ? 'Обновлено ' + agoLabel(statusUpdatedAt, nowMs) : 'Загрузка…'}</span>
        <button
          type="button"
          className="ap-link accounts-refresh"
          disabled={statusLoading}
          onClick={onRefreshStatus}
          data-testid="status-refresh"
        >
          <RefreshCw size={14} className={statusLoading ? 'accounts-spin' : undefined} aria-hidden="true" />
          Обновить лимиты
        </button>
      </p>
      {statusError && <p className="accounts-message" data-tone="danger" role="alert">Не удалось обновить состояние: {statusError}</p>}
    </div>
  );
}

function gatewayDetails(gateway) {
  const requests = gateway.requests;
  if (requests && typeof requests === 'object') {
    return [
      typeof requests.anthropic === 'number' && 'запросов Anthropic: ' + requests.anthropic,
      requests.moved > 0 && 'переключений: ' + requests.moved,
      requests.local > 0 && 'локально: ' + requests.local,
    ].filter(Boolean).join(' · ');
  }
  return '';
}

// Services the account list does not already show: a local server account covers its own service.
function serviceRows(services, sources) {
  const shown = new Set(sources.filter((source) => source.kind === 'local').map((source) => source.vendor));
  const gateway = services.gateway || { up: false };
  const rows = [{ id: 'gateway', up: Boolean(gateway.up), details: gateway.up ? gatewayDetails(gateway) : gateway.error || '' }];
  for (const [id, value] of Object.entries(services)) {
    if (id === 'gateway' || shown.has(id)) continue;
    rows.push({ id, up: Boolean(value?.up), details: [value?.model, value?.family].filter(Boolean).join(' · ') });
  }
  return rows.map((row) => ({ ...row, name: SERVICE_NAMES[row.id] || row.id }));
}

export function ServicesSection({ status, sources }) {
  const rows = serviceRows(status?.services || {}, sources);
  return (
    <section className="accounts-section" aria-labelledby="accounts-services">
      <h3 id="accounts-services">Службы</h3>
      <ul aria-labelledby="accounts-services">
        {rows.map(({ id, name, up, details }) => (
          <li key={id} className="accounts-service" data-testid={'service-row-' + id}>
            <span className="ap-dot" data-up={up} aria-hidden="true" />
            <strong>{name}</strong>
            <span className="accounts-service-state">{up ? 'Работает' : 'Не отвечает'}</span>
            {details && <small>{details}</small>}
          </li>
        ))}
      </ul>
    </section>
  );
}

function AgentUpdate({ id, name, agent, update, busy, onUpdateAgent }) {
  if (!agent?.installed) return null;
  // A failed check is not "up to date": the version may be behind.
  if (update?.error && !update.available && !busy) {
    return (
      <span className="accounts-update-note" title={update.error} data-testid={'agent-check-' + id}>
        Не удалось проверить обновления
        <span className="accounts-sr">: {update.error}</span>
      </span>
    );
  }
  if ((!update?.available && !busy) || !onUpdateAgent) return null;
  const target = shortVersion(update?.latest);
  const label = busy ? 'Обновляю ' + name : 'Обновить ' + name + (target ? ' до ' + target : '');
  return (
    <button
      type="button"
      className="accounts-update"
      disabled={busy}
      onClick={() => onUpdateAgent(id, name)}
      title={update?.note && !busy ? `${label}. ${update.note}` : label}
      aria-label={label}
      data-testid={'agent-update-' + id}
    >
      {busy ? <LoaderCircle size={14} className="accounts-spin" /> : <ArrowDownCircle size={14} />}
      <span>{busy ? 'Обновляю' : 'Обновить'}</span>
    </button>
  );
}

function LeadControls({ id, name, records, onMutate, onEdit }) {
  if (!LEAD_AGENTS.has(id)) return null;
  if (!records.length) return <p className="accounts-lead accounts-muted">Primary Agent не настроен</p>;
  const enabled = records.some((lead) => !lead.off);
  return (
    <div className="accounts-lead">
      <span>Primary Agent{enabled ? '' : ' · выключен'}</span>
      <button
        className="icon-btn"
        type="button"
        aria-label={'Параметры Primary Agent — ' + name}
        title={'Параметры Primary Agent — ' + name}
        onClick={() => onEdit('orchestrator', (records.find((lead) => !lead.off) || records[0]).id)}
      >
        <Settings2 size={16} aria-hidden="true" />
      </button>
      <button
        type="button"
        className="switch"
        role="switch"
        aria-label={'Запускать субагентов из ' + name}
        title={enabled ? `Если выключить, ${name} будет выполнять поручения сам` : `Выключено — ${name} выполняет поручения сам`}
        aria-checked={enabled}
        data-testid={'lead-switch-' + id}
        onClick={() => onMutate(name + (enabled ? ' больше не запускает субагентов' : ' снова запускает субагентов'), (draft) => {
          for (const entry of draft.orchestrators || []) {
            if (entry.agent !== id) continue;
            if (enabled) entry.off = true;
            else delete entry.off;
          }
        })}
      />
    </div>
  );
}

export function ProgramsSection({ scheme, catalog, agentUpdates, updatingAgents, onUpdateAgent, onMutate, onEdit }) {
  const known = new Map((catalog?.agents || []).map((agent) => [agent.id, agent]));
  const orchestrators = scheme?.orchestrators || [];
  const entries = [...new Set([...DISPLAY_ORDER, ...known.keys()])].map((id) => ({
    id,
    agent: known.get(id),
    name: agentLabel(id, catalog),
    records: orchestrators.filter((lead) => lead.agent === id),
  }));
  const repeated = entries.filter(({ records }) => records.length > 1);

  return (
    <section className="accounts-section" aria-labelledby="accounts-programs">
      <h3 id="accounts-programs">Программы</h3>
      <ul aria-labelledby="accounts-programs">
        {entries.map(({ id, name, agent, records }) => {
          const installed = agent?.installed === true;
          const role = RUNNERS.has(id) ? installed && 'Исполняет задачи' : 'Нет интеграции';
          const version = installed ? shortVersion(agent.version) || 'Установлен' : 'Не установлен';
          return (
            <li key={id} className="accounts-program" data-installed={installed} data-testid={'agent-row-' + id}>
              <AgentGlyph agentId={id} size={24} />
              <div className="accounts-program-name">
                <strong className="accounts-truncate">{name}</strong>
                <small>{[version, role].filter(Boolean).join(' · ')}</small>
              </div>
              <AgentUpdate {...{ id, name, agent, onUpdateAgent }} update={agentUpdates?.[id]} busy={updatingAgents?.has(id)} />
              <LeadControls {...{ id, name, records, onMutate, onEdit }} />
            </li>
          );
        })}
      </ul>
      {repeated.map(({ id, name, records }) => (
        <p className="accounts-message" data-tone="warn" key={id}>
          В настройках {records.length} {pluralRu(records.length, 'запись', 'записи', 'записей')} Primary Agent для {name}, переключатель меняет все.
        </p>
      ))}
    </section>
  );
}
