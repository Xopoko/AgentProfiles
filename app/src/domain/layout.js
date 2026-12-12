// One coordinate system for the cards, routes and drag targets.
export const COLUMNS = 2;
export const GRID = { rail: 220, width: 416, height: 110, gap: 32, rowGap: 18, levelGap: 54, orchHeight: 120, lead: 71 };
export const COMPACT_GRID = { rail: 176, width: 364, height: 100, gap: 20, rowGap: 14, levelGap: 42, orchHeight: 108, lead: 52 };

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

function slotsFor(level, drag) {
  const slots = (level.executors || []).map((ex) => ex.id);
  if (drag?.kind !== 'executor') return slots;
  const from = slots.indexOf(drag.executorId);
  if (from >= 0) slots.splice(from, 1);
  if (drag.targetLevelId === level.id) slots.splice(drag.targetIndex, 0, null);
  return slots;
}

export function computeLayout({
  scheme, status, catalog, selected, hoveredSourceId, dragPreview, dropHover,
  problems = [], nowMs = Date.now(), grid = GRID,
}) {
  const sources = new Map((scheme.sources || []).map((s) => [s.id, s]));
  const problemMap = matchProblemsToNodes(problems, scheme);
  const running = new Map();
  for (const run of status?.running || []) {
    if (run?.executor) running.set(run.executor, (running.get(run.executor) || 0) + 1);
  }
  const { rail, width, height, gap, rowGap, levelGap, orchHeight, lead } = grid;
  const cardsWidth = COLUMNS * width + (COLUMNS - 1) * gap;
  const fullWidth = rail + cardsWidth;
  const orchestrators = scheme.orchestrators || [];
  const levels = scheme.subagents?.levels || [];
  const subagentsEnabled = scheme.subagents?.enabled !== false;
  const nodes = [];
  const levelRects = [];
  const outputs = [];
  const highlightedSource = selected?.type === 'source' ? selected.id : hoveredSourceId;

  function add(id, type, x, y, w, h, data, opts = {}) {
    nodes.push({
      id, type, position: { x, y }, width: w, height: h,
      draggable: false, selectable: false, zIndex: 10,
      data: {
        ...data,
        isDropHot: dropHover?.nodeId === id && dropHover.valid,
        isDropInvalid: dropHover?.nodeId === id && !dropHover.valid,
        problems: problemMap.get(id) || [],
      },
      ...opts,
    });
  }

  function agentData(entity, type) {
    const source = sources.get(entity.source);
    return {
      source, sourceStatus: status?.sources?.[entity.source], catalog, nowMs,
      isSelected: selected?.type === type && selected.id === entity.id,
      isLinked: Boolean(highlightedSource && entity.source === highlightedSource),
    };
  }

  // The model chain needs more room than a single model with an effort selector.
  const weights = orchestrators.map((o) => o.models?.length > 1 ? 2.15 : 1);
  const weight = weights.reduce((sum, w) => sum + w, 0);
  const topGap = gap - 4;
  const available = Math.max(cardsWidth - topGap * (orchestrators.length - 1), 0);
  let left = rail;
  orchestrators.forEach((orchestrator, i) => {
    const w = Math.max(232, Math.round(available * weights[i] / weight));
    const data = agentData(orchestrator, 'orchestrator');
    const connected = !orchestrator.off && Boolean(data.source) && !data.source.off;
    if (connected) outputs.push(left + w / 2);
    add(`orch:${orchestrator.id}`, 'orchestratorNode', left, 0, w, orchHeight,
      { ...data, orchestrator, connected });
    left += w + topGap;
  });

  const enabled = (ex) => !ex.off && sources.has(ex.source) && !sources.get(ex.source).off;
  const firstActive = subagentsEnabled && outputs.length
    ? levels.findIndex((level) => level.executors?.some(enabled))
    : -1;
  let y = orchestrators.length ? orchHeight + lead : 0;
  levels.forEach((level, index) => {
    const slots = slotsFor(level, dragPreview);
    const rows = Math.max(1, Math.ceil(slots.length / COLUMNS));
    const h = rows * height + (rows - 1) * rowGap;
    const nodeId = `level:${level.id}`;
    const moving = dragPreview?.kind === 'level' && dragPreview.levelId === level.id;
    const dx = moving ? dragPreview.dx : 0;
    const top = moving ? dragPreview.y : y;
    const activeCount = (level.executors || []).filter(enabled).length;
    const primary = index === firstActive;
    const isTarget = dragPreview?.kind === 'executor' && dragPreview.targetLevelId === level.id;
    const insertAt = dragPreview?.kind === 'level' ? dragPreview.targetIndex : null;
    const rect = { id: level.id, x: 0, y, w: fullWidth, h, grid, count: slots.length, primary };
    levelRects.push(rect);
    add(nodeId, 'levelNode', dx, top, fullWidth, h, {
      level, index, activeCount, totalCount: level.executors?.length || 0,
      subagentsEnabled, primary, isDragging: moving, rail, width, height, gap,
      vacancy: !dragPreview && slots.length < COLUMNS ? slots.length : null,
      isSelected: selected?.type === 'level' && selected.id === level.id,
      isDropTarget: isTarget || (dropHover?.nodeId === nodeId && dropHover.valid),
      levelDropIndicator: insertAt === index ? 'before'
        : insertAt === levels.length && index === levels.length - 1 ? 'after' : null,
    }, { draggable: true, dragHandle: '.level-drag-handle', zIndex: moving ? 40 : 1 });

    const slotX = (i) => rail + (i % COLUMNS) * (width + gap);
    const slotY = (i) => top + Math.floor(i / COLUMNS) * (height + rowGap);
    const placeholder = slots.indexOf(null);
    if (placeholder >= 0) {
      add(`placeholder:${level.id}`, 'placeholderNode', slotX(placeholder), slotY(placeholder), width, height, {});
    }
    (level.executors || []).forEach((executor) => {
      const isDragging = dragPreview?.kind === 'executor' && dragPreview.executorId === executor.id;
      const i = slots.indexOf(executor.id);
      const x = isDragging ? dragPreview.x : slotX(i) + dx;
      const cardY = isDragging ? dragPreview.y : slotY(i);
      add(`exec:${executor.id}`, 'executorNode', x, cardY, width, height, {
        ...agentData(executor, 'executor'), executor, levelId: level.id, isDragging,
        subagentsEnabled, primary, runningCount: running.get(executor.id) || 0,
        gateway: status?.services?.gateway,
      }, { draggable: true, zIndex: isDragging ? 80 : moving ? 45 : 10 });
    });
    y += h + levelGap;
  });

  const addLevelRect = { x: rail, y, w: cardsWidth, h: 44 };
  add('add-level', 'addLevelNode', rail, y, cardsWidth, 44,
    { dragTarget: dragPreview?.kind === 'executor' && dragPreview.targetLevelId === '__new__' });
  return {
    nodes,
    meta: {
      levelRects, addLevelRect, outputs, grid, hasOrchestrators: orchestrators.length > 0,
      width: Math.max(fullWidth, left - topGap), height: y + addLevelRect.h,
    },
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

      const { rail, width, height, gap, rowGap } = rect.grid;
      const row = Math.max(0, Math.floor((centerY - rect.y + rowGap / 2) / (height + rowGap)));
      const col = Math.round((centerX - rect.x - rail - width / 2) / (width + gap));
      const idx = row * COLUMNS + Math.max(0, Math.min(col, COLUMNS));
      return { targetLevelId: rect.id, targetIndex: Math.min(count, idx) };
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
