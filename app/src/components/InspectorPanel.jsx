import React, { useState } from 'react';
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
  isMainSource,
  modelEfforts,
  modelLabel,
} from '../domain/catalog.js';
import { formatCountdown, getSourceUsage, quotaPercent, windowLabel } from '../domain/format.js';
import { AgentGlyph } from './nodes/AgentGlyph.jsx';
import { SourceLimits } from './SourceLimits.jsx';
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
  onDeleteLevel,
  onAddExecutor,
  onMoveLevel,
  onAddSource,
  onDeleteSource,
  onCollapse,
  hoveredSourceId,
  onHoverSource,
  nowMs,
}) {
  const [showAllSources, setShowAllSources] = useState(false);
  if (!scheme) return null;

  const sources = scheme.sources || [];
  const levels = scheme.subagents?.levels || [];
  const orchestrators = scheme.orchestrators || [];

  // Resolve selected entity
  let entity = null;
  if (selected?.type === 'executor') {
    for (const lvl of levels) {
      const found = (lvl.executors || []).find((e) => e.id === selected.id);
      if (found) {
        entity = { type: 'executor', executor: found, level: lvl };
        break;
      }
    }
  } else if (selected?.type === 'level') {
    const idx = levels.findIndex((l) => l.id === selected.id);
    if (idx >= 0) entity = { type: 'level', level: levels[idx], index: idx };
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
          status={status}
          problems={problems}
          onMutate={onMutate}
          onSelect={onSelect}
          onAddSource={onAddSource}
          onCollapse={onCollapse}
          hoveredSourceId={hoveredSourceId}
          onHoverSource={onHoverSource}
          nowMs={nowMs}
          showAllSources={showAllSources}
          onToggleSources={() => setShowAllSources((value) => !value)}
        />
      )}
      {entity?.type === 'executor' && (
        <ExecutorInspector
          executor={entity.executor}
          level={entity.level}
          sources={sources}
          catalog={catalog}
          onClose={onClearSelection}
          onMutate={onMutate}
          onDuplicate={() => onDuplicateExecutor(entity.executor.id)}
          onDelete={() => onDeleteExecutor(entity.executor.id)}
        />
      )}
      {entity?.type === 'level' && (
        <LevelInspector
          level={entity.level}
          index={entity.index}
          total={levels.length}
          sources={sources}
          catalog={catalog}
          onClose={onClearSelection}
          onSelect={onSelect}
          onMutate={onMutate}
          onAddExecutor={onAddExecutor}
          onMoveLevel={onMoveLevel}
          onDeleteLevel={onDeleteLevel}
        />
      )}
      {entity?.type === 'orchestrator' && (
        <OrchestratorInspector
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
          sourceStatus={status?.sources?.[entity.source.id] || null}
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

function GlobalInspector({
  scheme,
  status,
  problems,
  onMutate,
  onSelect,
  onAddSource,
  onCollapse,
  hoveredSourceId,
  onHoverSource,
  nowMs,
  showAllSources,
  onToggleSources,
}) {
  const enabled = scheme.subagents?.enabled !== false;
  const sandbox = scheme.subagents?.sandbox || 'workspace-write';

  return (
    <div className="insp-body scheme-settings">
      <div className="panel-head">
        <Sliders size={20} className="insp-head-icon" aria-hidden="true" />
        <h2>Настройки схемы</h2>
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
              <strong>Ошибки схемы</strong>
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
              ? 'Если лимит исчерпан, задача переходит на следующий уровень.'
              : 'Субагенты используют модели оркестратора.'}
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
          <span>Правила выбора</span>
          <span className="settings-count">{scheme.rules?.models?.length || 0}</span>
          <ChevronRight size={16} aria-hidden="true" />
        </button>

        <SourceLimits
          sources={scheme.sources || []}
          status={status?.sources}
          nowMs={nowMs}
          onSelect={onSelect}
          onAddSource={onAddSource}
          hoveredSourceId={hoveredSourceId}
          onHoverSource={onHoverSource}
          showAll={showAllSources}
          onToggle={onToggleSources}
        />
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

function ExecutorInspector({
  executor,
  level,
  sources,
  catalog,
  onClose,
  onMutate,
  onDuplicate,
  onDelete,
}) {
  const src = sources.find((s) => s.id === executor.source) || null;
  const compatSources = compatibleSourcesFor(executor.agent, sources, catalog);
  const allSources = compatSources.length ? compatSources : sources;
  const sourceList = allSources.some((s) => s.id === executor.source)
    ? allSources
    : [src, ...allSources].filter(Boolean);

  const compatModels = compatibleModelsFor(executor.agent, src, catalog);
  const modelList = compatModels.some((m) => m.id === executor.model)
    ? compatModels
    : [{ id: executor.model, label: modelLabel(executor.model, catalog) }, ...compatModels];

  const efforts = modelEfforts(executor.model, executor.agent, catalog);
  const allowedModels = Array.isArray(executor.models) ? executor.models : null;
  const allAllowed = !allowedModels || allowedModels.length === 0;
  const anyModel = takesAnyModel(executor, src);
  const isOff = Boolean(executor.off);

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
    updateExecutor(`Агент: ${agentLabel(nextAgent, catalog)}`, (ex) => {
      ex.agent = nextAgent;
      if (nextSrc) ex.source = nextSrc.id;
      ex.model = nextModel;
      if (nextEffort) ex.effort = nextEffort;
      else delete ex.effort;
      if (nextAgent !== 'codex') delete ex.clean;
      delete ex.models;
    });
  };

  const handleSourceChange = (nextSourceId) => {
    const nextSrc = sources.find((s) => s.id === nextSourceId) || null;
    const compat = compatibleModelsFor(executor.agent, nextSrc, catalog);
    const keepModel = compat.some((m) => m.id === executor.model);
    const nextModel = keepModel ? executor.model : defaultModelFor(executor.agent, nextSrc, catalog);
    updateExecutor(`Источник: ${nextSrc?.name || nextSourceId}`, (ex) => {
      ex.source = nextSourceId;
      ex.model = nextModel;
    });
  };

  const handleModelChange = (nextModel) => {
    const nextEfforts = modelEfforts(nextModel, executor.agent, catalog);
    updateExecutor(`Модель: ${modelLabel(nextModel, catalog)}`, (ex) => {
      ex.model = nextModel;
      if (ex.effort && nextEfforts.length && !nextEfforts.includes(ex.effort)) {
        ex.effort = nextEfforts[nextEfforts.length - 1];
      }
    });
  };

  const toggleAllowedModel = (modelId) => {
    const base = allAllowed ? (anyModel ? compatModels.map((m) => m.id) : [executor.model]) : [...allowedModels];
    const has = base.includes(modelId);
    const next = has ? base.filter((id) => id !== modelId) : [...base, modelId];
    const asWithout = anyModel
      ? next.length === compatModels.length
      : next.length === 1 && next[0] === executor.model;
    updateExecutor('Разрешённые модели обновлены', (ex) => {
      if (next.length === 0 || asWithout) {
        delete ex.models;
      } else {
        ex.models = next;
      }
    });
  };

  return (
    <div className="insp-body">
      <div className="panel-head">
        <AgentGlyph agentId={executor.agent} size={20} />
        <h2>{agentLabel(executor.agent, catalog)}</h2>
        <span className="insp-id">{executor.id}</span>
        <button type="button" className="icon-btn" onClick={onClose} aria-label="Закрыть инспектор">
          <X size={15} />
        </button>
      </div>

      <div className="insp-scroll">
        <div className="insp-section">
          <div className="switch-row">
            <div>
              <div className="row-label">Включён</div>
              <div className="row-hint">
                {isOff ? 'Пропускается в маршруте, остаётся на месте' : `Участвует в маршруте (${level.id})`}
              </div>
            </div>
            <button
              type="button"
              className="switch"
              role="switch"
              aria-checked={!isOff}
              aria-label="Исполнитель включён"
              onClick={() =>
                updateExecutor(isOff ? 'Исполнитель включён' : 'Исполнитель выключен', (ex) => {
                  if (isOff) delete ex.off;
                  else ex.off = true;
                })
              }
            />
          </div>
        </div>

        <div className="insp-section insp-fields">
          <label className="field">
            <span>Агент</span>
            <select value={executor.agent} onChange={(e) => handleAgentChange(e.target.value)}>
              {(catalog?.agents || []).map((a) => (
                <option key={a.id} value={a.id}>
                  {a.name}
                  {!a.installed ? ' (не установлен)' : ''}
                </option>
              ))}
            </select>
          </label>

          <label className="field">
            <span>Источник</span>
            <select value={executor.source} onChange={(e) => handleSourceChange(e.target.value)}>
              {sourceList.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name}
                  {s.off ? ' (выкл)' : ''}
                </option>
              ))}
            </select>
          </label>

          <label className="field">
            <span>Модель по умолчанию</span>
            <select value={executor.model} onChange={(e) => handleModelChange(e.target.value)}>
              {modelList.map((m) => (
                <option key={m.id} value={m.id}>
                  {modelLabel(m.id, catalog)} ({m.id})
                </option>
              ))}
            </select>
          </label>

          {(efforts.length > 0 || executor.effort) && (
            <label className="field">
              <span>Effort</span>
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

          <div className="field">
            <span>Задачи</span>
            <div className="seg-inline" role="radiogroup" aria-label="Тип задач">
              {TASK_SCOPES.map((t) => {
                const cur = executor.tasks || 'all';
                return (
                  <button
                    key={t.id}
                    type="button"
                    role="radio"
                    aria-checked={cur === t.id}
                    onClick={() =>
                      updateExecutor(`Задачи: ${t.label.toLowerCase()}`, (ex) => {
                        if (t.id === 'all') delete ex.tasks;
                        else ex.tasks = t.id;
                      })
                    }
                  >
                    {t.id === 'all' ? 'Все' : t.id === 'writers' ? 'Пишущие' : 'Чтение'}
                  </button>
                );
              })}
            </div>
          </div>

          {executor.agent === 'codex' && (
            <div className="switch-row compact">
              <div>
                <div className="row-label">Чистый профиль</div>
                <div className="row-hint">Без личных MCP и скиллов</div>
              </div>
              <button
                type="button"
                className="switch sm"
                role="switch"
                aria-checked={Boolean(executor.clean)}
                aria-label="Чистый профиль Codex"
                onClick={() =>
                  updateExecutor(
                    executor.clean ? 'Чистый профиль выключен' : 'Чистый профиль включён',
                    (ex) => {
                      if (ex.clean) delete ex.clean;
                      else ex.clean = true;
                    }
                  )
                }
              />
            </div>
          )}
        </div>

        <div className="insp-section">
          <div className="field">
            <div className="field-row">
              <span>Разрешённые модели по тегу</span>
              <button
                type="button"
                className="link-btn"
                onClick={() =>
                  updateExecutor(
                    allAllowed ? 'Выбор моделей по тегу' : anyModel ? 'Разрешены все модели агента' : 'Только своя модель',
                    (ex) => {
                      if (allAllowed) ex.models = [executor.model || compatModels[0]?.id].filter(Boolean);
                      else delete ex.models;
                    }
                  )
                }
              >
                {allAllowed ? (anyModel ? 'выбрать вручную' : 'добавить модели') : anyModel ? 'все доступные' : 'только своя'}
              </button>
            </div>
            {allAllowed ? (
              <div className="row-hint">
                {anyModel ? 'Берёт все совместимые модели агента на этом источнике' : 'Запускает только свою модель, другие теги не берёт'}
              </div>
            ) : (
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
        </div>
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
    </div>
  );
}

function LevelInspector({
  level,
  index,
  total,
  sources,
  catalog,
  onClose,
  onSelect,
  onMutate,
  onAddExecutor,
  onMoveLevel,
  onDeleteLevel,
}) {
  const execs = level.executors || [];
  const anyOn = execs.some((e) => !e.off);
  const canDelete = execs.length === 0;

  return (
    <div className="insp-body">
      <div className="panel-head">
        <h2>Уровень {index + 1}</h2>
        <button type="button" className="icon-btn" onClick={onClose} aria-label="Закрыть инспектор">
          <X size={15} />
        </button>
      </div>

      <div className="insp-scroll">
        <div className="insp-section">
          <div className="btn-row">
            <button
              type="button"
              className="btn btn-sm"
              disabled={index === 0}
              onClick={() => onMoveLevel(index, index - 1)}
              title="Переместить выше (Alt+↑)"
            >
              <ArrowUp size={13} />
              Выше
            </button>
            <button
              type="button"
              className="btn btn-sm"
              disabled={index >= total - 1}
              onClick={() => onMoveLevel(index, index + 1)}
              title="Переместить ниже (Alt+↓)"
            >
              <ArrowDown size={13} />
              Ниже
            </button>
          </div>
        </div>

        {execs.length > 0 && (
          <div className="insp-section">
            <div className="switch-row compact">
              <div>
                <div className="row-label">Все исполнители уровня</div>
              </div>
              <button
                type="button"
                className="switch sm"
                role="switch"
                aria-checked={anyOn}
                aria-label="Переключить весь уровень"
                onClick={() =>
                  onMutate(
                    anyOn ? `Уровень ${index + 1} выключен` : `Уровень ${index + 1} включён`,
                    (draft) => {
                      const target = draft.subagents.levels.find((l) => l.id === level.id);
                      if (!target) return;
                      for (const ex of target.executors) {
                        if (anyOn) ex.off = true;
                        else delete ex.off;
                      }
                    }
                  )
                }
              />
            </div>

            <ul className="insp-list">
              {execs.map((ex) => {
                const src = sources.find((s) => s.id === ex.source);
                return (
                  <li key={ex.id}>
                    <button
                      type="button"
                      className={`insp-list-btn ${ex.off ? 'is-off' : ''}`}
                      onClick={() => onSelect({ type: 'executor', id: ex.id })}
                    >
                      <AgentGlyph agentId={ex.agent} size={13} />
                      <span>{executorDisplayTitle(ex, src, catalog)}</span>
                      <small>{modelLabel(ex.model, catalog)}</small>
                    </button>
                  </li>
                );
              })}
            </ul>
          </div>
        )}

        <button type="button" className="btn btn-full" onClick={(event) => onAddExecutor(level.id, event.currentTarget)}>
          <Plus size={16} /> Добавить исполнителя
        </button>
        {execs.length === 0 && (
          <p className="insp-tip">Уровень пуст. Перетащите сюда агента из библиотеки или исполнителя с другого уровня.</p>
        )}
      </div>

      <div className="insp-foot">
        <button
          type="button"
          className="btn btn-sm btn-danger-ghost"
          disabled={!canDelete}
          title={canDelete ? 'Удалить пустой уровень' : 'Сначала перенесите или удалите исполнителей'}
          onClick={() => onDeleteLevel(level.id)}
        >
          <Trash2 size={13} />
          Удалить уровень
        </button>
      </div>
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
  const models = orchestrator.models || [];
  const [addModelId, setAddModelId] = useState(
    () => compatModels.find((m) => !models.some((x) => x.model === m.id))?.id || compatModels[0]?.id || ''
  );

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
          <label className="field">
            <span>Агент</span>
            <select
              value={orchestrator.agent}
              onChange={(e) =>
                updateOrch(`Агент оркестратора: ${agentLabel(e.target.value, catalog)}`, (o) => {
                  o.agent = e.target.value;
                })
              }
            >
              {(catalog?.agents || []).map((a) => (
                <option key={a.id} value={a.id}>
                  {a.name}
                </option>
              ))}
            </select>
          </label>

          <label className="field">
            <span>Источник</span>
            <select
              value={orchestrator.source}
              onChange={(e) =>
                updateOrch('Источник оркестратора изменён', (o) => {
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
            <select value={addModelId} onChange={(e) => setAddModelId(e.target.value)}>
              {compatModels.map((m) => (
                <option key={m.id} value={m.id}>
                  {modelLabel(m.id, catalog)}
                </option>
              ))}
            </select>
            <button
              type="button"
              className="btn btn-sm"
              disabled={!addModelId}
              onClick={() => {
                if (!addModelId) return;
                updateOrch(`Добавлена модель ${modelLabel(addModelId, catalog)}`, (o) => {
                  const defEff = isCodex ? defaultEffortFor(addModelId, orchestrator.agent, catalog) : undefined;
                  o.models.push(defEff ? { model: addModelId, effort: defEff } : { model: addModelId });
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
              <div className="row-label">Источник включён</div>
              <div className="row-hint">
                {isOff ? 'Исполнители на этом источнике пропускаются' : 'Доступен для исполнителей'}
              </div>
            </div>
            <button
              type="button"
              className="switch"
              role="switch"
              aria-checked={!isOff}
              aria-label="Источник включён"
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
                updateSource('Название источника изменено', (s) => {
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
                  updateSource('Путь источника изменён', (s) => {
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
                  updateSource('URL источника изменён', (s) => {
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
              <small className="row-hint">Сам ключ в схеме не хранится — указывается только имя переменной.</small>
            </label>
          )}

          {source.kind === 'subscription' && (
            <div className={`switch-row compact ${mainLock.locked ? 'is-locked-row' : ''}`}>
              <div>
                <div className="row-label">
                  {mainLock.locked && <Lock size={12} className="inline-lock" aria-hidden="true" />}
                  Автоматические ресеты
                </div>
                <div className="row-hint" data-testid="source-resets-hint">
                  {mainLock.locked
                    ? mainLock.hint
                    : 'Тратить кредит ресета, когда кончились источники уровня'}
                </div>
              </div>
              <button
                type="button"
                className="switch sm"
                role="switch"
                data-testid="source-resets-switch"
                disabled={mainLock.locked}
                aria-disabled={mainLock.locked}
                aria-checked={mainLock.locked ? false : Boolean(source.resets)}
                aria-label="Автоматические ресеты"
                onClick={() => {
                  if (mainLock.locked) return;
                  updateSource(
                    source.resets ? `${source.name}: ресеты выкл` : `${source.name}: ресеты авто`,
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
                  <span>Кредиты ресета</span>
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
              ? `Источник используется (${usedCount}) — сначала переключите исполнителей`
              : 'Удалить источник'
          }
          onClick={onDelete}
        >
          <Trash2 size={13} />
          Удалить источник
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
        <h2>Правила выбора</h2>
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
