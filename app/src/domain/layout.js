import { MarkerType } from '@xyflow/react';
import { getSourceUsage, usageToneColor } from './format.js';

export const CANVAS_PAD_X = 16;
export const CANVAS_PAD_Y = 16;
export const ORCH_W = 256;
export const ORCH_H = 128;
export const ORCH_GAP = 12;
export const RULES_W = 276;
export const RULES_MIN_H = 128;

export const EXEC_W = 256;
export const EXEC_H = 108;
export const EXEC_GAP = 12;
export const EXECS_PER_ROW = 4;

export const LEVEL_PAD_X = 12;
export const LEVEL_HEADER_H = 38;
export const LEVEL_PAD_B = 12;
export const LEVEL_GAP = 42;
export const MIN_LEVEL_W = 296;
export const ADD_LEVEL_H = 48;

export const SOURCE_W = 228;
export const SOURCE_GAP = 12;
export const MAIN_TO_SOURCES_GAP = 48;

export function estimateSourceHeight(source, sourceStatus) {
  let h = 58;
  if (source.kind === 'local') {
    h += 28;
  } else if (
    sourceStatus &&
    sourceStatus.ok !== false &&
    Array.isArray(sourceStatus.windows) &&
    sourceStatus.windows.length > 0
  ) {
    const primary = sourceStatus.windows.filter((w) => !w.group);
    const visibleWins = primary.length > 0 ? primary : sourceStatus.windows;
    h += visibleWins.length * 32;
    if (sourceStatus.resetCredits != null) h += 22;
    if (sourceStatus.exhaustedUntil && new Date(sourceStatus.exhaustedUntil).getTime() > Date.now()) {
      h += 24;
    }
  } else {
    h += 26;
  }
  if (source.kind === 'subscription') {
    h += 32;
  }
  return Math.ceil(h / 8) * 8;
}

export function matchProblemsToNodes(problems, scheme) {
  const map = new Map();
  if (!Array.isArray(problems) || !problems.length || !scheme) return map;

  const add = (nodeId, msg) => {
    if (!map.has(nodeId)) map.set(nodeId, []);
    map.get(nodeId).push(msg);
  };

  for (const item of problems) {
    const msg = typeof item === 'string' ? item : item?.message || String(item);
    const low = msg.toLowerCase();
    const targetId = typeof item === 'object' ? item?.id || item?.nodeId : null;

    if (targetId) add(targetId, msg);

    // Match explicit quoted source name first (e.g. «Источник «Codex» вошёл в тот же аккаунт, что Main…»)
    const quotedSource = /источник(?:а|у|ом|е)?\s+[«"]([^»"]+)[»"]/i.exec(msg);
    if (quotedSource) {
      const refName = quotedSource[1].trim().toLowerCase();
      let matched = false;
      for (const s of scheme.sources || []) {
        if (s.id.toLowerCase() === refName || (s.name && s.name.trim().toLowerCase() === refName)) {
          add(`source:${s.id}`, msg);
          matched = true;
        }
      }
      if (matched) continue;
    }

    for (const s of scheme.sources || []) {
      if (low.includes(s.id.toLowerCase()) || (s.name && low.includes(s.name.toLowerCase()))) {
        add(`source:${s.id}`, msg);
      }
    }
    for (const o of scheme.orchestrators || []) {
      if (low.includes(o.id.toLowerCase())) add(`orch:${o.id}`, msg);
    }
    for (const lvl of scheme.subagents?.levels || []) {
      if (low.includes(lvl.id.toLowerCase())) add(`level:${lvl.id}`, msg);
      for (const ex of lvl.executors || []) {
        if (low.includes(ex.id.toLowerCase())) add(`exec:${ex.id}`, msg);
      }
    }
    if (low.includes('правил') || low.includes('rules')) {
      add('rules', msg);
    }
  }
  return map;
}

export function computeLayout({
  scheme,
  status,
  catalog,
  selected,
  hovered = null,
  dragPreview = null,
  dropHover = null,
  problems = [],
  nowMs = Date.now(),
}) {
  if (!scheme) return { nodes: [], edges: [], meta: { levelRects: [], addLevelRect: null } };

  const sourcesById = new Map((scheme.sources || []).map((s) => [s.id, s]));
  const problemMap = matchProblemsToNodes(problems, scheme);
  const runningByExec = new Map();
  for (const run of status?.running || []) {
    if (!run?.executor) continue;
    runningByExec.set(run.executor, (runningByExec.get(run.executor) || 0) + 1);
  }

  const orchestrators = scheme.orchestrators || [];
  const levels = scheme.subagents?.levels || [];
  const rulesModels = scheme.rules?.models || [];
  const subagentsEnabled = scheme.subagents?.enabled !== false;

  const nodes = [];
  const edges = [];

  // 1. Top row: Orchestrators + Rules
  const visibleRuleRows = Math.min(Math.max(rulesModels.length, 1), 4);
  const rulesH = Math.max(RULES_MIN_H, 86 + visibleRuleRows * 24 + (rulesModels.length > 4 ? 18 : 0));
  const topRowH = Math.max(ORCH_H, rulesH);
  let cursorX = CANVAS_PAD_X;

  for (const orch of orchestrators) {
    const nodeId = `orch:${orch.id}`;
    const src = sourcesById.get(orch.source) || null;
    const isSel = selected?.type === 'orchestrator' && selected.id === orch.id;
    nodes.push({
      id: nodeId,
      type: 'orchestratorNode',
      position: { x: cursorX, y: CANVAS_PAD_Y },
      draggable: false,
      selectable: true,
      selected: isSel,
      zIndex: 10,
      width: ORCH_W,
      style: { width: ORCH_W },
      data: {
        orchestrator: orch,
        source: src,
        sourceStatus: src ? status?.sources?.[src.id] : null,
        catalog,
        isSelected: isSel,
        isDropHot: dropHover?.nodeId === nodeId && dropHover?.valid,
        isDropInvalid: dropHover?.nodeId === nodeId && !dropHover?.valid,
        problems: problemMap.get(nodeId) || [],
        nowMs,
      },
    });
    cursorX += ORCH_W + ORCH_GAP;
  }

  const rulesSelected = selected?.type === 'rules';
  nodes.push({
    id: 'rules',
    type: 'rulesNode',
    position: { x: cursorX, y: CANVAS_PAD_Y },
    draggable: false,
    selectable: true,
    selected: rulesSelected,
    zIndex: 10,
    width: RULES_W,
    style: { width: RULES_W },
    data: {
      rules: scheme.rules || { guide: '', models: [] },
      catalog,
      isSelected: rulesSelected,
      problems: problemMap.get('rules') || [],
    },
  });

  const topRowRight = cursorX + RULES_W;

  // 2. Levels & Executors (each level sized to its own cards with sensible min width)
  const effectiveSlotsByLevel = new Map();
  let placeholderNode = null;

  for (const lvl of levels) {
    let slots = (lvl.executors || []).map((ex) => ({ kind: 'exec', id: ex.id }));
    if (dragPreview?.kind === 'executor') {
      slots = slots.filter((s) => s.id !== dragPreview.executorId);
      if (dragPreview.targetLevelId === lvl.id) {
        const idx = Math.max(0, Math.min(dragPreview.targetIndex, slots.length));
        slots.splice(idx, 0, { kind: 'placeholder', id: `placeholder:${lvl.id}` });
      }
    }
    effectiveSlotsByLevel.set(lvl.id, slots);
  }

  const levelStartY = CANVAS_PAD_Y + topRowH + 46;
  let levelY = levelStartY;
  let widestLevelW = MIN_LEVEL_W;
  const levelRects = [];

  for (let li = 0; li < levels.length; li++) {
    const level = levels[li];
    const slots = effectiveSlotsByLevel.get(level.id) || [];
    const colsInLevel = Math.min(EXECS_PER_ROW, Math.max(slots.length, 1));
    const levelW = Math.max(
      MIN_LEVEL_W,
      LEVEL_PAD_X * 2 + colsInLevel * EXEC_W + (colsInLevel - 1) * EXEC_GAP
    );
    widestLevelW = Math.max(widestLevelW, levelW);

    const rows = Math.max(1, Math.ceil(Math.max(slots.length, 1) / EXECS_PER_ROW));
    const levelH = LEVEL_HEADER_H + rows * EXEC_H + (rows - 1) * EXEC_GAP + LEVEL_PAD_B;
    const levelNodeId = `level:${level.id}`;
    const isLevelSel = selected?.type === 'level' && selected.id === level.id;
    const activeCount = (level.executors || []).filter(
      (e) => !e.off && !sourcesById.get(e.source)?.off
    ).length;

    const isLevelTarget =
      (dragPreview?.kind === 'executor' && dragPreview.targetLevelId === level.id) ||
      (dropHover?.nodeId === levelNodeId && dropHover?.valid);

    const levelDropIndicator =
      dragPreview?.kind === 'level' && dragPreview.targetIndex === li
        ? 'before'
        : dragPreview?.kind === 'level' &&
            dragPreview.targetIndex === levels.length &&
            li === levels.length - 1
          ? 'after'
          : null;

    levelRects.push({
      id: level.id,
      index: li,
      nodeId: levelNodeId,
      x: CANVAS_PAD_X,
      y: levelY,
      w: levelW,
      h: levelH,
    });

    const isDraggedLevel = dragPreview?.kind === 'level' && dragPreview.levelId === level.id;
    const levelDragOffset = isDraggedLevel
      ? { x: dragPreview.dx || 0, y: (dragPreview.y ?? levelY) - levelY }
      : { x: 0, y: 0 };

    nodes.push({
      id: levelNodeId,
      type: 'levelNode',
      position: { x: CANVAS_PAD_X + levelDragOffset.x, y: levelY + levelDragOffset.y },
      draggable: true,
      dragHandle: '.level-drag-handle',
      selectable: true,
      selected: isLevelSel,
      zIndex: isDraggedLevel ? 40 : 1,
      width: levelW,
      height: levelH,
      style: { width: levelW, height: levelH },
      data: {
        level,
        index: li,
        totalLevels: levels.length,
        activeCount,
        totalCount: (level.executors || []).length,
        subagentsEnabled,
        isSelected: isLevelSel,
        isDragging: isDraggedLevel,
        isDropTarget: isLevelTarget,
        levelDropIndicator,
        problems: problemMap.get(levelNodeId) || [],
      },
    });

    const slotPos = new Map();
    slots.forEach((slot, idx) => {
      const col = idx % EXECS_PER_ROW;
      const row = Math.floor(idx / EXECS_PER_ROW);
      const x = CANVAS_PAD_X + LEVEL_PAD_X + col * (EXEC_W + EXEC_GAP);
      const y = levelY + LEVEL_HEADER_H + row * (EXEC_H + EXEC_GAP);
      if (slot.kind === 'placeholder') {
        placeholderNode = {
          id: slot.id,
          type: 'placeholderNode',
          position: { x, y },
          draggable: false,
          selectable: false,
          zIndex: 5,
          width: EXEC_W,
          height: EXEC_H,
          style: { width: EXEC_W, height: EXEC_H },
          data: {},
        };
      } else {
        slotPos.set(slot.id, { x, y });
      }
    });

    (level.executors || []).forEach((exec, origIdx) => {
      const execNodeId = `exec:${exec.id}`;
      const isDraggedExec = dragPreview?.kind === 'executor' && dragPreview.executorId === exec.id;
      const fallbackCol = origIdx % EXECS_PER_ROW;
      const fallbackRow = Math.floor(origIdx / EXECS_PER_ROW);
      const pos = isDraggedExec
        ? { x: dragPreview.x, y: dragPreview.y }
        : slotPos.get(exec.id) || {
            x: CANVAS_PAD_X + LEVEL_PAD_X + fallbackCol * (EXEC_W + EXEC_GAP),
            y: levelY + LEVEL_HEADER_H + fallbackRow * (EXEC_H + EXEC_GAP),
          };

      const src = sourcesById.get(exec.source) || null;
      const srcStatus = src ? status?.sources?.[src.id] : null;
      const isSel = selected?.type === 'executor' && selected.id === exec.id;

      nodes.push({
        id: execNodeId,
        type: 'executorNode',
        position: {
          x: pos.x + (isDraggedExec ? 0 : levelDragOffset.x),
          y: pos.y + (isDraggedExec ? 0 : levelDragOffset.y),
        },
        draggable: true,
        selectable: true,
        selected: isSel,
        zIndex: isDraggedExec ? 80 : isDraggedLevel ? 45 : 10,
        width: EXEC_W,
        height: EXEC_H,
        style: { width: EXEC_W, height: EXEC_H },
        data: {
          executor: exec,
          levelId: level.id,
          source: src,
          sourceStatus: srcStatus,
          catalog,
          runningCount: runningByExec.get(exec.id) || 0,
          subagentsEnabled,
          isSelected: isSel,
          isDragging: isDraggedExec,
          isDropHot: dropHover?.nodeId === execNodeId && dropHover?.valid,
          isDropInvalid: dropHover?.nodeId === execNodeId && !dropHover?.valid,
          problems: problemMap.get(execNodeId) || [],
          nowMs,
        },
      });
    });

    levelY += levelH + LEVEL_GAP;
  }

  // Ghost "+ Уровень" frame sized to widest level
  const addLevelY = levels.length ? levelY - LEVEL_GAP + 18 : levelY;
  const addLevelRect = {
    x: CANVAS_PAD_X,
    y: addLevelY,
    w: widestLevelW,
    h: ADD_LEVEL_H,
  };
  const isAddLevelHot =
    (dragPreview?.kind === 'executor' && dragPreview.targetLevelId === '__new__') ||
    (dropHover?.nodeId === 'add-level' && dropHover?.valid);

  nodes.push({
    id: 'add-level',
    type: 'addLevelNode',
    position: { x: addLevelRect.x, y: addLevelRect.y },
    draggable: false,
    selectable: false,
    zIndex: 2,
    width: addLevelRect.w,
    height: addLevelRect.h,
    style: { width: addLevelRect.w, height: addLevelRect.h },
    data: { isDropHot: isAddLevelHot },
  });

  // 3. Right column: Sources placed right after widest level with 48px gap
  const sourcesX = CANVAS_PAD_X + widestLevelW + MAIN_TO_SOURCES_GAP;
  let sourceY = sourcesX >= topRowRight + 24 ? CANVAS_PAD_Y : levelStartY;

  for (const src of scheme.sources || []) {
    const srcStatus = status?.sources?.[src.id] || null;
    const srcH = estimateSourceHeight(src, srcStatus);
    const nodeId = `source:${src.id}`;
    const isSel = selected?.type === 'source' && selected.id === src.id;
    nodes.push({
      id: nodeId,
      type: 'sourceNode',
      position: { x: sourcesX, y: sourceY },
      draggable: false,
      selectable: true,
      selected: isSel,
      zIndex: 10,
      width: SOURCE_W,
      style: { width: SOURCE_W },
      data: {
        source: src,
        sourceStatus: srcStatus,
        isSelected: isSel,
        problems: problemMap.get(nodeId) || [],
        nowMs,
      },
    });
    sourceY += srcH + SOURCE_GAP;
  }

  if (placeholderNode) {
    nodes.push(placeholderNode);
  }

  // 4. Task-flow edges (always visible)
  const firstActiveOrch = orchestrators.find((o) => !o.off) || orchestrators[0];
  if (levels.length > 0) {
    const l1Id = `level:${levels[0].id}`;
    for (const orch of orchestrators) {
      const inactive = !subagentsEnabled || Boolean(orch.off);
      const isPrimaryLabel = firstActiveOrch && orch.id === firstActiveOrch.id;
      edges.push({
        id: `edge:orch-l1:${orch.id}`,
        source: `orch:${orch.id}`,
        sourceHandle: 'bottom',
        target: l1Id,
        targetHandle: 'top',
        type: 'smoothstep',
        label: isPrimaryLabel ? 'задачи' : undefined,
        labelBgPadding: [6, 2],
        labelBgBorderRadius: 6,
        labelBgStyle: { fill: 'var(--surface)', stroke: 'var(--line)', strokeWidth: 1 },
        labelStyle: { fill: 'var(--text-2)', fontSize: 11, fontWeight: 500 },
        markerEnd: {
          type: MarkerType.ArrowClosed,
          width: 14,
          height: 14,
          color: inactive ? 'var(--line-strong)' : 'var(--edge-strong)',
        },
        style: {
          stroke: inactive ? 'var(--line-strong)' : 'var(--edge-strong)',
          strokeWidth: 1.5,
          strokeDasharray: inactive ? '4 4' : undefined,
          opacity: inactive ? 0.5 : 0.85,
        },
        zIndex: 3,
      });
    }
  }

  for (let i = 0; i < levels.length - 1; i++) {
    const inactive = !subagentsEnabled;
    edges.push({
      id: `edge:lvl:${levels[i].id}->${levels[i + 1].id}`,
      source: `level:${levels[i].id}`,
      sourceHandle: 'bottom',
      target: `level:${levels[i + 1].id}`,
      targetHandle: 'top',
      type: 'smoothstep',
      label: 'кончился usage',
      labelBgPadding: [7, 2],
      labelBgBorderRadius: 6,
      labelBgStyle: { fill: 'var(--surface)', stroke: 'var(--line)', strokeWidth: 1 },
      labelStyle: { fill: 'var(--text-3)', fontSize: 11, fontWeight: 500 },
      markerEnd: {
        type: MarkerType.ArrowClosed,
        width: 14,
        height: 14,
        color: inactive ? 'var(--line-strong)' : 'var(--edge-strong)',
      },
      style: {
        stroke: inactive ? 'var(--line-strong)' : 'var(--edge-strong)',
        strokeWidth: 1.5,
        strokeDasharray: inactive ? '4 4' : undefined,
        opacity: inactive ? 0.45 : 0.8,
      },
      zIndex: 3,
    });
  }

  // 5. Source edges: hidden by default; shown only for hovered/selected executor, orchestrator, or source
  const maybeAddSourceEdge = ({ id, sourceNodeId, sourceObj, isEntityOff, isEntityActive }) => {
    if (!sourceObj) return;
    const srcSelected = selected?.type === 'source' && selected.id === sourceObj.id;
    const srcHovered = hovered?.type === 'source' && hovered.id === sourceObj.id;
    if (!isEntityActive && !srcSelected && !srcHovered) return;

    const srcNodeId = `source:${sourceObj.id}`;
    const usage = getSourceUsage(sourceObj, status?.sources?.[sourceObj.id], nowMs);
    const off = Boolean(isEntityOff || sourceObj.off);
    const color = off ? 'var(--line-strong)' : usageToneColor(usage.tone);

    edges.push({
      id,
      source: sourceNodeId,
      sourceHandle: 'right',
      target: srcNodeId,
      targetHandle: 'left',
      type: 'default',
      style: {
        stroke: color,
        strokeWidth: 1.5,
        strokeDasharray: off ? '4 4' : undefined,
        opacity: off ? 0.6 : 0.95,
      },
      zIndex: 8,
    });
  };

  for (const orch of orchestrators) {
    const isEntityActive =
      (selected?.type === 'orchestrator' && selected.id === orch.id) ||
      (hovered?.type === 'orchestrator' && hovered.id === orch.id);
    maybeAddSourceEdge({
      id: `edge:orch-src:${orch.id}`,
      sourceNodeId: `orch:${orch.id}`,
      sourceObj: sourcesById.get(orch.source),
      isEntityOff: orch.off,
      isEntityActive,
    });
  }

  for (const lvl of levels) {
    for (const exec of lvl.executors || []) {
      const isEntityActive =
        (selected?.type === 'executor' && selected.id === exec.id) ||
        (hovered?.type === 'executor' && hovered.id === exec.id);
      maybeAddSourceEdge({
        id: `edge:exec-src:${exec.id}`,
        sourceNodeId: `exec:${exec.id}`,
        sourceObj: sourcesById.get(exec.source),
        isEntityOff: exec.off || !subagentsEnabled,
        isEntityActive,
      });
    }
  }

  return {
    nodes,
    edges,
    meta: { levelRects, addLevelRect },
  };
}

export function hitTestExecutorDrop(centerX, centerY, levelRects, addLevelRect, scheme, draggingExecId) {
  if (
    addLevelRect &&
    centerX >= addLevelRect.x - 20 &&
    centerX <= addLevelRect.x + addLevelRect.w + 20 &&
    centerY >= addLevelRect.y - 16 &&
    centerY <= addLevelRect.y + addLevelRect.h + 28
  ) {
    return { targetLevelId: '__new__', targetIndex: 0 };
  }

  for (const rect of levelRects) {
    if (
      centerX >= rect.x - 24 &&
      centerX <= rect.x + rect.w + 24 &&
      centerY >= rect.y - 18 &&
      centerY <= rect.y + rect.h + 18
    ) {
      const level = (scheme.subagents?.levels || []).find((l) => l.id === rect.id);
      const others = (level?.executors || []).filter((e) => e.id !== draggingExecId);
      const count = others.length;
      if (count === 0) return { targetLevelId: rect.id, targetIndex: 0 };

      const relX = centerX - (rect.x + LEVEL_PAD_X);
      const relY = centerY - (rect.y + LEVEL_HEADER_H);
      const row = Math.max(0, Math.floor(relY / (EXEC_H + EXEC_GAP)));
      const col = Math.max(0, Math.min(EXECS_PER_ROW, Math.floor((relX + EXEC_GAP / 2) / (EXEC_W + EXEC_GAP))));
      const idx = Math.max(0, Math.min(count, row * EXECS_PER_ROW + col));
      return { targetLevelId: rect.id, targetIndex: idx };
    }
  }
  return null;
}

export function hitTestLevelReorder(centerY, levelRects) {
  if (!levelRects.length) return 0;
  for (let i = 0; i < levelRects.length; i++) {
    const mid = levelRects[i].y + levelRects[i].h / 2;
    if (centerY < mid) return i;
  }
  return levelRects.length;
}
