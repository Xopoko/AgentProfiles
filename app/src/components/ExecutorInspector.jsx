import React, { useEffect, useId, useRef, useState } from 'react';
import { AlertCircle, ChevronDown, Copy, Trash2, X } from 'lucide-react';
import {
  EFFORTS,
  TASK_SCOPES,
  agentLabel,
  checkModelCompatibility,
  compatibleModelsFor,
  compatibleSourcesFor,
  defaultEffortFor,
  defaultModelFor,
  defaultSourceForAgent,
  effortLabel,
  executorDisplayTitle,
  hasEffortSuffix,
  liveModelLabel,
  modelEfforts,
  modelLabel,
} from '../domain/catalog.js';
import { RUNNERS, fitExecutor, isRoutablePair, retargetExecutor } from '../domain/selection.js';
import { quotaView } from '../domain/limits.js';
import { queueOrder } from '../domain/queue.js';
import { appEnabled } from '../domain/appSwitch.js';
import { dropMovedAccess } from '../domain/access.js';
import { FullAccess } from './FullAccess.jsx';
import { LimitBars } from './LimitBars.jsx';
import { ModelPicker } from './ModelPicker.jsx';
import { ModelGlyph } from './nodes/AgentGlyph.jsx';

// Without a `models` list a card takes a tagged model only in these cases; otherwise only its own model.
function takesAnyModel(executor, src) {
  if (executor.agent === 'codex') return !executor.model;
  if (executor.agent === 'claude-code') return src?.vendor === 'anthropic';
  if (executor.agent === 'copilot') return Boolean(src) && src.vendor !== 'github';
  return false;
}

// Arrow keys, Home and End inside a radio group, as in the APG pattern: the index of the
// radio to pick, or -1 for any other key.
export function radioKey(event, index, count) {
  const keys = { ArrowLeft: index - 1, ArrowUp: index - 1, ArrowRight: index + 1, ArrowDown: index + 1, Home: 0, End: count - 1 };
  if (!(event.key in keys) || count < 1) return -1;
  event.preventDefault();
  return (keys[event.key] + count) % count;
}

const TASK_HINTS = {
  all: 'Берёт любые поручения',
  writers: 'Только поручения, которые меняют файлы',
  'read-only': 'Только поручения без правок: поиск, обзор, проверка',
};

// What the top of the panel says when the queue gave the card no role.
function cardState(role, { off, routing, appOff, position }) {
  if (role) return role;
  if (off) return { tone: 'muted', label: 'Выключен', title: 'Субагент пропускается, место в очереди сохраняется' };
  if (appOff) return { tone: 'muted', label: 'AgentProfiles выключен', title: 'Агенты работают со своими встроенными средствами' };
  if (!routing) return { tone: 'muted', label: 'Субагенты выключены', title: 'Поручения выполняет сам Primary Agent' };
  return { tone: 'muted', label: `${position}-й в очереди · в запасе` };
}

function accountName(source) {
  return source ? source.name || source.id : 'нет аккаунта';
}

function retargetNote(result, sources, catalog) {
  if (!result.switched) return '';
  const source = sources.find((s) => s.id === result.source);
  const title = executorDisplayTitle({ agent: result.agent }, source, catalog);
  return `${modelLabel(result.model, catalog)} запускает ${agentLabel(result.agent, catalog)} — субагент переведён на ${title}`;
}

export function ExecutorInspector({
  executor,
  scheme,
  sources,
  catalog,
  statuses,
  role,
  nowMs,
  onClose,
  onSelect,
  onMutate,
  onDuplicate,
  onDelete,
  extra,
  running = 0,
  headingId,
}) {
  const uid = useId();
  const headingRef = useRef(null);
  const [note, setNote] = useState('');
  const [picker, setPicker] = useState(null);
  const [moreOpen, setMoreOpen] = useState(false);
  const src = sources.find((s) => s.id === executor.source) || null;
  const compatSources = compatibleSourcesFor(executor.agent, sources, catalog);
  const sourceList = compatSources.some((s) => s.id === executor.source)
    ? compatSources
    : [src, ...compatSources].filter(Boolean);
  const agentList = (catalog?.agents || []).filter((a) => RUNNERS.has(a.id) || a.id === executor.agent);
  // Until the catalog has found an agent, «not installed» only means «not checked yet».
  const catalogKnown = (catalog?.agents || []).some((a) => a.installed);
  const supported = isRoutablePair(executor.agent, src, catalog);
  const compatModels = compatibleModelsFor(executor.agent, src, catalog);
  const quota = quotaView(executor, src, statuses, nowMs);
  const modelName = liveModelLabel(executor.model, catalog, statuses?.[executor.source]);

  const efforts = modelEfforts(executor.model, executor.agent, catalog);
  const showEffort = efforts.length > 0 || (Boolean(executor.effort) && !hasEffortSuffix(executor.model));
  const allowedModels = Array.isArray(executor.models) ? executor.models : null;
  const allAllowed = !allowedModels || allowedModels.length === 0;
  const anyModel = takesAnyModel(executor, src);
  const isOff = Boolean(executor.off);
  const scope = executor.tasks || 'all';
  const state = cardState(role, {
    off: isOff,
    routing: scheme.subagents?.enabled !== false,
    appOff: !appEnabled(scheme),
    position: queueOrder(scheme).findIndex((e) => e.id === executor.id) + 1,
  });

  // The panel opens on its heading, so the keyboard lands in the card that was opened.
  useEffect(() => {
    headingRef.current?.focus({ preventScroll: true });
  }, []);

  const updateExecutor = (label, patchFn) => {
    onMutate(label, (draft) => {
      for (const l of draft.subagents.levels) {
        const idx = l.executors.findIndex((e) => e.id === executor.id);
        if (idx >= 0) {
          const next = { ...l.executors[idx] };
          patchFn(next);
          l.executors[idx] = next;
          return;
        }
      }
    });
  };

  const handleAgentChange = (nextAgent) => {
    const nextSrc =
      compatibleSourcesFor(nextAgent, sources, catalog).find((s) => s.id === executor.source) ||
      defaultSourceForAgent(nextAgent, sources, catalog);
    // A model the new agent also runs stays; only one it cannot run is replaced.
    const keep = Boolean(executor.model) && checkModelCompatibility(nextAgent, executor.model, nextSrc, catalog).ok;
    const nextModel = keep ? executor.model : defaultModelFor(nextAgent, nextSrc, catalog);
    if (!nextModel) {
      setNote('Нет доступных моделей для этого аккаунта. Проверьте вход и обновите список моделей.');
      return;
    }
    const nextEffort = keep ? executor.effort : defaultEffortFor(nextModel, nextAgent, catalog);
    const label = keep || !nextModel
      ? `Агент: ${agentLabel(nextAgent, catalog)}`
      : `Агент: ${agentLabel(nextAgent, catalog)}, модель: ${modelLabel(nextModel, catalog)}`;
    setNote('');
    updateExecutor(label, (ex) => {
      ex.agent = nextAgent;
      if (nextSrc) ex.source = nextSrc.id;
      ex.model = nextModel;
      if (nextEffort) ex.effort = nextEffort;
      else delete ex.effort;
      if (nextAgent === 'codex') ex.clean = true;
      delete ex.models;
      fitExecutor(ex, nextSrc, catalog);
      dropMovedAccess(ex, executor);
    });
  };

  const handleSourceChange = (nextSourceId) => {
    const nextSrc = sources.find((s) => s.id === nextSourceId) || null;
    if (executor.agent === 'codex' && !defaultModelFor('codex', nextSrc, catalog)) {
      setNote('Нет доступных моделей для этого аккаунта. Проверьте вход и обновите список моделей.');
      return;
    }
    setNote('');
    updateExecutor(`Аккаунт: ${nextSrc?.name || nextSourceId}`, (ex) => {
      ex.source = nextSourceId;
      fitExecutor(ex, nextSrc, catalog);
      dropMovedAccess(ex, executor);
    });
  };

  const openPicker = (anchor) => {
    setPicker((current) => (current ? null : { anchor, error: '' }));
  };

  const closePicker = (restoreFocus) => {
    const anchor = picker?.anchor;
    setPicker(null);
    if (restoreFocus) anchor?.focus();
  };

  // Every model choice, picked or typed, goes through retargetExecutor.
  const pickModel = (model) => {
    const result = retargetExecutor(structuredClone(scheme), executor.id, model, catalog);
    if (!result.ok) {
      setPicker((current) => current && { ...current, error: `Ни один агент из схемы не запускает «${model}».` });
      return;
    }
    closePicker(true);
    setNote(retargetNote(result, sources, catalog));
    if (result.model === executor.model && !result.switched) return;
    const label = modelLabel(result.model, catalog);
    const agent = agentLabel(result.agent, catalog);
    const target = sources.find((s) => s.id === result.source);
    const message = result.switched
      ? `${label} запускает ${agent}: субагент перешёл на ${agent} · ${accountName(target)}`
      : `Модель: ${label}`;
    onMutate(message, (draft) => {
      retargetExecutor(draft, executor.id, model, catalog);
    });
  };

  const pickScope = (id) => {
    if (id === scope) return;
    const item = TASK_SCOPES.find((t) => t.id === id);
    updateExecutor(`Задачи: ${item.label.toLowerCase()}`, (ex) => {
      if (id === 'all') delete ex.tasks;
      else ex.tasks = id;
    });
  };

  const scopeKeyDown = (event) => {
    const next = radioKey(event, Math.max(0, TASK_SCOPES.findIndex((t) => t.id === scope)), TASK_SCOPES.length);
    if (next < 0) return;
    const group = event.currentTarget.parentElement;
    pickScope(TASK_SCOPES[next].id);
    requestAnimationFrame(() => group?.querySelector('[aria-checked="true"]')?.focus());
  };

  const toggleAllowedModel = (modelId) => {
    const base = allAllowed ? (anyModel ? compatModels.map((m) => m.id) : [executor.model]) : [...allowedModels];
    const has = base.includes(modelId);
    const next = has ? base.filter((id) => id !== modelId) : [...base, modelId];
    const asWithout = anyModel
      ? next.length === compatModels.length
      : next.length === 1 && next[0] === executor.model;
    updateExecutor('Другие модели субагента обновлены', (ex) => {
      if (next.length === 0 || asWithout) {
        delete ex.models;
      } else {
        ex.models = next;
      }
    });
  };

  return (
    <div className="insp-body insp-card">
      <div className="panel-head">
        <ModelGlyph modelId={executor.model} agentId={executor.agent} size={22} catalog={catalog} />
        <h2 id={headingId} ref={headingRef} tabIndex={-1} title={executor.id}>{modelName}</h2>
        <button type="button" className="icon-btn" onClick={onClose} aria-label="Закрыть настройки субагента">
          <X size={15} />
        </button>
      </div>

      <div className="insp-scroll">
        <div className="insp-section">
          <div className="switch-row">
            <div className="insp-state" id={`${uid}-state`}>
              <span className="insp-state-row">
                <span className="insp-pill" data-tone={state.tone}>{state.label}</span>
                {running > 0 && <span className="insp-running">{running > 1 ? `В работе · ${running}` : 'В работе'}</span>}
              </span>
              {state.title && <p className="insp-state-why">{state.title}</p>}
            </div>
            <button
              type="button"
              className="switch"
              role="switch"
              aria-checked={!isOff}
              aria-label="Субагент берёт задачи"
              aria-describedby={`${uid}-state`}
              title={isOff ? 'Включить субагента' : 'Выключить субагента'}
              onClick={() =>
                updateExecutor(isOff ? 'Субагент включён' : 'Субагент выключен', (ex) => {
                  if (isOff) delete ex.off;
                  else ex.off = true;
                })
              }
            />
          </div>
        </div>

        <section className="insp-section insp-fields" aria-labelledby={`${uid}-run`}>
          <h3 className="insp-title" id={`${uid}-run`}>Что запускает</h3>
          <div className="field">
            <span>Модель</span>
            <button
              type="button"
              className="insp-model"
              aria-haspopup="dialog"
              aria-expanded={Boolean(picker)}
              aria-label={`Модель: ${modelName}. Сменить`}
              title={executor.model}
              onClick={(event) => openPicker(event.currentTarget)}
            >
              <ModelGlyph modelId={executor.model} agentId={executor.agent} size={18} catalog={catalog} />
              <span className="insp-model-name">{modelName}</span>
              <ChevronDown size={15} aria-hidden="true" />
            </button>
          </div>
          {note && (
            <div className="notice insp-note" role="status" data-testid="executor-retarget-note">
              <AlertCircle size={15} />
              <span>{note}</span>
            </div>
          )}

          <label className="field">
            <span>Агент</span>
            <select value={executor.agent || ''} onChange={(e) => handleAgentChange(e.target.value)}>
              {!agentList.some((a) => a.id === executor.agent) && (
                <option value={executor.agent || ''} disabled>
                  {executor.agent ? `Агент не найден: ${executor.agent}` : 'Агент не выбран'}
                </option>
              )}
              {agentList.map((a) => (
                <option key={a.id} value={a.id} disabled={!RUNNERS.has(a.id)}>
                  {a.name}
                  {!RUNNERS.has(a.id) ? ' (не поддерживается)' : !a.installed && catalogKnown ? ' (не установлен)' : ''}
                </option>
              ))}
            </select>
          </label>
          {!supported && (
            <div className="notice notice-error insp-note" role="status">
              <AlertCircle size={15} />
              <span>
                {!RUNNERS.has(executor.agent)
                  ? 'Очередь пропускает этого агента. Выберите другой.'
                  : 'Этот агент не работает с выбранным аккаунтом.'}
              </span>
            </div>
          )}

          <div className="insp-account">
            <label className="field">
              <span>Аккаунт</span>
              <select value={executor.source || ''} onChange={(e) => handleSourceChange(e.target.value)}>
                {!src && (
                  <option value={executor.source || ''} disabled>
                    {executor.source ? `Аккаунт не найден: ${executor.source}` : 'Аккаунт не выбран'}
                  </option>
                )}
                {sourceList.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.name}
                    {s.off ? ' (выключен)' : ''}
                  </option>
                ))}
              </select>
            </label>
            <div className="insp-limits">
              <LimitBars quota={quota} size="regular" />
            </div>
            <button
              type="button"
              className="link-btn insp-link"
              disabled={!src}
              onClick={() => onSelect?.({ type: 'source', id: executor.source })}
            >
              Настройки аккаунта
            </button>
          </div>

          {showEffort && (
            <label className="field">
              <span>Рассуждение (effort)</span>
              <select
                value={executor.effort || ''}
                onChange={(e) => {
                  const val = e.target.value;
                  updateExecutor(`Рассуждение: ${val ? effortLabel(val).toLowerCase() : 'по умолчанию'}`, (ex) => {
                    if (val) ex.effort = val;
                    else delete ex.effort;
                  });
                }}
              >
                <option value="">По умолчанию</option>
                {(efforts.length ? efforts : EFFORTS).map((ef) => (
                  <option key={ef} value={ef}>
                    {effortLabel(ef)}
                  </option>
                ))}
              </select>
            </label>
          )}
        </section>

        <section className="insp-section" aria-labelledby={`${uid}-tasks`}>
          <h3 className="insp-title" id={`${uid}-tasks`}>Задачи</h3>
          <div
            className="seg-inline"
            role="radiogroup"
            aria-labelledby={`${uid}-tasks`}
            aria-describedby={`${uid}-tasks-hint`}
          >
            {TASK_SCOPES.map((t) => (
              <button
                key={t.id}
                type="button"
                role="radio"
                aria-checked={scope === t.id}
                tabIndex={scope === t.id || !TASK_SCOPES.some((item) => item.id === scope) ? 0 : -1}
                onClick={() => pickScope(t.id)}
                onKeyDown={scopeKeyDown}
              >
                {t.short}
              </button>
            ))}
          </div>
          <p className="row-hint" id={`${uid}-tasks-hint`}>{TASK_HINTS[scope] || TASK_HINTS.all}</p>
        </section>

        <FullAccess
          executor={executor}
          sandbox={scheme.subagents?.sandbox}
          codexLead={(scheme.orchestrators || []).some((lead) => lead?.agent === 'codex' && lead.off !== true)}
          title={`${modelName} · ${executorDisplayTitle(executor, src, catalog)}`}
          onChange={(on) => updateExecutor(on ? 'Полный доступ субагента включён' : 'Полный доступ субагента снят', (ex) => {
            if (on) ex.bypassPermissions = true;
            else delete ex.bypassPermissions;
          })}
        />

        {extra}

        <section className="insp-more">
          <button
            type="button"
            className="insp-more-toggle"
            aria-expanded={moreOpen}
            aria-controls={`${uid}-more`}
            onClick={() => setMoreOpen((open) => !open)}
          >
            Дополнительно
            <ChevronDown size={16} aria-hidden="true" />
          </button>
          <div className="insp-more-body" id={`${uid}-more`} hidden={!moreOpen}>
            {executor.agent === 'codex' && (
              <div className="switch-row">
                <div>
                  <div className="row-label">Чистый профиль</div>
                  <div className="row-hint">Без личных MCP и скиллов</div>
                </div>
                <button
                  type="button"
                  className="switch sm"
                  role="switch"
                  aria-checked={executor.clean !== false}
                  aria-label="Чистый профиль Codex"
                  onClick={() =>
                    updateExecutor(
                      executor.clean !== false ? 'Чистый профиль выключен' : 'Чистый профиль включён',
                      (ex) => {
                        ex.clean = ex.clean === false;
                      }
                    )
                  }
                />
              </div>
            )}

            <div className="insp-more-row">
              <div className="field-row">
                <div className="row-label">Какие ещё модели берёт</div>
                <button
                  type="button"
                  className="link-btn insp-link"
                  onClick={() =>
                    updateExecutor(
                      allAllowed
                        ? 'Другие модели: выбор вручную'
                        : anyModel
                          ? 'Другие модели: все модели агента'
                          : 'Другие модели: только своя',
                      (ex) => {
                        if (allAllowed) ex.models = [executor.model || compatModels[0]?.id].filter(Boolean);
                        else delete ex.models;
                      }
                    )
                  }
                >
                  {allAllowed ? (anyModel ? 'выбрать вручную' : 'добавить модели') : anyModel ? 'все модели агента' : 'только своя'}
                </button>
              </div>
              <p className="row-hint">
                {!allAllowed
                  ? 'Если для поручения выбрана одна из отмеченных моделей, субагент запустит её.'
                  : anyModel
                    ? 'Если для поручения выбрана другая модель этого агента, субагент запустит и её.'
                    : 'Только свою модель. Поручение для другой модели возьмёт другой субагент.'}
              </p>
              {!allAllowed && (
                <div className="check-chips">
                  {compatModels.map((m) => {
                    const checked = allowedModels.includes(m.id);
                    return (
                      <label key={m.id} className={`check-chip ${checked ? 'is-on' : ''}`}>
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={() => toggleAllowedModel(m.id)}
                        />
                        <span>{modelLabel(m.id, catalog)}</span>
                      </label>
                    );
                  })}
                </div>
              )}
            </div>

            <div className="insp-more-row">
              <div className="row-label">ID субагента</div>
              <code className="insp-card-id">{executor.id}</code>
            </div>
          </div>
        </section>
      </div>

      <div className="insp-foot">
        <button type="button" className="btn btn-sm" onClick={onDuplicate}>
          <Copy size={13} />
          Дублировать
        </button>
        <button type="button" className="btn btn-sm btn-danger-ghost" onClick={onDelete}>
          <Trash2 size={13} />
          Удалить
        </button>
      </div>

      {picker && picker.anchor?.isConnected && (
        <ModelPicker
          anchor={picker.anchor}
          scheme={scheme}
          executor={executor}
          catalog={catalog}
          error={picker.error}
          onPick={pickModel}
          onClose={closePicker}
        />
      )}
    </div>
  );
}
