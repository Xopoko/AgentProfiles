import React, { useEffect, useRef, useState } from 'react';
import { X } from 'lucide-react';
import { agentLabel, modelLabel, TASK_SCOPES } from '../domain/catalog.js';
import { availableBindings, buildProfiles } from '../domain/selection.js';

export function ModelDialog({ dialog, scheme, catalog, onCancel, onAdd, onTag }) {
  const ref = useRef(null);
  const [model, setModel] = useState(dialog.model || '');
  const [idx, setIdx] = useState(0);
  const [tasks, setTasks] = useState('all');
  const [input, setInput] = useState('');
  const profile = buildProfiles(scheme).find((p) => p.model === model);
  const tagging = dialog.kind === 'tag';
  const tags = profile?.tags || [];
  const tag = input.trim().replace(/^#+/, '').trim();
  const duplicate = tags.some((v) => v.toLowerCase() === tag.toLowerCase());
  const choices = catalog.models.filter((m) => !m.hidden || m.id === model);
  const pairs = tagging || !model ? [] : availableBindings(model, scheme, catalog);
  const blocked = tagging ? !tag || duplicate || tags.length >= 32 : !pairs[idx];
  useEffect(() => {
    const modal = ref.current;
    modal.showModal();
    return () => modal.close();
  }, []);
  return (
    <dialog ref={ref} className="profile-dialog" aria-label={tagging ? 'Добавить тег' : 'Добавить модель'} onCancel={onCancel}>
      <form onSubmit={(event) => {
        event.preventDefault();
        if (blocked) return;
        if (tagging) onTag(model, { tags: [...tags, tag] });
        else onAdd(model, pairs[idx].agent, pairs[idx].source.id, tasks);
      }}>
        <div className="ap-row">
          <h2>{tagging ? modelLabel(model, catalog) : 'Добавить модель'}</h2><div className="ap-grow" />
          <button type="button" className="icon-btn" aria-label="Закрыть" onClick={onCancel}><X size={18} /></button>
        </div>
        {tagging ? (
          <label className="field"><span>Новый тег</span>
            <input autoFocus value={input} onChange={(e) => setInput(e.target.value)} maxLength={64} placeholder="Например, разбор ошибок" />
            <small>{duplicate ? 'Такой тег уже есть' : tags.length >= 32 ? 'У модели уже 32 тега' : !scheme.rules?.selection ? 'Первый тег включает выбор ведущим агентом.' : ''}</small>
          </label>
        ) : <>
          <label className="field"><span>Модель</span>
            <select autoFocus value={model} onChange={(e) => { setModel(e.target.value); setIdx(0); }}>
              <option value="" disabled>Выберите модель</option>
              {model && !choices.some((m) => m.id === model) && <option value={model}>{model}</option>}
              {choices.map((m) => <option key={m.id} value={m.id}>{modelLabel(m.id, catalog)}{modelLabel(m.id, catalog) !== m.id && ' · ' + m.id}</option>)}
            </select>
          </label>
          <label className="field"><span>Агент и источник</span>
            <select value={idx} onChange={(e) => setIdx(Number(e.target.value))} disabled={!pairs.length}>
              {!pairs.length && <option value="0">{model ? 'Нет новых совместимых связок' : 'Сначала выберите модель'}</option>}
              {pairs.map(({ agent, source }, n) => <option key={n} value={n}>{agentLabel(agent, catalog)} · {source.name}</option>)}
            </select>
          </label>
          <label className="field"><span>Допустимые задачи</span>
            <select value={tasks} onChange={(e) => setTasks(e.target.value)}>
              {TASK_SCOPES.map((s) => <option key={s.id} value={s.id}>{s.label}</option>)}
            </select>
          </label>
        </>}
        <div className="ap-row"><div className="ap-grow" />
          <button type="button" className="ap-button" onClick={onCancel}>Отмена</button>
          <button type="submit" className="ap-button primary" disabled={blocked}>Добавить</button>
        </div>
      </form>
    </dialog>
  );
}
