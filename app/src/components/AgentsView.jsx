import React from 'react';
import { ArrowDownCircle, ChevronRight, LoaderCircle, Network, Workflow } from 'lucide-react';
import { agentLabel, modelLabel } from '../domain/catalog.js';
import { shortVersion } from '../domain/format.js';
import { RUNNERS } from '../domain/selection.js';
import { AgentGlyph } from './nodes/AgentGlyph.jsx';
import './AccountsViews.css';

const LEADS = {
  'claude-code': {
    method: 'Модуль Claude Code',
    description: 'Модуль направляет поручения Claude Code исполнителям из схемы.',
  },
  codex: {
    method: 'Мост MCP',
    description: 'Codex использует мост MCP, чтобы запускать субагентов и получать их ответы.',
  },
};
const DISPLAY_ORDER = ['claude-code', 'codex', 'antigravity', 'copilot', 'opencode', 'qwen'];

function leadAgentId(lead) {
  if (lead.agent === 'claude-code' || lead.agent === 'claude' || lead.id === 'claude') return 'claude-code';
  if (lead.agent === 'codex' || lead.id === 'codex') return 'codex';
  return lead.agent;
}

function AgentUpdate({ agent, update, busy, onUpdateAgent }) {
  if (!agent?.installed || (!update?.available && !busy) || !onUpdateAgent) return null;
  const from = shortVersion(update?.current || agent.version);
  const target = shortVersion(update?.latest);
  const updates = target ? [from, target].filter(Boolean).join(' → ') : '';
  const label = busy ? 'Обновляю ' + agent.name : ['Обновить ' + agent.name, updates].filter(Boolean).join(' · ');
  return (
    <button
      type="button"
      className="accounts-update"
      disabled={busy}
      onClick={() => onUpdateAgent(agent.id, agent.name)}
      title={label}
      aria-label={label}
      data-testid={'agent-update-' + agent.id}
    >
      {busy ? <LoaderCircle size={16} className="accounts-spin" /> : <ArrowDownCircle size={16} />}
      <span>{busy ? 'Обновляю' : 'Обновить'}</span>
    </button>
  );
}

function AgentTable({ entries, onMutate, agentUpdates, updatingAgents, onUpdateAgent }) {
  return (
    <table className="accounts-table accounts-agent-table" aria-label="Возможности агентов">
      <colgroup><col /><col /><col /><col /></colgroup>
      <thead>
        <tr><th scope="col">Приложение</th><th scope="col">Запускает субагентов</th><th scope="col">Исполняет задачи</th><th scope="col">Подключение</th></tr>
      </thead>
      <tbody>
        {entries.map(({ id, name, agent, lead, leadCapability }) => {
          const runner = RUNNERS.has(id);
          const enabled = Boolean(lead && !lead.off);
          const installed = agent?.installed === true;
          return (
            <tr key={id} data-testid={'agent-row-' + id}>
              <td>
                <div className="accounts-identity">
                  <AgentGlyph agentId={id} size={26} />
                  <span>
                    <strong>{name}</strong>
                    {agent?.version && <small>{shortVersion(agent.version)}</small>}
                  </span>
                </div>
              </td>
              <td>
                {leadCapability && lead ? (
                  <div className="ap-row accounts-lead-switch">
                    <button
                      type="button"
                      className="switch"
                      role="switch"
                      aria-label={'Запуск субагентов из ' + name}
                      aria-checked={enabled}
                      data-testid={'lead-switch-' + lead.id}
                      onClick={() => onMutate(name + (enabled ? ' отключён от схемы' : ' подключён к схеме'), (draft) => {
                        const entry = draft.orchestrators.find((item) => item.id === lead.id);
                        if (!entry) return;
                        if (entry.off) delete entry.off;
                        else entry.off = true;
                      })}
                    />
                    <span>{enabled ? 'Включено' : 'Выключено'}</span>
                  </div>
                ) : <span className="accounts-muted">{leadCapability ? 'Вне схемы' : 'Не подтверждено'}</span>}
              </td>
              <td>
                <div className={'ap-row' + (runner && installed ? '' : ' accounts-muted')}>
                  {runner && installed && <span className="ap-dot" aria-hidden="true" />}
                  {runner ? (installed ? 'Доступно' : 'Не установлен') : 'Нет интеграции'}
                </div>
              </td>
              <td>
                <div className="accounts-install">
                  <span className="accounts-secondary">{leadCapability?.method || (runner ? 'CLI' : '—')}</span>
                  <AgentUpdate agent={agent} update={agentUpdates?.[id]} busy={updatingAgents?.has(id)} onUpdateAgent={onUpdateAgent} />
                </div>
              </td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}

function LeadDetails({ entries, scheme, catalog, onEdit, onNavigate }) {
  const sources = scheme?.sources || [];
  const localSources = new Map(sources.filter((source) => source.kind === 'local').map((source) => [source.id, source]));
  const localModels = new Map();
  for (const { executors } of scheme?.subagents?.levels || []) {
    for (const executor of executors || []) {
      const source = localSources.get(executor.source);
      if (source && executor.model && !executor.off && !source.off && RUNNERS.has(executor.agent)) {
        const key = [executor.model, executor.agent, executor.source].join(':');
        localModels.set(key, { executor, source });
      }
    }
  }
  return (
    <aside className="ap-side" aria-label="Ведущие агенты">
      <div className="ap-side-title"><Network size={20} /><h2>Ведущие агенты</h2></div>
      <div className="ap-side-body">
        <section className="ap-section">
          <h3>Кто может поручать работу</h3>
          <p>Наверху схемы находятся агенты с проверенным способом запуска субагентов через AgentProfiles.</p>
        </section>
        {entries.filter(({ leadCapability }) => leadCapability).map(({ id, name, lead, leadCapability }) => {
          const primaryModel = lead?.models?.find((row) => row.model && !row.off)?.model;
          return (
            <section className="ap-section" key={id}>
              <div className="ap-row accounts-lead-name">
                <AgentGlyph agentId={id} size={24} />
                <h3>{name}</h3>
                <span className="ap-grow" />
                {lead && (
                  <button
                    className="icon-btn"
                    type="button"
                    aria-label={'Параметры ' + name}
                    title={'Параметры ' + name}
                    onClick={() => onEdit('orchestrator', lead.id)}
                  >
                    <ChevronRight size={17} />
                  </button>
                )}
              </div>
              {primaryModel && (
                <dl className="accounts-detail-list">
                  <dt>Модель сессии</dt>
                  <dd>{modelLabel(primaryModel, catalog)}</dd>
                </dl>
              )}
              <p>{leadCapability.description}</p>
            </section>
          );
        })}
        {localModels.size > 0 && (
          <section className="ap-section">
            <h3>Локальные модели</h3>
            <ul className="accounts-related accounts-models">
              {[...localModels].map(([key, { executor, source }]) => (
                <li key={key}>
                  <button type="button" className="accounts-model-link" onClick={() => onNavigate('models', executor.model)}>
                    <AgentGlyph agentId={executor.agent} size={20} />
                    <span>{modelLabel(executor.model, catalog)}<small>{[agentLabel(executor.agent, catalog), source.name || source.id].join(' · ')}</small></span>
                    <ChevronRight size={15} />
                  </button>
                </li>
              ))}
            </ul>
          </section>
        )}
      </div>
      <div className="accounts-side-footer">
        <button type="button" className="ap-button accounts-full" onClick={() => onNavigate('graph')}>
          <Workflow size={17} /> К схеме
        </button>
      </div>
    </aside>
  );
}

export function AgentsView({ scheme, catalog, agentUpdates, updatingAgents, onUpdateAgent, onMutate, onEdit, onNavigate }) {
  const known = new Map((catalog?.agents || []).map((agent) => [agent.id, agent]));
  const leads = new Map((scheme?.orchestrators || []).map((lead) => [leadAgentId(lead), lead]));
  const entries = [...new Set([...DISPLAY_ORDER, ...known.keys()])].map((id) => ({
    id,
    agent: known.get(id),
    name: agentLabel(id, catalog),
    lead: leads.get(id),
    leadCapability: LEADS[id],
  }));

  return (
    <div className="ap-page accounts-view" data-testid="agents-view">
      <div className="ap-main accounts-main">
        <div className="accounts-page-title"><h1>Агенты</h1></div>
        <AgentTable {...{ entries, onMutate, agentUpdates, updatingAgents, onUpdateAgent }} />
      </div>
      <LeadDetails {...{ entries, scheme, catalog, onEdit, onNavigate }} />
    </div>
  );
}
