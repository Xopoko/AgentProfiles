import React, { useEffect, useId, useRef, useState } from 'react';
import { ShieldAlert } from 'lucide-react';
import { cardAccess } from '../domain/access.js';
import { t } from '../i18n/index.js';
import './Dialog.css';
import './FullAccess.css';

function overHint(over, personal) {
  if (over === 'read-only') return personal ? t('editor.accessIdleReadOnly') : t('editor.accessBlockedReadOnly');
  return personal ? t('editor.accessIdleTasks') : t('editor.accessBlockedTasks');
}

function ConfirmDialog({ title, onCancel, onConfirm }) {
  const ref = useRef(null);
  const uid = useId();
  // The safe answer has the focus; closing gives it back to the switch.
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
    <dialog
      ref={ref}
      className="profile-dialog fa-dialog"
      role="alertdialog"
      aria-labelledby={`${uid}-title`}
      aria-describedby={`${uid}-text`}
      onKeyDown={(event) => event.stopPropagation()}
      onCancel={(event) => {
        event.preventDefault();
        onCancel();
      }}
    >
      <h2 id={`${uid}-title`}>{t('editor.accessConfirmTitle')}</h2>
      <div id={`${uid}-text`}>
        <p><strong>{title}</strong></p>
        <p>{t('editor.accessConfirmText')}</p>
        <ul>
          <li>{t('editor.accessConfirmFiles')}</li>
          <li>{t('editor.accessConfirmDelete')}</li>
          <li>{t('editor.accessConfirmCommands')}</li>
        </ul>
        <p className="fa-note">
          {t('editor.accessConfirmNote')}
        </p>
      </div>
      <div className="ap-row">
        <div className="ap-grow" />
        <button type="button" className="ap-button" data-autofocus="" onClick={onCancel}>{t('editor.cancel')}</button>
        <button type="button" className="ap-button fa-confirm" onClick={onConfirm}>{t('editor.accessConfirm')}</button>
      </div>
    </dialog>
  );
}

/** The card's own full access: turned on after a warning, turned off at once. */
export function FullAccess({ executor, sandbox, codexLead, title, onChange }) {
  const uid = useId();
  const { personal, over, active } = cardAccess(executor, sandbox);
  // The answer counts only for the card it was asked about.
  const subject = JSON.stringify([executor.id, executor.agent, executor.source, executor.model]);
  const [asked, setAsked] = useState(null);

  if (over === 'global') {
    return (
      <section className="insp-section fa" data-testid="full-access">
        <h3 className="insp-title"><ShieldAlert size={16} aria-hidden="true" /> {t('editor.accessGlobal')}</h3>
        <p className="row-hint">{t('editor.accessGlobalHint')}</p>
        {personal && (
          <div>
            <p className="row-hint">{t('editor.accessPersonalKept')}</p>
            <button type="button" className="link-btn insp-link" onClick={() => onChange(false)}>{t('editor.accessPersonalRemove')}</button>
          </div>
        )}
      </section>
    );
  }

  const hint = over ? overHint(over, personal) : [
    t(personal ? 'editor.accessHint' : 'editor.accessConfirmText'),
    codexLead ? t('editor.accessHintCodex') : executor.agent === 'claude-code' ? t('editor.accessHintClaude') : '',
  ].filter(Boolean).join(' ');
  return (
    <section className={`insp-section fa${active ? ' is-active' : ''}`} data-testid="full-access">
      <div className="switch-row">
        <h3 className="insp-title" id={`${uid}-label`}><ShieldAlert size={16} aria-hidden="true" /> {t('editor.access')}</h3>
        <button
          type="button"
          className="switch"
          role="switch"
          aria-checked={personal}
          aria-labelledby={`${uid}-label`}
          aria-describedby={`${uid}-hint`}
          disabled={Boolean(over) && !personal}
          onClick={() => (personal ? onChange(false) : setAsked(subject))}
        />
      </div>
      <p className="row-hint" id={`${uid}-hint`}>{hint}</p>
      {asked === subject && !personal && !over && (
        <ConfirmDialog
          title={title}
          onCancel={() => setAsked(null)}
          onConfirm={() => {
            setAsked(null);
            onChange(true);
          }}
        />
      )}
    </section>
  );
}
