import React from 'react';
import { Plus, Trash2, X } from 'lucide-react';
import { EFFORTS, modelLabel } from '../domain/catalog.js';

export function RulesInspector({ rules, catalog, onClose, onMutate }) {
  const modelList = catalog?.models || [];
  const rows = rules?.models || [];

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
        <h2>Указания ведущему</h2>
        <button type="button" className="icon-btn" onClick={onClose} aria-label="Закрыть инспектор">
          <X size={15} />
        </button>
      </div>

      <div className="insp-scroll">
        <div className="insp-section">
          <label className="field">
            <span>Общие указания (Markdown)</span>
            <textarea
              rows={5}
              value={rules?.guide || ''}
              placeholder="Как ставить задачи субагентам и что проверять за ними…"
              onChange={(e) =>
                updateRules('Общие указания изменены', (r) => {
                  r.guide = e.target.value;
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

                <textarea
                  rows={2}
                  value={rule.when || ''}
                  placeholder="Когда выбирать эту модель…"
                  aria-label="Когда выбирать модель"
                  onChange={(e) =>
                    updateRules('Условие правила изменено', (r) => {
                      r.models[idx].when = e.target.value;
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
