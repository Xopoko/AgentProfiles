import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Minus, Plus, X } from 'lucide-react';
import { modelLabel, sameModel } from '../domain/catalog.js';
import { routeMode } from '../domain/queue.js';
import { buildProfiles, suggestedTags, updateModelProfile } from '../domain/selection.js';
import { t } from '../i18n/index.js';
import './ModelNotes.css';

const MAX_TAGS = 32;
const MAX_TAG_LENGTH = 64;
const MAX_NOTE_LENGTH = 2000;
const tagKey = (value) => String(value).trim().toLowerCase();
const parseTags = (text) => text.split(/[,\r\n]+/)
  .map((part) => part.trim().replace(/^#+/, '').replace(/\s+/g, ' ').trim()).filter(Boolean);

// Splits new tags into those that fit and those over a limit. Repeats are dropped.
function planTags(tags, list) {
  const known = new Set(tags.map(tagKey));
  const added = [];
  const left = [];
  for (const tag of list) {
    if (known.has(tagKey(tag))) continue;
    known.add(tagKey(tag));
    (tag.length > MAX_TAG_LENGTH || tags.length + added.length >= MAX_TAGS ? left : added).push(tag);
  }
  return { added, left };
}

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
  // Refs, because leaving the field and closing the panel can both commit before a render.
  const draftRef = useRef('');
  const tagsRef = useRef([]);
  const commitRef = useRef(null);
  const pressed = useRef(false);
  const profiles = buildProfiles(scheme);
  const profile = profiles.find((item) => sameModel(item.model, model)) || { model, tags: [], strong: '', avoid: '', executors: [] };
  const name = modelLabel(model, catalog);
  const selection = scheme.rules?.selection;
  const byTags = routeMode(scheme) !== 'priority';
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
    if (patch.tags) tagsRef.current = patch.tags;
    onMutate(() => (enabled ? t('editor.selectionOn') : message), (draft) => {
      enabled = updateModelProfile(draft, model, patch);
    });
  }

  function setDraft(text) {
    draftRef.current = text;
    setValue(text);
  }

  function addTags(list) {
    const { added, left } = planTags(tagsRef.current, list);
    if (added.length) {
      save(added.length === 1 ? t('editor.tagAdded', { tag: added[0] }) : t('editor.tagsAdded', { count: added.length }),
        { tags: [...tagsRef.current, ...added] });
    }
    return left;
  }

  function removeTag(index) {
    save(t('editor.tagRemoved', { tag: tags[index] }), { tags: tags.filter((_, position) => position !== index) });
    inputRef.current?.focus();
  }

  function pasteTags(event) {
    // A one-line field drops line breaks and would glue the tags together.
    const text = event.clipboardData.getData('text');
    if (!/[\r\n]/.test(text.trim())) return;
    event.preventDefault();
    const { selectionStart, selectionEnd } = event.currentTarget;
    setDraft(value.slice(0, selectionStart) + text.trim().replace(/\s*[\r\n]+\s*/g, ', ') + value.slice(selectionEnd));
  }

  tagsRef.current = tags;
  // Tags over a limit stay in the field.
  commitRef.current = () => {
    if (draftRef.current) setDraft(addTags(parseTags(draftRef.current)).join(', '));
  };

  useEffect(() => {
    const commit = () => commitRef.current();
    const settle = () => {
      if (document.activeElement !== inputRef.current) commit();
    };
    const press = () => { pressed.current = true; };
    const release = () => {
      pressed.current = false;
      setTimeout(settle);
    };
    window.addEventListener('orch:commit-fields', commit);
    window.addEventListener('pointerdown', press, true);
    window.addEventListener('pointerup', release, true);
    window.addEventListener('pointercancel', release, true);
    window.addEventListener('click', settle, true);
    return () => {
      window.removeEventListener('orch:commit-fields', commit);
      window.removeEventListener('pointerdown', press, true);
      window.removeEventListener('pointerup', release, true);
      window.removeEventListener('pointercancel', release, true);
      window.removeEventListener('click', settle, true);
      commit();
    };
  }, []);

  // A new tag moves the layout. During a mouse press it waits for the click, or the click would miss.
  // When only the window loses focus, the field stays active and keeps its draft.
  function leaveField(event) {
    if (!pressed.current && document.activeElement !== event.currentTarget) commitRef.current();
  }

  // Keeps focus, and so the draft, in the field while a tag button is clicked.
  const keepFocus = (event) => event.preventDefault();

  const { left } = planTags(tags, parseTags(value));
  let hint = profile.executors.length > 1 ? t('editor.notesShared', { model: name }) : t('editor.notesPrimary');
  if (selection?.mode === 'local') hint = t('editor.notesLocal');
  if (selection?.mode === 'smart') hint = t('editor.notesSmart');
  if (left.some((tag) => tag.length > MAX_TAG_LENGTH)) hint = t('editor.tagTooLong', { max: MAX_TAG_LENGTH });
  else if (left.length) hint = t('editor.tagsOverLimit', { max: MAX_TAGS, extra: left.length });
  else if (value.trim()) hint = t('editor.tagKeys');
  else if (!byTags) hint = selection ? t('editor.tagsIgnored') : t('editor.firstTagEnables');

  return (
    <section className="mn" aria-labelledby="mn-title">
      <div className="mn-heading">
        <h3 id="mn-title">{t('queue.factorTags')}</h3>
        <span dir="ltr">{tags.length} / {MAX_TAGS}</span>
      </div>
      <p className={`mn-help${left.length ? ' is-warn' : ''}`} id="mn-help" aria-live="polite">{hint}</p>
      <form className="mn-tags" data-testid="model-tags" onSubmit={(event) => {
        event.preventDefault();
        commitRef.current();
      }}>
        {tags.map((tag, index) => (
          <span className="ap-tag match" key={`${tag}-${index}`}>
            <span title={tag}>{tag}</span>
            <button type="button" className="icon-btn" aria-label={t('editor.removeTag', { tag })}
              onMouseDown={keepFocus} onClick={() => removeTag(index)}>
              <X size={13} aria-hidden="true" />
            </button>
          </span>
        ))}
        <input
          ref={inputRef}
          type="text"
          autoComplete="off"
          value={value}
          readOnly={!canAdd && !value}
          placeholder={canAdd ? t('editor.addTag') : t('editor.tagLimit', { max: MAX_TAGS })}
          aria-label={t('editor.newTag')}
          aria-describedby="mn-help"
          aria-invalid={left.length > 0}
          title={t('editor.tagsByComma')}
          data-testid="model-tag-input"
          onChange={(event) => setDraft(event.target.value)}
          onPaste={pasteTags}
          onBlur={leaveField}
          onKeyDown={(event) => {
            if (event.key !== 'Escape' || !value) return;
            event.preventDefault();
            setDraft('');
          }}
        />
      </form>
      {canAdd && suggestions.length > 0 && (
        <div className="mn-suggestions">
          {suggestions.map((tag) => (
            <button key={tag} type="button" onMouseDown={keepFocus} onClick={() => {
              addTags([tag]);
              inputRef.current?.focus();
            }}>+ {tag}</button>
          ))}
        </div>
      )}
      {byTags && selection.useNotes === false && <p className="mn-help">{t('editor.notesUnused')}</p>}
      <NoteField key={`${profile.model}:strong`} field="strong" label={t('editor.strengths')} icon={Plus} value={profile.strong}
        placeholder={t('editor.strengthsPlaceholder')} onSave={(strong) => save(t('editor.noteSaved'), { strong })} />
      <NoteField key={`${profile.model}:avoid`} field="avoid" label={t('editor.limitations')} icon={Minus} value={profile.avoid}
        placeholder={t('editor.limitationsPlaceholder')} onSave={(avoid) => save(t('editor.noteSaved'), { avoid })} />
    </section>
  );
}
