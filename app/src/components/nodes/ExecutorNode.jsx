import React from 'react';
import { Handle, Position } from '@xyflow/react';
import { ChevronDown, AlertCircle } from 'lucide-react';
import { AgentGlyph } from './AgentGlyph.jsx';
import { useCanvasActions } from '../CanvasContext.js';
import { executorDisplayTitle, modelLabel, modelEfforts, TASK_SCOPES } from '../../domain/catalog.js';
import { getSourceUsage, runningBadgeText } from '../../domain/format.js';

export function ExecutorNode({ id, data }) {
  const actions = useCanvasActions();
  const {
    executor,
    source,
    sourceStatus,
    catalog,
    runningCount,
    subagentsEnabled,
    isSelected,
    isDragging,
    isDropHot,
    isDropInvalid,
    problems,
    nowMs,
  } = data;

  const isOff = Boolean(executor.off);
  const sourceOff = Boolean(source?.off);
  const effectiveOff = isOff || sourceOff || !subagentsEnabled;
  const usage = getSourceUsage(source, sourceStatus, nowMs);
  const title = executorDisplayTitle(executor, source, catalog);
  const efforts = modelEfforts(executor.model, executor.agent, catalog);
  const showEffort = Boolean(executor.effort) || efforts.length > 0;
  const taskBadge = executor.tasks && executor.tasks !== 'all'
    ? TASK_SCOPES.find((t) => t.id === executor.tasks)?.badge || executor.tasks
    : '';
  const hasProblems = problems && problems.length > 0;

  const handleDragOver = (e) => {
    if (!actions?.canAcceptLibraryDrag(e, { targetType: 'executor', executor, source })) return;
    e.preventDefault();
    e.stopPropagation();
    actions.onLibraryDragHover(id, e, { targetType: 'executor', executor, source });
  };

  const handleDragLeave = (e) => {
    e.stopPropagation();
    actions?.onLibraryDragLeave(id);
  };

  const handleDrop = (e) => {
    e.preventDefault();
    e.stopPropagation();
    actions?.onLibraryDrop(e, { targetType: 'executor', executor, source, nodeId: id });
  };

  return (
    <div
      className={[
        'rf-card exec-card',
        isOff && 'is-off',
        !isOff && effectiveOff && 'is-muted',
        isSelected && 'is-selected',
        isDragging && 'is-dragging',
        isDropHot && 'is-drop-hot',
        isDropInvalid && 'is-drop-invalid',
        hasProblems && 'has-problem',
      ]
        .filter(Boolean)
        .join(' ')}
      data-testid={`executor-${executor.id}`}
      data-executor-id={executor.id}
      data-off={isOff ? 'true' : 'false'}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
      onClick={(e) => {
        e.stopPropagation();
        actions?.onSelect({ type: 'executor', id: executor.id });
      }}
    >
      <Handle type="source" position={Position.Right} id="right" className="rf-handle-hidden" />

      <div className="exec-head">
        <AgentGlyph agentId={executor.agent} size={14} />
        <div className="exec-title-wrap" title={title}>
          <span className="exec-title">{title}</span>
        </div>
        <button
          type="button"
          className="switch sm nodrag nopan"
          role="switch"
          aria-checked={!isOff}
          aria-label={`${title}: вкл/выкл`}
          onClick={(e) => {
            e.stopPropagation();
            actions?.onToggleExecutor(executor.id);
          }}
        />
      </div>

      <div className="exec-chips">
        <button
          type="button"
          className="chip"
          title={`Модель по умолчанию: ${executor.model}`}
          onClick={(e) => {
            e.stopPropagation();
            actions?.onOpenModelPicker(executor, e.currentTarget);
          }}
        >
          <span>{modelLabel(executor.model, catalog)}</span>
          <ChevronDown size={11} className="caret" />
        </button>

        {showEffort && (
          <button
            type="button"
            className="chip chip-subtle"
            title="Effort по умолчанию"
            onClick={(e) => {
              e.stopPropagation();
              actions?.onOpenEffortPicker(executor, e.currentTarget);
            }}
          >
            <span>{executor.effort || 'умолч.'}</span>
            <ChevronDown size={11} className="caret" />
          </button>
        )}

        {taskBadge && <span className="task-badge">{taskBadge}</span>}
      </div>

      <div className="exec-foot">
        {usage.percent !== null ? (
          <div className="mini-meter" aria-hidden="true">
            <span
              className={`mini-meter-fill tone-${usage.tone}`}
              style={{ width: `${Math.max(2, usage.percent)}%` }}
            />
          </div>
        ) : (
          <span className={`foot-dot tone-${usage.tone}`} aria-hidden="true" />
        )}
        <span className={`exec-foot-text tone-${usage.tone}`} title={usage.summary}>
          {usage.summary}
        </span>
        {runningCount > 0 && (
          <span className="running-badge" title="Запущено сейчас">
            <span className="pulse-dot" aria-hidden="true" />
            {runningBadgeText(runningCount)}
          </span>
        )}
        {hasProblems && (
          <span className="problem-mark" title={problems.join('\n')}>
            <AlertCircle size={13} />
          </span>
        )}
      </div>
    </div>
  );
}
