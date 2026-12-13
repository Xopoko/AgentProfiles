import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Minus, Plus, X } from 'lucide-react';
import { modelLabel, sameModel } from '../domain/catalog.js';
import { buildProfiles, suggestedTags, updateModelProfile } from '../domain/selection.js';
import './ModelNotes.css';

const MAX_TAGS = 32;
const MAX_TAG_LENGTH = 64;
const MAX_NOTE_LENGTH = 2000;
const tagKey = (value) => String(value).trim().toLowerCase();

// A text field keeps a draft and writes it once: on blur, before the window saves or closes,
// and when the field goes away. A write per keystroke would be an undo step and a save each.
export function DraftTextarea({ value = '', onSave, ...props }) {
  const [draft, setDraft] = useState(value);
  const changed = useRef(false);
  const latest = useRef(null);
  latest.current = { draft, value, onSave };
  useEffect(() => {
    if (!changed.current) setDraft(value);
  }, [value]);

  const commit = useCallback(() => {
    if (!changed.current) return;
    changed.current = false;
    const { draft: text, value: saved, onSave: save } = latest.current;
    if (text !== saved) save(text);
  }, []);

  // Closing an inactive native window does not always dispatch a blur event.
  useEffect(() => {
    window.addEventListener('orch:commit-fields', commit);
    return () => {
      window.removeEventListener('orch:commit-fields', commit);
      commit();
    };
  }, [commit]);

  return (
    <textarea
      {...props}
      value={draft}
      onChange={(event) => {
        changed.current = true;
        setDraft(event.target.value);
      }}
      onBlur={commit}
    />
  );
}

function NoteField({ value = '', label, field, icon: Icon, placeholder, onSave }) {
  return (
    <label className={`mn-note mn-note-${field}`}>
      <span><Icon size={15} aria-hidden="true" /> {label}</span>
      <DraftTextarea
        data-testid={`model-${field}`}
        rows={3}
        maxLength={MAX_NOTE_LENGTH}
        placeholder={placeholder}
        value={value}
        onSave={onSave}
      />
    </label>
  );
}

// Tags and notes belong to the model, so every card of that model shares them.
export function ModelNotes({ scheme, catalog, model, onMutate }) {
  const [value, setValue] = useState('');
  const inputRef = useRef(null);
  const profiles = buildProfiles(scheme);
  const profile = profiles.find((item) => sameModel(item.model, model)) || { model, tags: [], strong: '', avoid: '', executors: [] };
  const name = modelLabel(model, catalog);
  const selection = scheme.rules?.selection;
  const byTags = selection?.mode === 'lead' || selection?.mode === 'local';
  const tags = profile.tags;
  const canAdd = tags.length < MAX_TAGS;
  const used = new Set(tags.map(tagKey));
  const suggestions = [];
  for (const tag of [...suggestedTags(profile.model), ...profiles.flatMap((item) => item.tags)]) {
    if (suggestions.length === 3 || used.has(tagKey(tag)) || suggestions.some((item) => tagKey(item) === tagKey(tag))) continue;
    suggestions.push(tag);
  }

  function save(message, patch) {
    let enabled = false;
    onMutate(() => (enabled ? 'Включён выбор по тегам' : message), (draft) => {
      enabled = updateModelProfile(draft, model, patch);
    });
  }

  function addTag(raw) {
    const tag = raw.trim().replace(/^#+/, '').trim();
    if (!tag || !canAdd) return;
    if (!used.has(tagKey(tag))) save(`Тег «${tag}» добавлен`, { tags: [...tags, tag] });
    setValue('');
    inputRef.current?.focus();
  }

  const hint = !byTags
    ? (selection ? 'Теги работают в режиме «По тегам».' : 'Первый новый тег включит выбор по тегам.')
    : profile.executors.length > 1 ? `Общие для всех карточек ${name}.` : 'Ведущий сверяет с ними поручение.';

  return (
    <section className="mn" aria-labelledby="mn-title">
      <h3 id="mn-title">Теги модели</h3>
      <p className="mn-help">{hint}</p>
      <form className="mn-tags" data-testid="model-tags" onSubmit={(event) => {
        event.preventDefault();
        addTag(value);
      }}>
        {tags.map((tag, index) => (
          <span className="ap-tag match" key={`${tag}-${index}`}>
            <span title={tag}>{tag}</span>
            <button type="button" className="icon-btn" aria-label={`Удалить тег «${tag}»`}
              onClick={() => save(`Тег «${tag}» удалён`, { tags: tags.filter((_, position) => position !== index) })}>
              <X size={13} aria-hidden="true" />
            </button>
          </span>
        ))}
        {canAdd && (
          <input
            ref={inputRef}
            type="text"
            autoComplete="off"
            value={value}
            maxLength={MAX_TAG_LENGTH}
            placeholder="+ Тег"
            aria-label="Новый тег"
            title="Введите тег и нажмите Enter"
            data-testid="model-tag-input"
            onChange={(event) => setValue(event.target.value)}
          />
        )}
      </form>
      {canAdd && suggestions.length > 0 && (
        <div className="mn-suggestions">
          {suggestions.map((tag) => <button key={tag} type="button" onClick={() => addTag(tag)}>+ {tag}</button>)}
        </div>
      )}
      <NoteField key={`${profile.model}:strong`} field="strong" label="Сильные стороны" icon={Plus} value={profile.strong}
        placeholder="Какие задачи лучше поручать этой модели?" onSave={(strong) => save('Заметка сохранена', { strong })} />
      <NoteField key={`${profile.model}:avoid`} field="avoid" label="Ограничения" icon={Minus} value={profile.avoid}
        placeholder="Когда лучше выбрать другую модель?" onSave={(avoid) => save('Заметка сохранена', { avoid })} />
    </section>
  );
}
