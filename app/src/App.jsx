import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AlertCircle, RefreshCw } from 'lucide-react';
import './components/Profiles.css';
import { ProfileGraph } from './components/ProfileGraph.jsx';
import { ModelsView } from './components/ModelsView.jsx';
import { SourcesView } from './components/SourcesView.jsx';
import { AgentsView } from './components/AgentsView.jsx';
import { RunsView } from './components/RunsView.jsx';
import { ModelDialog } from './components/ModelDialog.jsx';
import { addBinding, buildProfiles, mergeRuns, moveAccount, updateModelProfile, updateSelection } from './domain/selection.js';
import { makeUniqueId } from './domain/catalog.js';
import { TopBar } from './components/TopBar.jsx';
import { SchemeView } from './components/SchemeView.jsx';
import { MonitoringView } from './components/MonitoringView.jsx';
import { StatsView } from './components/StatsView.jsx';
import { Toast } from './components/Toast.jsx';
import { normalizeCatalog, normalizeHistory, normalizeStatus } from './domain/normalize.js';

const SAVE_DEBOUNCE_MS = 400;
const STATUS_POLL_MS = 15000;
const CATALOG_POLL_MS = 5 * 60_000;

// The last line of a CLI's output says why an update failed.
const lastLine = (text) => String(text || '').trim().split(/\r?\n/).filter(Boolean).pop()?.slice(0, 160) || 'неизвестная ошибка';
const UNDO_LIMIT = 50;
const narrowEditor = window.matchMedia('(max-width: 1299px)');

const clone = (obj) => structuredClone(obj);

export default function App() {
  const api = window.api;

  const [view, setView] = useState('graph');
  const [panel, setPanel] = useState('default');
  const [modelId, setModelId] = useState(null);
  const [sourceId, setSourceId] = useState(null);
  const [runId, setRunId] = useState(null);
  const [dialog, setDialog] = useState(null);
  const [loading, setLoading] = useState(true);
  const [bootError, setBootError] = useState(null);

  const [scheme, setScheme] = useState(null);
  const [schemeSource, setSchemeSource] = useState('file');
  const [problems, setProblems] = useState([]);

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

  const [selected, setSelected] = useState(null);
  const [libraryCollapsed, setLibraryCollapsed] = useState(narrowEditor.matches);
  const [inspectorCollapsed, setInspectorCollapsed] = useState(false);
  useEffect(() => {
    const resize = () => setLibraryCollapsed(narrowEditor.matches);
    narrowEditor.addEventListener('change', resize);
    return () => narrowEditor.removeEventListener('change', resize);
  }, []);
  const selectEntity = useCallback((entity) => {
    if (narrowEditor.matches) setLibraryCollapsed(true);
    setInspectorCollapsed(false);
    setSelected(entity);
  }, []);

  const [undoStack, setUndoStack] = useState([]);
  const [redoStack, setRedoStack] = useState([]);
  const [saveState, setSaveState] = useState('idle');
  const [saveError, setSaveError] = useState(null);
  const [toast, setToast] = useState(null);
  const [nowMs, setNowMs] = useState(() => Date.now());

  const schemeRef = useRef(null);
  const etagRef = useRef('none');
  const saveTimerRef = useRef(null);
  const savingRef = useRef(null);
  const dirtyRef = useRef(false);
  const historyRequest = useRef(0);
  const toastTimerRef = useRef(null);
  const lastStatusPushRef = useRef(0);


  const showToast = useCallback((message, { tone = 'default', canUndo = false } = {}) => {
    clearTimeout(toastTimerRef.current);
    setToast({ message, tone, canUndo });
    toastTimerRef.current = setTimeout(() => setToast(null), 4200);
  }, []);

  const acceptScheme = useCallback((loaded) => {
    const { scheme: data } = loaded;
    // v2 allows absent collections, including an empty scheme on first launch.
    const next = {
      ...data,
      sources: data.sources ?? [],
      orchestrators: data.orchestrators ?? [],
      subagents: { levels: [], ...data.subagents },
    };
    if (![next.sources, next.orchestrators, next.subagents.levels].every(Array.isArray) ||
        next.subagents.levels.some((level) => !Array.isArray(level?.executors))) {
      throw new Error(loaded.problems?.[0] || 'Некорректный формат схемы.');
    }
    clearTimeout(saveTimerRef.current);
    dirtyRef.current = false;
    etagRef.current = loaded.etag || 'none';
    schemeRef.current = next;
    setScheme(next);
    setSchemeSource(loaded.source || 'file');
    setProblems(loaded.problems || []);
    setSaveState(loaded.problems?.length ? 'error' : 'saved');
    setSaveError(loaded.problems?.[0] || null);
    setUndoStack([]);
    setRedoStack([]);
  }, []);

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
    } catch (err) {
      setBootError(err?.message || 'Не удалось загрузить схему оркестрации.');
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

  // Reload history when period changes or Stats/Monitoring view opens
  useEffect(() => {
    if (loading || bootError) return;
    if (view === 'runs' || (view === 'graph' && panel === 'run')) {
      loadHistory(7);
    } else if (view === 'stats') {
      loadHistory(statsDays);
    } else if (view === 'monitoring') {
      loadHistory(1, { updateEvents: true });
    }
  }, [view, panel, statsDays, loading, bootError, loadHistory]);

  const liveIds = status.running.map((run) => run.id).join(',');
  const previousLive = useRef('');
  useEffect(() => {
    if (previousLive.current && liveIds !== previousLive.current) {
      if (view === 'monitoring') loadHistory(1, { updateEvents: true });
      else loadHistory(view === 'stats' ? statsDays : 7);
    }
    previousLive.current = liveIds;
  }, [liveIds, loadHistory, view, statsDays]);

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
        showToast('Схему поменяли снаружи — показал новую', { tone: 'default', canUndo: false });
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

  // Re-evaluate expired limits even if a status update is delayed.
  useEffect(() => {
    if (view === 'stats') return undefined;
    setNowMs(Date.now());
    const t = setInterval(() => setNowMs(Date.now()), ['monitoring', 'graph', 'runs'].includes(view) ? 1000 : STATUS_POLL_MS);
    return () => clearInterval(t);
  }, [view]);

  // Keep the entire sequence in one promise, including edits made while IPC
  // is writing. React may not render the first response before the next write.
  const flushSave = useCallback(() => {
    clearTimeout(saveTimerRef.current);
    if (savingRef.current) return savingRef.current;
    const write = async () => {
      while (dirtyRef.current) {
        const sent = schemeRef.current;
        const res = await api.scheme.save(sent, etagRef.current);
        if (res?.status === 409) {
          acceptScheme(res);
          showToast('Схема изменилась в другом окне. Загружена актуальная версия.', { tone: 'error' });
          return false;
        }
        if (res?.status === 200) {
          etagRef.current = res.etag || etagRef.current;
          setSchemeSource(res.source || 'file');
        }
        if (sent !== schemeRef.current) continue;
        if (res?.status !== 200) {
          const problems = res?.problems || [];
          setProblems(problems);
          const first = problems[0];
          throw new Error((typeof first === 'string' ? first : first?.message) || res?.error || 'Не удалось сохранить схему');
        }
        dirtyRef.current = false;
        setProblems([]);
        setSaveError(null);
        setSaveState('saved');
      }
      return true;
    };
    savingRef.current = write().catch((err) => {
      const msg = err?.message || 'Ошибка сохранения схемы';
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
        else if (!saved && dirtyRef.current && window.confirm('Не удалось сохранить схему. Закрыть окно без сохранения?')) {
          dirtyRef.current = false;
          window.close();
        }
      });
    };
    window.addEventListener('beforeunload', beforeUnload);
    return () => window.removeEventListener('beforeunload', beforeUnload);
  }, [flushSave]);

  const mutateScheme = useCallback(
    (messageOrFn, mutator) => {
      const prev = schemeRef.current;
      if (!prev) return;
      const next = clone(prev);
      mutator(next);
      for (const level of next.subagents.levels) {
        for (const ex of level.executors) {
          if (ex.pausedByModel && (!ex.off || ex.model !== ex.pausedByModel)) delete ex.pausedByModel;
        }
      }
      if (next.rules?.selection) updateSelection(next);
      setUndoStack((stack) => [...stack.slice(-(UNDO_LIMIT - 1)), prev]);
      setRedoStack([]);
      schemeRef.current = next;
      setScheme(next);
      const msg = typeof messageOrFn === 'function' ? messageOrFn() : messageOrFn;
      if (msg) showToast(msg, { tone: 'default', canUndo: true });
      scheduleSave();
    },
    [scheduleSave, showToast]
  );

  const handleUndo = useCallback(() => {
    setUndoStack((stack) => {
      if (!stack.length) return stack;
      const previous = stack[stack.length - 1];
      const current = schemeRef.current;
      if (current) setRedoStack((r) => [...r, current]);
      schemeRef.current = previous;
      setScheme(previous);
      showToast('Отменено', { tone: 'default', canUndo: false });
      scheduleSave();
      return stack.slice(0, -1);
    });
  }, [scheduleSave, showToast]);

  const handleRedo = useCallback(() => {
    setRedoStack((stack) => {
      if (!stack.length) return stack;
      const restored = stack[stack.length - 1];
      const current = schemeRef.current;
      if (current) setUndoStack((u) => [...u, current]);
      schemeRef.current = restored;
      setScheme(restored);
      showToast('Повторено', { tone: 'default', canUndo: false });
      scheduleSave();
      return stack.slice(0, -1);
    });
  }, [scheduleSave, showToast]);

  const profiles = useMemo(() => buildProfiles(scheme), [scheme]);
  const runs = useMemo(() => mergeRuns(status, statsHistory.recentRuns, scheme), [status, statsHistory.recentRuns, scheme]);

  const navigate = (next, id) => {
    setView(next);
    if (next === 'graph') {
      setRunId(id ?? null);
      setPanel(id ? 'run' : 'default');
    }
    if (next === 'models' && id) setModelId(id);
    if (next === 'sources' && id) setSourceId(id);
    if (next === 'runs') setRunId(id ?? null);
    if (next === 'scheme') selectEntity(null);
  };
  const openSelection = () => {
    setView('graph');
    setPanel('auto');
  };
  const edit = (type, id) => {
    setView('scheme');
    selectEntity(type ? { type, id } : null);
  };
  const addSource = () => {
    let id;
    mutateScheme('Добавлен новый источник', (draft) => {
      id = makeUniqueId('source', draft.sources.map((s) => s.id));
      draft.sources.push({ id, kind: 'api', vendor: 'openrouter', name: 'Новый API', keyEnv: 'API_KEY' });
    });
    edit('source', id);
  };
  const updateProfile = (id, patch) => {
    let enabled;
    mutateScheme(() => enabled ? 'Включён выбор по тегам' : 'Профиль модели обновлён', (draft) => {
      enabled = updateModelProfile(draft, id, patch);
    });
    setDialog(null);
  };
  const common = {
    scheme, catalog, status, nowMs: Math.max(nowMs, statusUpdatedAt || 0),
    runs, runId, onPick: setRunId, onNavigate: navigate, onEdit: edit,
    onMutate: mutateScheme, profiles,
    onAddModel: (id) => setDialog({ kind: 'model', model: id }),
  };

  useEffect(() => {
    if (view === 'scheme' || dialog) return undefined;
    const keyDown = (event) => {
      if (!(event.ctrlKey || event.metaKey) || event.target.closest('input,textarea,select,[contenteditable=true]')) return;
      if (event.code !== 'KeyZ' && event.code !== 'KeyY') return;
      event.preventDefault();
      if (event.code === 'KeyY' || event.shiftKey) handleRedo();
      else handleUndo();
    };
    window.addEventListener('keydown', keyDown);
    return () => window.removeEventListener('keydown', keyDown);
  }, [view, dialog, handleUndo, handleRedo]);

  const platform = api?.platform || 'win32';

  return (
    <div className="app-shell" data-platform={platform}>
      <TopBar
        view={view}
        onChangeView={navigate}
        runningCount={status.running.length}
        onOpenSettings={view === 'scheme' ? () => selectEntity(null) : openSelection}
        saveState={saveState}
        saveError={saveError}
        canUndo={undoStack.length > 0}
        canRedo={redoStack.length > 0}
        onUndo={handleUndo}
        onRedo={handleRedo}
      />

      <main className="app-main">
        {loading ? (
          <div className="state-center">
            <div className="skeleton-board" aria-label="Загрузка схемы">
              <div className="skel skel-top" />
              <div className="skel skel-lane" />
              <div className="skel skel-lane" />
            </div>
          </div>
        ) : bootError ? (
          <div className="state-center">
            <div className="error-box">
              <AlertCircle size={22} />
              <h1>Не удалось открыть схему</h1>
              <p>{bootError}</p>
              <button type="button" className="btn btn-primary" onClick={bootstrap}>
                <RefreshCw size={14} />
                Повторить
              </button>
            </div>
          </div>
        ) : view === 'graph' ? (
          <ProfileGraph {...common} problems={problems} onPanel={setPanel}
            panel={panel === 'default' ? (status.running.length ? 'run' : 'auto') : panel}
            onTag={(model) => setDialog({ kind: 'tag', model })} />
        ) : view === 'models' ? (
          <ModelsView {...common} modelId={modelId} onUpdateProfile={updateProfile} onAuto={openSelection}
            onMoveAccount={(id, from, to) => mutateScheme('Порядок аккаунтов изменён', (draft) => moveAccount(draft, id, from, to))} />
        ) : view === 'sources' ? (
          <SourcesView {...common} sourceId={sourceId} onAddSource={addSource} />
        ) : view === 'agents' ? (
          <AgentsView {...common} agentUpdates={agentUpdates} updatingAgents={updatingAgents} onUpdateAgent={updateAgent} />
        ) : view === 'runs' ? (
          <RunsView {...common} />
        ) : view === 'scheme' ? (
          <SchemeView
            onBack={() => navigate('graph')}
            onAddSource={addSource}
            scheme={scheme}
            schemeSource={schemeSource}
            catalog={catalog}
            status={status}
            problems={problems}
            selected={selected}
            inspectorCollapsed={inspectorCollapsed}
            libCollapsed={libraryCollapsed}
            onToggleLibrary={() => {
              if (narrowEditor.matches && libraryCollapsed) setInspectorCollapsed(true);
              setLibraryCollapsed(!libraryCollapsed);
            }}
            onToggleInspector={() => {
              if (narrowEditor.matches && inspectorCollapsed) setLibraryCollapsed(true);
              setInspectorCollapsed(!inspectorCollapsed);
            }}
            onSelect={selectEntity}
            onClearSelection={() => setSelected(null)}
            onMutate={mutateScheme}
            onNotify={showToast}
            onUndo={handleUndo}
            onRedo={handleRedo}
            nowMs={Math.max(nowMs, statusUpdatedAt || 0)}
            agentUpdates={agentUpdates}
            updatingAgents={updatingAgents}
            onUpdateAgent={updateAgent}
          />
        ) : view === 'monitoring' ? (
          <MonitoringView
            scheme={scheme}
            status={status}
            statusUpdatedAt={statusUpdatedAt}
            statusLoading={statusLoading}
            statusError={statusError}
            recentEvents={recentEvents}
            catalog={catalog}
            onRefreshStatus={() => {
              refreshStatus(true);
              loadHistory(1, { updateEvents: true });
            }}
            onSelectSourceOnScheme={(id) => edit('source', id)}
            nowMs={nowMs}
          />
        ) : (
          <StatsView
            scheme={scheme}
            catalog={catalog}
            days={statsDays}
            onChangeDays={setStatsDays}
            history={statsHistory}
            loading={statsLoading}
            error={statsError}
            onRefresh={() => loadHistory(statsDays)}
          />
        )}
      </main>

      {dialog && (
        <ModelDialog dialog={dialog} scheme={scheme} catalog={catalog} onCancel={() => setDialog(null)}
          onTag={updateProfile}
          onAdd={(model, agent, source, tasks) => {
            mutateScheme('Исполнитель добавлен', (draft) => addBinding(draft, model, agent, source, tasks));
            setDialog(null);
            navigate('models', model);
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
