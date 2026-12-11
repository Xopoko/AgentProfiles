import React from 'react';
import { Handle, Position } from '@xyflow/react';
import { GripVertical, AlertCircle } from 'lucide-react';
import { useCanvasActions } from '../CanvasContext.js';

export function LevelNode({ id, data }) {
  const actions = useCanvasActions();
  const {
    level,
    index,
    activeCount,
    totalCount,
    subagentsEnabled,
    isSelected,
    isDropTarget,
    levelDropIndicator,
    problems,
  } = data;

  const hasProblems = problems && problems.length > 0;

  const handleDragOver = (e) => {
    if (!actions?.canAcceptLibraryDrag(e, { targetType: 'level', level })) return;
    e.preventDefault();
    e.stopPropagation();
    actions.onLibraryDragHover(id, e, { targetType: 'level', level });
  };

  const handleDragLeave = (e) => {
    e.stopPropagation();
    actions?.onLibraryDragLeave(id);
  };

  const handleDrop = (e) => {
    e.preventDefault();
    e.stopPropagation();
    actions?.onLibraryDrop(e, { targetType: 'level', level, nodeId: id, clientX: e.clientX, clientY: e.clientY });
  };

  return (
    <div
      className={[
        'level-frame',
        !subagentsEnabled && 'is-muted',
        isSelected && 'is-selected',
        isDropTarget && 'is-drop-hot',
        hasProblems && 'has-problem',
      ]
        .filter(Boolean)
        .join(' ')}
      data-testid={`level-${level.id}`}
      data-level-id={level.id}
      data-level-index={index}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
      onClick={(e) => {
        e.stopPropagation();
        actions?.onSelect({ type: 'level', id: level.id });
      }}
    >
      {levelDropIndicator === 'before' && <div className="level-drop-line is-before" />}
      {levelDropIndicator === 'after' && <div className="level-drop-line is-after" />}

      <Handle type="target" position={Position.Top} id="top" className="rf-handle-hidden" />
      <Handle type="source" position={Position.Bottom} id="bottom" className="rf-handle-hidden" />

      <div className="level-header level-drag-handle" title="Тяните за заголовок, чтобы поменять уровни местами">
        <span className="level-grip" aria-hidden="true">
          <GripVertical size={14} />
        </span>
        <span className="level-num">{index + 1}</span>
        <span className="level-title">Уровень {index + 1}</span>
        <span className="level-meta">
          {totalCount === 0 ? 'пустой — перетащите агента' : `${activeCount} из ${totalCount} активны`}
        </span>
        {hasProblems && (
          <span className="problem-mark" title={problems.join('\n')}>
            <AlertCircle size={13} />
          </span>
        )}
      </div>
    </div>
  );
}
