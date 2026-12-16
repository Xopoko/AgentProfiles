import React, { useId, useLayoutEffect, useRef, useState } from 'react';
import {
  AlertCircle, Bot, Brain, ChevronDown, ChevronRight, CircleUserRound, Copy, ListChecks,
  Settings2, SlidersHorizontal, Tags, Trash2, UsersRound, X,
} from 'lucide-react';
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
  resolveModelAlias,
} from '../domain/catalog.js';
import { isLocalSource, MAX_LOCAL, MAX_PARALLEL, parallelKey, parallelLimit } from '../../../launcher/core/parallel.mjs';
import { RUNNERS, fitExecutor, isRoutablePair, retargetExecutor } from '../domain/selection.js';
import { quotaView } from '../domain/limits.js';
import { queueOrder } from '../domain/queue.js';
import { appEnabled } from '../domain/appSwitch.js';
import { dropMovedAccess } from '../domain/access.js';
import { navigationKey, t } from '../i18n/index.js';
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
  const key = navigationKey(event.key);
  if (!(key in keys) || count < 1) return -1;
  event.preventDefault();
  return (keys[key] + count) % count;
}

const TASK_HINTS = {
  get all() { return t('editor.taskHintAll'); },
  get writers() { return t('editor.taskHintWriters'); },
  get 'read-only'() { return t('editor.taskHintReadOnly'); },
};

// The inspector can explain what disabling a subagent does to its position.
function cardState(role, { off, routing, appOff, position }) {
  if (off) return { tone: 'muted', label: t('editor.stateOff'), title: t('editor.stateOffWhy') };
  if (role) return role;
  if (appOff) return { tone: 'muted', label: t('editor.stateAppOff'), title: t('editor.stateAppOffWhy') };
  if (!routing) return { tone: 'muted', label: t('editor.stateRoutingOff'), title: t('editor.stateRoutingOffWhy') };
  return { tone: 'muted', label: t('editor.statePosition', { position }) };
}

function accountName(source) {
  return source ? source.name || source.id : t('editor.noAccount');
}

function retargetNote(result, sources, catalog) {
  const source = sources.find((s) => s.id === result.source);
  const title = executorDisplayTitle({ agent: result.agent }, source, catalog);
  return t('editor.retargetNote', { model: modelLabel(result.model, catalog), agent: agentLabel(result.agent, catalog), title });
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
  tab = 'settings',
  onTabChange,
  running = 0,
  headingId,
}) {
  const uid = useId();
  const headingRef = useRef(null);
  // Data, not text: the note follows a language switch while it is shown.
  const [note, setNote] = useState(null);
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

  const pool = isLocalSource(src) ? null : parallelKey(executor.model, resolveModelAlias);
  const limit = parallelLimit(scheme.subagents, pool);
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

  const noteText = note?.noModels ? t('editor.noModels') : note?.result ? retargetNote(note.result, sources, catalog) : '';

  // Focus the heading before the queue can send focus straight to the tag input.
  useLayoutEffect(() => {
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
      setNote({ noModels: true });
      return;
    }
    const nextEffort = keep ? executor.effort : defaultEffortFor(nextModel, nextAgent, catalog);
    const label = keep || !nextModel
      ? t('editor.changedAgent', { agent: agentLabel(nextAgent, catalog) })
      : t('editor.changedAgentModel', { agent: agentLabel(nextAgent, catalog), model: modelLabel(nextModel, catalog) });
    setNote(null);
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
      setNote({ noModels: true });
      return;
    }
    setNote(null);
    updateExecutor(t('editor.changedAccount', { name: nextSrc?.name || nextSourceId }), (ex) => {
      ex.source = nextSourceId;
      fitExecutor(ex, nextSrc, catalog);
      dropMovedAccess(ex, executor);
    });
  };

  const openPicker = (anchor) => {
    setPicker((current) => (current ? null : { anchor, failedModel: '' }));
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
      setPicker((current) => current && { ...current, failedModel: model });
      return;
    }
    closePicker(true);
    setNote(result.switched ? { result } : null);
    if (result.model === executor.model && !result.switched) return;
    const label = modelLabel(result.model, catalog);
    const agent = agentLabel(result.agent, catalog);
    const target = sources.find((s) => s.id === result.source);
    const message = result.switched
      ? t('editor.changedModelMoved', { model: label, agent, account: accountName(target) })
      : t('editor.changedModel', { model: label });
    onMutate(message, (draft) => {
      retargetExecutor(draft, executor.id, model, catalog);
    });
  };

  const pickScope = (id) => {
    if (id === scope) return;
    const item = TASK_SCOPES.find((t) => t.id === id);
    updateExecutor(t('editor.changedTasks', { scope: item.label.toLowerCase() }), (ex) => {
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
    updateExecutor(t('editor.changedModels'), (ex) => {
      if (next.length === 0 || asWithout) {
        delete ex.models;
      } else {
        ex.models = next;
      }
    });
  };

  const tabs = [
    { id: 'settings', label: t('app.settings'), icon: SlidersHorizontal },
    { id: 'tags', label: t('editor.modelTags'), icon: Tags },
  ];
  const showTags = Boolean(extra) && tab === 'tags';

  return (
    <div className="insp-body insp-card">
      <div className="panel-head">
        <span className="sa-mark">
          <ModelGlyph modelId={executor.model} agentId={executor.agent} size={28} catalog={catalog} />
        </span>
        <div className="insp-identity">
          <h2 id={headingId} ref={headingRef} tabIndex={-1} aria-label={modelName}>
            <button
              type="button"
              className="insp-model"
              aria-haspopup="dialog"
              aria-expanded={Boolean(picker)}
              aria-label={t('editor.modelChange', { model: modelName })}
              title={t('queue.modelChangeHint', { model: executor.model })}
              onClick={(event) => openPicker(event.currentTarget)}
            >
              <span className="insp-model-name">{modelName}</span>
              <ChevronDown size={15} aria-hidden="true" />
            </button>
          </h2>
          <div className="insp-state" id={`${uid}-state`} title={state.title}>
            <span className="sa-pill insp-pill" data-tone={state.tone}>{state.label}</span>
            {running > 0 && <span className="insp-running">{running > 1 ? t('editor.runningMany', { count: running }) : t('editor.running')}</span>}
          </div>
        </div>
        <button
          type="button"
          className="switch"
          role="switch"
          aria-checked={!isOff}
          aria-label={t('editor.takesTasks')}
          aria-describedby={`${uid}-state`}
          title={isOff ? t('editor.turnOn') : t('editor.turnOff')}
          onClick={() =>
            updateExecutor(isOff ? t('editor.turnedOn') : t('editor.turnedOff'), (ex) => {
              if (isOff) delete ex.off;
              else ex.off = true;
            })
          }
        />
        <button type="button" className="icon-btn" onClick={onClose} aria-label={t('editor.closeSettings')}>
          <X size={17} />
        </button>
      </div>

      {extra && (
        <div className="insp-tabs" role="tablist" aria-label={t('queue.settings')}>
          {tabs.map(({ id, label, icon: Icon }, index) => (
            <button
              type="button"
              key={id}
              id={`${uid}-tab-${id}`}
              role="tab"
              aria-selected={tab === id}
              aria-controls={`${uid}-${id}`}
              tabIndex={tab === id ? 0 : -1}
              onClick={() => onTabChange(id)}
              onKeyDown={(event) => {
                const next = radioKey(event, index, tabs.length);
                if (next < 0) return;
                event.currentTarget.parentElement.children[next].focus();
                onTabChange(tabs[next].id);
              }}
            >
              <Icon size={16} aria-hidden="true" />
              {label}
            </button>
          ))}
        </div>
      )}
      {noteText && (
        <div className="notice insp-note" role="status" data-testid="executor-retarget-note">
          <AlertCircle size={15} />
          <span>{noteText}</span>
        </div>
      )}

      <div
        className="insp-scroll"
        hidden={showTags}
        id={`${uid}-settings`}
        role={extra ? 'tabpanel' : undefined}
        aria-labelledby={extra ? `${uid}-tab-settings` : undefined}
      >
        {state.title && <p className="insp-state-why" data-tone={state.tone}>{state.title}</p>}
        <section className="insp-section insp-fields" aria-label={t('editor.runTitle')}>
          <label className="field">
            <span><Bot size={16} aria-hidden="true" />{t('editor.agent')}</span>
            <select value={executor.agent || ''} onChange={(e) => handleAgentChange(e.target.value)}>
              {!agentList.some((a) => a.id === executor.agent) && (
                <option value={executor.agent || ''} disabled>
                  {executor.agent ? t('editor.agentNotFound', { id: executor.agent }) : t('editor.agentNotSelected')}
                </option>
              )}
              {agentList.map((a) => (
                <option key={a.id} value={a.id} disabled={!RUNNERS.has(a.id)}>
                  {!RUNNERS.has(a.id)
                    ? t('editor.nameUnsupported', { name: a.name })
                    : !a.installed && catalogKnown ? t('editor.nameNotInstalled', { name: a.name }) : a.name}
                </option>
              ))}
            </select>
          </label>
          {!supported && (
            <div className="notice notice-error insp-note" role="status">
              <AlertCircle size={15} />
              <span>
                {!RUNNERS.has(executor.agent)
                  ? t('editor.agentSkipped')
                  : t('editor.agentAccountMismatch')}
              </span>
            </div>
          )}

          <label className="field">
            <span><CircleUserRound size={16} aria-hidden="true" />{t('editor.account')}</span>
            <select value={executor.source || ''} onChange={(e) => handleSourceChange(e.target.value)}>
              {!src && (
                <option value={executor.source || ''} disabled>
                  {executor.source ? t('editor.accountNotFound', { id: executor.source }) : t('editor.accountNotSelected')}
                </option>
              )}
              {sourceList.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.off ? t('editor.nameOff', { name: s.name }) : s.name}
                </option>
              ))}
            </select>
          </label>
          {showEffort && (
            <label className="field" title={t('editor.effort')}>
              <span><Brain size={16} aria-hidden="true" />{t('history.colEffort')}</span>
              <select
                aria-label={t('editor.effort')}
                value={executor.effort || ''}
                onChange={(e) => {
                  const val = e.target.value;
                  updateExecutor(t('editor.changedEffort', { effort: val ? effortLabel(val).toLowerCase() : t('editor.effortDefaultInline') }), (ex) => {
                    if (val) ex.effort = val;
                    else delete ex.effort;
                  });
                }}
              >
                <option value="">{t('editor.effortDefault')}</option>
                {(efforts.length ? efforts : EFFORTS).map((ef) => (
                  <option key={ef} value={ef}>
                    {effortLabel(ef)}
                  </option>
                ))}
              </select>
            </label>
          )}
          <label className="field">
            <span><UsersRound size={16} aria-hidden="true" />{t('app.concurrent')}</span>
            <select
              aria-describedby={`${uid}-parallel-hint`}
              value={limit}
              onChange={(event) => {
                const count = Number(event.target.value);
                onMutate(t(pool === null ? 'app.limitChanged' : 'app.modelLimitChanged'), (draft) => {
                  if (pool === null) draft.subagents.localLimit = count;
                  else draft.subagents.modelLimits = { ...draft.subagents.modelLimits, [pool]: count };
                });
              }}
            >
              {Array.from({ length: pool === null ? MAX_LOCAL : MAX_PARALLEL }, (_, i) =>
                <option key={i} value={i + 1}>{i + 1}</option>)}
            </select>
          </label>
          <p className="row-hint insp-parallel-hint" id={`${uid}-parallel-hint`}>
            {t(pool === null ? 'app.limitHint' : 'app.modelLimitHint', { count: limit })}
          </p>
        </section>

        <section className="insp-account" aria-label={t('queue.accountLimit')}>
          {quota.rows?.length > 0 && (
            <div className="insp-limit-labels">
              <span>{t('queue.columnLimit')}</span>
              <span>{t('queue.columnReset')}</span>
            </div>
          )}
          <LimitBars quota={quota} size="regular" />
          <button
            type="button"
            className="link-btn insp-link"
            disabled={!src}
            onClick={() => onSelect?.({ type: 'source', id: executor.source })}
          >
            {t('editor.accountSettings')}
            <ChevronRight size={14} aria-hidden="true" />
          </button>
        </section>

        <section className="insp-section" aria-labelledby={`${uid}-tasks`}>
          <h3 className="insp-title" id={`${uid}-tasks`}>
            <ListChecks size={17} aria-hidden="true" />
            {t('editor.tasks')}
          </h3>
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
          onChange={(on) => updateExecutor(on ? t('editor.accessOn') : t('editor.accessOff'), (ex) => {
            if (on) ex.bypassPermissions = true;
            else delete ex.bypassPermissions;
          })}
        />

        <section className="insp-more">
          <button
            type="button"
            className="insp-more-toggle"
            aria-expanded={moreOpen}
            aria-controls={`${uid}-more`}
            onClick={(event) => {
              const section = event.currentTarget.closest('section');
              setMoreOpen(!moreOpen);
              if (!moreOpen) requestAnimationFrame(() => section?.scrollIntoView({ block: 'nearest' }));
            }}
          >
            <Settings2 size={17} aria-hidden="true" />
            {t('editor.more')}
            <ChevronDown size={16} aria-hidden="true" />
          </button>
          <div className="insp-more-body" id={`${uid}-more`} hidden={!moreOpen}>
            {executor.agent === 'codex' && (
              <div className="switch-row">
                <div>
                  <div className="row-label">{t('editor.cleanProfile')}</div>
                  <div className="row-hint">{t('editor.cleanProfileHint')}</div>
                </div>
                <button
                  type="button"
                  className="switch sm"
                  role="switch"
                  aria-checked={executor.clean !== false}
                  aria-label={t('editor.cleanProfileCodex')}
                  onClick={() =>
                    updateExecutor(
                      executor.clean !== false ? t('editor.cleanOff') : t('editor.cleanOn'),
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
                <div className="row-label">{t('editor.otherModels')}</div>
                <button
                  type="button"
                  className="link-btn insp-link"
                  onClick={() =>
                    updateExecutor(
                      allAllowed
                        ? t('editor.changedModelsManual')
                        : anyModel
                          ? t('editor.changedModelsAll')
                          : t('editor.changedModelsOwn'),
                      (ex) => {
                        if (allAllowed) ex.models = [executor.model || compatModels[0]?.id].filter(Boolean);
                        else delete ex.models;
                      }
                    )
                  }
                >
                  {allAllowed ? (anyModel ? t('editor.modelsManual') : t('editor.modelsAdd')) : anyModel ? t('editor.modelsAll') : t('editor.modelsOwn')}
                </button>
              </div>
              <p className="row-hint">
                {!allAllowed
                  ? t('editor.modelsListedHint')
                  : anyModel
                    ? t('editor.modelsAnyHint')
                    : t('editor.modelsOwnHint')}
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
              <div className="row-label">{t('editor.subagentId')}</div>
              <code className="insp-card-id">{executor.id}</code>
            </div>
          </div>
        </section>
      </div>

      {extra && (
        <div className="insp-scroll" hidden={!showTags} role="tabpanel" id={`${uid}-tags`} aria-labelledby={`${uid}-tab-tags`}>
          {extra}
        </div>
      )}

      <div className="insp-foot">
        <button type="button" className="btn btn-sm" onClick={onDuplicate}>
          <Copy size={15} />
          {t('editor.duplicate')}
        </button>
        <button type="button" className="btn btn-sm btn-danger-ghost" onClick={onDelete}>
          <Trash2 size={15} />
          {t('editor.delete')}
        </button>
      </div>

      {picker && picker.anchor?.isConnected && (
        <ModelPicker
          anchor={picker.anchor}
          scheme={scheme}
          executor={executor}
          catalog={catalog}
          error={picker.failedModel ? t('editor.noAgentForModel', { model: picker.failedModel }) : ''}
          onPick={pickModel}
          onClose={closePicker}
        />
      )}
    </div>
  );
}
