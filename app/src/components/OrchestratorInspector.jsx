import React, { useEffect, useRef, useState } from 'react';
import { ArrowDown, ArrowUp, Plus, Trash2, X } from 'lucide-react';
import {
  EFFORTS,
  agentLabel,
  compatibleModelsFor,
  compatibleSourcesFor,
  defaultEffortFor,
  effortLabel,
  modelEfforts,
  modelLabel,
} from '../domain/catalog.js';
import { AgentGlyph } from './nodes/AgentGlyph.jsx';

export function OrchestratorInspector({ orchestrator, sources, catalog, headingId, onClose, onMutate }) {
  const isCodex = orchestrator.agent === 'codex' || orchestrator.id === 'codex';
  const isOff = Boolean(orchestrator.off);
  const name = agentLabel(orchestrator.agent, catalog);
  const headingRef = useRef(null);
  const src = sources.find((s) => s.id === orchestrator.source) || null;
  const compatSources = compatibleSourcesFor(orchestrator.agent, sources, catalog);
  const sourceList = compatSources.length ? compatSources : sources;
  const compatModels = compatibleModelsFor(orchestrator.agent, src, catalog);
  const models = Array.isArray(orchestrator.models) ? orchestrator.models : [];
  // Only a model offered for this card and not yet in its chain can be added.
  const addable = compatModels.filter((m) => !models.some((x) => x?.model === m.id));
  const [addModelId, setAddModelId] = useState('');
  const addValue = addable.some((m) => m.id === addModelId) ? addModelId : addable[0]?.id || '';

  useEffect(() => {
    headingRef.current?.focus({ preventScroll: true });
  }, []);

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
        <h2 id={headingId} ref={headingRef} tabIndex={-1}>{name}</h2>
        <button type="button" className="icon-btn" onClick={onClose} aria-label="Закрыть инспектор">
          <X size={15} />
        </button>
      </div>

      <div className="insp-scroll">
        <div className="insp-section">
          <div className="switch-row">
            <div>
              <div className="row-label" id={`${headingId}-switch`}>Запускать субагентов из {name}</div>
              <div className="row-hint" id={`${headingId}-switch-hint`}>
                Выключено — {name} выполняет поручения сам.
                {isCodex && ' Включение добавляет MCP-мост в ~/.codex/config.toml.'}
              </div>
            </div>
            <button
              type="button"
              className="switch"
              role="switch"
              aria-checked={!isOff}
              aria-labelledby={`${headingId}-switch`}
              aria-describedby={`${headingId}-switch-hint`}
              onClick={() =>
                updateOrch(
                  isOff ? `${name} запускает субагентов` : `${name} больше не запускает субагентов`,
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
            <div className="insp-static">{name}</div>
          </div>

          <label className="field">
            <span>Аккаунт</span>
            <select
              value={orchestrator.source || ''}
              onChange={(e) =>
                updateOrch('Аккаунт Primary Agent изменён', (o) => {
                  o.source = e.target.value;
                })
              }
            >
              {!sourceList.some((s) => s.id === orchestrator.source) && (
                <option value={orchestrator.source || ''} disabled>
                  {orchestrator.source ? `Аккаунт не найден: ${orchestrator.source}` : 'Аккаунт не выбран'}
                </option>
              )}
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
            <span className="sec-label">{isCodex ? 'Модель и рассуждение' : 'Цепочка моделей'}</span>
          </div>
          {isCodex && <div className="row-hint">Первая модель и рассуждение записываются в ~/.codex/config.toml.</div>}
          {orchestrator.agent === 'claude-code' && (
            <div className="row-hint">Первая модель станет моделью Claude Code по умолчанию (~/.claude/settings.json).</div>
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
                      <span>рассуждение</span>
                      <select
                        value={entry.effort || ''}
                        onChange={(e) => {
                          const val = e.target.value;
                          updateOrch('Рассуждение изменено', (o) => {
                            if (val) o.models[idx].effort = val;
                            else delete o.models[idx].effort;
                          });
                        }}
                      >
                        <option value="">по умолчанию</option>
                        {(effList.length ? effList : EFFORTS).map((ef) => (
                          <option key={ef} value={ef}>
                            {effortLabel(ef)}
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
