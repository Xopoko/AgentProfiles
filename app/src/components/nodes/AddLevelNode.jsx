import React from 'react';
import { Plus } from 'lucide-react';
import { useCanvasActions } from '../CanvasContext.js';

export function AddLevelNode({ id, data }) {
  const actions = useCanvasActions();
  const { isDropHot } = data;

  const handleDragOver = (e) => {
    if (!actions?.canAcceptLibraryDrag(e, { targetType: 'add-level' })) return;
    e.preventDefault();
    e.stopPropagation();
    actions.onLibraryDragHover(id, e, { targetType: 'add-level' });
  };

  const handleDragLeave = (e) => {
    e.stopPropagation();
    actions?.onLibraryDragLeave(id);
  };

  const handleDrop = (e) => {
    e.preventDefault();
    e.stopPropagation();
    actions?.onLibraryDrop(e, { targetType: 'add-level', nodeId: id, clientX: e.clientX, clientY: e.clientY });
  };

  return (
    <button
      type="button"
      className={`add-level-frame nodrag ${isDropHot ? 'is-drop-hot' : ''}`}
      data-testid="add-level"
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
      onClick={(e) => {
        e.stopPropagation();
        actions?.onAddEmptyLevel();
      }}
    >
      <Plus size={15} strokeWidth={2} />
      <span>Уровень</span>
      <span className="add-level-hint">перетащите исполнителя или агента</span>
    </button>
  );
}

export function PlaceholderNode() {
  return <div className="exec-placeholder" aria-hidden="true" />;
}
