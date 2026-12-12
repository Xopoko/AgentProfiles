import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ReactFlow,
  Background,
  BackgroundVariant,
  applyNodeChanges,
  useStore,
  useReactFlow,
} from '@xyflow/react';
import { Minus, Plus, Hand, Keyboard, Scan, MousePointer2 } from 'lucide-react';
import { ExecutorNode } from './nodes/ExecutorNode.jsx';
import { LevelNode } from './nodes/LevelNode.jsx';
import { AddLevelNode, PlaceholderNode } from './nodes/AddLevelNode.jsx';
import { OrchestratorNode } from './nodes/OrchestratorNode.jsx';
import { Routes } from './Routes.jsx';
import './SchemeCanvas.css';
import {
  computeLayout,
  hitTestExecutorDrop,
  hitTestLevelReorder,
  GRID,
  COMPACT_GRID,
} from '../domain/layout.js';

const VIEWPORT_STORAGE_KEY = 'orchestration.canvas.viewport.v2';
const NODE_TYPES = {
  executorNode: ExecutorNode,
  levelNode: LevelNode,
  addLevelNode: AddLevelNode,
  placeholderNode: PlaceholderNode,
  orchestratorNode: OrchestratorNode,
};

function savedViewport(key) {
  try {
    const saved = JSON.parse(localStorage.getItem(VIEWPORT_STORAGE_KEY));
    if (saved?.key !== key) return null;
    const { x, y, zoom } = saved;
    if ([x, y, zoom].every(Number.isFinite) && zoom >= 0.25 && zoom <= 1.6) {
      return { x, y, zoom };
    }
  } catch {
    // The canvas also works when storage is disabled.
  }
  return null;
}

function rememberViewport(key, vp) {
  try {
    localStorage.setItem(VIEWPORT_STORAGE_KEY, JSON.stringify({ key, ...vp }));
  } catch {
    // Storage is optional.
  }
}

function frame(width, height, contentWidth, contentHeight, requestedZoom) {
  const pad = height < 750 ? 40 : 80;
  const zoom = requestedZoom ?? Math.max(0.25,
    Math.min((width - 32) / contentWidth, (height - pad) / contentHeight, 1.33));
  const free = width - contentWidth * zoom;
  return {
    x: Math.round(Math.max(16, free / 2 - 42 * zoom)),
    y: Math.round(Math.max(16, (height - contentHeight * zoom) / 2 + pad / 5)),
    zoom,
  };
}

export function SchemeCanvas({
  scheme,
  status,
  catalog,
  selected,
  dropHover,
  problems,
  hoveredSourceId,
  onHoverSource,
  onClearSelection,
  onMoveExecutor,
  onMoveExecutorToNewLevel,
  onReorderLevel,
  nowMs,
}) {
  const reactFlow = useReactFlow();
  const zoom = useStore((state) => state.transform[2]);
  const width = useStore((state) => state.width);
  const height = useStore((state) => state.height);
  const grid = width < 1040 || height < 810 ? COMPACT_GRID : GRID;
  const [hand, setHand] = useState(false);
  const [dragPreview, setDragPreview] = useState(null);
  const [ready, setReady] = useState(false);
  const dragBaseRef = useRef(null);
  const dragLatestRef = useRef(null);
  const previousFrame = useRef(null);

  const layout = useMemo(() => computeLayout({
    scheme, status, catalog, selected, hoveredSourceId, dragPreview,
    dropHover, problems, nowMs, grid,
  }), [scheme, status, catalog, selected, hoveredSourceId, dragPreview, dropHover, problems, nowMs, grid]);

  const layoutMetaRef = useRef(layout.meta);
  layoutMetaRef.current = layout.meta;

  const [rfNodes, setRfNodes] = useState(() => layout.nodes);

  // Sync controlled React Flow nodes from layout while preserving measured sizes & active drag state
  useEffect(() => {
    setRfNodes((prev) => {
      const prevMap = new Map(prev.map((n) => [n.id, n]));
      return layout.nodes.map((node) => {
        const old = prevMap.get(node.id);
        const isDragged = dragBaseRef.current?.nodeId === node.id;
        return {
          ...node,
          ...(old?.measured ? { measured: old.measured } : {}),
          dragging: isDragged ? Boolean(old?.dragging ?? true) : false,
          position: isDragged && old?.position ? old.position : node.position,
        };
      });
    });
  }, [layout.nodes]);

  // Keep the viewport steady while a drag placeholder temporarily changes the grid.
  const bounds = dragBaseRef.current?.meta || layout.meta;
  const frameKey = [width, height, bounds.width, bounds.height].join(':');
  const fit = useCallback((requestedZoom) => frame(width, height, bounds.width, bounds.height, requestedZoom),
    [width, height, bounds.width, bounds.height]);
  useEffect(() => {
    if (!width || !height || !reactFlow.viewportInitialized || previousFrame.current === frameKey) return;
    const saved = !previousFrame.current && savedViewport(frameKey);
    previousFrame.current = frameKey;
    reactFlow.setViewport(saved || fit());
    setReady(true);
  }, [width, height, reactFlow, frameKey, fit]);

  const findExecutorLocation = useCallback(
    (executorId) => {
      const levels = scheme?.subagents?.levels || [];
      for (const lvl of levels) {
        const idx = (lvl.executors || []).findIndex((e) => e.id === executorId);
        if (idx >= 0) return { levelId: lvl.id, index: idx };
      }
      return null;
    },
    [scheme]
  );

  const ensureDragBase = useCallback(
    (nodeId, position) => {
      if (dragBaseRef.current?.nodeId === nodeId) return dragBaseRef.current;
      if (!scheme) return null;

      if (nodeId.startsWith('exec:')) {
        const executorId = nodeId.slice(5);
        const loc = findExecutorLocation(executorId);
        if (!loc) return null;
        const base = {
          kind: 'executor',
          nodeId,
          executorId,
          origLevelId: loc.levelId,
          origIndex: loc.index,
          meta: layoutMetaRef.current,
        };
        dragBaseRef.current = base;
        return base;
      }

      if (nodeId.startsWith('level:')) {
        const levelId = nodeId.slice(6);
        const origIndex = (scheme.subagents?.levels || []).findIndex((l) => l.id === levelId);
        if (origIndex < 0) return null;
        const rect = layoutMetaRef.current.levelRects[origIndex];
        const base = {
          kind: 'level',
          nodeId,
          levelId,
          origIndex,
          origX: position?.x ?? rect?.x ?? 0,
          origH: rect?.h || 160,
          meta: layoutMetaRef.current,
        };
        dragBaseRef.current = base;
        return base;
      }

      return null;
    },
    [scheme, findExecutorLocation]
  );

  const computeDragTarget = useCallback(
    (base, pos) => {
      if (!base || !pos || !scheme) return null;
      if (base.kind === 'executor') {
        const cx = pos.x + base.meta.grid.width / 2;
        const cy = pos.y + base.meta.grid.height / 2;
        const hit = hitTestExecutorDrop(
          cx,
          cy,
          base.meta.levelRects,
          base.meta.addLevelRect,
          scheme,
          base.executorId
        );
        return {
          kind: 'executor',
          executorId: base.executorId,
          x: pos.x,
          y: pos.y,
          targetLevelId: hit ? hit.targetLevelId : null,
          targetIndex: hit ? hit.targetIndex : 0,
        };
      }
      if (base.kind === 'level') {
        const cy = pos.y + base.origH / 2;
        const targetIndex = hitTestLevelReorder(cy, base.meta.levelRects);
        return {
          kind: 'level',
          levelId: base.levelId,
          origIndex: base.origIndex,
          dx: (pos.x - base.origX) * 0.12,
          y: pos.y,
          targetIndex,
        };
      }
      return null;
    },
    [scheme]
  );

  const handleNodeDragStart = useCallback(
    (_event, node) => {
      const base = ensureDragBase(node.id, node.position);
      if (!base) return;
      const preview = computeDragTarget(base, node.position);
      if (preview) {
        dragLatestRef.current = preview;
        setDragPreview(preview);
      }
    },
    [ensureDragBase, computeDragTarget]
  );

  const handleNodesChange = useCallback(
    (changes) => {
      setRfNodes((prev) => applyNodeChanges(changes, prev));
      for (const ch of changes) {
        if (ch.type === 'position' && ch.dragging && ch.position) {
          const base = ensureDragBase(ch.id, ch.position);
          if (!base) continue;
          const preview = computeDragTarget(base, ch.position);
          if (preview) {
            dragLatestRef.current = preview;
            setDragPreview(preview);
          }
        }
      }
    },
    [ensureDragBase, computeDragTarget]
  );

  const handleNodeDrag = useCallback(
    (_event, node) => {
      const base = ensureDragBase(node.id, node.position);
      if (!base) return;
      const preview = computeDragTarget(base, node.position);
      if (preview) {
        dragLatestRef.current = preview;
        setDragPreview(preview);
      }
    },
    [ensureDragBase, computeDragTarget]
  );

  const handleNodeDragStop = useCallback(
    (_event, node) => {
      const base = dragBaseRef.current;
      const finalPreview = base ? computeDragTarget(base, node.position) || dragLatestRef.current : null;
      dragBaseRef.current = null;
      dragLatestRef.current = null;
      setDragPreview(null);

      if (!base || !finalPreview || base.nodeId !== node.id) return;

      if (base.kind === 'executor') {
        if (!finalPreview.targetLevelId) return;
        if (finalPreview.targetLevelId === '__new__') {
          onMoveExecutorToNewLevel(base.executorId);
          return;
        }
        if (
          finalPreview.targetLevelId !== base.origLevelId ||
          finalPreview.targetIndex !== base.origIndex
        ) {
          onMoveExecutor(base.executorId, finalPreview.targetLevelId, finalPreview.targetIndex);
        }
      } else if (base.kind === 'level') {
        const from = base.origIndex;
        let to = finalPreview.targetIndex;
        if (to > from) to -= 1;
        if (to !== from) {
          onReorderLevel(from, to);
        }
      }
    },
    [computeDragTarget, onMoveExecutor, onMoveExecutorToNewLevel, onReorderLevel]
  );

  const moveTo = (vp) => {
    rememberViewport(frameKey, vp);
    reactFlow.setViewport(vp, { duration: 150 });
  };

  return (
    <div
      className={`canvas-shell ${grid === COMPACT_GRID ? 'compact' : ''} ${hand ? 'pan-mode' : ''}`}
      data-testid="scheme-canvas"
      data-ready={ready ? 'true' : 'false'}
    >
      <ReactFlow
        nodes={rfNodes}
        nodeTypes={NODE_TYPES}
        onNodesChange={handleNodesChange}
        onNodeDragStart={handleNodeDragStart}
        onNodeDrag={handleNodeDrag}
        onNodeDragStop={handleNodeDragStop}
        onNodeMouseEnter={(_e, node) => onHoverSource(node.data.source?.id || null)}
        onNodeMouseLeave={() => onHoverSource(null)}
        onMoveEnd={(event, vp) => {
          if (event) rememberViewport(frameKey, vp);
        }}
        onPaneClick={hand ? undefined : onClearSelection}
        nodeDragThreshold={6}
        nodesConnectable={false}
        elementsSelectable={false}
        nodesFocusable={false}
        deleteKeyCode={null}
        selectionKeyCode={null}
        multiSelectionKeyCode={null}
        panActivationKeyCode={null}
        panOnDrag
        zoomOnScroll
        minZoom={0.25}
        maxZoom={1.6}
        proOptions={{ hideAttribution: true }}
      >
        <Background variant={BackgroundVariant.Dots} gap={21} size={1} color="var(--dot-color)" />
        <Routes meta={layout.meta} dragging={Boolean(dragPreview)} />
      </ReactFlow>

      <div className="canvas-controls canvas-tools" role="group" aria-label="Инструменты схемы">
        <button type="button" onClick={() => setHand(false)} aria-pressed={!hand} title="Выбор" aria-label="Выбор">
          <MousePointer2 size={19} />
        </button>
        <button type="button" onClick={() => setHand(true)} aria-pressed={hand} title="Перемещение холста" aria-label="Перемещение холста">
          <Hand size={18} />
        </button>
        <span className="controls-sep" />
        <button type="button" popoverTarget="scheme-keys" title="Горячие клавиши" aria-label="Горячие клавиши">
          <Keyboard size={19} />
        </button>
        <div className="canvas-hints" popover="auto" id="scheme-keys">
          <span><kbd>/</kbd> Поиск в библиотеке</span>
          <span><kbd>Space</kbd> Включить или выключить</span>
          <span><kbd>Alt + ↑ ↓</kbd> Сменить уровень</span>
          <span><kbd>Alt + ← →</kbd> Поменять порядок</span>
          <span><kbd>Del</kbd> Удалить исполнителя</span>
          <span><kbd>Ctrl + Z</kbd> Отменить</span>
          <span><kbd>Ctrl + Y</kbd> Повторить</span>
        </div>
      </div>
      <div className="canvas-controls canvas-zoom" role="group" aria-label="Масштаб схемы">
        <button type="button" onClick={() => reactFlow.zoomOut({ duration: 150 })}
          disabled={zoom <= 0.25} title="Отдалить" aria-label="Отдалить"><Minus size={17} /></button>
        <button type="button" className="zoom-percent" onClick={() => moveTo(fit(1))} title="Сбросить масштаб до 100%">
          {Math.round(zoom * 100)}%
        </button>
        <button type="button" onClick={() => reactFlow.zoomIn({ duration: 150 })}
          disabled={zoom >= 1.6} title="Приблизить" aria-label="Приблизить"><Plus size={17} /></button>
        <span className="controls-sep" />
        <button type="button" onClick={() => moveTo(fit())} title="Вписать всю схему" aria-label="Вписать всю схему">
          <Scan size={19} />
        </button>
      </div>
    </div>
  );
}
