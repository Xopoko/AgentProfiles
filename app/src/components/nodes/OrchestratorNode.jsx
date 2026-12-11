import React, { useState } from 'react';
import { Handle, Position } from '@xyflow/react';
import { AlertCircle, ChevronRight } from 'lucide-react';
import { AgentGlyph } from './AgentGlyph.jsx';
import { useCanvasActions } from '../CanvasContext.js';
import { agentLabel, modelLabel } from '../../domain/catalog.js';

export function OrchestratorNode({ id, data }) {
  const actions = useCanvasActions();
  const { orchestrator, source, catalog, isSelected, isDropHot, isDropInvalid, problems } = data;
  const [dragChipIndex, setDragChipIndex] = useState(null);
  const [overChipIndex, setOverChipIndex] = useState(null);

  const isCodex = orchestrator.agent === 'codex' || orchestrator.id === 'codex';
  const isOff = Boolean(orchestrator.off);
  const models = orchestrator.models || [];
  const firstActiveIdx = models.findIndex((m) => !m.off);
  const hasProblems = problems && problems.length > 0;

  const handleDragOver = (e) => {
    if (dragChipIndex !== null) return;
    if (!actions?.canAcceptLibraryDrag(e, { targetType: 'orchestrator', orchestrator, source })) return;
    e.preventDefault();
    e.stopPropagation();
    actions.onLibraryDragHover(id, e, { targetType: 'orchestrator', orchestrator, source });
  };

  const handleDragLeave = (e) => {
    if (dragChipIndex !== null) return;
    e.stopPropagation();
    actions?.onLibraryDragLeave(id);
  };

  const handleDrop = (e) => {
    if (dragChipIndex !== null) return;
    e.preventDefault();
    e.stopPropagation();
    actions?.onLibraryDrop(e, { targetType: 'orchestrator', orchestrator, source, nodeId: id });
  };

  return (
    <div
      className={[
        'rf-card orch-card',
        isOff && 'is-off',
        isSelected && 'is-selected',
        isDropHot && 'is-drop-hot',
        isDropInvalid && 'is-drop-invalid',
        hasProblems && 'has-problem',
      ]
        .filter(Boolean)
        .join(' ')}
      data-testid={`orch-${orchestrator.id}`}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
      onClick={(e) => {
        e.stopPropagation();
        actions?.onSelect({ type: 'orchestrator', id: orchestrator.id });
      }}
    >
      <Handle type="source" position={Position.Bottom} id="bottom" className="rf-handle-hidden" />
      <Handle type="source" position={Position.Right} id="right" className="rf-handle-hidden" />

      <div className="orch-head">
        <AgentGlyph agentId={orchestrator.agent} size={15} className="is-orch" />
        <div className="orch-title-wrap">
          <div className="orch-title">{agentLabel(orchestrator.agent, catalog)}</div>
          <div className="orch-sub">{source?.name || orchestrator.source}</div>
        </div>

        {isCodex && (
          <label
            className="connect-toggle nodrag nopan"
            title={
              isOff
                ? 'Подключить оркестратор Codex: добавит MCP-мост в ~/.codex/config.toml'
                : 'Подключён: MCP-мост добавлен в ~/.codex/config.toml'
            }
            onClick={(e) => e.stopPropagation()}
          >
            <span className="connect-label">Подключён</span>
            <button
              type="button"
              className="switch sm"
              role="switch"
              aria-checked={!isOff}
              aria-label="Codex оркестратор: подключён"
              onClick={(e) => {
                e.stopPropagation();
                actions?.onToggleOrchestrator(orchestrator.id);
              }}
            />
          </label>
        )}
        {hasProblems && (
          <span className="problem-mark" title={problems.join('\n')}>
            <AlertCircle size={13} />
          </span>
        )}
      </div>

      <div className="orch-chain-label">
        {isCodex ? 'Модель и effort · MCP-мост к уровням' : 'Основная модель и цепочка при лимите'}
      </div>

      <div className="orch-chain nodrag nopan">
        {models.map((entry, idx) => {
          const isMain = idx === firstActiveIdx;
          return (
            <React.Fragment key={`${entry.model}-${idx}`}>
              {idx > 0 && <ChevronRight size={12} className="chain-arrow" aria-hidden="true" />}
              <button
                type="button"
                draggable={!isCodex && models.length > 1}
                className={[
                  'chain-chip',
                  isMain && 'is-main',
                  entry.off && 'is-off',
                  overChipIndex === idx && dragChipIndex !== null && dragChipIndex !== idx && 'is-over',
                ]
                  .filter(Boolean)
                  .join(' ')}
                title={
                  entry.off
                    ? `${entry.model}: выключена. Нажмите, чтобы вернуть`
                    : `${entry.model}: нажмите — выкл/вкл${!isCodex && models.length > 1 ? ', тяните — порядок' : ''}`
                }
                onDragStart={(e) => {
                  if (isCodex || models.length <= 1) return;
                  e.stopPropagation();
                  setDragChipIndex(idx);
                  e.dataTransfer.effectAllowed = 'move';
                  e.dataTransfer.setData('application/x-orch-chip', String(idx));
                }}
                onDragOver={(e) => {
                  if (dragChipIndex === null) return;
                  e.preventDefault();
                  e.stopPropagation();
                  setOverChipIndex(idx);
                }}
                onDragEnd={() => {
                  setDragChipIndex(null);
                  setOverChipIndex(null);
                }}
                onDrop={(e) => {
                  if (dragChipIndex === null) return;
                  e.preventDefault();
                  e.stopPropagation();
                  if (dragChipIndex !== idx) {
                    actions?.onReorderOrchestratorModel(orchestrator.id, dragChipIndex, idx);
                  }
                  setDragChipIndex(null);
                  setOverChipIndex(null);
                }}
                onClick={(e) => {
                  e.stopPropagation();
                  actions?.onToggleOrchestratorModel(orchestrator.id, idx);
                }}
              >
                <span>{modelLabel(entry.model, catalog)}</span>
                {entry.effort && <span className="chain-effort">{entry.effort}</span>}
              </button>
            </React.Fragment>
          );
        })}
        {!models.length && <span className="chain-empty">Перетащите модель из библиотеки</span>}
      </div>
    </div>
  );
}
