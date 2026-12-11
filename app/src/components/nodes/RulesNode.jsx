import React from 'react';
import { BookOpen, AlertCircle } from 'lucide-react';
import { useCanvasActions } from '../CanvasContext.js';
import { modelLabel } from '../../domain/catalog.js';

export function RulesNode({ data }) {
  const actions = useCanvasActions();
  const { rules, catalog, isSelected, problems } = data;
  const models = rules?.models || [];
  const visible = models.slice(0, 4);
  const rest = models.length - visible.length;
  const hasGuide = Boolean(rules?.guide && rules.guide.trim().length > 0);
  const hasProblems = problems && problems.length > 0;

  return (
    <div
      className={['rf-card rules-card', isSelected && 'is-selected', hasProblems && 'has-problem']
        .filter(Boolean)
        .join(' ')}
      data-testid="rules-card"
      onClick={(e) => {
        e.stopPropagation();
        actions?.onSelect({ type: 'rules' });
      }}
    >
      <div className="rules-head">
        <span className="rules-icon" aria-hidden="true">
          <BookOpen size={14} strokeWidth={1.8} />
        </span>
        <span className="rules-title">Правила выбора</span>
        <span className="rules-count">{models.length}</span>
        {hasProblems && (
          <span className="problem-mark" title={problems.join('\n')}>
            <AlertCircle size={13} />
          </span>
        )}
      </div>

      <div className="rules-list">
        {visible.length === 0 ? (
          <div className="rules-empty">Нет правил — нажмите, чтобы добавить</div>
        ) : (
          visible.map((rule, idx) => (
            <div className="rules-row" key={`${rule.model}-${idx}`}>
              <span className="rule-model">{modelLabel(rule.model, catalog)}</span>
              {rule.effort && <span className="rule-effort">{rule.effort}</span>}
              <span className="rule-when" title={rule.when}>
                {rule.when || '—'}
              </span>
            </div>
          ))
        )}
        {rest > 0 && <div className="rules-more">Ещё {rest}…</div>}
      </div>

      <div className="rules-guide-collapsed">
        <span>Общие указания</span>
        <span className="rules-guide-meta">{hasGuide ? 'свёрнуто · правка справа' : 'не заданы'}</span>
      </div>
    </div>
  );
}
