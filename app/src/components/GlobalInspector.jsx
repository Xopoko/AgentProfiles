import { t, locale, languages, setLanguage } from '../i18n/index.js';
import React, { useState } from 'react';
import { AlertCircle, BookOpen, ChevronRight, Cpu, Languages, PanelRightClose, Shield, Sliders } from 'lucide-react';
import { localStartEnabled, MAX_LOCAL, parallelLimit } from '../../../launcher/core/parallel.mjs';
import { SANDBOX_MODES } from '../domain/catalog.js';
import { queueExecutors } from '../domain/queue.js';

function LanguagePicker() {
  const [failed, setFailed] = useState(false);
  const change = async (event) => {
    setFailed(false);
    try {
      await setLanguage(event.target.value);
    } catch {
      setFailed(true);
    }
  };

  return (
    <div className="settings-routing settings-language">
      <label htmlFor="language"><Languages size={18} aria-hidden="true" />{t('app.language')}</label>
      <select id="language" data-testid="language" value={locale()} onChange={change} dir="auto">
        {Object.entries(languages).map(([code, name]) => (
          <option value={code} lang={code} dir="auto" key={code}>{name}</option>
        ))}
      </select>
      {failed && <p role="alert">{t('app.languageError')}</p>}
    </div>
  );
}

export function GlobalInspector({ scheme, status, problems, headingId, onMutate, onSelect, onCollapse }) {
  const enabled = scheme.subagents?.enabled !== false;
  const sandbox = scheme.subagents?.sandbox || 'workspace-write';
  const limit = parallelLimit(scheme.subagents, null);
  const autoStart = localStartEnabled(scheme);
  const economy = scheme.subagents?.economy === true;
  const feedback = scheme.subagents?.feedback === true;
  const workspaceWriters = scheme.subagents?.workspaceWriters === true;
  const setLocal = (notice, patch) => onMutate(notice, (draft) => {
    draft.subagents = { ...draft.subagents, ...patch };
  });
  // Under «Только чтение» every task reads, so cards for writing tasks get none.
  const writers = queueExecutors(scheme).filter((executor) => executor.tasks === 'writers' && executor.off !== true).length;
  const writersNote = writers
    ? t(sandbox === 'read-only' ? 'app.writersBlocked' : 'app.writersWillStop', { writers })
    : '';

  return (
    <div className="insp-body scheme-settings">
      <div className="panel-head">
        <Sliders size={20} className="insp-head-icon" aria-hidden="true" />
        <h2 id={headingId}>{t('app.settings')}</h2>
        <button
          type="button"
          className="icon-btn"
          onClick={onCollapse}
          title={t('app.collapseSettings')}
          aria-label={t('app.collapseSettings')}
        >
          <PanelRightClose size={18} />
        </button>
      </div>

      <div className="insp-scroll">
        <LanguagePicker />
        {problems?.length > 0 && (
          <div className="notice notice-error">
            <AlertCircle size={15} />
            <div>
              <strong>{t('app.problems')}</strong>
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
            <h3 id="routing-heading">{t('app.routing')}</h3>
            <button
              type="button"
              className="switch"
              role="switch"
              aria-checked={enabled}
              aria-label={t('app.queueRouting')}
              aria-describedby="routing-hint"
              onClick={() =>
                onMutate(
                  enabled ? t('app.routingOff') : t('app.routingOn'),
                  (draft) => {
                    draft.subagents = { ...draft.subagents, enabled: !enabled };
                  }
                )
              }
            />
          </div>
          <p id="routing-hint">
            {enabled
              ? t('app.routingEnabled')
              : t('app.routingDisabled')}
          </p>
          <div className="switch-row settings-economy">
            <span id="economy-label">{t('app.economy')}</span>
            <button type="button" className="switch" role="switch" aria-checked={economy}
              aria-labelledby="economy-label" aria-describedby="economy-hint" data-testid="economy"
              onClick={() => setLocal(economy ? t('app.economyOff') : t('app.economyOn'),
                { economy: !economy })} />
          </div>
          <p id="economy-hint">{t('app.economyHint')}</p>
          <div className="switch-row settings-economy">
            <span id="feedback-label">{t('feedback.title')}</span>
            <button type="button" className="switch" role="switch" aria-checked={feedback}
              aria-labelledby="feedback-label" aria-describedby="feedback-hint" data-testid="feedback"
              onClick={() => setLocal(feedback ? t('feedback.off') : t('feedback.on'),
                { feedback: !feedback })} />
          </div>
          <p id="feedback-hint">{t('feedback.hint')}</p>
        </section>

        <fieldset className="settings-access">
          <legend>
            <span><Shield size={18} aria-hidden="true" /> {t('app.access')}</span>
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
                  onMutate(t('app.accessChanged', { mode: mode.label.toLocaleLowerCase(locale()) }), (draft) => {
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
          {sandbox === 'workspace-write' && (
            <div className="settings-routing settings-writers">
              <div className="switch-row">
                <span id="workspace-writers-label">{t('app.writers')}</span>
                <button type="button" className="switch" role="switch" aria-checked={workspaceWriters}
                  aria-labelledby="workspace-writers-label" aria-describedby="workspace-writers-hint" data-testid="workspace-writers"
                  onClick={() => setLocal(workspaceWriters ? t('app.writersOff') : t('app.writersOn'),
                    { workspaceWriters: !workspaceWriters })} />
              </div>
              <p id="workspace-writers-hint">{t('app.writersHint')}</p>
            </div>
          )}
        </fieldset>

        <section className="settings-routing settings-local" aria-labelledby="local-heading" data-testid="local-settings">
          <h3 id="local-heading"><Cpu size={18} aria-hidden="true" /> {t('app.local')}</h3>
          <div className="switch-row">
            <label htmlFor="local-limit">{t('app.concurrent')}</label>
            <select id="local-limit" data-testid="local-limit" value={limit} aria-describedby="local-limit-hint"
              onChange={(event) => setLocal(t('app.limitChanged'), { localLimit: Number(event.target.value) })}>
              {Array.from({ length: MAX_LOCAL }, (_, i) => <option key={i} value={i + 1}>{i + 1}</option>)}
            </select>
          </div>
          <p id="local-limit-hint">{t('app.limitHint')}</p>
          {(status?.services?.localStart || autoStart) && (
            <>
              <div className="switch-row">
                <span id="local-autostart-label">{t('app.auto')}</span>
                <button type="button" className="switch" role="switch" aria-checked={autoStart}
                  aria-labelledby="local-autostart-label" aria-describedby="local-autostart-hint" data-testid="local-autostart"
                  onClick={() => onMutate(autoStart ? t('app.autoOff') : t('app.autoOn'), (draft) => {
                    draft.subagents = { ...draft.subagents, autoStartLocal: !autoStart };
                    delete draft.subagents.autoStartQwen4;
                    delete draft.subagents.autoStartCyberfrost;
                  })} />
              </div>
              <p id="local-autostart-hint">{t('app.autoHint')}</p>
            </>
          )}
        </section>

        <button
          type="button"
          className="settings-rules"
          data-testid="rules-card"
          onClick={() => onSelect({ type: 'rules' })}
        >
          <BookOpen size={19} aria-hidden="true" />
          <span>{t('app.instructions')}</span>
          <span className="settings-count">{scheme.rules?.models?.length || 0}</span>
          <ChevronRight size={16} aria-hidden="true" />
        </button>

      </div>
    </div>
  );
}
