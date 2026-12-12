import React from 'react';
import { Plus } from 'lucide-react';
import { useCanvasActions } from '../CanvasContext.js';

export function AddLevelNode({ id, data }) {
  const actions = useCanvasActions();
  const isDropHot = data.isDropHot || data.dragTarget;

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
      className={`add-level-frame nodrag nopan ${isDropHot ? 'is-drop-hot' : ''}`}
      data-testid="add-level"
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
      onClick={(e) => {
        e.stopPropagation();
        actions?.onAddEmptyLevel();
      }}
    >
      <span><Plus size={18} /> Добавить уровень</span>
    </button>
  );
}

export function PlaceholderNode() {
  return <div className="exec-placeholder" aria-hidden="true" />;
}
