import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AlertCircle, RefreshCw, TriangleAlert } from 'lucide-react';
import './components/Profiles.css';
import './components/Dialog.css';
import { SubagentsView } from './components/SubagentsView.jsx';
import { AccountsView } from './components/AccountsView.jsx';
import { HistoryView } from './components/HistoryView.jsx';
import { SettingsDrawer } from './components/SettingsDrawer.jsx';
import { ModelDialog } from './components/ModelDialog.jsx';
import { SourceDialog } from './components/SourceDialog.jsx';
import { addBinding, mergeRuns, updateModelProfile, updateSelection } from './domain/selection.js';
import { makeUniqueId, sameModel } from './domain/catalog.js';
import { applyQueueOrder, deleteCard, duplicateCard, queueExecutors, queueOrder } from './domain/queue.js';
import { TopBar } from './components/TopBar.jsx';
import { Toast } from './components/Toast.jsx';
import { normalizeCatalog, normalizeHistory, normalizeStatus } from './domain/normalize.js';

const SAVE_DEBOUNCE_MS = 400;
const STATUS_POLL_MS = 15000;
const HISTORY_POLL_MS = 30000;
const CATALOG_POLL_MS = 5 * 60_000;
const UNDO_LIMIT = 50;

// The last line of a CLI's output says why an update failed.
const lastLine = (text) => String(text || '').trim().split(/\r?\n/).filter(Boolean).pop()?.slice(0, 160) || 'неизвестная ошибка';
const clone = (obj) => structuredClone(obj);
const isObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

// Older views still ask for their own sections; all of them now live in three.
const VIEW_OF = {
  graph: 'subagents', models: 'subagents', scheme: 'subagents', subagents: 'subagents', executor: 'subagents',
  sources: 'accounts', agents: 'accounts', accounts: 'accounts',
  runs: 'history', stats: 'history', monitoring: 'history', history: 'history',
};

const READ_ONLY_TEXT = {
  unreadable: 'Файл настроек не читается. Окно показывает начальные настройки и ничего не сохраняет, пока вы не замените файл.',
  'newer-version': 'Файл настроек записан более новой версией приложения. Окно ничего не сохраняет, пока вы не замените файл.',
};

function sanitize(data) {
  const levels = (Array.isArray(data.subagents?.levels) ? data.subagents.levels : [])
    .filter(isObject)
    .map((level) => ({ ...level, executors: (Array.isArray(level.executors) ? level.executors : []).filter(isObject) }));
  return {
    ...data,
    sources: (Array.isArray(data.sources) ? data.sources : []).filter(isObject),
    orchestrators: (Array.isArray(data.orchestrators) ? data.orchestrators : []).filter(isObject),
    subagents: { ...(isObject(data.subagents) ? data.subagents : {}), levels },
  };
}

export default function App() {
  const api = window.api;

  const [view, setView] = useState('subagents');
  const [selected, setSelected] = useState(null);
  const [settings, setSettings] = useState(null);
  const [sourceId, setSourceId] = useState(null);
  const [runId, setRunId] = useState(null);
  const [dialog, setDialog] = useState(null);
  const [loading, setLoading] = useState(true);
  const [bootError, setBootError] = useState(null);

  const [scheme, setScheme] = useState(null);
  const [problems, setProblems] = useState([]);
  const [readOnly, setReadOnly] = useState(null);

  const [catalog, setCatalog] = useState(() => normalizeCatalog(null));
  const [agentUpdates, setAgentUpdates] = useState({});
  const [updatingAgents, setUpdatingAgents] = useState(() => new Set());
  const [status, setStatus] = useState(() => normalizeStatus(null));
  const [statusUpdatedAt, setStatusUpdatedAt] = useState(null);
  const [statusLoading, setStatusLoading] = useState(false);
  const [statusError, setStatusError] = useState(null);

  const [statsDays, setStatsDays] = useState(7);
  const [statsHistory, setStatsHistory] = useState(() => normalizeHistory(null, 7));
  const [statsLoading, setStatsLoading] = useState(false);
  const [statsError, setStatsError] = useState(null);
  const [recentEvents, setRecentEvents] = useState([]);

  const undoRef = useRef([]);
  const redoRef = useRef([]);
  const [, setHistoryTick] = useState(0);
  const [saveState, setSaveState] = useState('idle');
  const [saveError, setSaveError] = useState(null);
  const [toast, setToast] = useState(null);
  const [nowMs, setNowMs] = useState(() => Date.now());

  const schemeRef = useRef(null);
  const etagRef = useRef('none');
  const saveTimerRef = useRef(null);
  const savingRef = useRef(null);
  const dirtyRef = useRef(false);
  const readOnlyRef = useRef(null);
  const historyRequest = useRef(0);
  const toastTimerRef = useRef(null);
  const lastStatusPushRef = useRef(0);

  const showToast = useCallback((message, { tone = 'default', canUndo = false } = {}) => {
    clearTimeout(toastTimerRef.current);
    setToast({ message, tone, canUndo });
    toastTimerRef.current = setTimeout(() => setToast(null), 4200);
  }, []);

  const setStacks = useCallback((undo, redo) => {
    undoRef.current = undo;
    redoRef.current = redo;
    setHistoryTick((tick) => tick + 1);
  }, []);

  const acceptScheme = useCallback((loaded, { recoverable } = {}) => {
    const next = sanitize(isObject(loaded.scheme) ? loaded.scheme : {});
    clearTimeout(saveTimerRef.current);
    dirtyRef.current = false;
    etagRef.current = loaded.etag || 'none';
    schemeRef.current = next;
    readOnlyRef.current = loaded.readOnlyReason || null;
    setReadOnly(loaded.readOnlyReason || null);
    setScheme(next);
    setProblems(loaded.problems || []);
    setSaveState(loaded.problems?.length ? 'error' : 'saved');
    setSaveError(loaded.problems?.[0] || null);
    // Edits a newer file replaced stay one Ctrl+Z away instead of disappearing.
    setStacks(recoverable ? [recoverable] : [], []);
  }, [setStacks]);

  const refreshStatus = useCallback(
    async (force = false) => {
      if (!api?.status) return;
      setStatusLoading(true);
      try {
        const raw = await api.status(force ? { force: true } : undefined);
        setStatus(normalizeStatus(raw));
        setStatusUpdatedAt(Date.now());
        lastStatusPushRef.current = Date.now();
        setStatusError(null);
      } catch (err) {
        setStatusError(err?.message || 'Ошибка чтения состояния');
      } finally {
        setStatusLoading(false);
      }
    },
    [api]
  );

  const loadHistory = useCallback(
    async (daysToLoad, { updateEvents = false } = {}) => {
      if (!api?.history) return;
      const request = updateEvents ? null : ++historyRequest.current;
      if (!updateEvents) setStatsLoading(true);
      try {
        const raw = await api.history(daysToLoad);
        if (!updateEvents && request !== historyRequest.current) return;
        const norm = normalizeHistory(raw, daysToLoad);
        if (updateEvents) {
          setRecentEvents(norm.events || []);
        } else {
          setStatsHistory(norm);
          setStatsError(null);
        }
      } catch (err) {
        if (request === historyRequest.current) setStatsError(err?.message || 'Ошибка чтения истории');
      } finally {
        if (request === historyRequest.current) setStatsLoading(false);
      }
    },
    [api]
  );

  // Agents and models change when a CLI updates or a provider ships a model: re-read them.
  const refreshCatalog = useCallback(
    async (force = false) => {
      if (!api?.catalog) return;
      const [cat, upd] = await Promise.allSettled([api.catalog({ force }), api.updates?.({ force })]);
      if (cat.status === 'fulfilled') setCatalog(normalizeCatalog(cat.value));
      if (upd.status === 'fulfilled' && upd.value) setAgentUpdates(upd.value);
    },
    [api]
  );

  const updateAgent = useCallback(
    async (agentId, name) => {
      if (!api?.updateAgent) return;
      setUpdatingAgents((prev) => new Set(prev).add(agentId));
      try {
        const res = await api.updateAgent(agentId);
        if (res?.ok) showToast(`${name} обновлён`);
        else showToast(`${name} не обновился: ${lastLine(res?.error)}`, { tone: 'error' });
      } catch (err) {
        showToast(`${name} не обновился: ${lastLine(err?.message || err)}`, { tone: 'error' });
      } finally {
        await refreshCatalog(true);
        setUpdatingAgents((prev) => {
          const next = new Set(prev);
          next.delete(agentId);
          return next;
        });
      }
    },
    [api, refreshCatalog, showToast]
  );

  const bootstrap = useCallback(async () => {
    if (!api?.scheme?.load) {
      setBootError('Мост приложения (window.api) недоступен.');
      setLoading(false);
      return;
    }
    setLoading(true);
    setBootError(null);
    try {
      const loaded = await api.scheme.load();
      acceptScheme(loaded);
      setLoading(false);

      refreshCatalog(false);
      refreshStatus(false);
      loadHistory(7);
      loadHistory(1, { updateEvents: true });
    } catch (err) {
      setBootError(err?.message || 'Не удалось загрузить настройки.');
      setLoading(false);
    }
  }, [api, acceptScheme, refreshCatalog, refreshStatus, loadHistory]);

  // Re-read agents, models and limits every few minutes and whenever the window comes back.
  useEffect(() => {
    if (loading || bootError) return undefined;
    const timer = setInterval(() => refreshCatalog(false), CATALOG_POLL_MS);
    const onFocus = () => {
      refreshCatalog(false);
      refreshStatus(false);
    };
    window.addEventListener('focus', onFocus);
    return () => {
      clearInterval(timer);
      window.removeEventListener('focus', onFocus);
    };
  }, [loading, bootError, refreshCatalog, refreshStatus]);

  useEffect(() => {
    bootstrap();
  }, [bootstrap]);

  // The open section re-reads its history on entry and periodically: a short run
  // can start and finish between two status polls without changing the live list.
  const reloadHistory = useCallback(() => {
    if (view === 'history') loadHistory(statsDays);
    else {
      loadHistory(1, { updateEvents: true });
      loadHistory(7);
    }
  }, [view, statsDays, loadHistory]);

  useEffect(() => {
    if (loading || bootError) return undefined;
    reloadHistory();
    const timer = setInterval(reloadHistory, HISTORY_POLL_MS);
    return () => clearInterval(timer);
  }, [loading, bootError, reloadHistory]);

  const liveIds = status.running.map((run) => run.id).join(',');
  const previousLive = useRef('');
  useEffect(() => {
    if (previousLive.current && liveIds !== previousLive.current) reloadHistory();
    previousLive.current = liveIds;
  }, [liveIds, reloadHistory]);

  // Subscribe to external scheme changes & main-process status updates
  useEffect(() => {
    if (!api) return undefined;
    const unsubScheme = api.onSchemeChanged?.(async () => {
      try {
        // A pending save checks its own etag. A delayed file event must not
        // discard edits or replace a newer read while the request is in flight.
        if (dirtyRef.current) return;
        const previous = etagRef.current;
        const loaded = await api.scheme.load();
        if (dirtyRef.current || etagRef.current !== previous || loaded.etag === previous) return;
        acceptScheme(loaded);
        showToast('Настройки изменили снаружи — показаны новые');
      } catch {
        // ignore transient reload errors
      }
    });

    const unsubStatus = api.onStatusUpdated?.((raw) => {
      setStatus(normalizeStatus(raw));
      setStatusUpdatedAt(Date.now());
      lastStatusPushRef.current = Date.now();
      setStatusError(null);
    });

    return () => {
      unsubScheme?.();
      unsubStatus?.();
    };
  }, [api, acceptScheme, showToast]);

  // Fallback status polling (e.g. browser/Playwright where main isn't pushing)
  useEffect(() => {
    if (loading || bootError) return undefined;
    const timer = setInterval(() => {
      if (Date.now() - lastStatusPushRef.current >= STATUS_POLL_MS - 1500) {
        refreshStatus(false);
      }
    }, STATUS_POLL_MS);
    return () => clearInterval(timer);
  }, [loading, bootError, refreshStatus]);

  // Re-evaluate expired limits and elapsed times even if a status update is delayed.
  useEffect(() => {
    setNowMs(Date.now());
    const timer = setInterval(() => setNowMs(Date.now()), view === 'history' ? STATUS_POLL_MS : 1000);
    return () => clearInterval(timer);
  }, [view]);

  // Keep the entire sequence in one promise, including edits made while IPC
  // is writing. React may not render the first response before the next write.
  const flushSave = useCallback((options) => {
    clearTimeout(saveTimerRef.current);
    if (savingRef.current) return savingRef.current;
    const write = async () => {
      while (dirtyRef.current) {
        if (readOnlyRef.current && !options?.force) {
          throw new Error(READ_ONLY_TEXT[readOnlyRef.current] || 'Файл настроек нельзя перезаписать.');
        }
        const sent = schemeRef.current;
        const res = await api.scheme.save(sent, etagRef.current, options?.force ? { force: true } : undefined);
        if (res?.status === 409) {
          const local = schemeRef.current;
          acceptScheme(res, { recoverable: local });
          showToast('Настройки изменили снаружи — показаны новые. Ваши правки вернёт отмена.', { tone: 'error', canUndo: true });
          return false;
        }
        if (res?.status === 423) {
          readOnlyRef.current = res.readOnlyReason || 'unreadable';
          setReadOnly(readOnlyRef.current);
          throw new Error(res.error || READ_ONLY_TEXT[readOnlyRef.current]);
        }
        if (res?.status === 200) {
          etagRef.current = res.etag || etagRef.current;
          if (options?.force) {
            readOnlyRef.current = null;
            setReadOnly(null);
          }
          if (res.applyError) showToast(`Сохранено, но ведущий агент не получил настройки: ${res.applyError}`, { tone: 'error' });
        }
        if (sent !== schemeRef.current) continue;
        if (res?.status !== 200) {
          const list = res?.problems || [];
          setProblems(list);
          const first = list[0];
          throw new Error((typeof first === 'string' ? first : first?.message) || res?.error || 'Не удалось сохранить настройки');
        }
        dirtyRef.current = false;
        setProblems([]);
        setSaveError(null);
        setSaveState('saved');
      }
      return true;
    };
    savingRef.current = write().catch((err) => {
      const msg = err?.message || 'Не удалось сохранить настройки';
      setSaveError(msg);
      setSaveState('error');
      showToast(msg, { tone: 'error' });
      return false;
    }).finally(() => { savingRef.current = null; });
    return savingRef.current;
  }, [acceptScheme, api, showToast]);

  const scheduleSave = useCallback(() => {
    clearTimeout(saveTimerRef.current);
    dirtyRef.current = true;
    setSaveState('saving');
    saveTimerRef.current = setTimeout(flushSave, SAVE_DEBOUNCE_MS);
  }, [flushSave]);

  useEffect(() => {
    let closing = false;
    const beforeUnload = (event) => {
      window.dispatchEvent(new Event('orch:commit-fields'));
      if (!dirtyRef.current) return;
      event.preventDefault();
      event.returnValue = false;
      if (closing) return;
      closing = true;
      flushSave().then((saved) => {
        closing = false;
        if (saved && !dirtyRef.current) window.close();
        else if (!saved && dirtyRef.current && window.confirm('Не удалось сохранить настройки. Закрыть окно без сохранения?')) {
          dirtyRef.current = false;
          window.close();
        }
      });
    };
    window.addEventListener('beforeunload', beforeUnload);
    return () => window.removeEventListener('beforeunload', beforeUnload);
  }, [flushSave]);

  // Every edit keeps the queue whole: one card per level, model priority and
  // the default model follow the visible order. A mutator that reorders the
  // queue returns the new order; any other edit keeps the order it found.
  const mutateScheme = useCallback(
    (messageOrFn, mutator) => {
      const prev = schemeRef.current;
      if (!prev) return;
      const order = queueOrder(prev).map((executor) => executor.id);
      const next = clone(prev);
      const result = mutator(next);
      for (const ex of queueExecutors(next)) {
        if (ex.pausedByModel && (!ex.off || ex.model !== ex.pausedByModel)) delete ex.pausedByModel;
      }
      if (next.rules?.selection) updateSelection(next);
      applyQueueOrder(next, Array.isArray(result) ? result.map((item) => item?.id ?? item) : order);
      setStacks([...undoRef.current.slice(-(UNDO_LIMIT - 1)), prev], []);
      schemeRef.current = next;
      setScheme(next);
      const msg = typeof messageOrFn === 'function' ? messageOrFn() : messageOrFn;
      if (msg) showToast(msg, { canUndo: true });
      scheduleSave();
    },
    [scheduleSave, setStacks, showToast]
  );

  const handleUndo = useCallback(() => {
    const stack = undoRef.current;
    if (!stack.length) return;
    const previous = stack[stack.length - 1];
    const current = schemeRef.current;
    setStacks(stack.slice(0, -1), current ? [...redoRef.current, current] : redoRef.current);
    schemeRef.current = previous;
    setScheme(previous);
    showToast('Отменено');
    scheduleSave();
  }, [scheduleSave, setStacks, showToast]);

  const handleRedo = useCallback(() => {
    const stack = redoRef.current;
    if (!stack.length) return;
    const restored = stack[stack.length - 1];
    const current = schemeRef.current;
    setStacks(current ? [...undoRef.current, current] : undoRef.current, stack.slice(0, -1));
    schemeRef.current = restored;
    setScheme(restored);
    showToast('Повторено');
    scheduleSave();
  }, [scheduleSave, setStacks, showToast]);

  // The core answers where the next task goes for the scheme on screen, saved or not.
  // It waits for the first status: without it the gateway would read as down.
  const [routePreview, setRoutePreview] = useState(null);
  useEffect(() => {
    if (!scheme || !api?.routePreview || statusUpdatedAt === null) return undefined;
    let current = true;
    const timer = setTimeout(() => {
      api.routePreview(scheme)
        .then((next) => { if (current) setRoutePreview(next || { error: 'ядро не ответило' }); })
        .catch((err) => { if (current) setRoutePreview({ error: err?.message || 'ядро не ответило' }); });
    }, 120);
    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [api, scheme, status, statusUpdatedAt]);

  const runs = useMemo(() => mergeRuns(status, statsHistory.recentRuns, scheme), [status, statsHistory.recentRuns, scheme]);
  const executors = useMemo(() => queueExecutors(scheme), [scheme]);

  // A selected card, lead or account that no longer exists closes its panel.
  const panel = useMemo(() => {
    if (!scheme || !selected) return null;
    if (selected.type === 'executor') return executors.some((ex) => ex.id === selected.id) ? selected : null;
    if (selected.type === 'orchestrator') return scheme.orchestrators.some((lead) => lead.id === selected.id) ? selected : null;
    return null;
  }, [scheme, selected, executors]);

  const navigate = (target, id) => {
    const next = VIEW_OF[target] || 'subagents';
    setView(next);
    if (next === 'accounts' && id) setSourceId(id);
    if (next === 'history') setRunId(id ?? null);
    if (target === 'executor' && id) setSelected({ type: 'executor', id });
    if (target === 'models' && id) {
      const card = executors.find((ex) => sameModel(ex.model, id));
      setSelected(card ? { type: 'executor', id: card.id } : null);
    }
  };
  const edit = (type, id) => {
    if (type === 'executor' || type === 'orchestrator') {
      setView('subagents');
      setSelected({ type, id });
    } else {
      setSettings(type ? { type, id } : {});
    }
  };
  const addSource = (fields) => {
    let id;
    mutateScheme(`Добавлен аккаунт «${fields.name}»`, (draft) => {
      id = makeUniqueId(fields.name || fields.vendor, draft.sources.map((s) => s.id));
      draft.sources.push({ id, ...fields });
    });
    setDialog(null);
    setView('accounts');
    setSourceId(id);
  };
  const updateProfile = (id, patch) => {
    let enabled;
    mutateScheme(() => enabled ? 'Включён выбор по тегам' : 'Теги модели обновлены', (draft) => {
      enabled = updateModelProfile(draft, id, patch);
    });
    setDialog(null);
  };
  const duplicateExecutor = (id) => {
    let copy;
    mutateScheme('Карточка скопирована', (draft) => {
      copy = duplicateCard(draft, id);
      return queueOrder(draft);
    });
    if (copy) setSelected({ type: 'executor', id: copy });
  };
  const deleteExecutor = (id) => {
    mutateScheme('Карточка удалена', (draft) => deleteCard(draft, id));
    setSelected(null);
  };
  const deleteSource = (id) => {
    mutateScheme('Аккаунт удалён', (draft) => {
      draft.sources = draft.sources.filter((source) => source.id !== id);
    });
    setSettings(null);
  };

  useEffect(() => {
    if (dialog) return undefined;
    const keyDown = (event) => {
      if (!(event.ctrlKey || event.metaKey) || event.target.closest('input,textarea,select,[contenteditable=true]')) return;
      if (event.code !== 'KeyZ' && event.code !== 'KeyY') return;
      event.preventDefault();
      if (event.code === 'KeyY' || event.shiftKey) handleRedo();
      else handleUndo();
    };
    window.addEventListener('keydown', keyDown);
    return () => window.removeEventListener('keydown', keyDown);
  }, [dialog, handleUndo, handleRedo]);

  const platform = api?.platform || 'win32';
  const shownNow = Math.max(nowMs, statusUpdatedAt || 0);

  return (
    <div className="app-shell" data-platform={platform}>
      <TopBar
        view={view}
        onChangeView={(next) => navigate(next)}
        runningCount={status.running.length}
        onOpenSettings={() => setSettings((open) => (open ? null : {}))}
        settingsOpen={Boolean(settings)}
        saveState={saveState}
        saveError={saveError}
        canUndo={undoRef.current.length > 0}
        canRedo={redoRef.current.length > 0}
        onUndo={handleUndo}
        onRedo={handleRedo}
      />

      <main className="app-main">
        {loading ? (
          <div className="state-center">
            <div className="skeleton-board" aria-label="Загрузка настроек">
              <div className="skel skel-top" />
              <div className="skel skel-lane" />
              <div className="skel skel-lane" />
            </div>
          </div>
        ) : bootError ? (
          <div className="state-center">
            <div className="error-box">
              <AlertCircle size={22} />
              <h1>Не удалось открыть настройки</h1>
              <p>{bootError}</p>
              <button type="button" className="btn btn-primary" onClick={bootstrap}>
                <RefreshCw size={14} />
                Повторить
              </button>
            </div>
          </div>
        ) : (
          <div className="app-page">
            {readOnly && (
              <div className="app-banner" role="alert" data-testid="read-only-banner">
                <TriangleAlert size={17} aria-hidden="true" />
                <span>{READ_ONLY_TEXT[readOnly] || 'Файл настроек нельзя перезаписать.'}</span>
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={() => {
                    if (window.confirm('Заменить файл настроек тем, что показано в окне? Старый файл будет перезаписан.')) {
                      dirtyRef.current = true;
                      flushSave({ force: true });
                    }
                  }}
                >
                  Заменить файл
                </button>
              </div>
            )}
            {view === 'subagents' ? (
              <SubagentsView
                scheme={scheme}
                catalog={catalog}
                status={status}
                statusPending={statusUpdatedAt === null && !statusError}
                statusError={statusUpdatedAt === null ? statusError || '' : ''}
                routePreview={api?.routePreview ? routePreview : undefined}
                nowMs={shownNow}
                runs={runs}
                events={recentEvents}
                problems={problems}
                selected={panel}
                onSelect={setSelected}
                onMutate={mutateScheme}
                onAddCard={() => setDialog({ kind: 'model', model: '' })}
                onOpenRun={(id) => navigate('history', id)}
                onOpenAccount={(id) => navigate('accounts', id)}
                onDuplicateExecutor={duplicateExecutor}
                onDeleteExecutor={deleteExecutor}
                onDeleteSource={deleteSource}
              />
            ) : view === 'accounts' ? (
              <AccountsView
                scheme={scheme}
                catalog={catalog}
                status={status}
                nowMs={shownNow}
                statusUpdatedAt={statusUpdatedAt}
                statusLoading={statusLoading}
                statusError={statusError}
                onRefreshStatus={() => refreshStatus(true)}
                sourceId={sourceId}
                onNavigate={navigate}
                onEdit={edit}
                onMutate={mutateScheme}
                onAddSource={() => setDialog({ kind: 'source' })}
                agentUpdates={agentUpdates}
                updatingAgents={updatingAgents}
                onUpdateAgent={updateAgent}
              />
            ) : (
              <HistoryView
                scheme={scheme}
                catalog={catalog}
                status={status}
                nowMs={shownNow}
                runs={runs}
                runId={runId}
                onPick={setRunId}
                onNavigate={navigate}
                days={statsDays}
                onChangeDays={setStatsDays}
                history={statsHistory}
                loading={statsLoading}
                error={statsError}
                onRefresh={() => loadHistory(statsDays)}
              />
            )}
          </div>
        )}
      </main>

      {settings && scheme && (
        <SettingsDrawer
          scheme={scheme}
          catalog={catalog}
          status={status}
          problems={problems}
          selected={settings.type ? settings : null}
          nowMs={shownNow}
          onSelect={(entity) => setSettings(entity || {})}
          onMutate={mutateScheme}
          onDeleteSource={deleteSource}
          onClose={() => setSettings(null)}
        />
      )}

      {dialog?.kind === 'source' ? (
        <SourceDialog onCancel={() => setDialog(null)} onAdd={addSource} />
      ) : dialog && (
        <ModelDialog dialog={dialog} scheme={scheme} catalog={catalog} onCancel={() => setDialog(null)}
          onTag={updateProfile}
          onAdd={(model, agent, source, tasks) => {
            let id;
            mutateScheme('Карточка добавлена', (draft) => {
              id = addBinding(draft, model, agent, source, tasks);
            });
            setDialog(null);
            setView('subagents');
            if (id) setSelected({ type: 'executor', id });
          }} />
      )}
      <Toast
        toast={toast}
        onUndo={() => {
          setToast(null);
          handleUndo();
        }}
        onDismiss={() => setToast(null)}
      />
    </div>
  );
}
