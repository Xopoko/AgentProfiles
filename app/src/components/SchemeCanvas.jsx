import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ReactFlow,
  Background,
  BackgroundVariant,
  applyNodeChanges,
  useNodesInitialized,
  useReactFlow,
  useViewport,
} from '@xyflow/react';
import { Minus, Plus, Maximize2 } from 'lucide-react';
import { ExecutorNode } from './nodes/ExecutorNode.jsx';
import { LevelNode } from './nodes/LevelNode.jsx';
import { AddLevelNode, PlaceholderNode } from './nodes/AddLevelNode.jsx';
import { OrchestratorNode } from './nodes/OrchestratorNode.jsx';
import { RulesNode } from './nodes/RulesNode.jsx';
import { SourceNode } from './nodes/SourceNode.jsx';
import {
  computeLayout,
  hitTestExecutorDrop,
  hitTestLevelReorder,
  EXEC_W,
  EXEC_H,
} from '../domain/layout.js';

const VIEWPORT_STORAGE_KEY = 'orchestration.canvas.viewport.v1';
const DEFAULT_VIEWPORT = { x: 8, y: 8, zoom: 1 };

const NODE_TYPES = {
  executorNode: ExecutorNode,
  levelNode: LevelNode,
  addLevelNode: AddLevelNode,
  placeholderNode: PlaceholderNode,
  orchestratorNode: OrchestratorNode,
  rulesNode: RulesNode,
  sourceNode: SourceNode,
};

function readSavedViewport() {
  try {
    const raw = window.localStorage?.getItem(VIEWPORT_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (
      parsed &&
      typeof parsed.x === 'number' &&
      Number.isFinite(parsed.x) &&
      typeof parsed.y === 'number' &&
      Number.isFinite(parsed.y) &&
      typeof parsed.zoom === 'number' &&
      Number.isFinite(parsed.zoom) &&
      parsed.zoom >= 0.35 &&
      parsed.zoom <= 1.6
    ) {
      return { x: parsed.x, y: parsed.y, zoom: parsed.zoom };
    }
  } catch {
    // ignore storage failures
  }
  return null;
}

function writeSavedViewport(vp) {
  try {
    if (!vp) return;
    window.localStorage?.setItem(
      VIEWPORT_STORAGE_KEY,
      JSON.stringify({ x: Math.round(vp.x), y: Math.round(vp.y), zoom: Math.round(vp.zoom * 1000) / 1000 })
    );
  } catch {
    // ignore storage failures
  }
}

function hoveredFromNodeId(nodeId) {
  if (!nodeId) return null;
  if (nodeId.startsWith('exec:')) return { type: 'executor', id: nodeId.slice(5) };
  if (nodeId.startsWith('orch:')) return { type: 'orchestrator', id: nodeId.slice(5) };
  if (nodeId.startsWith('source:')) return { type: 'source', id: nodeId.slice(7) };
  return null;
}

export function SchemeCanvas({
  scheme,
  status,
  catalog,
  selected,
  dropHover,
  problems,
  focusNodeId,
  onClearSelection,
  onMoveExecutor,
  onMoveExecutorToNewLevel,
  onReorderLevel,
  nowMs,
}) {
  const reactFlow = useReactFlow();
  const { zoom } = useViewport();
  const nodesInitialized = useNodesInitialized();
  const [dragPreview, setDragPreview] = useState(null);
  const [hovered, setHovered] = useState(null);
  const [ready, setReady] = useState(false);

  const dragBaseRef = useRef(null);
  const dragLatestRef = useRef(null);
  const didInitialViewportRef = useRef(false);

  const layout = useMemo(
    () =>
      computeLayout({
        scheme,
        status,
        catalog,
        selected,
        hovered,
        dragPreview,
        dropHover,
        problems,
        nowMs,
      }),
    [scheme, status, catalog, selected, hovered, dragPreview, dropHover, problems, nowMs]
  );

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

  // Initial viewport: restore saved pan/zoom from localStorage or open at 100% anchored top-left
  useEffect(() => {
    if (!nodesInitialized || !scheme || didInitialViewportRef.current) return;
    didInitialViewportRef.current = true;
    const saved = readSavedViewport();
    reactFlow.setViewport(saved || DEFAULT_VIEWPORT, { duration: 0 });
    const id = requestAnimationFrame(() => setReady(true));
    return () => cancelAnimationFrame(id);
  }, [nodesInitialized, scheme, reactFlow]);

  // Smoothly pan to a requested node (e.g. clicking a topbar source usage chip)
  useEffect(() => {
    if (!focusNodeId) return;
    const node = layout.nodes.find((n) => n.id === focusNodeId);
    if (!node) return;
    const cx = node.position.x + (node.width || 228) / 2;
    const cy = node.position.y + 70;
    reactFlow.setCenter(cx, cy, { zoom: Math.max(0.85, Math.min(1, zoom)), duration: 180 });
  }, [focusNodeId]); // eslint-disable-line react-hooks/exhaustive-deps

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
        const cx = pos.x + EXEC_W / 2;
        const cy = pos.y + EXEC_H / 2;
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

  const handleFit = useCallback(() => {
    reactFlow.fitView({ padding: 0.06, duration: 180, maxZoom: 1 });
  }, [reactFlow]);

  const handleResetZoom = useCallback(() => {
    reactFlow.setViewport(DEFAULT_VIEWPORT, { duration: 160 });
    writeSavedViewport(DEFAULT_VIEWPORT);
  }, [reactFlow]);

  return (
    <div
      className={`canvas-shell ${dragPreview ? 'is-dragging-node' : ''}`}
      data-testid="scheme-canvas"
      data-ready={ready ? 'true' : 'false'}
    >
      <ReactFlow
        nodes={rfNodes}
        edges={layout.edges}
        nodeTypes={NODE_TYPES}
        defaultViewport={DEFAULT_VIEWPORT}
        onNodesChange={handleNodesChange}
        onNodeDragStart={handleNodeDragStart}
        onNodeDrag={handleNodeDrag}
        onNodeDragStop={handleNodeDragStop}
        onNodeMouseEnter={(_e, node) => {
          const next = hoveredFromNodeId(node.id);
          if (next) setHovered(next);
        }}
        onNodeMouseLeave={(_e, node) => {
          const left = hoveredFromNodeId(node.id);
          if (left) {
            setHovered((prev) =>
              prev && prev.type === left.type && prev.id === left.id ? null : prev
            );
          }
        }}
        onMoveEnd={(_e, vp) => {
          if (didInitialViewportRef.current) writeSavedViewport(vp);
        }}
        onPaneClick={onClearSelection}
        nodeDragThreshold={6}
        nodesConnectable={false}
        elementsSelectable={true}
        deleteKeyCode={null}
        selectionKeyCode={null}
        multiSelectionKeyCode={null}
        panOnDrag={true}
        zoomOnScroll={true}
        minZoom={0.35}
        maxZoom={1.6}
        proOptions={{ hideAttribution: true }}
      >
        <Background
          variant={BackgroundVariant.Dots}
          gap={20}
          size={1}
          color="var(--dot-color)"
        />
      </ReactFlow>

      <div className="canvas-controls" role="toolbar" aria-label="Масштаб схемы">
        <button
          type="button"
          className="icon-btn xs"
          onClick={() => reactFlow.zoomOut({ duration: 150 })}
          title="Отдалить"
          aria-label="Отдалить"
        >
          <Minus size={14} />
        </button>
        <button
          type="button"
          className="zoom-percent"
          onClick={handleResetZoom}
          title="Сбросить масштаб до 100%"
        >
          {Math.round(zoom * 100)}%
        </button>
        <button
          type="button"
          className="icon-btn xs"
          onClick={() => reactFlow.zoomIn({ duration: 150 })}
          title="Приблизить"
          aria-label="Приблизить"
        >
          <Plus size={14} />
        </button>
        <span className="controls-sep" aria-hidden="true" />
        <button
          type="button"
          className="icon-btn xs"
          onClick={handleFit}
          title="Вписать всю схему"
          aria-label="Вписать всю схему"
        >
          <Maximize2 size={13} />
        </button>
      </div>

      <div className="canvas-hints" aria-hidden="true">
        <span><kbd>Space</kbd> вкл/выкл</span>
        <span><kbd>Alt</kbd>+<kbd>↑↓</kbd> порядок</span>
        <span><kbd>Del</kbd> удалить</span>
      </div>
    </div>
  );
}
