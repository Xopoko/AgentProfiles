import React from 'react';
import { accountStatus } from '../domain/format.js';
import { queueExecutors } from '../domain/queue.js';
import { ExecutorInspector } from './ExecutorInspector.jsx';
import { GlobalInspector } from './GlobalInspector.jsx';
import { OrchestratorInspector } from './OrchestratorInspector.jsx';
import { RulesInspector } from './RulesInspector.jsx';
import { SourceInspector } from './SourceInspector.jsx';
import './InspectorPanel.css';

export function InspectorPanel({
  scheme,
  selected,
  catalog,
  status,
  problems,
  onClearSelection,
  onSelect,
  onMutate,
  onDuplicateExecutor,
  onDeleteExecutor,
  onDeleteSource,
  onCollapse,
  renderExecutorExtra,
  executorRole,
  nowMs,
}) {
  if (!scheme) return null;

  const isObject = (value) => value !== null && typeof value === 'object';
  const sources = (Array.isArray(scheme.sources) ? scheme.sources : []).filter(isObject);
  const orchestrators = (Array.isArray(scheme.orchestrators) ? scheme.orchestrators : []).filter(isObject);

  // Resolve selected entity
  let entity = null;
  if (selected?.type === 'executor') {
    const found = queueExecutors(scheme).find((e) => e.id === selected.id);
    if (found) entity = { type: 'executor', executor: found };
  } else if (selected?.type === 'orchestrator') {
    const found = orchestrators.find((o) => o.id === selected.id);
    if (found) entity = { type: 'orchestrator', orchestrator: found };
  } else if (selected?.type === 'source') {
    const found = sources.find((s) => s.id === selected.id);
    if (found) entity = { type: 'source', source: found };
  } else if (selected?.type === 'rules') {
    entity = { type: 'rules', rules: scheme.rules || { guide: '', models: [] } };
  }

  return (
    <aside className="inspector" aria-label="Инспектор" data-testid="inspector">
      {!entity && (
        <GlobalInspector
          scheme={scheme}
          problems={problems}
          onMutate={onMutate}
          onSelect={onSelect}
          onCollapse={onCollapse}
        />
      )}
      {entity?.type === 'executor' && (
        <ExecutorInspector
          key={entity.executor.id}
          executor={entity.executor}
          scheme={scheme}
          sources={sources}
          catalog={catalog}
          statuses={status?.sources}
          role={executorRole || null}
          nowMs={nowMs}
          onClose={onClearSelection}
          onSelect={onSelect}
          onMutate={onMutate}
          onDuplicate={() => onDuplicateExecutor(entity.executor.id)}
          onDelete={() => onDeleteExecutor(entity.executor.id)}
          extra={renderExecutorExtra?.(entity.executor)}
        />
      )}
      {entity?.type === 'orchestrator' && (
        <OrchestratorInspector
          key={entity.orchestrator.id}
          orchestrator={entity.orchestrator}
          sources={sources}
          catalog={catalog}
          onClose={onClearSelection}
          onMutate={onMutate}
        />
      )}
      {entity?.type === 'source' && (
        <SourceInspector
          source={entity.source}
          sourceStatus={accountStatus(entity.source, status?.sources) || null}
          scheme={scheme}
          onClose={onClearSelection}
          onMutate={onMutate}
          onDelete={() => onDeleteSource(entity.source.id)}
          nowMs={nowMs}
        />
      )}
      {entity?.type === 'rules' && (
        <RulesInspector
          rules={entity.rules}
          catalog={catalog}
          onClose={onClearSelection}
          onMutate={onMutate}
        />
      )}
    </aside>
  );
}
