import React from 'react';
import { AlertCircle, BookOpen, ChevronRight, Cpu, PanelRightClose, Shield, Sliders } from 'lucide-react';
import { SANDBOX_MODES } from '../domain/catalog.js';
import { startsQwen4 } from '../domain/executorStatus.js';
import { queueExecutors } from '../domain/queue.js';

export function GlobalInspector({ scheme, problems, headingId, onMutate, onSelect, onCollapse }) {
  const enabled = scheme.subagents?.enabled !== false;
  const sandbox = scheme.subagents?.sandbox || 'workspace-write';
  const limit = scheme.subagents?.localLimit ?? 2;
  const autoStart = startsQwen4(scheme);
  const economy = scheme.subagents?.economy === true;
  const workspaceWriters = scheme.subagents?.workspaceWriters === true;
  const setLocal = (notice, patch) => onMutate(notice, (draft) => {
    draft.subagents = { ...draft.subagents, ...patch };
  });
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
              ? 'Поручения Primary Agent берут карточки из очереди «Субагенты».'
              : 'Поручения выполняет сам Primary Agent.'}
          </p>
          <div className="switch-row settings-economy">
            <span id="economy-label">Экономия токенов</span>
            <button type="button" className="switch" role="switch" aria-checked={economy}
              aria-labelledby="economy-label" aria-describedby="economy-hint" data-testid="economy"
              onClick={() => setLocal(economy ? 'Экономия токенов выключена' : 'Экономия токенов включена',
                { economy: !economy })} />
          </div>
          <p id="economy-hint">Короткие ответы, полный отчёт — по запросу. Primary Agent может продолжить диалог. Claude по умолчанию использует базовые инструменты.</p>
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
          {sandbox === 'workspace-write' && (
            <div className="settings-routing settings-writers">
              <div className="switch-row">
                <span id="workspace-writers-label">Запись без подтверждения Codex</span>
                <button type="button" className="switch" role="switch" aria-checked={workspaceWriters}
                  aria-labelledby="workspace-writers-label" aria-describedby="workspace-writers-hint" data-testid="workspace-writers"
                  onClick={() => setLocal(workspaceWriters ? 'Запись без подтверждения Codex выключена' : 'Запись без подтверждения Codex включена',
                    { workspaceWriters: !workspaceWriters })} />
              </div>
              <p id="workspace-writers-hint">В режиме Codex workspace-write можно запускать и продолжать работу пишущих субагентов в текущем проекте. Режим read-only сохраняется.</p>
            </div>
          )}
        </fieldset>

        <section className="settings-routing settings-local" aria-labelledby="local-heading" data-testid="local-settings">
          <h3 id="local-heading"><Cpu size={18} aria-hidden="true" /> Локальная модель</h3>
          <div className="switch-row">
            <label htmlFor="local-limit">Субагентов одновременно</label>
            <select id="local-limit" data-testid="local-limit" value={limit} aria-describedby="local-limit-hint"
              onChange={(event) => setLocal('Лимит локальных субагентов изменён', { localLimit: Number(event.target.value) })}>
              {Array.from({ length: 32 }, (_, i) => <option key={i} value={i + 1}>{i + 1}</option>)}
            </select>
          </div>
          <p id="local-limit-hint">Лимит общий для всех чатов. Если все места заняты, Primary Agent получит отказ с указанием лимита.</p>
          <div className="switch-row">
            <span id="local-autostart-label">Автозапуск Qwen 4</span>
            <button type="button" className="switch" role="switch" aria-checked={autoStart}
              aria-labelledby="local-autostart-label" aria-describedby="local-autostart-hint" data-testid="local-autostart"
              onClick={() => onMutate(autoStart ? 'Автозапуск Qwen 4 выключен' : 'Автозапуск Qwen 4 включён', (draft) => {
                draft.subagents = { ...draft.subagents, autoStartQwen4: !autoStart };
                delete draft.subagents.autoStartCyberfrost;
              })} />
          </div>
          <p id="local-autostart-hint">При получении задачи запускать оригинальную Qwen 4 на ПК и подключать туннель через LocalTunnel.</p>
        </section>

        <button
          type="button"
          className="settings-rules"
          data-testid="rules-card"
          onClick={() => onSelect({ type: 'rules' })}
        >
          <BookOpen size={19} aria-hidden="true" />
          <span>Указания для Primary Agent</span>
          <span className="settings-count">{scheme.rules?.models?.length || 0}</span>
          <ChevronRight size={16} aria-hidden="true" />
        </button>

      </div>
    </div>
  );
}
