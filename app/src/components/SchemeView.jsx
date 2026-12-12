import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { PanelRightOpen } from 'lucide-react';
import { ReactFlowProvider } from '@xyflow/react';
import { LibraryPanel } from './LibraryPanel.jsx';
import { SchemeCanvas } from './SchemeCanvas.jsx';
import { InspectorPanel } from './InspectorPanel.jsx';
import { PickerPopover, DropAgentPopover } from './Popovers.jsx';
import { CanvasActionsContext } from './CanvasContext.js';
import {
  agentLabel,
  checkModelCompatibility,
  checkSourceCompatibility,
  defaultEffortFor,
  defaultModelFor,
  makeUniqueId,
  modelEfforts,
  modelLabel,
} from '../domain/catalog.js';

export function SchemeView({
  scheme,
  schemeSource,
  catalog,
  status,
  problems,
  selected,
  inspectorCollapsed,
  libCollapsed,
  onToggleLibrary,
  onToggleInspector,
  onSelect,
  onClearSelection,
  onMutate,
  onNotify,
  onUndo,
  onRedo,
  nowMs,
  agentUpdates,
  updatingAgents,
  onUpdateAgent,
}) {
  const [hoveredSourceId, setHoveredSourceId] = useState(null);
  const [pickerPopover, setPickerPopover] = useState(null);
  const [dropDraft, setDropDraft] = useState(null);
  const [dropHover, setDropHover] = useState(null);
  const activeLibDragRef = useRef(null);

  // Close popovers on Escape, handle keyboard shortcuts on selected entity
  useEffect(() => {
    const onKeyDown = (e) => {
      const tag = e.target?.tagName;
      const inInput = tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || e.target?.isContentEditable;

      if (e.key === 'Escape') {
        if (pickerPopover || dropDraft) {
          setPickerPopover(null);
          setDropDraft(null);
          return;
        }
        if (!inInput && selected) {
          onClearSelection();
        }
        return;
      }

      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z' && !inInput) {
        e.preventDefault();
        if (e.shiftKey) onRedo();
        else onUndo();
        return;
      }
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'y' && !inInput) {
        e.preventDefault();
        onRedo();
        return;
      }

      if (inInput || !scheme || pickerPopover || dropDraft) return;

      if ((e.key === 'Delete' || e.key === 'Backspace') && selected?.type === 'executor') {
        e.preventDefault();
        handleDeleteExecutor(selected.id);
        return;
      }

      if (e.key === ' ' && selected && !e.target?.closest?.('button:not(.exec-title, .orch-title)')) {
        if (selected.type === 'executor') {
          e.preventDefault();
          handleToggleExecutor(selected.id);
        } else if (selected.type === 'orchestrator') {
          e.preventDefault();
          handleToggleOrchestrator(selected.id);
        } else if (selected.type === 'source') {
          e.preventDefault();
          onMutate('Состояние источника изменено', (draft) => {
            const s = draft.sources.find((x) => x.id === selected.id);
            if (!s) return;
            if (s.off) delete s.off;
            else s.off = true;
          });
        }
        return;
      }

      if (e.altKey && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
        const delta = e.key === 'ArrowUp' ? -1 : 1;
        if (selected?.type === 'level') {
          e.preventDefault();
          const levels = scheme.subagents?.levels || [];
          const idx = levels.findIndex((l) => l.id === selected.id);
          if (idx >= 0 && idx + delta >= 0 && idx + delta < levels.length) {
            handleReorderLevel(idx, idx + delta);
          }
        } else if (selected?.type === 'executor') {
          e.preventDefault();
          const levels = scheme.subagents?.levels || [];
          const li = levels.findIndex((l) => (l.executors || []).some((ex) => ex.id === selected.id));
          if (li >= 0 && li + delta >= 0 && li + delta < levels.length) {
            handleMoveExecutor(selected.id, levels[li + delta].id, (levels[li + delta].executors || []).length);
          }
        }
        return;
      }

      if (e.altKey && (e.key === 'ArrowLeft' || e.key === 'ArrowRight') && selected?.type === 'executor') {
        const delta = e.key === 'ArrowLeft' ? -1 : 1;
        const levels = scheme.subagents?.levels || [];
        const lvl = levels.find((l) => (l.executors || []).some((ex) => ex.id === selected.id));
        if (!lvl) return;
        const idx = lvl.executors.findIndex((ex) => ex.id === selected.id);
        if (idx + delta >= 0 && idx + delta < lvl.executors.length) {
          e.preventDefault();
          handleMoveExecutor(selected.id, lvl.id, idx + delta);
        }
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  });

  const handleToggleExecutor = useCallback(
    (executorId) => {
      let msg = 'Исполнитель обновлён';
      onMutate(
        () => msg,
        (draft) => {
          for (const lvl of draft.subagents.levels) {
            const ex = lvl.executors.find((e) => e.id === executorId);
            if (ex) {
              const name = agentLabel(ex.agent, catalog);
              if (ex.off) {
                delete ex.off;
                msg = `${name} включён`;
              } else {
                ex.off = true;
                msg = `${name} выключен`;
              }
              return;
            }
          }
        }
      );
    },
    [onMutate, catalog]
  );

  const handleToggleOrchestrator = useCallback(
    (orchId) => {
      let msg = 'Оркестратор обновлён';
      onMutate(
        () => msg,
        (draft) => {
          const o = draft.orchestrators.find((x) => x.id === orchId);
          if (!o) return;
          const isCodex = o.agent === 'codex' || o.id === 'codex';
          if (o.off) {
            delete o.off;
            msg = isCodex ? 'Codex подключён (MCP-мост добавлен)' : `${agentLabel(o.agent, catalog)} включён`;
          } else {
            o.off = true;
            msg = isCodex ? 'Codex отключён (MCP-мост убран)' : `${agentLabel(o.agent, catalog)} выключен`;
          }
        }
      );
    },
    [onMutate, catalog]
  );

  const handleToggleOrchestratorModel = useCallback(
    (orchId, modelIdx) => {
      let msg = 'Цепочка обновлена';
      onMutate(
        () => msg,
        (draft) => {
          const o = draft.orchestrators.find((x) => x.id === orchId);
          if (!o?.models?.[modelIdx]) return;
          const m = o.models[modelIdx];
          const label = modelLabel(m.model, catalog);
          if (m.off) {
            delete m.off;
            msg = `${label} возвращена в цепочку`;
          } else {
            m.off = true;
            msg = `${label} убрана из цепочки`;
          }
        }
      );
    },
    [onMutate, catalog]
  );

  const handleReorderOrchestratorModel = useCallback(
    (orchId, fromIdx, toIdx) => {
      onMutate('Порядок цепочки моделей изменён', (draft) => {
        const o = draft.orchestrators.find((x) => x.id === orchId);
        if (!o?.models) return;
        const [moved] = o.models.splice(fromIdx, 1);
        o.models.splice(toIdx, 0, moved);
      });
    },
    [onMutate]
  );

  const handleMoveExecutor = useCallback(
    (executorId, targetLevelId, targetIndex) => {
      onMutate('Порядок исполнителей обновлён', (draft) => {
        let moved = null;
        for (const lvl of draft.subagents.levels) {
          const idx = lvl.executors.findIndex((e) => e.id === executorId);
          if (idx >= 0) {
            [moved] = lvl.executors.splice(idx, 1);
            break;
          }
        }
        if (!moved) return;
        const dest = draft.subagents.levels.find((l) => l.id === targetLevelId);
        if (!dest) return;
        const clamped = Math.max(0, Math.min(targetIndex, dest.executors.length));
        dest.executors.splice(clamped, 0, moved);
      });
    },
    [onMutate]
  );

  const handleMoveExecutorToNewLevel = useCallback(
    (executorId) => {
      onMutate('Исполнитель перенесён на новый уровень', (draft) => {
        let moved = null;
        for (const lvl of draft.subagents.levels) {
          const idx = lvl.executors.findIndex((e) => e.id === executorId);
          if (idx >= 0) {
            [moved] = lvl.executors.splice(idx, 1);
            break;
          }
        }
        if (!moved) return;
        const existingIds = draft.subagents.levels.map((l) => l.id);
        const newId = makeUniqueId(`l${draft.subagents.levels.length + 1}`, existingIds);
        draft.subagents.levels.push({ id: newId, executors: [moved] });
      });
    },
    [onMutate]
  );

  const handleReorderLevel = useCallback(
    (fromIndex, toIndex) => {
      onMutate(`Уровень ${fromIndex + 1} → ${toIndex + 1}`, (draft) => {
        const levels = draft.subagents.levels;
        const [moved] = levels.splice(fromIndex, 1);
        levels.splice(toIndex, 0, moved);
      });
    },
    [onMutate]
  );

  const handleAddEmptyLevel = useCallback(() => {
    let createdId = null;
    onMutate('Добавлен новый уровень', (draft) => {
      const existingIds = draft.subagents.levels.map((l) => l.id);
      createdId = makeUniqueId(`l${draft.subagents.levels.length + 1}`, existingIds);
      draft.subagents.levels.push({ id: createdId, executors: [] });
    });
    if (createdId) onSelect({ type: 'level', id: createdId });
  }, [onMutate, onSelect]);

  const handleDeleteLevel = useCallback(
    (levelId) => {
      onMutate('Пустой уровень удалён', (draft) => {
        const idx = draft.subagents.levels.findIndex((l) => l.id === levelId);
        if (idx >= 0 && draft.subagents.levels[idx].executors.length === 0) {
          draft.subagents.levels.splice(idx, 1);
        }
      });
      onClearSelection();
    },
    [onMutate, onClearSelection]
  );

  const handleDuplicateExecutor = useCallback(
    (executorId) => {
      let newId = null;
      onMutate('Исполнитель продублирован', (draft) => {
        const allIds = draft.subagents.levels.flatMap((l) => l.executors.map((e) => e.id));
        for (const lvl of draft.subagents.levels) {
          const idx = lvl.executors.findIndex((e) => e.id === executorId);
          if (idx >= 0) {
            const orig = lvl.executors[idx];
            newId = makeUniqueId(orig.id, allIds);
            lvl.executors.splice(idx + 1, 0, { ...orig, id: newId });
            return;
          }
        }
      });
      if (newId) onSelect({ type: 'executor', id: newId });
    },
    [onMutate, onSelect]
  );

  const handleDeleteExecutor = useCallback(
    (executorId) => {
      onMutate('Исполнитель удалён', (draft) => {
        for (const lvl of draft.subagents.levels) {
          const idx = lvl.executors.findIndex((e) => e.id === executorId);
          if (idx >= 0) {
            lvl.executors.splice(idx, 1);
            return;
          }
        }
      });
      if (selected?.type === 'executor' && selected.id === executorId) {
        onClearSelection();
      }
    },
    [onMutate, selected, onClearSelection]
  );

  const handleAddSource = useCallback(() => {
    let createdId = null;
    onMutate('Добавлен новый источник', (draft) => {
      const existingIds = draft.sources.map((s) => s.id);
      createdId = makeUniqueId('source', existingIds);
      draft.sources.push({
        id: createdId,
        kind: 'api',
        vendor: 'openrouter',
        name: 'Новый API',
        keyEnv: 'API_KEY',
      });
    });
    if (createdId) onSelect({ type: 'source', id: createdId });
  }, [onMutate, onSelect]);

  const handleDeleteSource = useCallback(
    (sourceId) => {
      onMutate('Источник удалён', (draft) => {
        const idx = draft.sources.findIndex((s) => s.id === sourceId);
        if (idx >= 0) draft.sources.splice(idx, 1);
      });
      onClearSelection();
    },
    [onMutate, onClearSelection]
  );

  const parseLibPayload = useCallback((e) => {
    if (activeLibDragRef.current) return activeLibDragRef.current;
    try {
      const raw = e.dataTransfer?.getData('application/x-orchestration-lib');
      if (raw) return JSON.parse(raw);
    } catch {
      // ignore parse failure
    }
    return null;
  }, []);

  const canAcceptLibraryDrag = useCallback(
    (e, target) => {
      const types = Array.from(e.dataTransfer?.types || []);
      if (!activeLibDragRef.current && !types.includes('application/x-orchestration-lib')) {
        return false;
      }
      const payload = activeLibDragRef.current;
      if (!payload) return true;
      if (target.targetType === 'level' || target.targetType === 'add-level') {
        return payload.type === 'agent';
      }
      if (target.targetType === 'executor') {
        return payload.type === 'agent' || payload.type === 'model' || payload.type === 'source';
      }
      if (target.targetType === 'orchestrator') {
        return payload.type === 'model';
      }
      return false;
    },
    []
  );

  const onLibraryDragHover = useCallback(
    (nodeId, _e, target) => {
      const payload = activeLibDragRef.current;
      let valid = true;
      if (payload?.type === 'model' && target.targetType === 'executor') {
        valid = checkModelCompatibility(target.executor.agent, payload.id, target.source, catalog).ok;
      } else if (payload?.type === 'model' && target.targetType === 'orchestrator') {
        valid = checkModelCompatibility(target.orchestrator.agent, payload.id, target.source, catalog).ok;
      } else if (payload?.type === 'source' && target.targetType === 'executor') {
        valid = checkSourceCompatibility(target.executor.agent, payload.source, catalog).ok;
      }
      setDropHover((prev) => (prev?.nodeId === nodeId && prev?.valid === valid ? prev : { nodeId, valid }));
    },
    [catalog]
  );

  const onLibraryDragLeave = useCallback((nodeId) => {
    setDropHover((prev) => (prev?.nodeId === nodeId ? null : prev));
  }, []);

  const onLibraryDrop = useCallback(
    (e, target) => {
      setDropHover(null);
      const payload = parseLibPayload(e);
      activeLibDragRef.current = null;
      if (!payload) return;

      if (payload.type === 'agent' && (target.level || target.levelId || target.targetType === 'add-level')) {
        setDropDraft({
          agentId: payload.id,
          targetLevelId: target.targetType === 'add-level' ? '__new__' : target.levelId || target.level.id,
          clientX: target.clientX || window.innerWidth / 2,
          clientY: target.clientY || window.innerHeight / 2,
        });
        return;
      }

      if (payload.type === 'model' && target.targetType === 'executor') {
        const check = checkModelCompatibility(target.executor.agent, payload.id, target.source, catalog);
        if (!check.ok) {
          onNotify(check.reason, { tone: 'warn', canUndo: false });
          return;
        }
        const nextEfforts = modelEfforts(payload.id, target.executor.agent, catalog);
        onMutate(`Модель: ${modelLabel(payload.id, catalog)}`, (draft) => {
          for (const lvl of draft.subagents.levels) {
            const ex = lvl.executors.find((x) => x.id === target.executor.id);
            if (ex) {
              ex.model = payload.id;
              if (ex.effort && nextEfforts.length && !nextEfforts.includes(ex.effort)) {
                ex.effort = nextEfforts[nextEfforts.length - 1];
              }
              return;
            }
          }
        });
        return;
      }

      if (payload.type === 'model' && target.targetType === 'orchestrator') {
        const check = checkModelCompatibility(target.orchestrator.agent, payload.id, target.source, catalog);
        if (!check.ok) {
          onNotify(check.reason, { tone: 'warn', canUndo: false });
          return;
        }
        onMutate(`Добавлена в цепочку: ${modelLabel(payload.id, catalog)}`, (draft) => {
          const o = draft.orchestrators.find((x) => x.id === target.orchestrator.id);
          if (!o) return;
          if (!Array.isArray(o.models)) o.models = [];
          const existing = o.models.find((m) => m.model === payload.id);
          if (existing) {
            delete existing.off;
          } else {
            const isCodex = o.agent === 'codex' || o.id === 'codex';
            const eff = isCodex ? defaultEffortFor(payload.id, o.agent, catalog) : undefined;
            o.models.push(eff ? { model: payload.id, effort: eff } : { model: payload.id });
          }
        });
        return;
      }

      if (payload.type === 'source' && target.targetType === 'executor') {
        const check = checkSourceCompatibility(target.executor.agent, payload.source, catalog);
        if (!check.ok) {
          onNotify(check.reason, { tone: 'warn', canUndo: false });
          return;
        }
        onMutate(`Источник сменён на ${payload.source.name}`, (draft) => {
          if (!draft.sources.some((s) => s.id === payload.source.id)) {
            const { inScheme: _ignore, ...cleanSource } = payload.source;
            draft.sources.push(cleanSource);
          }
          for (const lvl of draft.subagents.levels) {
            const ex = lvl.executors.find((x) => x.id === target.executor.id);
            if (ex) {
              ex.source = payload.source.id;
              const mCheck = checkModelCompatibility(ex.agent, ex.model, payload.source, catalog);
              if (!mCheck.ok) {
                ex.model = defaultModelFor(ex.agent, payload.source, catalog);
              }
              return;
            }
          }
        });
      }
    },
    [parseLibPayload, catalog, onNotify, onMutate]
  );

  const handleConfirmDropAgent = useCallback(
    ({ agent, source, model, effort, targetLevelId }) => {
      setDropDraft(null);
      let createdId = null;
      onMutate(`Добавлен исполнитель: ${agentLabel(agent, catalog)}`, (draft) => {
        const existingExecIds = draft.subagents.levels.flatMap((l) => l.executors.map((e) => e.id));
        const srcObj = draft.sources.find((s) => s.id === source);
        const base = `${agent}-${srcObj?.name || source}`;
        createdId = makeUniqueId(base, existingExecIds);
        const newExec = {
          id: createdId,
          agent,
          source,
          model,
          ...(effort ? { effort } : {}),
          ...(agent === 'codex' ? { clean: true } : {}),
        };
        if (targetLevelId === '__new__') {
          const lvlIds = draft.subagents.levels.map((l) => l.id);
          const newLvlId = makeUniqueId(`l${draft.subagents.levels.length + 1}`, lvlIds);
          draft.subagents.levels.push({ id: newLvlId, executors: [newExec] });
        } else {
          const dest = draft.subagents.levels.find((l) => l.id === targetLevelId);
          if (dest) dest.executors.push(newExec);
        }
      });
      if (createdId) onSelect({ type: 'executor', id: createdId });
    },
    [onMutate, catalog, onSelect]
  );

  const canvasActions = useMemo(
    () => ({
      onSelect,
      onToggleExecutor: handleToggleExecutor,
      onToggleOrchestrator: handleToggleOrchestrator,
      onToggleOrchestratorModel: handleToggleOrchestratorModel,
      onReorderOrchestratorModel: handleReorderOrchestratorModel,
      onAddEmptyLevel: handleAddEmptyLevel,
      onAddExecutor: (levelId, button) => {
        const { left, top } = button.getBoundingClientRect();
        setPickerPopover(null);
        setDropDraft({ targetLevelId: levelId, clientX: left, clientY: top });
      },
      onOpenModelPicker: (executor, el) => {
        setDropDraft(null);
        setPickerPopover({ kind: 'model', executor, anchorRect: el.getBoundingClientRect() });
      },
      onOpenEffortPicker: (executor, el) => {
        setDropDraft(null);
        setPickerPopover({ kind: 'effort', executor, anchorRect: el.getBoundingClientRect() });
      },
      canAcceptLibraryDrag,
      onLibraryDragHover,
      onLibraryDragLeave,
      onLibraryDrop,
    }),
    [
      onSelect,
      handleToggleExecutor,
      handleToggleOrchestrator,
      handleToggleOrchestratorModel,
      handleReorderOrchestratorModel,
      handleAddEmptyLevel,
      canAcceptLibraryDrag,
      onLibraryDragHover,
      onLibraryDragLeave,
      onLibraryDrop,
    ]
  );

  const handlePickerPick = useCallback(
    (value) => {
      if (!pickerPopover) return;
      const { kind, executor } = pickerPopover;
      setPickerPopover(null);
      if (kind === 'model') {
        const nextEfforts = modelEfforts(value, executor.agent, catalog);
        onMutate(`Модель: ${modelLabel(value, catalog)}`, (draft) => {
          for (const lvl of draft.subagents.levels) {
            const ex = lvl.executors.find((x) => x.id === executor.id);
            if (ex) {
              ex.model = value;
              if (ex.effort && nextEfforts.length && !nextEfforts.includes(ex.effort)) {
                ex.effort = nextEfforts[nextEfforts.length - 1];
              }
              return;
            }
          }
        });
      } else if (kind === 'effort') {
        onMutate(`Effort: ${value || 'по умолчанию'}`, (draft) => {
          for (const lvl of draft.subagents.levels) {
            const ex = lvl.executors.find((x) => x.id === executor.id);
            if (ex) {
              if (value) ex.effort = value;
              else delete ex.effort;
              return;
            }
          }
        });
      }
    },
    [pickerPopover, catalog, onMutate]
  );

  return (
    <div className={`scheme-layout ${libCollapsed ? 'lib-collapsed' : ''} ${inspectorCollapsed ? 'inspector-collapsed' : ''}`}>
      <LibraryPanel
        collapsed={libCollapsed}
        onToggleCollapse={onToggleLibrary}
        catalog={catalog}
        schemeSources={scheme?.sources || []}
        status={status}
        onStartDragPayload={(payload) => {
          activeLibDragRef.current = payload;
        }}
        onEndDragPayload={() => {
          activeLibDragRef.current = null;
          setDropHover(null);
        }}
        onAddSource={handleAddSource}
        agentUpdates={agentUpdates}
        updatingAgents={updatingAgents}
        onUpdateAgent={onUpdateAgent}
      />

      <div className="canvas-column">
        {schemeSource === 'seed' && (
          <div className="seed-banner" role="note" data-testid="seed-banner">
            Первая правка сохранит схему, собранную из текущих настроек.
          </div>
        )}

        <CanvasActionsContext.Provider value={canvasActions}>
          <ReactFlowProvider>
            <SchemeCanvas
              scheme={scheme}
              status={status}
              catalog={catalog}
              selected={selected}
              dropHover={dropHover}
              problems={problems}
              hoveredSourceId={hoveredSourceId}
              onHoverSource={setHoveredSourceId}
              onClearSelection={onClearSelection}
              onMoveExecutor={handleMoveExecutor}
              onMoveExecutorToNewLevel={handleMoveExecutorToNewLevel}
              onReorderLevel={handleReorderLevel}
              nowMs={nowMs}
            />
          </ReactFlowProvider>
        </CanvasActionsContext.Provider>
      </div>

      {inspectorCollapsed ? (
        <aside className="inspector is-collapsed">
          <button type="button" className="icon-btn" onClick={onToggleInspector}
            aria-label="Развернуть настройки" title="Развернуть настройки">
            <PanelRightOpen size={19} />
          </button>
        </aside>
      ) : (
        <InspectorPanel
          onCollapse={onToggleInspector}
          hoveredSourceId={hoveredSourceId}
          onHoverSource={setHoveredSourceId}
          scheme={scheme}
          selected={selected}
          catalog={catalog}
          status={status}
          problems={problems}
          onClearSelection={onClearSelection}
          onSelect={onSelect}
          onMutate={onMutate}
          onDuplicateExecutor={handleDuplicateExecutor}
          onDeleteExecutor={handleDeleteExecutor}
          onDeleteLevel={handleDeleteLevel}
          onMoveLevel={handleReorderLevel}
          onAddSource={handleAddSource}
          onAddExecutor={canvasActions.onAddExecutor}
          onDeleteSource={handleDeleteSource}
          nowMs={nowMs}
        />
      )}

      {pickerPopover && (
        <PickerPopover
          popover={pickerPopover}
          scheme={scheme}
          catalog={catalog}
          onPick={handlePickerPick}
          onClose={() => setPickerPopover(null)}
        />
      )}

      {dropDraft && (
        <DropAgentPopover
          draft={dropDraft}
          scheme={scheme}
          catalog={catalog}
          onConfirm={handleConfirmDropAgent}
          onClose={() => setDropDraft(null)}
        />
      )}
    </div>
  );
}
