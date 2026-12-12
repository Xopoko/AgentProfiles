import React, { useState } from 'react';
import { AlertCircle, ArrowRight, Ellipsis } from 'lucide-react';
import { AgentGlyph } from './AgentGlyph.jsx';
import { useCanvasActions } from '../CanvasContext.js';
import { agentLabel, modelLabel } from '../../domain/catalog.js';

export function OrchestratorNode({ id, data }) {
  const actions = useCanvasActions();
  const { orchestrator, source, catalog, isSelected, isLinked, connected, isDropHot, isDropInvalid, problems } = data;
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
        connected && 'primary',
        isLinked && 'is-linked',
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
      <div className="orch-head">
        <AgentGlyph agentId={orchestrator.agent} size={isCodex ? 27 : 31} />
        <button type="button" className="orch-title" title={source?.name || orchestrator.source}>
          {agentLabel(orchestrator.agent, catalog)}
        </button>
        {!isCodex && (
          <>
            {connected && <span className="status-dot tone-ok" title="Оркестратор включён" />}
            <span className="orch-chain-label">Смена модели при лимите</span>
            <button type="button" className="icon-btn" aria-label="Настроить оркестратор">
              <Ellipsis size={21} />
            </button>
          </>
        )}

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
            <button
              type="button"
              className="switch"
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

      <div className="orch-chain nodrag nopan nowheel">
        {models.map((entry, idx) => {
          const isMain = idx === firstActiveIdx;
          return (
            <React.Fragment key={`${entry.model}-${idx}`}>
              {idx > 0 && <ArrowRight size={17} className="chain-arrow" aria-hidden="true" />}
              <button
                type="button"
                aria-pressed={!entry.off}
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
