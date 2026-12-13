import React, { useState } from 'react';
import { ArrowDown, ArrowUp, Plus, Trash2, X } from 'lucide-react';
import {
  EFFORTS,
  agentLabel,
  compatibleModelsFor,
  compatibleSourcesFor,
  defaultEffortFor,
  modelEfforts,
  modelLabel,
} from '../domain/catalog.js';
import { AgentGlyph } from './nodes/AgentGlyph.jsx';

export function OrchestratorInspector({ orchestrator, sources, catalog, onClose, onMutate }) {
  const isCodex = orchestrator.agent === 'codex' || orchestrator.id === 'codex';
  const isOff = Boolean(orchestrator.off);
  const src = sources.find((s) => s.id === orchestrator.source) || null;
  const compatSources = compatibleSourcesFor(orchestrator.agent, sources, catalog);
  const sourceList = compatSources.length ? compatSources : sources;
  const compatModels = compatibleModelsFor(orchestrator.agent, src, catalog);
  const models = Array.isArray(orchestrator.models) ? orchestrator.models : [];
  // Only a model offered for this card and not yet in its chain can be added.
  const addable = compatModels.filter((m) => !models.some((x) => x?.model === m.id));
  const [addModelId, setAddModelId] = useState('');
  const addValue = addable.some((m) => m.id === addModelId) ? addModelId : addable[0]?.id || '';

  const updateOrch = (label, patchFn) => {
    onMutate(label, (draft) => {
      const idx = draft.orchestrators.findIndex((o) => o.id === orchestrator.id);
      if (idx < 0) return;
      const next = { ...draft.orchestrators[idx], models: (draft.orchestrators[idx].models || []).map((m) => ({ ...m })) };
      patchFn(next);
      draft.orchestrators[idx] = next;
    });
  };

  return (
    <div className="insp-body">
      <div className="panel-head">
        <AgentGlyph agentId={orchestrator.agent} size={21} />
        <h2>{agentLabel(orchestrator.agent, catalog)}</h2>
        <button type="button" className="icon-btn" onClick={onClose} aria-label="Закрыть инспектор">
          <X size={15} />
        </button>
      </div>

      <div className="insp-scroll">
        <div className="insp-section">
          <div className="switch-row">
            <div>
              <div className="row-label">{isCodex ? 'Подключён' : 'Включён'}</div>
              <div className="row-hint">
                {isCodex
                  ? 'Подключение добавляет управляемый MCP-мост в ~/.codex/config.toml'
                  : 'Основной оркестратор задач'}
              </div>
            </div>
            <button
              type="button"
              className="switch"
              role="switch"
              aria-checked={!isOff}
              aria-label={isCodex ? 'Подключён' : 'Включён'}
              onClick={() =>
                updateOrch(
                  isCodex
                    ? isOff
                      ? 'Codex подключён'
                      : 'Codex отключён'
                    : isOff
                      ? 'Оркестратор включён'
                      : 'Оркестратор выключен',
                  (o) => {
                    if (isOff) delete o.off;
                    else o.off = true;
                  }
                )
              }
            />
          </div>
        </div>

        <div className="insp-section insp-fields">
          <div className="field">
            <span>Агент</span>
            <div className="insp-static">{agentLabel(orchestrator.agent, catalog)}</div>
          </div>

          <label className="field">
            <span>Аккаунт</span>
            <select
              value={orchestrator.source}
              onChange={(e) =>
                updateOrch('Аккаунт ведущего изменён', (o) => {
                  o.source = e.target.value;
                })
              }
            >
              {sourceList.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name}
                </option>
              ))}
            </select>
          </label>
        </div>

        <div className="insp-section">
          <div className="field-row">
            <span className="sec-label">{isCodex ? 'Модель и effort' : 'Цепочка моделей'}</span>
          </div>
          {isCodex && (
            <div className="row-hint">Первая модель и effort записываются в ~/.codex/config.toml.</div>
          )}

          <div className="chain-editor">
            {models.map((entry, idx) => {
              if (!entry || typeof entry !== 'object') return null;
              const effList = modelEfforts(entry.model, orchestrator.agent, catalog);
              return (
                <div className={`chain-row ${entry.off ? 'is-off' : ''}`} key={`${entry.model}-${idx}`}>
                  <div className="chain-row-top">
                    <button
                      type="button"
                      className="switch sm"
                      role="switch"
                      aria-checked={!entry.off}
                      aria-label={`${modelLabel(entry.model, catalog)}: вкл/выкл`}
                      onClick={() =>
                        updateOrch('Цепочка обновлена', (o) => {
                          if (o.models[idx].off) delete o.models[idx].off;
                          else o.models[idx].off = true;
                        })
                      }
                    />
                    <span className="chain-row-name">{modelLabel(entry.model, catalog)}</span>
                    <div className="chain-row-acts">
                      {!isCodex && (
                        <>
                          <button
                            type="button"
                            className="icon-btn xs"
                            disabled={idx === 0}
                            onClick={() =>
                              updateOrch('Порядок цепочки изменён', (o) => {
                                [o.models[idx - 1], o.models[idx]] = [o.models[idx], o.models[idx - 1]];
                              })
                            }
                            aria-label="Выше"
                          >
                            <ArrowUp size={12} />
                          </button>
                          <button
                            type="button"
                            className="icon-btn xs"
                            disabled={idx === models.length - 1}
                            onClick={() =>
                              updateOrch('Порядок цепочки изменён', (o) => {
                                [o.models[idx + 1], o.models[idx]] = [o.models[idx], o.models[idx + 1]];
                              })
                            }
                            aria-label="Ниже"
                          >
                            <ArrowDown size={12} />
                          </button>
                        </>
                      )}
                      <button
                        type="button"
                        className="icon-btn xs"
                        disabled={models.length <= 1}
                        onClick={() =>
                          updateOrch(`Убрана модель ${modelLabel(entry.model, catalog)}`, (o) => {
                            o.models.splice(idx, 1);
                          })
                        }
                        aria-label="Удалить из цепочки"
                      >
                        <Trash2 size={12} />
                      </button>
                    </div>
                  </div>

                  {(effList.length > 0 || entry.effort) && (
                    <div className="chain-row-effort">
                      <span>effort</span>
                      <select
                        value={entry.effort || ''}
                        onChange={(e) => {
                          const val = e.target.value;
                          updateOrch('Effort обновлён', (o) => {
                            if (val) o.models[idx].effort = val;
                            else delete o.models[idx].effort;
                          });
                        }}
                      >
                        <option value="">по умолчанию</option>
                        {(effList.length ? effList : EFFORTS).map((ef) => (
                          <option key={ef} value={ef}>
                            {ef}
                          </option>
                        ))}
                      </select>
                    </div>
                  )}
                </div>
              );
            })}
          </div>

          <div className="add-row">
            <select value={addValue} onChange={(e) => setAddModelId(e.target.value)} disabled={!addable.length}>
              {!addable.length && <option value="">Нет моделей для добавления</option>}
              {addable.map((m) => (
                <option key={m.id} value={m.id}>
                  {modelLabel(m.id, catalog)}
                </option>
              ))}
            </select>
            <button
              type="button"
              className="btn btn-sm"
              disabled={!addValue}
              aria-label="Добавить модель в цепочку"
              onClick={() => {
                if (!addValue) return;
                updateOrch(`Добавлена модель ${modelLabel(addValue, catalog)}`, (o) => {
                  if (o.models.some((m) => m?.model === addValue)) return;
                  const defEff = isCodex ? defaultEffortFor(addValue, orchestrator.agent, catalog) : undefined;
                  o.models.push(defEff ? { model: addValue, effort: defEff } : { model: addValue });
                });
              }}
            >
              <Plus size={13} />
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
