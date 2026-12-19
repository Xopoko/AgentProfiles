import React from 'react';
import { ArrowDownCircle, LoaderCircle, RefreshCw, Settings2 } from 'lucide-react';
import { agentLabel } from '../domain/catalog.js';
import { formatTimeHM, shortVersion } from '../domain/format.js';
import { RUNNERS } from '../domain/selection.js';
import { AgentGlyph } from './nodes/AgentGlyph.jsx';
import { useElapsedClock } from '../hooks/usePageVisible.js';
import { t } from '../i18n/index.js';

const SERVICE_NAMES = { get gateway() { return t('accounts.limitGateway'); }, strata: 'Strata', ollama: 'Ollama' };
const LEAD_AGENTS = new Set(['claude-code', 'codex']);
const DISPLAY_ORDER = ['claude-code', 'codex', 'antigravity', 'copilot', 'freehand', 'opencode', 'qwen'];

function updatedLabel(updatedAt, nowMs) {
  const seconds = Math.max(0, Math.floor((nowMs - updatedAt) / 1000));
  if (seconds < 10) return t('accounts.updatedNow');
  if (seconds < 60) return t('accounts.updatedSeconds', { seconds });
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return t('accounts.updatedMinutes', { minutes });
  return t('accounts.updatedAt', { time: formatTimeHM(updatedAt) });
}

export function StatusLine({ statusUpdatedAt, statusLoading, statusError, nowMs, onRefreshStatus }) {
  const clock = useElapsedClock(nowMs, Boolean(statusUpdatedAt && nowMs - statusUpdatedAt < 60_000));
  return (
    <div className="accounts-status">
      <p className="ap-row">
        <span>{statusUpdatedAt ? updatedLabel(statusUpdatedAt, clock) : t('accounts.loading')}</span>
        <button
          type="button"
          className="ap-link accounts-refresh"
          disabled={statusLoading}
          onClick={onRefreshStatus}
          data-testid="status-refresh"
        >
          <RefreshCw size={14} className={statusLoading ? 'accounts-spin' : undefined} aria-hidden="true" />
          {t('accounts.refreshLimits')}
        </button>
      </p>
      {statusError && <p className="accounts-message" data-tone="danger" role="alert">{t('accounts.statusError', { error: statusError })}</p>}
    </div>
  );
}

function gatewayDetails(gateway) {
  const requests = gateway.requests;
  if (requests && typeof requests === 'object') {
    return [
      typeof requests.anthropic === 'number' && t('accounts.anthropicRequests', { number: requests.anthropic }),
      requests.moved > 0 && t('accounts.gatewaySwitches', { number: requests.moved }),
      requests.local > 0 && t('accounts.gatewayLocal', { number: requests.local }),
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
      <h3 id="accounts-services">{t('accounts.services')}</h3>
      <ul aria-labelledby="accounts-services">
        {rows.map(({ id, name, up, details }) => (
          <li key={id} className="accounts-service" data-testid={'service-row-' + id}>
            <span className="ap-dot" data-up={up} aria-hidden="true" />
            <strong>{name}</strong>
            <span className="accounts-service-state">{up ? t('accounts.serviceUp') : t('accounts.serviceDown')}</span>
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
        {t('accounts.updateCheckFailed')}
        <span className="accounts-sr">: {update.error}</span>
      </span>
    );
  }
  if ((!update?.available && !busy) || !onUpdateAgent) return null;
  const target = shortVersion(update?.latest);
  const label = busy ? t('accounts.updatingAgent', { name })
    : target ? t('accounts.updateAgentTo', { name, version: target }) : t('accounts.updateAgent', { name });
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
      <span>{busy ? t('accounts.updating') : t('accounts.update')}</span>
    </button>
  );
}

function LeadControls({ id, name, records, onMutate, onEdit }) {
  if (!LEAD_AGENTS.has(id)) return null;
  if (!records.length) return <p className="accounts-lead accounts-muted">{t('accounts.primaryAgentMissing')}</p>;
  const enabled = records.some((lead) => !lead.off);
  return (
    <div className="accounts-lead">
      <span>{enabled ? t('accounts.primaryAgent') : t('accounts.primaryAgentOff')}</span>
      <button
        className="icon-btn"
        type="button"
        aria-label={t('accounts.primaryAgentSettings', { name })}
        title={t('accounts.primaryAgentSettings', { name })}
        onClick={() => onEdit('orchestrator', (records.find((lead) => !lead.off) || records[0]).id)}
      >
        <Settings2 size={16} aria-hidden="true" />
      </button>
      <button
        type="button"
        className="switch"
        role="switch"
        aria-label={t('accounts.runSubagentsFrom', { name })}
        title={enabled ? t('accounts.leadOnHint', { name }) : t('accounts.leadOffHint', { name })}
        aria-checked={enabled}
        data-testid={'lead-switch-' + id}
        onClick={() => onMutate(enabled ? t('accounts.leadTurnedOff', { name }) : t('accounts.leadTurnedOn', { name }), (draft) => {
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
      <h3 id="accounts-programs">{t('accounts.programs')}</h3>
      <ul aria-labelledby="accounts-programs">
        {entries.map(({ id, name, agent, records }) => {
          const installed = agent?.installed === true;
          const role = RUNNERS.has(id) ? installed && t('accounts.runsTasks') : t('accounts.noIntegration');
          const version = installed ? shortVersion(agent.version) || t('accounts.installed') : t('accounts.notInstalled');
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
          {t('accounts.repeatedLeads', { count: records.length, name })}
        </p>
      ))}
    </section>
  );
}
