import React, { useEffect, useId, useRef, useState } from 'react';
import { Trash2, X } from 'lucide-react';
import { SOURCE_KINDS } from '../domain/catalog.js';
import { quotaView } from '../domain/limits.js';
import { LimitBars } from './LimitBars.jsx';
import { t } from '../i18n/index.js';

// The core rejects a home with ';' and probes a relative path against its own working folder.
export function folderProblem(value) {
  if (!/^(?:[A-Za-z]:[\\/]|\\\\|\/)/.test(value)) return t('accounts.fullPathRequired');
  return value.includes(';') ? t('accounts.noSemicolon') : '';
}

export const urlProblem = (value) => (/^https?:\/\/\S+$/i.test(value) ? '' : t('accounts.urlScheme'));
export const envProblem = (value) => (/^[A-Za-z_][A-Za-z0-9_]*$/.test(value) ? '' : t('accounts.envCharacters'));

export const hasFolder = (source) => source.home !== undefined || (source.kind === 'subscription' && source.vendor === 'openai');

// A draft saved once, on Enter, on leaving the field or before the window closes:
// one undo step per edit, and a half-typed folder never reaches the scheme.
function DraftField({ label, value = '', placeholder, hint, required = false, check, onSave }) {
  const [draft, setDraft] = useState(value);
  const [invalid, setInvalid] = useState(false);
  const error = invalid && check ? check(draft.trim()) : '';
  const changed = useRef(false);
  const noteId = useId();
  useEffect(() => {
    if (!changed.current) setDraft(value);
  }, [value]);

  function revert() {
    changed.current = false;
    setDraft(value);
    setInvalid(false);
  }

  function commit() {
    if (!changed.current) return;
    const next = draft.trim();
    if (!next && required) {
      revert();
      return;
    }
    if (next && check?.(next)) {
      setInvalid(true);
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
          setInvalid(false);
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
        label={t('accounts.name')}
        value={source.name || ''}
        placeholder={source.id}
        onSave={(name) => update(t('accounts.nameChanged'), (entry) => {
          if (name) entry.name = name;
          else delete entry.name;
        })}
      />
      {hasFolder(source) && (
        <details className="source-advanced">
          <summary>{t('accounts.advanced')}</summary>
          <DraftField
            label={t('accounts.codexHome')}
            value={source.home || ''}
            required
            check={folderProblem}
            onSave={(home) => update(t('accounts.folderChanged'), (entry) => { entry.home = home; })}
          />
        </details>
      )}
      {(source.kind === 'local' || source.url !== undefined) && (
        <DraftField
          label={t('accounts.serverAddress')}
          value={source.url || ''}
          placeholder="http://127.0.0.1:8081"
          required
          check={urlProblem}
          onSave={(url) => update(t('accounts.addressChanged'), (entry) => { entry.url = url; })}
        />
      )}
      {(source.kind === 'api' || source.keyEnv !== undefined) && (
        <DraftField
          label={t('accounts.keyVariable')}
          value={source.keyEnv || ''}
          placeholder="OPENROUTER_API_KEY"
          hint={t('accounts.keyNotStored')}
          required
          check={envProblem}
          onSave={(keyEnv) => update(t('accounts.keyVariableChanged'), (entry) => { entry.keyEnv = keyEnv; })}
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
      title={used > 0 ? t('accounts.deleteInUse') : undefined}
      onClick={onDelete}
    >
      <Trash2 size={14} aria-hidden="true" />
      {t('accounts.deleteAccount')}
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
        <button type="button" className="icon-btn" onClick={onClose} aria-label={t('accounts.closeInspector')}>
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
