import React, { useId, useState } from 'react';
import {
  X,
  Lock,
  Copy,
  Trash2,
  Plus,
  ArrowUp,
  ArrowDown,
  AlertCircle,
  Shield,
  Sliders,
  BookOpen,
  ChevronDown,
  ChevronRight,
  PanelRightClose,
} from 'lucide-react';
import {
  EFFORTS,
  SANDBOX_MODES,
  TASK_SCOPES,
  SOURCE_KINDS,
  agentLabel,
  compatibleModelsFor,
  compatibleSourcesFor,
  defaultEffortFor,
  defaultModelFor,
  defaultSourceForAgent,
  executorDisplayTitle,
  getMainLockState,
  hasEffortSuffix,
  isMainSource,
  modelEfforts,
  modelLabel,
} from '../domain/catalog.js';
import { RUNNERS, fitExecutor, isRoutablePair, retargetExecutor } from '../domain/selection.js';
import { accountStatus, formatCountdown, getSourceUsage, quotaPercent, windowLabel } from '../domain/format.js';
import { quotaView } from '../domain/limits.js';
import { queueExecutors, queueOrder } from '../domain/queue.js';
import { LimitBars } from './LimitBars.jsx';
import { ModelPicker } from './ModelPicker.jsx';
import { AgentGlyph, ModelGlyph } from './nodes/AgentGlyph.jsx';
import './InspectorPanel.css';

export function InspectorPanel({
  scheme,
  selected,
  catalog,
  status,
  problems,
  onClearSelection,
  onSelect,
  onMutate,
  onDuplicateExecutor,
  onDeleteExecutor,
  onDeleteSource,
  onCollapse,
  renderExecutorExtra,
  executorRole,
  nowMs,
}) {
  if (!scheme) return null;

  const isObject = (value) => value !== null && typeof value === 'object';
  const sources = (Array.isArray(scheme.sources) ? scheme.sources : []).filter(isObject);
  const orchestrators = (Array.isArray(scheme.orchestrators) ? scheme.orchestrators : []).filter(isObject);

  // Resolve selected entity
  let entity = null;
  if (selected?.type === 'executor') {
    const found = queueExecutors(scheme).find((e) => e.id === selected.id);
    if (found) entity = { type: 'executor', executor: found };
  } else if (selected?.type === 'orchestrator') {
    const found = orchestrators.find((o) => o.id === selected.id);
    if (found) entity = { type: 'orchestrator', orchestrator: found };
  } else if (selected?.type === 'source') {
    const found = sources.find((s) => s.id === selected.id);
    if (found) entity = { type: 'source', source: found };
  } else if (selected?.type === 'rules') {
    entity = { type: 'rules', rules: scheme.rules || { guide: '', models: [] } };
  }

  return (
    <aside className="inspector" aria-label="Инспектор" data-testid="inspector">
      {!entity && (
        <GlobalInspector
          scheme={scheme}
          problems={problems}
          onMutate={onMutate}
          onSelect={onSelect}
          onCollapse={onCollapse}
        />
      )}
      {entity?.type === 'executor' && (
        <ExecutorInspector
          key={entity.executor.id}
          executor={entity.executor}
          scheme={scheme}
          sources={sources}
          catalog={catalog}
          statuses={status?.sources}
          role={executorRole || null}
          nowMs={nowMs}
          onClose={onClearSelection}
          onSelect={onSelect}
          onMutate={onMutate}
          onDuplicate={() => onDuplicateExecutor(entity.executor.id)}
          onDelete={() => onDeleteExecutor(entity.executor.id)}
          extra={renderExecutorExtra?.(entity.executor)}
        />
      )}
      {entity?.type === 'orchestrator' && (
        <OrchestratorInspector
          key={entity.orchestrator.id}
          orchestrator={entity.orchestrator}
          sources={sources}
          catalog={catalog}
          onClose={onClearSelection}
          onMutate={onMutate}
        />
      )}
      {entity?.type === 'source' && (
        <SourceInspector
          source={entity.source}
          sourceStatus={accountStatus(entity.source, status?.sources) || null}
          scheme={scheme}
          onClose={onClearSelection}
          onMutate={onMutate}
          onDelete={() => onDeleteSource(entity.source.id)}
          nowMs={nowMs}
        />
      )}
      {entity?.type === 'rules' && (
        <RulesInspector
          rules={entity.rules}
          catalog={catalog}
          onClose={onClearSelection}
          onMutate={onMutate}
        />
      )}
    </aside>
  );
}

function GlobalInspector({ scheme, problems, onMutate, onSelect, onCollapse }) {
  const enabled = scheme.subagents?.enabled !== false;
  const sandbox = scheme.subagents?.sandbox || 'workspace-write';

  return (
    <div className="insp-body scheme-settings">
      <div className="panel-head">
        <Sliders size={20} className="insp-head-icon" aria-hidden="true" />
        <h2>Настройки</h2>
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
              ? 'Поручения берут карточки по очереди. Если у карточки кончился лимит, задачу берёт следующая.'
              : 'Поручения выполняет сам ведущий агент.'}
          </p>
        </section>

        <fieldset className="settings-access">
          <legend>
            <span><Shield size={18} aria-hidden="true" /> Доступ пишущих агентов</span>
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
                <small id={`sandbox-${mode.id}-hint`}>{mode.hint}</small>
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

// Without a `models` list a card takes a tagged model only in these cases; otherwise only its own model.
function takesAnyModel(executor, src) {
  if (executor.agent === 'codex') return !executor.model;
  if (executor.agent === 'claude-code') return src?.vendor === 'anthropic';
  if (executor.agent === 'copilot') return Boolean(src) && src.vendor !== 'github';
  return false;
}

const TASK_NAMES = { all: 'Все', writers: 'Пишущие', 'read-only': 'Чтение' };
const TASK_HINTS = {
  all: 'Берёт любые поручения',
  writers: 'Только поручения, которые меняют файлы',
  'read-only': 'Только поручения без правок: поиск, обзор, проверка',
};

// What the top of the panel says when the queue gave the card no role.
function cardState(role, { off, routing, position }) {
  if (role) return role;
  if (off) return { tone: 'muted', label: 'Выключена', title: 'Карточка пропускается, место в очереди сохраняется' };
  if (!routing) return { tone: 'muted', label: 'Субагенты выключены', title: 'Поручения выполняет сам ведущий агент' };
  return { tone: 'muted', label: `${position}-я в очереди · в запасе` };
}

function accountName(source) {
  return source ? source.name || source.id : 'нет аккаунта';
}

function retargetNote(result, sources, catalog) {
  if (!result.switched) return '';
  const source = sources.find((s) => s.id === result.source);
  const title = executorDisplayTitle({ agent: result.agent }, source, catalog);
  return `${modelLabel(result.model, catalog)} запускает ${agentLabel(result.agent, catalog)} — карточка переведена на ${title}`;
}

function ExecutorInspector({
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
}) {
  const uid = useId();
  const [note, setNote] = useState('');
  const [picker, setPicker] = useState(null);
  const [moreOpen, setMoreOpen] = useState(false);
  const src = sources.find((s) => s.id === executor.source) || null;
  const compatSources = compatibleSourcesFor(executor.agent, sources, catalog);
  const sourceList = compatSources.some((s) => s.id === executor.source)
    ? compatSources
    : [src, ...compatSources].filter(Boolean);
  const agentList = (catalog?.agents || []).filter((a) => RUNNERS.has(a.id) || a.id === executor.agent);
  const supported = isRoutablePair(executor.agent, src, catalog);
  const compatModels = compatibleModelsFor(executor.agent, src, catalog);
  const quota = quotaView(executor, src, statuses, nowMs);
  const modelName = modelLabel(executor.model, catalog);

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
    position: queueOrder(scheme).findIndex((e) => e.id === executor.id) + 1,
  });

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
    const nextModel = defaultModelFor(nextAgent, nextSrc, catalog);
    const nextEffort = defaultEffortFor(nextModel, nextAgent, catalog);
    setNote('');
    updateExecutor(`Агент: ${agentLabel(nextAgent, catalog)}`, (ex) => {
      ex.agent = nextAgent;
      if (nextSrc) ex.source = nextSrc.id;
      ex.model = nextModel;
      if (nextEffort) ex.effort = nextEffort;
      else delete ex.effort;
      if (nextAgent === 'codex') ex.clean = true;
      delete ex.models;
      fitExecutor(ex, nextSrc, catalog);
    });
  };

  const handleSourceChange = (nextSourceId) => {
    const nextSrc = sources.find((s) => s.id === nextSourceId) || null;
    setNote('');
    updateExecutor(`Аккаунт: ${nextSrc?.name || nextSourceId}`, (ex) => {
      ex.source = nextSourceId;
      fitExecutor(ex, nextSrc, catalog);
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
      ? `${label} запускает ${agent}: карточка перешла на ${agent} · ${accountName(target)}`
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
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
    event.preventDefault();
    const at = Math.max(0, TASK_SCOPES.findIndex((t) => t.id === scope));
    const step = event.key === 'ArrowRight' ? 1 : TASK_SCOPES.length - 1;
    const group = event.currentTarget.parentElement;
    pickScope(TASK_SCOPES[(at + step) % TASK_SCOPES.length].id);
    requestAnimationFrame(() => group?.querySelector('[aria-checked="true"]')?.focus());
  };

  const toggleAllowedModel = (modelId) => {
    const base = allAllowed ? (anyModel ? compatModels.map((m) => m.id) : [executor.model]) : [...allowedModels];
    const has = base.includes(modelId);
    const next = has ? base.filter((id) => id !== modelId) : [...base, modelId];
    const asWithout = anyModel
      ? next.length === compatModels.length
      : next.length === 1 && next[0] === executor.model;
    updateExecutor('Другие модели карточки обновлены', (ex) => {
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
        <h2 title={executor.id}>{modelName}</h2>
        <button type="button" className="icon-btn" onClick={onClose} aria-label="Закрыть карточку">
          <X size={15} />
        </button>
      </div>

      <div className="insp-scroll">
        <div className="insp-section">
          <div className="switch-row">
            <div className="insp-state" id={`${uid}-state`}>
              <span className="insp-pill" data-tone={state.tone}>{state.label}</span>
              {state.title && <p className="insp-state-why">{state.title}</p>}
            </div>
            <button
              type="button"
              className="switch"
              role="switch"
              aria-checked={!isOff}
              aria-label="Карточка берёт задачи"
              aria-describedby={`${uid}-state`}
              title={isOff ? 'Включить карточку' : 'Выключить карточку'}
              onClick={() =>
                updateExecutor(isOff ? 'Карточка включена' : 'Карточка выключена', (ex) => {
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
            <select value={executor.agent} onChange={(e) => handleAgentChange(e.target.value)}>
              {agentList.map((a) => (
                <option key={a.id} value={a.id} disabled={!RUNNERS.has(a.id)}>
                  {a.name}
                  {!RUNNERS.has(a.id) ? ' (не поддерживается)' : !a.installed ? ' (не установлен)' : ''}
                </option>
              ))}
            </select>
          </label>
          {!supported && (
            <div className="notice notice-error insp-note" role="status">
              <AlertCircle size={15} />
              <span>
                {!RUNNERS.has(executor.agent)
                  ? 'Маршрутизатор пропускает этого агента. Выберите другой.'
                  : 'Этот агент не работает с выбранным аккаунтом.'}
              </span>
            </div>
          )}

          <div className="insp-account">
            <label className="field">
              <span>Аккаунт</span>
              <select value={executor.source} onChange={(e) => handleSourceChange(e.target.value)}>
                {sourceList.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.name}
                    {s.off ? ' (выкл)' : ''}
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
                  updateExecutor(`Effort: ${val || 'по умолчанию'}`, (ex) => {
                    if (val) ex.effort = val;
                    else delete ex.effort;
                  });
                }}
              >
                <option value="">По умолчанию</option>
                {(efforts.length ? efforts : EFFORTS).map((ef) => (
                  <option key={ef} value={ef}>
                    {ef}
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
                tabIndex={scope === t.id || !TASK_NAMES[scope] ? 0 : -1}
                onClick={() => pickScope(t.id)}
                onKeyDown={scopeKeyDown}
              >
                {TASK_NAMES[t.id]}
              </button>
            ))}
          </div>
          <p className="row-hint" id={`${uid}-tasks-hint`}>{TASK_HINTS[scope] || TASK_HINTS.all}</p>
        </section>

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
                  ? 'Если для поручения выбрана одна из отмеченных моделей, карточка запустит её.'
                  : anyModel
                    ? 'Если для поручения выбрана другая модель этого агента, карточка запустит и её.'
                    : 'Только свою модель. Поручение для другой модели возьмёт другая карточка.'}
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
              <div className="row-label">ID карточки</div>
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

function OrchestratorInspector({ orchestrator, sources, catalog, onClose, onMutate }) {
  const isCodex = orchestrator.agent === 'codex' || orchestrator.id === 'codex';
  const isOff = Boolean(orchestrator.off);
  const src = sources.find((s) => s.id === orchestrator.source) || null;
  const compatSources = compatibleSourcesFor(orchestrator.agent, sources, catalog);
  const sourceList = compatSources.length ? compatSources : sources;
  const compatModels = compatibleModelsFor(orchestrator.agent, src, catalog);
  const models = Array.isArray(orchestrator.models) ? orchestrator.models : [];
  // Only a model offered for this card and not yet in its chain can be added.
  const addable = compatModels.filter((m) => !models.some((x) => x?.model === m.id));
  const [addModelId, setAddModelId] = useState('');
  const addValue = addable.some((m) => m.id === addModelId) ? addModelId : addable[0]?.id || '';

  const updateOrch = (label, patchFn) => {
    onMutate(label, (draft) => {
      const idx = draft.orchestrators.findIndex((o) => o.id === orchestrator.id);
      if (idx < 0) return;
      const next = { ...draft.orchestrators[idx], models: (draft.orchestrators[idx].models || []).map((m) => ({ ...m })) };
      patchFn(next);
      draft.orchestrators[idx] = next;
    });
  };

  return (
    <div className="insp-body">
      <div className="panel-head">
        <AgentGlyph agentId={orchestrator.agent} size={21} />
        <h2>{agentLabel(orchestrator.agent, catalog)}</h2>
        <button type="button" className="icon-btn" onClick={onClose} aria-label="Закрыть инспектор">
          <X size={15} />
        </button>
      </div>

      <div className="insp-scroll">
        <div className="insp-section">
          <div className="switch-row">
            <div>
              <div className="row-label">{isCodex ? 'Подключён' : 'Включён'}</div>
              <div className="row-hint">
                {isCodex
                  ? 'Подключение добавляет управляемый MCP-мост в ~/.codex/config.toml'
                  : 'Основной оркестратор задач'}
              </div>
            </div>
            <button
              type="button"
              className="switch"
              role="switch"
              aria-checked={!isOff}
              aria-label={isCodex ? 'Подключён' : 'Включён'}
              onClick={() =>
                updateOrch(
                  isCodex
                    ? isOff
                      ? 'Codex подключён'
                      : 'Codex отключён'
                    : isOff
                      ? 'Оркестратор включён'
                      : 'Оркестратор выключен',
                  (o) => {
                    if (isOff) delete o.off;
                    else o.off = true;
                  }
                )
              }
            />
          </div>
        </div>

        <div className="insp-section insp-fields">
          <div className="field">
            <span>Агент</span>
            <div className="insp-static">{agentLabel(orchestrator.agent, catalog)}</div>
          </div>

          <label className="field">
            <span>Аккаунт</span>
            <select
              value={orchestrator.source}
              onChange={(e) =>
                updateOrch('Аккаунт ведущего изменён', (o) => {
                  o.source = e.target.value;
                })
              }
            >
              {sourceList.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name}
                </option>
              ))}
            </select>
          </label>
        </div>

        <div className="insp-section">
          <div className="field-row">
            <span className="sec-label">{isCodex ? 'Модель и effort' : 'Цепочка моделей'}</span>
          </div>
          {isCodex && (
            <div className="row-hint">Первая модель и effort записываются в ~/.codex/config.toml.</div>
          )}

          <div className="chain-editor">
            {models.map((entry, idx) => {
              if (!entry || typeof entry !== 'object') return null;
              const effList = modelEfforts(entry.model, orchestrator.agent, catalog);
              return (
                <div className={`chain-row ${entry.off ? 'is-off' : ''}`} key={`${entry.model}-${idx}`}>
                  <div className="chain-row-top">
                    <button
                      type="button"
                      className="switch sm"
                      role="switch"
                      aria-checked={!entry.off}
                      aria-label={`${modelLabel(entry.model, catalog)}: вкл/выкл`}
                      onClick={() =>
                        updateOrch('Цепочка обновлена', (o) => {
                          if (o.models[idx].off) delete o.models[idx].off;
                          else o.models[idx].off = true;
                        })
                      }
                    />
                    <span className="chain-row-name">{modelLabel(entry.model, catalog)}</span>
                    <div className="chain-row-acts">
                      {!isCodex && (
                        <>
                          <button
                            type="button"
                            className="icon-btn xs"
                            disabled={idx === 0}
                            onClick={() =>
                              updateOrch('Порядок цепочки изменён', (o) => {
                                [o.models[idx - 1], o.models[idx]] = [o.models[idx], o.models[idx - 1]];
                              })
                            }
                            aria-label="Выше"
                          >
                            <ArrowUp size={12} />
                          </button>
                          <button
                            type="button"
                            className="icon-btn xs"
                            disabled={idx === models.length - 1}
                            onClick={() =>
                              updateOrch('Порядок цепочки изменён', (o) => {
                                [o.models[idx + 1], o.models[idx]] = [o.models[idx], o.models[idx + 1]];
                              })
                            }
                            aria-label="Ниже"
                          >
                            <ArrowDown size={12} />
                          </button>
                        </>
                      )}
                      <button
                        type="button"
                        className="icon-btn xs"
                        disabled={models.length <= 1}
                        onClick={() =>
                          updateOrch(`Убрана модель ${modelLabel(entry.model, catalog)}`, (o) => {
                            o.models.splice(idx, 1);
                          })
                        }
                        aria-label="Удалить из цепочки"
                      >
                        <Trash2 size={12} />
                      </button>
                    </div>
                  </div>

                  {(effList.length > 0 || entry.effort) && (
                    <div className="chain-row-effort">
                      <span>effort</span>
                      <select
                        value={entry.effort || ''}
                        onChange={(e) => {
                          const val = e.target.value;
                          updateOrch('Effort обновлён', (o) => {
                            if (val) o.models[idx].effort = val;
                            else delete o.models[idx].effort;
                          });
                        }}
                      >
                        <option value="">по умолчанию</option>
                        {(effList.length ? effList : EFFORTS).map((ef) => (
                          <option key={ef} value={ef}>
                            {ef}
                          </option>
                        ))}
                      </select>
                    </div>
                  )}
                </div>
              );
            })}
          </div>

          <div className="add-row">
            <select value={addValue} onChange={(e) => setAddModelId(e.target.value)} disabled={!addable.length}>
              {!addable.length && <option value="">Нет моделей для добавления</option>}
              {addable.map((m) => (
                <option key={m.id} value={m.id}>
                  {modelLabel(m.id, catalog)}
                </option>
              ))}
            </select>
            <button
              type="button"
              className="btn btn-sm"
              disabled={!addValue}
              aria-label="Добавить модель в цепочку"
              onClick={() => {
                if (!addValue) return;
                updateOrch(`Добавлена модель ${modelLabel(addValue, catalog)}`, (o) => {
                  if (o.models.some((m) => m?.model === addValue)) return;
                  const defEff = isCodex ? defaultEffortFor(addValue, orchestrator.agent, catalog) : undefined;
                  o.models.push(defEff ? { model: addValue, effort: defEff } : { model: addValue });
                });
              }}
            >
              <Plus size={13} />
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

const sourcePercent = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 2 });

function formatWindowUsage(window) {
  if (window.unlimited) return 'Без лимита';
  const percent = quotaPercent(window);
  if (percent === null) return 'Нет данных';
  const display = percent === 100 || window.usedPercent >= 100 ? percent : Math.min(window.usedPercent, 99.99);
  return `${sourcePercent.format(display)}%`;
}

function SourceInspector({ source, sourceStatus, scheme, onClose, onMutate, onDelete, nowMs }) {
  const mainLock = getMainLockState(source, sourceStatus);
  const isOff = Boolean(source.off);
  const usage = getSourceUsage(source, sourceStatus, nowMs);

  const usedCount =
    (scheme.orchestrators || []).filter((o) => o.source === source.id).length +
    (scheme.subagents?.levels || []).reduce(
      (n, l) => n + (l.executors || []).filter((e) => e.source === source.id).length,
      0
    );

  const updateSource = (label, patchFn) => {
    onMutate(label, (draft) => {
      const idx = draft.sources.findIndex((s) => s.id === source.id);
      if (idx < 0) return;
      const next = { ...draft.sources[idx] };
      patchFn(next);
      if (isMainSource(next) || mainLock.locked) delete next.resets;
      draft.sources[idx] = next;
    });
  };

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
          <div className="switch-row">
            <div>
              <div className="row-label">Аккаунт включён</div>
              <div className="row-hint">
                {isOff ? 'Карточки этого аккаунта пропускаются' : 'Карточки этого аккаунта берут задачи'}
              </div>
            </div>
            <button
              type="button"
              className="switch"
              role="switch"
              aria-checked={!isOff}
              aria-label="Аккаунт включён"
              onClick={() =>
                updateSource(isOff ? `${source.name} включён` : `${source.name} выключен`, (s) => {
                  if (isOff) delete s.off;
                  else s.off = true;
                })
              }
            />
          </div>
        </div>

        <div className="insp-section insp-fields">
          <label className="field">
            <span>Название</span>
            <input
              type="text"
              value={source.name || ''}
              onChange={(e) =>
                updateSource('Название аккаунта изменено', (s) => {
                  s.name = e.target.value;
                })
              }
            />
          </label>

          {source.kind === 'subscription' && (source.vendor === 'openai' || source.home !== undefined) && (
            <label className="field">
              <span>Папка CODEX_HOME</span>
              <input
                type="text"
                value={source.home || ''}
                placeholder="C:\Users\…\.codex"
                onChange={(e) =>
                  updateSource('Папка аккаунта изменена', (s) => {
                    if (e.target.value) s.home = e.target.value;
                    else delete s.home;
                  })
                }
              />
            </label>
          )}

          {source.kind === 'local' && (
            <label className="field">
              <span>URL сервера</span>
              <input
                type="text"
                value={source.url || ''}
                placeholder="http://127.0.0.1:8081"
                onChange={(e) =>
                  updateSource('Адрес сервера изменён', (s) => {
                    s.url = e.target.value;
                  })
                }
              />
            </label>
          )}

          {source.kind === 'api' && (
            <label className="field">
              <span>Переменная окружения с ключом</span>
              <input
                type="text"
                value={source.keyEnv || ''}
                placeholder="OPENROUTER_API_KEY"
                onChange={(e) =>
                  updateSource('Переменная ключа изменена', (s) => {
                    s.keyEnv = e.target.value;
                  })
                }
              />
              <small className="row-hint">Сам ключ в настройках не хранится — указывается только имя переменной.</small>
            </label>
          )}

          {source.kind === 'subscription' && (
            <div className={`switch-row compact ${mainLock.locked ? 'is-locked-row' : ''}`}>
              <div>
                <div className="row-label">
                  {mainLock.locked && <Lock size={12} className="inline-lock" aria-hidden="true" />}
                  Автосброс лимита
                </div>
                <div className="row-hint" data-testid="source-resets-hint">
                  {mainLock.locked
                    ? mainLock.hint
                    : 'Тратить кредит сброса, когда у карточек этого аккаунта кончился лимит'}
                </div>
              </div>
              <button
                type="button"
                className="switch sm"
                role="switch"
                data-testid="source-resets-switch"
                disabled={mainLock.locked && !source.resets}
                aria-disabled={mainLock.locked && !source.resets}
                aria-checked={Boolean(source.resets)}
                aria-label="Автосброс лимита"
                onClick={() => {
                  if (mainLock.locked && !source.resets) return;
                  updateSource(
                    source.resets ? `${source.name}: автосброс выключен` : `${source.name}: автосброс включён`,
                    (s) => {
                      if (s.resets) delete s.resets;
                      else s.resets = true;
                    }
                  );
                }}
              />
            </div>
          )}
        </div>

        <div className="insp-section">
          <div className="sec-label">Текущее состояние</div>
          {sourceStatus && sourceStatus.ok !== false ? (
            <div className="insp-status-box">
              {sourceStatus.plan && (
                <div className="insp-stat-line">
                  <span>Тариф</span>
                  <strong>{sourceStatus.plan}</strong>
                </div>
              )}
              {sourceStatus.model && (
                <div className="insp-stat-line">
                  <span>Загруженная модель</span>
                  <strong>{sourceStatus.model}</strong>
                </div>
              )}
              {usage.windows.map((w, i) => (
                <div className="insp-stat-line" key={`${w.name}-${w.group || ''}-${i}`}>
                  <span>Окно {windowLabel(w.name, w.group)}</span>
                  <strong>
                    {formatWindowUsage(w)}
                    {w.resetsAt && !w.unlimited ? ` · ${formatCountdown(w.resetsAt, nowMs)}` : ''}
                  </strong>
                </div>
              ))}
              {sourceStatus.resetCredits != null && (
                <div className="insp-stat-line">
                  <span>Кредиты сброса</span>
                  <strong>{sourceStatus.resetCredits}</strong>
                </div>
              )}
              {usage.exhausted && (
                <div className="insp-stat-line is-danger">
                  <span>Исчерпан</span>
                  <strong>{formatCountdown(usage.exhaustedUntil, nowMs)}</strong>
                </div>
              )}
            </div>
          ) : (
            <div className="row-hint">{sourceStatus?.error || 'Нет данных о состоянии'}</div>
          )}
        </div>
      </div>

      <div className="insp-foot">
        <button
          type="button"
          className="btn btn-sm btn-danger-ghost"
          disabled={usedCount > 0}
          title={
            usedCount > 0
              ? `Аккаунт используют карточки (${usedCount}) — сначала переключите их`
              : 'Удалить аккаунт'
          }
          onClick={onDelete}
        >
          <Trash2 size={13} />
          Удалить аккаунт
        </button>
      </div>
    </div>
  );
}

function RulesInspector({ rules, catalog, onClose, onMutate }) {
  const modelList = catalog?.models || [];
  const rows = rules?.models || [];

  const updateRules = (label, patchFn) => {
    onMutate(label, (draft) => {
      const next = {
        ...(draft.rules || {}),
        guide: draft.rules?.guide || '',
        models: (draft.rules?.models || []).map((r) => ({ ...r })),
      };
      patchFn(next);
      draft.rules = next;
    });
  };

  return (
    <div className="insp-body">
      <div className="panel-head">
        <h2>Указания ведущему</h2>
        <button type="button" className="icon-btn" onClick={onClose} aria-label="Закрыть инспектор">
          <X size={15} />
        </button>
      </div>

      <div className="insp-scroll">
        <div className="insp-section">
          <label className="field">
            <span>Общие указания (Markdown)</span>
            <textarea
              rows={5}
              value={rules?.guide || ''}
              placeholder="Как ставить задачи субагентам и что проверять за ними…"
              onChange={(e) =>
                updateRules('Общие указания изменены', (r) => {
                  r.guide = e.target.value;
                })
              }
            />
          </label>
        </div>

        <div className="insp-section">
          <div className="field-row">
            <span className="sec-label">Правила по моделям</span>
            <button
              type="button"
              className="btn btn-sm"
              onClick={() =>
                updateRules('Правило добавлено', (r) => {
                  const first = modelList[0]?.id || 'gpt-6.2-sol';
                  r.models.push({ model: first, effort: 'high', when: '' });
                })
              }
            >
              <Plus size={13} />
              Правило
            </button>
          </div>

          <div className="rules-editor">
            {rows.length === 0 && <div className="row-hint">Пока нет правил. Добавьте первое правило выше.</div>}
            {rows.map((rule, idx) => (
              <div className="rule-edit-card" key={idx}>
                <div className="rule-edit-top">
                  <select
                    aria-label="Модель правила"
                    value={rule.model}
                    onChange={(e) =>
                      updateRules('Модель правила изменена', (r) => {
                        r.models[idx].model = e.target.value;
                      })
                    }
                  >
                    {!modelList.some((m) => m.id === rule.model) && (
                      <option value={rule.model}>{modelLabel(rule.model, catalog)}</option>
                    )}
                    {modelList.map((m) => (
                      <option key={m.id} value={m.id}>
                        {modelLabel(m.id, catalog)}
                      </option>
                    ))}
                  </select>

                  <select
                    aria-label="Effort правила"
                    className="rule-effort-select"
                    value={rule.effort || ''}
                    onChange={(e) =>
                      updateRules('Effort правила изменён', (r) => {
                        if (e.target.value) r.models[idx].effort = e.target.value;
                        else delete r.models[idx].effort;
                      })
                    }
                  >
                    <option value="">effort</option>
                    {EFFORTS.map((ef) => (
                      <option key={ef} value={ef}>
                        {ef}
                      </option>
                    ))}
                  </select>

                  <button
                    type="button"
                    className="icon-btn xs"
                    onClick={() =>
                      updateRules('Правило удалено', (r) => {
                        r.models.splice(idx, 1);
                      })
                    }
                    aria-label="Удалить правило"
                  >
                    <Trash2 size={12} />
                  </button>
                </div>

                <textarea
                  rows={2}
                  value={rule.when || ''}
                  placeholder="Когда выбирать эту модель…"
                  aria-label="Когда выбирать модель"
                  onChange={(e) =>
                    updateRules('Условие правила изменено', (r) => {
                      r.models[idx].when = e.target.value;
                    })
                  }
                />
              </div>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}
