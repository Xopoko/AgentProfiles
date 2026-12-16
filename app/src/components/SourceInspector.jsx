import React, { useEffect, useId, useRef, useState } from 'react';
import { Trash2, X } from 'lucide-react';
import { SOURCE_KINDS } from '../domain/catalog.js';
import { quotaView } from '../domain/limits.js';
import { LimitBars } from './LimitBars.jsx';

// The core rejects a home with ';' and probes a relative path against its own working folder.
export function folderProblem(value) {
  if (!/^(?:[A-Za-z]:[\\/]|\\\\|\/)/.test(value)) return 'Нужен полный путь к папке';
  return value.includes(';') ? 'В пути не может быть «;»' : '';
}

export const urlProblem = (value) => (/^https?:\/\/\S+$/i.test(value) ? '' : 'Адрес начинается с http:// или https://');
export const envProblem = (value) => (/^[A-Za-z_][A-Za-z0-9_]*$/.test(value) ? '' : 'Только латинские буквы, цифры и _');

export const hasFolder = (source) => source.home !== undefined || (source.kind === 'subscription' && source.vendor === 'openai');

// A draft saved once, on Enter, on leaving the field or before the window closes:
// one undo step per edit, and a half-typed folder never reaches the scheme.
function DraftField({ label, value = '', placeholder, hint, required = false, check, onSave }) {
  const [draft, setDraft] = useState(value);
  const [error, setError] = useState('');
  const changed = useRef(false);
  const noteId = useId();
  useEffect(() => {
    if (!changed.current) setDraft(value);
  }, [value]);

  function revert() {
    changed.current = false;
    setDraft(value);
    setError('');
  }

  function commit() {
    if (!changed.current) return;
    const next = draft.trim();
    if (!next && required) {
      revert();
      return;
    }
    const problem = next && check ? check(next) : '';
    if (problem) {
      setError(problem);
      return;
    }
    changed.current = false;
    setDraft(next);
    if (next !== value) onSave(next);
  }

  // Closing an inactive native window does not always dispatch a blur event.
  useEffect(() => {
    if (!changed.current) return undefined;
    window.addEventListener('orch:commit-fields', commit);
    return () => window.removeEventListener('orch:commit-fields', commit);
  });

  const note = error || hint;
  return (
    <label className="field">
      <span>{label}</span>
      <input
        type="text"
        value={draft}
        placeholder={placeholder}
        spellCheck={false}
        autoComplete="off"
        aria-invalid={error ? true : undefined}
        aria-describedby={note ? noteId : undefined}
        onChange={(event) => {
          changed.current = true;
          setDraft(event.target.value);
          setError('');
        }}
        onBlur={commit}
        onKeyDown={(event) => {
          if (event.key === 'Enter') {
            event.preventDefault();
            commit();
          } else if (event.key === 'Escape' && changed.current) {
            event.preventDefault();
            revert();
          }
        }}
      />
      {note && <small id={noteId} data-tone={error ? 'danger' : undefined}>{note}</small>}
    </label>
  );
}

/** Name and connection of an account: the folder of a Codex login, a server address or a key variable. */
export function SourceFields({ source, onMutate }) {
  const update = (message, patch) => onMutate(message, (draft) => {
    const entry = draft.sources.find((item) => item.id === source.id);
    if (entry) patch(entry);
  });

  return (
    <div className="source-fields">
      <DraftField
        label="Название"
        value={source.name || ''}
        placeholder={source.id}
        onSave={(name) => update('Название аккаунта изменено', (entry) => {
          if (name) entry.name = name;
          else delete entry.name;
        })}
      />
      {hasFolder(source) && (
        <details className="source-advanced">
          <summary>Дополнительно</summary>
          <DraftField
            label="Папка CODEX_HOME"
            value={source.home || ''}
            required
            check={folderProblem}
            onSave={(home) => update('Папка аккаунта изменена', (entry) => { entry.home = home; })}
          />
        </details>
      )}
      {(source.kind === 'local' || source.url !== undefined) && (
        <DraftField
          label="Адрес сервера"
          value={source.url || ''}
          placeholder="http://127.0.0.1:8081"
          required
          check={urlProblem}
          onSave={(url) => update('Адрес сервера изменён', (entry) => { entry.url = url; })}
        />
      )}
      {(source.kind === 'api' || source.keyEnv !== undefined) && (
        <DraftField
          label="Переменная окружения с ключом"
          value={source.keyEnv || ''}
          placeholder="OPENROUTER_API_KEY"
          hint="Сам ключ в настройках не хранится."
          required
          check={envProblem}
          onSave={(keyEnv) => update('Переменная ключа изменена', (entry) => { entry.keyEnv = keyEnv; })}
        />
      )}
    </div>
  );
}

export function DeleteSourceButton({ used, onDelete }) {
  return (
    <button
      type="button"
      className="btn btn-danger-ghost"
      disabled={used > 0}
      title={used > 0 ? 'Аккаунт используют субагенты или Primary Agent — сначала переключите их на другой' : undefined}
      onClick={onDelete}
    >
      <Trash2 size={14} aria-hidden="true" />
      Удалить аккаунт
    </button>
  );
}

// The account page lives in «Аккаунты»; this panel keeps the same fields wherever it still opens.
export function SourceInspector({ source, sourceStatus, scheme, onClose, onMutate, onDelete, nowMs }) {
  const used = (scheme.orchestrators || []).filter((lead) => lead.source === source.id).length
    + (scheme.subagents?.levels || []).reduce((count, level) => count + (level.executors || []).filter((ex) => ex.source === source.id).length, 0);
  const quota = quotaView(null, source, { [source.id]: sourceStatus }, nowMs);

  return (
    <div className="insp-body">
      <div className="panel-head">
        <h2>{source.name || source.id}</h2>
        <span className="insp-id">{SOURCE_KINDS[source.kind]?.label || source.kind}</span>
        <button type="button" className="icon-btn" onClick={onClose} aria-label="Закрыть инспектор">
          <X size={15} />
        </button>
      </div>
      <div className="insp-scroll">
        <div className="insp-section">
          <LimitBars quota={quota} size="regular" />
        </div>
        <div className="insp-section">
          <SourceFields source={source} onMutate={onMutate} />
        </div>
      </div>
      <div className="insp-foot">
        <DeleteSourceButton used={used} onDelete={onDelete} />
      </div>
    </div>
  );
}
