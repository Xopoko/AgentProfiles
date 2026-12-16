import React from 'react';
import { AlertCircle, Plus, Trash2, X } from 'lucide-react';
import { EFFORTS, modelLabel } from '../domain/catalog.js';
import { DraftTextarea } from './ModelNotes.jsx';

const TAG_MODES = { lead: 'По тегам', smart: 'Интеллектуальный', local: 'Локальной моделью' };

export function RulesInspector({ rules, catalog, headingId, onClose, onMutate }) {
  const modelList = catalog?.models || [];
  const rows = rules?.models || [];
  // While a choice by tags is stored, even one switched to order, the Primary Agent never reads these rules.
  const tagMode = TAG_MODES[rules?.selection?.mode];
  const leftover = Boolean(rules?.selection) && !tagMode;

  const updateRules = (label, patchFn) => {
    onMutate(label, (draft) => {
      const next = {
        ...(draft.rules || {}),
        guide: draft.rules?.guide || '',
        models: (draft.rules?.models || []).map((r) => ({ ...r })),
      };
      patchFn(next);
      draft.rules = next;
    });
  };

  return (
    <div className="insp-body">
      <div className="panel-head">
        <h2 id={headingId}>Указания для Primary Agent</h2>
        <button type="button" className="icon-btn" onClick={onClose} aria-label="Закрыть инспектор">
          <X size={15} />
        </button>
      </div>

      <div className="insp-scroll">
        <div className="insp-section">
          <label className="field">
            <span>Общие указания (Markdown)</span>
            <DraftTextarea
              rows={5}
              value={rules?.guide || ''}
              placeholder="Как ставить задачи субагентам и что проверять за ними…"
              onSave={(text) =>
                updateRules('Общие указания изменены', (r) => {
                  r.guide = text;
                })
              }
            />
          </label>
        </div>

        <div className="insp-section">
          <div className="field-row">
            <span className="sec-label">Правила по моделям</span>
            <button
              type="button"
              className="btn btn-sm"
              onClick={() =>
                updateRules('Правило добавлено', (r) => {
                  const first = modelList[0]?.id || 'gpt-6.2-sol';
                  r.models.push({ model: first, effort: 'high', when: '' });
                })
              }
            >
              <Plus size={13} />
              Правило
            </button>
          </div>

          {(tagMode || leftover) && rows.length > 0 && (
            <div className="notice insp-note" role="status">
              <AlertCircle size={15} />
              <span>
                {tagMode
                  ? `Сейчас не действуют: в режиме «${tagMode}» модель выбирается без них. Правила снова заработают в режиме «По порядку».`
                  : 'Сейчас не действуют: остались настройки выбора по тегам. Нажмите «По порядку» в «Субагентах», и правила снова заработают.'}
              </span>
            </div>
          )}

          <div className="rules-editor">
            {rows.length === 0 && <div className="row-hint">Пока нет правил. Добавьте первое правило выше.</div>}
            {rows.map((rule, idx) => (
              <div className="rule-edit-card" key={idx}>
                <div className="rule-edit-top">
                  <select
                    aria-label="Модель правила"
                    value={rule.model}
                    onChange={(e) =>
                      updateRules('Модель правила изменена', (r) => {
                        r.models[idx].model = e.target.value;
                      })
                    }
                  >
                    {!modelList.some((m) => m.id === rule.model) && (
                      <option value={rule.model}>{modelLabel(rule.model, catalog)}</option>
                    )}
                    {modelList.map((m) => (
                      <option key={m.id} value={m.id}>
                        {modelLabel(m.id, catalog)}
                      </option>
                    ))}
                  </select>

                  <select
                    aria-label="Effort правила"
                    className="rule-effort-select"
                    value={rule.effort || ''}
                    onChange={(e) =>
                      updateRules('Effort правила изменён', (r) => {
                        if (e.target.value) r.models[idx].effort = e.target.value;
                        else delete r.models[idx].effort;
                      })
                    }
                  >
                    <option value="">effort</option>
                    {EFFORTS.map((ef) => (
                      <option key={ef} value={ef}>
                        {ef}
                      </option>
                    ))}
                  </select>

                  <button
                    type="button"
                    className="icon-btn xs"
                    onClick={() =>
                      updateRules('Правило удалено', (r) => {
                        r.models.splice(idx, 1);
                      })
                    }
                    aria-label="Удалить правило"
                  >
                    <Trash2 size={12} />
                  </button>
                </div>

                <DraftTextarea
                  rows={2}
                  value={rule.when || ''}
                  placeholder="Когда выбирать эту модель…"
                  aria-label="Когда выбирать модель"
                  onSave={(text) =>
                    updateRules('Условие правила изменено', (r) => {
                      if (r.models[idx]) r.models[idx].when = text;
                    })
                  }
                />
              </div>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}
