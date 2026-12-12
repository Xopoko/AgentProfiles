import React, { useCallback, useEffect, useRef, useState } from 'react';
import { AlertCircle, RefreshCw } from 'lucide-react';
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

  const [view, setView] = useState('scheme');
  const [loading, setLoading] = useState(true);
  const [bootError, setBootError] = useState(null);

  const [scheme, setScheme] = useState(null);
  const [schemeSource, setSchemeSource] = useState('file');
  const [etag, setEtag] = useState('none');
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
  const savingRef = useRef(false);
  const saveAgainRef = useRef(false);
  const toastTimerRef = useRef(null);
  const lastStatusPushRef = useRef(0);

  schemeRef.current = scheme;
  etagRef.current = etag;

  const showToast = useCallback((message, { tone = 'default', canUndo = false } = {}) => {
    clearTimeout(toastTimerRef.current);
    setToast({ message, tone, canUndo });
    toastTimerRef.current = setTimeout(() => setToast(null), 4200);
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
      if (!updateEvents) setStatsLoading(true);
      try {
        const raw = await api.history(daysToLoad);
        const norm = normalizeHistory(raw, daysToLoad);
        if (updateEvents) {
          setRecentEvents(norm.events || []);
        } else {
          setStatsHistory(norm);
          setStatsError(null);
          if (norm.events?.length) setRecentEvents(norm.events);
        }
      } catch (err) {
        if (!updateEvents) setStatsError(err?.message || 'Ошибка чтения истории');
      } finally {
        if (!updateEvents) setStatsLoading(false);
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
      setScheme(loaded.scheme);
      setSchemeSource(loaded.source || 'file');
      setEtag(loaded.etag || 'none');
      setProblems(loaded.problems || []);
      setSaveState(loaded.problems?.length ? 'error' : 'saved');
      setLoading(false);

      refreshCatalog(false);
      refreshStatus(false);
      loadHistory(7);
    } catch (err) {
      setBootError(err?.message || 'Не удалось загрузить схему оркестрации.');
      setLoading(false);
    }
  }, [api, refreshCatalog, refreshStatus, loadHistory]);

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
    if (view === 'stats') {
      loadHistory(statsDays);
    } else if (view === 'monitoring') {
      loadHistory(1, { updateEvents: true });
    }
  }, [view, statsDays, loading, bootError, loadHistory]);

  // Subscribe to external scheme changes & main-process status updates
  useEffect(() => {
    if (!api) return undefined;
    const unsubScheme = api.onSchemeChanged?.(async () => {
      try {
        const loaded = await api.scheme.load();
        if (loaded.etag && loaded.etag === etagRef.current) return;
        clearTimeout(saveTimerRef.current);
        setScheme(loaded.scheme);
        setSchemeSource(loaded.source || 'file');
        setEtag(loaded.etag || 'none');
        setProblems(loaded.problems || []);
        setUndoStack([]);
        setRedoStack([]);
        setSaveState('saved');
        setSaveError(null);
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
  }, [api, showToast]);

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
    const t = setInterval(() => setNowMs(Date.now()), view === 'monitoring' ? 1000 : STATUS_POLL_MS);
    return () => clearInterval(t);
  }, [view]);

  // Autosave flush
  const flushSave = useCallback(async () => {
    if (!api?.scheme?.save || !schemeRef.current) return;
    if (savingRef.current) {
      saveAgainRef.current = true;
      return;
    }
    savingRef.current = true;
    setSaveState('saving');
    try {
      const res = await api.scheme.save(schemeRef.current, etagRef.current);
      if (res?.status === 200) {
        setEtag(res.etag || etagRef.current);
        setSchemeSource(res.source || 'file');
        setProblems([]);
        setSaveError(null);
        setSaveState('saved');
      } else if (res?.status === 409) {
        clearTimeout(saveTimerRef.current);
        if (res.scheme) setScheme(res.scheme);
        setEtag(res.etag || 'none');
        setSchemeSource(res.source || 'file');
        setProblems(res.problems || []);
        setUndoStack([]);
        setRedoStack([]);
        setSaveState('saved');
        setSaveError(null);
        showToast('Схему поменяли снаружи — показал новую', { tone: 'default', canUndo: false });
      } else if (res?.status === 400) {
        const list = Array.isArray(res.problems)
          ? res.problems
          : [res.error || 'Схема содержит ошибки'];
        setProblems(list);
        const firstMsg = typeof list[0] === 'string' ? list[0] : list[0]?.message || 'Ошибка проверки схемы';
        setSaveError(firstMsg);
        setSaveState('error');
        showToast(firstMsg, { tone: 'error', canUndo: false });
      } else {
        const msg = res?.error || 'Не удалось сохранить схему';
        setSaveError(msg);
        setSaveState('error');
        showToast(msg, { tone: 'error', canUndo: false });
      }
    } catch (err) {
      const msg = err?.message || 'Ошибка сохранения схемы';
      setSaveError(msg);
      setSaveState('error');
      showToast(msg, { tone: 'error', canUndo: false });
    } finally {
      savingRef.current = false;
      if (saveAgainRef.current) {
        saveAgainRef.current = false;
        flushSave();
      }
    }
  }, [api, showToast]);

  const scheduleSave = useCallback(() => {
    clearTimeout(saveTimerRef.current);
    setSaveState('saving');
    saveTimerRef.current = setTimeout(() => {
      flushSave();
    }, SAVE_DEBOUNCE_MS);
  }, [flushSave]);

  const mutateScheme = useCallback(
    (messageOrFn, mutator) => {
      const prev = schemeRef.current;
      if (!prev) return;
      const next = clone(prev);
      mutator(next);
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

  const handleSelectSourceFromAnywhere = useCallback((sourceId) => {
    setView('scheme');
    selectEntity({ type: 'source', id: sourceId });
  }, [selectEntity]);

  const platform = api?.platform || 'win32';

  return (
    <div className="app-shell" data-platform={platform}>
      <TopBar
        view={view}
        onChangeView={setView}
        onOpenSettings={() => {
          setView('scheme');
          selectEntity(null);
        }}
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
        ) : view === 'scheme' ? (
          <SchemeView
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
            onSelectSourceOnScheme={handleSelectSourceFromAnywhere}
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
