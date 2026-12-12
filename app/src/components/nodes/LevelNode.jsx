import React from 'react';
import { GripVertical, AlertCircle, Plus } from 'lucide-react';
import { useCanvasActions } from '../CanvasContext.js';
import { pluralRu } from '../../domain/format.js';

export function LevelNode({ id, data }) {
  const actions = useCanvasActions();
  const {
    level, index, activeCount, totalCount, subagentsEnabled, isSelected, primary,
    isDropTarget, levelDropIndicator, problems, vacancy, rail, gap, width, height,
  } = data;
  const target = { targetType: 'level', level };
  const select = () => actions.onSelect({ type: 'level', id: level.id });
  const count = totalCount === 0 ? 'Пустой уровень'
    : totalCount === activeCount
      ? `${totalCount} ${pluralRu(totalCount, 'исполнитель', 'исполнителя', 'исполнителей')}`
      : `Включено ${activeCount} из ${totalCount}`;

  return (
    <div
      className={['level-frame', !subagentsEnabled && 'is-muted', primary && 'primary',
        isSelected && 'is-selected', isDropTarget && 'is-drop-hot', problems.length > 0 && 'has-problem',
      ].filter(Boolean).join(' ')}
      data-testid={`level-${level.id}`}
      data-level-id={level.id}
      data-level-index={index}
      onDragOver={(e) => {
        if (!actions.canAcceptLibraryDrag(e, target)) return;
        e.preventDefault();
        actions.onLibraryDragHover(id, e, target);
      }}
      onDragLeave={() => actions.onLibraryDragLeave(id)}
      onDrop={(e) => {
        e.preventDefault();
        actions.onLibraryDrop(e, { ...target, nodeId: id, clientX: e.clientX, clientY: e.clientY });
      }}
      onClick={select}
    >
      {levelDropIndicator && <div className={`level-drop-line is-${levelDropIndicator}`} />}
      <button type="button" className="level-header level-drag-handle" style={{ width: rail }}
        title="Открыть настройки уровня. Перетащите, чтобы изменить порядок">
        <GripVertical className="level-grip" size={16} />
        <span className="level-pin" />
        <span className="level-title">Уровень {index + 1}
          {problems.length > 0 && <span className="problem-mark" title={problems.join('\n')}><AlertCircle size={15} /></span>}
          <small>{subagentsEnabled ? count : 'Маршрут выключен'}</small>
        </span>
      </button>
      {vacancy !== null && (
        <button type="button" className="executor-slot nodrag nopan"
          style={{ left: rail + vacancy * (width + gap), width, height }}
          onClick={(event) => {
            event.stopPropagation();
            actions.onAddExecutor(level.id, event.currentTarget);
          }}>
          <Plus size={20} /> Добавить исполнителя
        </button>
      )}
    </div>
  );
}
