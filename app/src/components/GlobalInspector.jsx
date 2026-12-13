import React from 'react';
import { AlertCircle, BookOpen, ChevronRight, PanelRightClose, Shield, Sliders } from 'lucide-react';
import { SANDBOX_MODES } from '../domain/catalog.js';
import { queueExecutors } from '../domain/queue.js';

export function GlobalInspector({ scheme, problems, headingId, onMutate, onSelect, onCollapse }) {
  const enabled = scheme.subagents?.enabled !== false;
  const sandbox = scheme.subagents?.sandbox || 'workspace-write';
  // Under «Только чтение» every task reads, so cards for writing tasks get none.
  const writers = queueExecutors(scheme).filter((executor) => executor.tasks === 'writers' && executor.off !== true).length;
  const writersNote = writers
    ? `Карточки «Только пишущие» (${writers}) ${sandbox === 'read-only' ? 'не берут' : 'перестанут брать'} задачи.`
    : '';

  return (
    <div className="insp-body scheme-settings">
      <div className="panel-head">
        <Sliders size={20} className="insp-head-icon" aria-hidden="true" />
        <h2 id={headingId}>Настройки</h2>
        <button
          type="button"
          className="icon-btn"
          onClick={onCollapse}
          title="Свернуть настройки"
          aria-label="Свернуть настройки"
        >
          <PanelRightClose size={18} />
        </button>
      </div>

      <div className="insp-scroll">
        {problems?.length > 0 && (
          <div className="notice notice-error">
            <AlertCircle size={15} />
            <div>
              <strong>Ошибки в настройках</strong>
              <ul className="notice-list">
                {problems.map((p, i) => (
                  <li key={i}>{typeof p === 'string' ? p : p?.message || String(p)}</li>
                ))}
              </ul>
            </div>
          </div>
        )}

        <section className="settings-routing" aria-labelledby="routing-heading">
          <div className="switch-row">
            <h3 id="routing-heading">Маршрутизация</h3>
            <button
              type="button"
              className="switch"
              role="switch"
              aria-checked={enabled}
              aria-label="Маршрутизация субагентов"
              aria-describedby="routing-hint"
              onClick={() =>
                onMutate(
                  enabled ? 'Маршрутизация выключена' : 'Маршрутизация включена',
                  (draft) => {
                    draft.subagents = { ...draft.subagents, enabled: !enabled };
                  }
                )
              }
            />
          </div>
          <p id="routing-hint">
            {enabled
              ? 'Поручения ведущего агента берут карточки из очереди «Субагенты».'
              : 'Поручения выполняет сам ведущий агент.'}
          </p>
        </section>

        <fieldset className="settings-access">
          <legend>
            <span><Shield size={18} aria-hidden="true" /> Права на файлы</span>
          </legend>
          {SANDBOX_MODES.map((mode) => (
            <label key={mode.id} className="settings-option">
              <input
                type="radio"
                name="sandbox-mode"
                checked={sandbox === mode.id}
                aria-labelledby={`sandbox-${mode.id}`}
                aria-describedby={`sandbox-${mode.id}-hint`}
                onChange={() =>
                  onMutate(`Доступ: ${mode.label.toLowerCase()}`, (draft) => {
                    draft.subagents = { ...draft.subagents, sandbox: mode.id };
                  })
                }
              />
              <span className="settings-radio" aria-hidden="true" />
              <span>
                <strong id={`sandbox-${mode.id}`}>{mode.label}</strong>
                <small id={`sandbox-${mode.id}-hint`}>
                  {mode.hint}
                  {mode.id === 'read-only' && writersNote && <span className="settings-warn">{writersNote}</span>}
                </small>
              </span>
            </label>
          ))}
        </fieldset>

        <button
          type="button"
          className="settings-rules"
          data-testid="rules-card"
          onClick={() => onSelect({ type: 'rules' })}
        >
          <BookOpen size={19} aria-hidden="true" />
          <span>Указания ведущему</span>
          <span className="settings-count">{scheme.rules?.models?.length || 0}</span>
          <ChevronRight size={16} aria-hidden="true" />
        </button>

      </div>
    </div>
  );
}
