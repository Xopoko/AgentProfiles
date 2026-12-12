import React from 'react';
import { AlertCircle, ChevronDown, Eye, PencilLine, Unplug } from 'lucide-react';
import { AgentGlyph } from './AgentGlyph.jsx';
import { useCanvasActions } from '../CanvasContext.js';
import { agentLabel, executorDisplayTitle, modelLabel, modelEfforts, TASK_SCOPES } from '../../domain/catalog.js';
import { runningBadgeText } from '../../domain/format.js';
import { executorStatus } from '../../domain/executorStatus.js';

export function ExecutorNode({ id, data }) {
  const actions = useCanvasActions();
  const {
    executor, source, sourceStatus, catalog, runningCount, subagentsEnabled, gateway,
    isSelected, isDragging, isDropHot, isDropInvalid, problems, nowMs, primary, isLinked,
  } = data;
  const status = executorStatus(executor, source, sourceStatus, nowMs, { subagentsEnabled, gateway });
  const title = executorDisplayTitle(executor, source, catalog);
  const agent = agentLabel(executor.agent, catalog);
  const efforts = modelEfforts(executor.model, executor.agent, catalog);
  const task = TASK_SCOPES.find((t) => t.id === executor.tasks && t.id !== 'all');
  const target = { targetType: 'executor', executor, source, levelId: data.levelId };
  const select = () => actions.onSelect({ type: 'executor', id: executor.id });
  const openSource = (event) => {
    event.stopPropagation();
    if (source) actions.onSelect({ type: 'source', id: source.id });
    else select();
  };

  return (
    <div
      className={[
        'rf-card exec-card', primary && 'primary', executor.off && 'is-off',
        !executor.off && status.kind === 'disabled' && 'is-muted',
        isSelected && 'is-selected', isLinked && 'is-linked', isDragging && 'is-dragging',
        isDropHot && 'is-drop-hot', isDropInvalid && 'is-drop-invalid', problems.length > 0 && 'has-problem',
      ].filter(Boolean).join(' ')}
      data-testid={`executor-${executor.id}`}
      data-executor-id={executor.id}
      data-off={executor.off ? 'true' : 'false'}
      data-status={status.kind}
      onDragOver={(event) => {
        if (!actions.canAcceptLibraryDrag(event, target)) return;
        event.preventDefault();
        actions.onLibraryDragHover(id, event, target);
      }}
      onDragLeave={() => actions.onLibraryDragLeave(id)}
      onDrop={(event) => {
        event.preventDefault();
        actions.onLibraryDrop(event, { ...target, nodeId: id, clientX: event.clientX, clientY: event.clientY });
      }}
      onClick={select}
    >
      <div className="exec-head">
        <AgentGlyph agentId={executor.agent} size={26} />
        <div className="exec-title-wrap" title={title}>
          <button type="button" className="exec-title" aria-label={title} onClick={(event) => {
            event.stopPropagation();
            select();
          }}>{agent}</button>
          {title !== agent && (
            <button type="button" className="exec-source nodrag nopan" onClick={openSource}
              title="Открыть источник">{source?.name || executor.source}</button>
          )}
        </div>
        {runningCount > 0 && <span className="running-badge">{runningBadgeText(runningCount)}</span>}
        {problems.length > 0 && (
          <span className="problem-mark" title={problems.join('\n')}><AlertCircle size={16} /></span>
        )}
        <button type="button" className="switch nodrag nopan" role="switch" aria-checked={!executor.off}
          aria-label={`${title}: вкл/выкл`}
          onClick={(event) => {
            event.stopPropagation();
            actions.onToggleExecutor(executor.id);
          }} />
      </div>
      <div className="exec-chips">
        <button type="button" className="chip nodrag nopan" title={`Модель по умолчанию: ${executor.model}`}
          onClick={(event) => {
            event.stopPropagation();
            actions.onOpenModelPicker(executor, event.currentTarget);
          }}>
          <span>{modelLabel(executor.model, catalog)}</span>
          <ChevronDown size={14} />
        </button>
        {(executor.effort || efforts.length > 0) && (
          <button type="button" className="chip effort nodrag nopan" title="Уровень рассуждения по умолчанию"
            onClick={(event) => {
              event.stopPropagation();
              actions.onOpenEffortPicker(executor, event.currentTarget);
            }}>
            <span>{executor.effort || 'Авто'}</span><ChevronDown size={14} />
          </button>
        )}
        {task && (
          <span className="task-badge" title={task.label} aria-label={task.label}>
            {task.id === 'writers' ? <PencilLine size={15} /> : <Eye size={16} />}
            <span>{task.id === 'writers' ? 'Для правок' : task.label}</span>
          </span>
        )}
        <button type="button" className={`exec-status nodrag nopan tone-${status.tone}`}
          title={status.title} onClick={openSource}>
          {status.kind === 'exhausted' ? <AlertCircle size={16} />
            : status.kind === 'offline' ? <Unplug size={16} /> : <span className="status-dot" />}
          {status.label}
        </button>
      </div>
    </div>
  );
}
