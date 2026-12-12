import React, { useState } from 'react';
import { ArrowDown, ArrowUp, GripVertical, WandSparkles, X } from 'lucide-react';
import { ModelGlyph } from './nodes/AgentGlyph.jsx';
import { modelLabel } from '../domain/catalog.js';
import { movePriority, restoreLevels, suggestedTags, updateSelection } from '../domain/selection.js';

const MODES = [
  ['lead', 'Ведущий агент', 'Сопоставляет смысл поручения с тегами моделей.'],
  ['local', 'Локальная модель', 'Strata получает текст поручения отдельным запросом на этом компьютере.'],
  ['priority', 'По порядку', 'Первый доступный вариант в списке.'],
];

export function SelectionPanel({ scheme, profiles, catalog, onClose, onMutate, onNavigate }) {
  const selection = scheme.rules?.selection;
  const [dragged, setDragged] = useState(null);
  const local = scheme.sources.some((s) => !s.off && s.kind === 'local' && s.vendor === 'strata');
  const enabled = profiles.filter((p) => p.enabled);
  const canSuggest = profiles.some((p) => !p.tags.length && p.enabled && suggestedTags(p.model).length);
  const active = scheme.subagents.enabled !== false;
  const save = (patch, text) => onMutate(text, (draft) => updateSelection(draft, patch));
  const move = (from, to) => {
    if (from != null && from !== to) {
      onMutate('Изменён приоритет моделей', (draft) => movePriority(draft, from, to));
    }
    setDragged(null);
  };
  return (
    <aside className="ap-side selection-panel" data-testid="selection-panel">
      <div className="ap-side-title">
        <WandSparkles size={20} /><h2>Выбор модели</h2><div className="ap-grow" />
        <button type="button" className="icon-btn" onClick={onClose} aria-label="Закрыть настройки выбора"><X size={19} /></button>
      </div>
      <div className="ap-side-body">
        {!active && <div className="ap-section"><button className="ap-button" type="button" onClick={() => onNavigate('scheme')}>Маршрутизация выключена</button></div>}
        <section className="ap-section">
          <h3>Кто выбирает</h3>
          {!selection && <p>Пока действуют уровни и прежние правила. Выберите режим или добавьте теги модели.</p>}
          <div className="pick-modes">
            {MODES.map(([mode, label, description]) => (
              <label key={mode}>
                <input type="radio" name="model-selection" checked={selection?.mode === mode}
                  value={mode} disabled={mode === 'local' && !local}
                  onChange={() => save({ mode }, 'Способ выбора изменён')} aria-label={label} />
                <span><b>{label}</b>
                  <small>{mode === 'local' && !local ? 'Для выбора включите локальный источник Strata.' : description}</small>
                </span>
              </label>
            ))}
          </div>
          {canSuggest && selection?.mode !== 'priority' && (
            <button type="button" className="ap-link suggest-tags" title="Заполнить пустые наборы тегов. Ваши теги и заметки сохранятся."
              onClick={() => onMutate('Добавлены стартовые теги', (draft) => {
                const settings = updateSelection(draft, selection ? {} : { mode: 'lead' });
                for (const row of settings.models) {
                  if (!row.tags.length && enabled.some((p) => p.model === row.model)) row.tags = suggestedTags(row.model);
                }
              })}><WandSparkles size={15} />Заполнить пустые теги</button>
          )}
          {selection && (
            <button type="button" className="ap-link suggest-tags" onClick={() => onMutate('Включены прежние правила. Теги сохранены.', restoreLevels)}>
              Вернуться к правилам уровней
            </button>
          )}
        </section>
        {selection && selection.mode !== 'priority' && (
          <section className="ap-section">
            <div className="ap-row"><h3>Учитывать заметки</h3><div className="ap-grow" />
              <button type="button" role="switch" className="switch" aria-label="Учитывать заметки"
                aria-checked={selection.useNotes !== false} onClick={() => save({ useNotes: selection.useNotes === false }, 'Выбор по заметкам обновлён')} />
            </div>
            <p>Сильные стороны и ограничения из карточек моделей.</p>
            <label className="field"><span>Если нет совпадения</span>
              <select value={enabled.some((p) => p.model === selection.fallback) ? selection.fallback : ''}
                onChange={(e) => save({ fallback: e.target.value }, 'Модель по умолчанию изменена')}>
                <option value="" disabled>Первая доступная</option>
                {enabled.map(({ model }) => <option key={model} value={model}>{modelLabel(model, catalog)}</option>)}
              </select>
            </label>
          </section>
        )}
        <section className="ap-section">
          <h3>{selection?.mode === 'priority' ? 'Порядок запуска' : selection ? 'Если подходят несколько' : 'Модели на схеме'}</h3>
          {enabled.map(({ model, executors }, idx) => (
            <div key={model} className="ap-row pick-order" draggable={Boolean(selection)}
              onDragStart={(event) => {
                setDragged(idx);
                event.dataTransfer.setData('application/x-profile-order', String(idx));
              }}
              onDragEnd={() => setDragged(null)}
              onDragOver={(event) => { if (dragged != null) event.preventDefault(); }}
              onDrop={(event) => { event.preventDefault(); move(dragged, idx); }}>
              {selection && <GripVertical size={16} />}
              <ModelGlyph modelId={model} agentId={executors[0]?.agent} size={19} catalog={catalog} />
              <button type="button" className="pick-name" onClick={() => onNavigate('models', model)}>{modelLabel(model, catalog)}</button>
              {selection && <>
                <button className="icon-btn" type="button" aria-label={`Повысить приоритет ${model}`}
                  disabled={idx === 0} onClick={() => move(idx, idx - 1)}><ArrowUp size={16} /></button>
                <button className="icon-btn" type="button" aria-label={`Понизить приоритет ${model}`}
                  disabled={idx === enabled.length - 1} onClick={() => move(idx, idx + 1)}><ArrowDown size={16} /></button>
              </>}
            </div>
          ))}
          {selection && <p>При исчерпании лимита сначала меняется аккаунт, затем модель.</p>}
        </section>
      </div>
    </aside>
  );
}
