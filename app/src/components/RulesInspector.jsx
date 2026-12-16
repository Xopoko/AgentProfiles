import React from 'react';
import { AlertCircle, Plus, Trash2, X } from 'lucide-react';
import { EFFORTS, modelLabel } from '../domain/catalog.js';
import { t } from '../i18n/index.js';
import { DraftTextarea } from './ModelNotes.jsx';

const TAG_MODES = {
  get lead() { return t('catalog.rules.mode.lead'); },
  get smart() { return t('catalog.rules.mode.smart'); },
  get local() { return t('catalog.rules.mode.local'); },
};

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
        <h2 id={headingId}>{t('catalog.rules.title')}</h2>
        <button type="button" className="icon-btn" onClick={onClose} aria-label={t('catalog.close')}>
          <X size={15} />
        </button>
      </div>

      <div className="insp-scroll">
        <div className="insp-section">
          <label className="field">
            <span>{t('catalog.rules.guide')}</span>
            <DraftTextarea
              rows={5}
              value={rules?.guide || ''}
              placeholder={t('catalog.rules.guidePlaceholder')}
              onSave={(text) =>
                updateRules(t('catalog.rules.guideChanged'), (r) => {
                  r.guide = text;
                })
              }
            />
          </label>
        </div>

        <div className="insp-section">
          <div className="field-row">
            <span className="sec-label">{t('catalog.rules.byModel')}</span>
            <button
              type="button"
              className="btn btn-sm"
              onClick={() =>
                updateRules(t('catalog.rules.added'), (r) => {
                  const first = modelList[0]?.id || 'gpt-6.2-sol';
                  r.models.push({ model: first, effort: 'high', when: '' });
                })
              }
            >
              <Plus size={13} />
              {t('catalog.rules.add')}
            </button>
          </div>

          {(tagMode || leftover) && rows.length > 0 && (
            <div className="notice insp-note" role="status">
              <AlertCircle size={15} />
              <span>
                {tagMode
                  ? t('catalog.rules.inactiveMode', { mode: tagMode })
                  : t('catalog.rules.inactiveLeftover')}
              </span>
            </div>
          )}

          <div className="rules-editor">
            {rows.length === 0 && <div className="row-hint">{t('catalog.rules.empty')}</div>}
            {rows.map((rule, idx) => (
              <div className="rule-edit-card" key={idx}>
                <div className="rule-edit-top">
                  <select
                    aria-label={t('catalog.rules.model')}
                    value={rule.model}
                    onChange={(e) =>
                      updateRules(t('catalog.rules.modelChanged'), (r) => {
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
                    aria-label={t('catalog.rules.effort')}
                    className="rule-effort-select"
                    value={rule.effort || ''}
                    onChange={(e) =>
                      updateRules(t('catalog.rules.effortChanged'), (r) => {
                        if (e.target.value) r.models[idx].effort = e.target.value;
                        else delete r.models[idx].effort;
                      })
                    }
                  >
                    <option value="">{t('catalog.rules.effortPlaceholder')}</option>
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
                      updateRules(t('catalog.rules.removed'), (r) => {
                        r.models.splice(idx, 1);
                      })
                    }
                    aria-label={t('catalog.rules.remove')}
                  >
                    <Trash2 size={12} />
                  </button>
                </div>

                <DraftTextarea
                  rows={2}
                  value={rule.when || ''}
                  placeholder={t('catalog.rules.whenPlaceholder')}
                  aria-label={t('catalog.rules.when')}
                  onSave={(text) =>
                    updateRules(t('catalog.rules.whenChanged'), (r) => {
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
