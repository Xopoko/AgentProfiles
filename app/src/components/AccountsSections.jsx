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
          <RefreshCw size={15} className={statusLoading ? 'accounts-spin' : undefined} aria-hidden="true" />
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

// Services the accounts table does not already show: a local server account covers its own service.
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
      <h2 id="accounts-services">Службы</h2>
      <table className="accounts-table accounts-service-table" aria-labelledby="accounts-services">
        <colgroup><col /><col /><col /></colgroup>
        <thead>
          <tr><th scope="col">Служба</th><th scope="col">Состояние</th><th scope="col">Подробности</th></tr>
        </thead>
        <tbody>
          {rows.map(({ id, name, up, details }) => (
            <tr key={id} data-testid={'service-row-' + id}>
              <td><strong>{name}</strong></td>
              <td>
                <span className="ap-row accounts-service-state">
                  <span className="ap-dot" data-up={up} aria-hidden="true" />
                  {up ? 'Работает' : 'Не отвечает'}
                </span>
              </td>
              <td className="accounts-secondary">{details || '—'}</td>
            </tr>
          ))}
        </tbody>
      </table>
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
      {busy ? <LoaderCircle size={15} className="accounts-spin" /> : <ArrowDownCircle size={15} />}
      <span>{busy ? 'Обновляю' : 'Обновить'}</span>
    </button>
  );
}

function LeadCell({ id, name, records, onMutate, onEdit }) {
  if (!LEAD_AGENTS.has(id)) return <span className="accounts-muted">—</span>;
  if (!records.length) return <span className="accounts-muted">Не настроен</span>;
  const enabled = records.some((lead) => !lead.off);
  return (
    <div className="ap-row accounts-lead">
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
      <span>{enabled ? 'Включён' : 'Выключен'}</span>
      <button
        className="icon-btn"
        type="button"
        aria-label={'Параметры Primary Agent — ' + name}
        title={'Параметры Primary Agent — ' + name}
        onClick={() => onEdit('orchestrator', (records.find((lead) => !lead.off) || records[0]).id)}
      >
        <Settings2 size={17} />
      </button>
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
      <h2 id="accounts-programs">Программы</h2>
      <table className="accounts-table accounts-agent-table" aria-labelledby="accounts-programs">
        <colgroup><col /><col /><col /><col /></colgroup>
        <thead>
          <tr><th scope="col">Программа</th><th scope="col">Версия</th><th scope="col">Primary Agent</th><th scope="col">Субагенты</th></tr>
        </thead>
        <tbody>
          {entries.map(({ id, name, agent, records }) => {
            const installed = agent?.installed === true;
            const runner = RUNNERS.has(id);
            return (
              <tr key={id} data-testid={'agent-row-' + id}>
                <td>
                  <div className="accounts-identity">
                    <AgentGlyph agentId={id} size={24} />
                    <strong className="accounts-truncate">{name}</strong>
                  </div>
                </td>
                <td>
                  <div className="ap-row accounts-version">
                    <span className={installed ? 'accounts-secondary' : 'accounts-muted'}>
                      {installed ? shortVersion(agent.version) || 'Установлен' : 'Не установлен'}
                    </span>
                    <AgentUpdate {...{ id, name, agent, onUpdateAgent }} update={agentUpdates?.[id]} busy={updatingAgents?.has(id)} />
                  </div>
                </td>
                <td><LeadCell {...{ id, name, records, onMutate, onEdit }} /></td>
                <td className={runner && installed ? 'accounts-secondary' : 'accounts-muted'}>
                  {runner ? (installed ? 'Исполняет задачи' : 'Не установлен') : 'Нет интеграции'}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
      {repeated.map(({ id, name, records }) => (
        <p className="accounts-message" data-tone="warn" key={id}>
          В настройках {records.length} {pluralRu(records.length, 'запись', 'записи', 'записей')} Primary Agent для {name}, переключатель меняет все.
        </p>
      ))}
    </section>
  );
}
