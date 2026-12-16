import React, { useEffect, useRef, useState } from 'react';
import { X } from 'lucide-react';
import { agentLabel, modelLabel, TASK_SCOPES } from '../domain/catalog.js';
import { availableBindings, buildProfiles } from '../domain/selection.js';

export function ModelDialog({ dialog, scheme, catalog, onCancel, onAdd, onTag }) {
  const ref = useRef(null);
  const [model, setModel] = useState(dialog.model || '');
  const [pairKey, setPairKey] = useState('');
  const [tasks, setTasks] = useState('all');
  const [input, setInput] = useState('');
  const profile = buildProfiles(scheme).find((p) => p.model === model);
  const tagging = dialog.kind === 'tag';
  const tags = profile?.tags || [];
  const tag = input.trim().replace(/^#+/, '').trim();
  const duplicate = tags.some((v) => v.toLowerCase() === tag.toLowerCase());
  const choices = catalog.models.filter((m) => !m.hidden || m.id === model);
  const pairs = tagging || !model ? [] : availableBindings(model, scheme, catalog);
  // The choice is kept by agent and source: a catalog refresh may reorder or drop pairs.
  const keyOf = (pair) => pair.agent + ':' + pair.source.id;
  const pair = pairs.find((p) => keyOf(p) === pairKey);
  const firstKey = pairs[0] ? keyOf(pairs[0]) : '';
  useEffect(() => {
    if (!pairKey && firstKey) setPairKey(firstKey);
  }, [pairKey, firstKey]);
  const blocked = tagging ? !tag || duplicate || tags.length >= 32 : !pair;
  // The dialog opens on its first field and gives focus back to the button that opened it.
  // A card that was added opens its panel, which then takes focus itself.
  useEffect(() => {
    const modal = ref.current;
    const opener = document.activeElement;
    modal.showModal();
    modal.querySelector('[data-autofocus]')?.focus();
    return () => {
      modal.close();
      if (opener instanceof HTMLElement && opener.isConnected) opener.focus({ preventScroll: true });
    };
  }, []);
  return (
    <dialog ref={ref} className="profile-dialog" aria-label={tagging ? 'Добавить тег' : 'Новая карточка'} onCancel={onCancel}>
      <form onSubmit={(event) => {
        event.preventDefault();
        if (blocked) return;
        if (tagging) onTag(model, { tags: [...tags, tag] });
        else onAdd(model, pair.agent, pair.source.id, tasks);
      }}>
        <div className="ap-row">
          <h2>{tagging ? modelLabel(model, catalog) : 'Новая карточка'}</h2><div className="ap-grow" />
          <button type="button" className="icon-btn" aria-label="Закрыть" onClick={onCancel}><X size={18} /></button>
        </div>
        {tagging ? (
          <label className="field"><span>Новый тег</span>
            <input data-autofocus="" value={input} onChange={(e) => setInput(e.target.value)} maxLength={64} placeholder="Например, разбор ошибок" />
            <small>{duplicate ? 'Такой тег уже есть' : tags.length >= 32 ? 'У модели уже 32 тега' : !scheme.rules?.selection ? 'Первый тег включит режим «По тегам»: модель выберет Primary Agent.' : ''}</small>
          </label>
        ) : <>
          <label className="field"><span>Модель</span>
            <select data-autofocus="" value={model} onChange={(e) => { setModel(e.target.value); setPairKey(''); }}>
              <option value="" disabled>Выберите модель</option>
              {model && !choices.some((m) => m.id === model) && <option value={model}>{model}</option>}
              {choices.map((m) => <option key={m.id} value={m.id}>{modelLabel(m.id, catalog)}{modelLabel(m.id, catalog) !== m.id && ' · ' + m.id}</option>)}
            </select>
          </label>
          <label className="field"><span>Агент и аккаунт</span>
            <select value={pair ? pairKey : ''} onChange={(e) => setPairKey(e.target.value)} disabled={!pairs.length}>
              {!pairs.length && <option value="">{model ? 'Нет новых совместимых связок' : 'Сначала выберите модель'}</option>}
              {pairs.length > 0 && !pair && <option value="" disabled>Выберите агента и аккаунт</option>}
              {pairs.map((p) => <option key={keyOf(p)} value={keyOf(p)}>{agentLabel(p.agent, catalog)} · {p.source.name}</option>)}
            </select>
          </label>
          <label className="field"><span>Задачи</span>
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
