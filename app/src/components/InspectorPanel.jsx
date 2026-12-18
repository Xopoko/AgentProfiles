import { t } from '../i18n/index.js';
import React, { useId } from 'react';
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
  executorRunning = 0,
  onEscape,
  nowMs,
}) {
  const headingId = useId();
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

  // Escape closes the panel where the view asks for it. A focused field goes first, so its
  // draft is written before the panel goes away.
  const keyDown = (event) => {
    if (event.key !== 'Escape' || event.defaultPrevented) return;
    event.preventDefault();
    if (event.currentTarget.contains(document.activeElement)) document.activeElement.blur();
    onEscape();
  };

  return (
    <aside
      className="inspector"
      aria-labelledby={entity?.type === 'source' ? undefined : headingId}
      aria-label={entity?.type === 'source' ? t('app.inspector') : undefined}
      data-testid="inspector"
      onKeyDown={onEscape ? keyDown : undefined}
    >
      {!entity && (
        <GlobalInspector
          status={status}
          scheme={scheme}
          problems={problems}
          headingId={headingId}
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
          running={executorRunning}
          headingId={headingId}
          nowMs={nowMs}
          onClose={onClearSelection}
          onSelect={onSelect}
          onMutate={onMutate}
          onDuplicate={() => onDuplicateExecutor(entity.executor.id)}
          onDelete={() => onDeleteExecutor(entity.executor.id)}
          extra={renderExecutorExtra?.(entity.executor)}
          tab={selected.tab}
          onTabChange={(tab) => onSelect({ ...selected, tab })}
        />
      )}
      {entity?.type === 'orchestrator' && (
        <OrchestratorInspector
          key={entity.orchestrator.id}
          orchestrator={entity.orchestrator}
          sources={sources}
          catalog={catalog}
          headingId={headingId}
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
          headingId={headingId}
          onClose={onClearSelection}
          onMutate={onMutate}
        />
      )}
    </aside>
  );
}
