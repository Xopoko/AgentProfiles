import React, { useEffect, useId, useRef, useState } from 'react';
import { ShieldAlert } from 'lucide-react';
import { cardAccess } from '../domain/access.js';
import './Dialog.css';
import './FullAccess.css';

const OVER_HINTS = {
  'read-only': 'в общих настройках выбрано «Только чтение».',
  tasks: 'субагент берёт только задачи на чтение.',
};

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
      <h2 id={`${uid}-title`}>Включить полный доступ?</h2>
      <div id={`${uid}-text`}>
        <p><strong>{title}</strong></p>
        <p>Любая модель этого субагента сможет без подтверждения выполнять действия с правами вашей учётной записи.</p>
        <ul>
          <li>Читать и менять файлы, в том числе вне проекта.</li>
          <li>Удалять файлы и папки.</li>
          <li>Запускать любые команды.</li>
        </ul>
        <p className="fa-note">
          Задачи на чтение останутся без права записи. Отключение доступа не остановит уже запущенные команды.
        </p>
      </div>
      <div className="ap-row">
        <div className="ap-grow" />
        <button type="button" className="ap-button" data-autofocus="" onClick={onCancel}>Отмена</button>
        <button type="button" className="ap-button fa-confirm" onClick={onConfirm}>Включить</button>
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
        <h3 className="insp-title"><ShieldAlert size={16} aria-hidden="true" /> Полный доступ у всех</h3>
        <p className="row-hint">Включён в общих настройках, в том числе для этого субагента.</p>
        {personal && (
          <div>
            <p className="row-hint">После смены общего режима у субагента останется своё разрешение.</p>
            <button type="button" className="link-btn insp-link" onClick={() => onChange(false)}>Снять личное разрешение</button>
          </div>
        )}
      </section>
    );
  }

  const hint = over ? `${personal ? 'Сейчас не действует' : 'Недоступен'}, поскольку ${OVER_HINTS[over]}`
    : `Разрешить запись вне проекта и выполнение команд без подтверждения. Только для задач с правом записи.${
      codexLead ? ' В Codex требуется полный доступ.' : executor.agent === 'claude-code' ? ' Встроенные субагенты Claude наследуют права главного агента.' : ''}`;
  return (
    <section className={`insp-section fa${active ? ' is-active' : ''}`} data-testid="full-access">
      <div className="switch-row">
        <h3 className="insp-title" id={`${uid}-label`}><ShieldAlert size={16} aria-hidden="true" /> Полный доступ</h3>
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
