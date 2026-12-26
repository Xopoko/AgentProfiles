import { t, locale, subscribeLanguage } from './i18n/index.js';
import React, { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { AlertCircle, FolderOpen, Info, PowerOff, RefreshCw, TriangleAlert } from 'lucide-react';
import './components/Profiles.css';
import './components/Dialog.css';
import { SubagentsView } from './components/SubagentsView.jsx';
import { SettingsDrawer } from './components/SettingsDrawer.jsx';
import { ErrorBoundary } from './components/ErrorBoundary.jsx';
import { Announcer } from './components/Announcer.jsx';
import { addBinding, mergeRuns, updateModelProfile, updateSelection } from './domain/selection.js';
import { makeUniqueId, sameModel } from './domain/catalog.js';
import { nextLimitChange } from './domain/limits.js';
import { formatTimeHM } from './domain/format.js';
import { applyQueueOrder, deleteCard, duplicateCard, queueExecutors, queueOrder } from './domain/queue.js';
import { useFindShortcut } from './components/SearchField.jsx';
import { TopBar } from './components/TopBar.jsx';
import { Toast } from './components/Toast.jsx';
import { normalizeCatalog, normalizeHistory, normalizeStatus, withAccountModels } from './domain/normalize.js';
import { usePageVisible } from './hooks/usePageVisible.js';
import { appOffToast, appOnToast, appEnabled, setAppEnabled } from './domain/appSwitch.js';
import { useHistoryPages } from './hooks/useHistoryPages.js';

const AccountsView = lazy(() => import('./components/AccountsView.jsx'));
const HistoryView = lazy(() => import('./components/HistoryView.jsx'));
const SessionsView = lazy(() => import('./components/sessions/SessionsView.jsx'));
const ModelDialog = lazy(() => import('./components/ModelDialog.jsx'));
const SourceDialog = lazy(() => import('./components/SourceDialog.jsx'));

const SAVE_DEBOUNCE_MS = 400;
const STATUS_POLL_MS = 15000;
const HISTORY_POLL_MS = 30000;
const CATALOG_POLL_MS = 5 * 60_000;
const UNDO_LIMIT = 50;
// Limits on screen count as old once the last good status is this old and the latest poll failed.
const STATUS_STALE_MS = 2 * 60_000;

// The last line of a CLI's output says why an update failed.
const lastLine = (text) => String(text || '').trim().split(/\r?\n/).filter(Boolean).pop()?.slice(0, 160) || t('app.unknownError');
const clone = (obj) => structuredClone(obj);
const isObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const baseName = (file) => String(file || '').split(/[\\/]/).pop();
// The core starts its message with the same words the toast already says.
const applyReason = (text) => String(text || '').replace(/^Схема сохранена, но настройки агентов не применены:\s*/, '');

// Older views still ask for their own sections.
const VIEW_OF = {
  sessions: 'sessions',
  graph: 'subagents', models: 'subagents', scheme: 'subagents', subagents: 'subagents', executor: 'subagents',
  sources: 'accounts', agents: 'accounts', accounts: 'accounts',
  runs: 'history', stats: 'history', monitoring: 'history', history: 'history',
};

// A file the window must not overwrite. A newer version's file is never replaced from here.
const READ_ONLY = {
  unreadable: { get text() { return t('app.unreadable'); }, showProblem: true },
  'unknown-version': { get text() { return t('app.unknownVersion'); }, showProblem: true },
  'newer-version': { get text() { return t('app.newVersion'); }, keep: true },
};

function problemText(problem) {
  if (typeof problem === 'string') return problem;
  if (!isObject(problem) || !problem.message) return '';
  return problem.line ? t('app.line', { message: problem.message, line: problem.line }) : String(problem.message);
}

function readOnlyText({ reason, kept }) {
  const known = READ_ONLY[reason];
  if (!known) return t('app.cantWrite');
  const shown = kept ? t('app.lastGood') : t('app.initial');
  return known.keep
    ? t('app.needUpdate', { reason: known.text, shown })
    : t('app.needReplace', { reason: known.text, shown });
}

function blockedText(reason) {
  return READ_ONLY[reason]?.keep ? t('app.blockedNew') : t('app.blocked');
}

function loadedState(loaded) {
  if (loaded.readOnlyReason) return 'readonly';
  if (loaded.source === 'seed') return 'unwritten';
  return loaded.problems?.length ? 'fixed' : 'saved';
}

// Text fields undo their own typing; switches, sliders, radios and lists have no undo of their own.
const TEXT_INPUTS = new Set(['text', 'search', 'url', 'email', 'number', 'password', 'tel']);
function editsText(target) {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable || target.tagName === 'TEXTAREA') return true;
  return target.tagName === 'INPUT' && TEXT_INPUTS.has(target.type);
}

// A hand-edited file may hold one object, or something else, where a list belongs.
const objectList = (value) => (isObject(value) && typeof value.model === 'string' ? [value] : []);
const stringList = (value) => (typeof value === 'string' ? [value] : []);
const fixList = (owner, key, fix) => (owner[key] === undefined || Array.isArray(owner[key]) ? owner : { ...owner, [key]: fix(owner[key]) });

function sanitizeSelection(selection) {
  if (!isObject(selection)) return selection;
  const fixed = fixList(selection, 'models', objectList);
  if (!Array.isArray(fixed.models)) return fixed;
  return { ...fixed, models: fixed.models.map((profile) => (isObject(profile) ? fixList(profile, 'tags', stringList) : profile)) };
}

function sanitizeRules(rules) {
  if (!isObject(rules)) return rules;
  const next = fixList(rules, 'models', objectList);
  return {
    ...next,
    ...(next.selection !== undefined && { selection: sanitizeSelection(next.selection) }),
    ...(next.savedSelection !== undefined && { savedSelection: sanitizeSelection(next.savedSelection) }),
  };
}

function sanitize(data) {
  const levels = (Array.isArray(data.subagents?.levels) ? data.subagents.levels : [])
    .filter(isObject)
    .map((level) => ({ ...level, executors: (Array.isArray(level.executors) ? level.executors : []).filter(isObject) }));
  return {
    ...data,
    sources: (Array.isArray(data.sources) ? data.sources : []).filter(isObject),
    orchestrators: (Array.isArray(data.orchestrators) ? data.orchestrators : []).filter(isObject).map((lead) => fixList(lead, 'models', objectList)),
    subagents: { ...(isObject(data.subagents) ? data.subagents : {}), levels },
    ...(data.rules !== undefined && { rules: sanitizeRules(data.rules) }),
  };
}

export default function App() {
  const language = useSyncExternalStore(subscribeLanguage, locale);
  const api = window.api;
  const visible = usePageVisible();

  const [view, setView] = useState('subagents');
  // Keep the shortcut pressed immediately after a tab switch, while History is still loading.
  const [findRuns, setFindRuns] = useState(0);
  const findInHistory = useCallback(() => setFindRuns(n => n + 1), []);
  useFindShortcut(view === 'history' ? findInHistory : null);
  const [selected, setSelected] = useState(null);
  const [settings, setSettings] = useState(null);
  const [runId, setRunId] = useState(null);
  const [sessionTarget, setSessionTarget] = useState(null);
  const sessionsRef = useRef(null);
  const [dialog, setDialog] = useState(null);
  const [loading, setLoading] = useState(true);
  const [bootError, setBootError] = useState(null);

  const [scheme, setScheme] = useState(null);
  const [problems, setProblems] = useState([]);
  const [readOnly, setReadOnly] = useState(null);
  const [schemePath, setSchemePath] = useState(null);
  const [unwritten, setUnwritten] = useState(false);
  const [conflictAt, setConflictAt] = useState(null);

  const [catalog, setCatalog] = useState(() => normalizeCatalog(null));
  const [agentUpdates, setAgentUpdates] = useState({});
  const [updatingAgents, setUpdatingAgents] = useState(() => new Set());
  const [status, setStatus] = useState(() => normalizeStatus(null));
  const [statusUpdatedAt, setStatusUpdatedAt] = useState(null);
  const [refreshing, setRefreshing] = useState(false);
  const [refreshHint, setRefreshHint] = useState('');
  useEffect(() => setRefreshHint(''), [language]);
  const [statusLoading, setStatusLoading] = useState(false);
  const [statusError, setStatusError] = useState(null);

  const [statsDays, setStatsDays] = useState(7);
  const historyPages = useHistoryPages(api, statsDays);
  const { read: readHistory } = historyPages;
  const [statsLoading, setStatsLoading] = useState(false);
  const [statsError, setStatsError] = useState(null);
  const [activity, setActivity] = useState({ events: [], recentRuns: [] });

  const undoRef = useRef([]);
  const redoRef = useRef([]);
  const [, setHistoryTick] = useState(0);
  const [saveState, setSaveState] = useState('idle');
  const [saveError, setSaveError] = useState(null);
  // A failed edit while already off is different from a failed attempt to turn off.
  const [appliedOff, setAppliedOff] = useState(false);
  const [toast, setToast] = useState(null);
  const [announcement, setAnnouncement] = useState(null);
  const [nowMs, setNowMs] = useState(() => Date.now());

  const schemeRef = useRef(null);
  const etagRef = useRef('none');
  const saveTimerRef = useRef(null);
  const savingRef = useRef(null);
  const dirtyRef = useRef(false);
  const readOnlyRef = useRef(null);
  const savedSourcesRef = useRef('');
  const refreshingRef = useRef(false);
  const statusRequest = useRef(0);
  const catalogRequest = useRef(0);
  const eventsRequest = useRef(0);
  const historyRequest = useRef(0);
  const foregroundHistory = useRef(false);
  const toastIdRef = useRef(0);
  const conflictRef = useRef(false);
  const lastStatusPushRef = useRef(0);

  const announce = useCallback((text, tone = 'polite') => setAnnouncement({ text, tone }), []);

  const showToast = useCallback((message, { tone = 'default', canUndo = false, spoken } = {}) => {
    toastIdRef.current += 1;
    setToast({ id: toastIdRef.current, message, tone, canUndo });
    announce(spoken || message, tone === 'error' ? 'alert' : 'polite');
  }, [announce]);
  const dismissToast = useCallback(() => setToast(null), []);

  // Edits a conflict pushed aside are lost when the window closes: closing asks first.
  const setConflict = useCallback((at) => {
    conflictRef.current = at !== null;
    setConflictAt(at);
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
    savedSourcesRef.current = JSON.stringify(next.sources);
    readOnlyRef.current = loaded.readOnlyReason ? { reason: loaded.readOnlyReason, kept: false } : null;
    setReadOnly(readOnlyRef.current);
    if (loaded.path) setSchemePath(loaded.path);
    setUnwritten(loaded.source === 'seed' && !loaded.readOnlyReason);
    setScheme(next);
    setProblems(loaded.problems || []);
    setAppliedOff(!appEnabled(next));
    setSaveState(loadedState(loaded));
    setSaveError(problemText(loaded.problems?.[0]) || null);
    setConflict(null);
    // Edits a newer file replaced stay one Ctrl+Z away instead of disappearing.
    setStacks(recoverable ? [recoverable] : [], []);
  }, [setConflict, setStacks]);

  // A file that stopped being readable keeps the last working scheme on screen, read-only:
  // replacing the file restores it, and undo keeps its steps.
  const keepWorkingScheme = useCallback((loaded) => {
    if (!loaded.readOnlyReason || !schemeRef.current || (readOnlyRef.current && !readOnlyRef.current.kept)) return false;
    clearTimeout(saveTimerRef.current);
    etagRef.current = loaded.etag || 'none';
    readOnlyRef.current = { reason: loaded.readOnlyReason, kept: true };
    setReadOnly(readOnlyRef.current);
    if (loaded.path) setSchemePath(loaded.path);
    setProblems(loaded.problems || []);
    setSaveState('readonly');
    setSaveError(problemText(loaded.problems?.[0]) || null);
    setConflict(null);
    return true;
  }, [setConflict]);

  // Background reads (timers, the window coming back) leave the loading flags alone:
  // a refresh button that turns disabled under the keyboard drops its focus.
  const refreshStatus = useCallback(
    async (force = false, { background = false } = {}) => {
      if (!api?.status || (background && (refreshingRef.current || !appEnabled(schemeRef.current)))) return false;
      const request = ++statusRequest.current;
      if (!background) setStatusLoading(true);
      try {
        const raw = await api.status(force ? { force: true } : undefined);
        if (request !== statusRequest.current) return false;
        setStatus(normalizeStatus(raw));
        setStatusUpdatedAt(Date.now());
        lastStatusPushRef.current = Date.now();
        setStatusError(null);
        return raw;
      } catch (err) {
        if (request !== statusRequest.current) return false;
        setStatusError(err?.message || t('app.statusError'));
        return false;
      } finally {
        if (!background) setStatusLoading(false);
      }
    },
    [api]
  );

  const loadHistory = useCallback(
    async (daysToLoad, { updateEvents = false, background = false } = {}) => {
      if (!api?.history || (background && refreshingRef.current)) return false;
      const counter = updateEvents ? eventsRequest : historyRequest;
      const request = ++counter.current;
      if (!updateEvents && !background) {
        foregroundHistory.current = true;
        setStatsLoading(true);
      }
      try {
        const norm = updateEvents
          ? normalizeHistory(await (api.activity ? api.activity() : api.history(daysToLoad)), daysToLoad)
          : await readHistory(daysToLoad, background && !foregroundHistory.current);
        if (request !== counter.current) return false;
        if (updateEvents) {
          setActivity({ events: norm.events, recentRuns: norm.recentRuns });
        } else {
          setStatsError(null);
        }
        return true;
      } catch (err) {
        if (!updateEvents && request === historyRequest.current) setStatsError(err?.message || t('app.historyError'));
        return false;
      } finally {
        if (!updateEvents && request === historyRequest.current) {
          foregroundHistory.current = false;
          setStatsLoading(false);
        }
      }
    },
    [api, readHistory]
  );

  // Agents and models change when a CLI updates or a provider ships a model: re-read them.
  const refreshCatalog = useCallback(
    async (force = false) => {
      if (!api?.catalog || (!force && (refreshingRef.current || !appEnabled(schemeRef.current)))) return false;
      const request = ++catalogRequest.current;
      // A slow update check must not delay the local model names or hide installed agents.
      // Manual refresh still waits for both tasks and reports partial failures.
      const [cat, upd] = await Promise.allSettled([
        Promise.resolve(api.catalog({ force })).then(value => {
          if (request === catalogRequest.current) setCatalog(normalizeCatalog(value));
        }),
        Promise.resolve(api.updates?.({ force })).then(value => {
          if (request === catalogRequest.current && value) setAgentUpdates(value);
          return value;
        }),
      ]);
      return request === catalogRequest.current && cat.status === 'fulfilled' && upd.status === 'fulfilled'
        && !Object.values(upd.value || {}).some((item) => item?.error && !item.via);
    },
    [api]
  );

  const updateAgent = useCallback(
    async (agentId, name) => {
      if (!api?.updateAgent) return;
      setUpdatingAgents((prev) => new Set(prev).add(agentId));
      announce(t('app.updating', { name }));
      try {
        const res = await api.updateAgent(agentId);
        if (res?.ok) showToast(t('app.updated', { name }));
        else showToast(t('app.updateError', { name, error: lastLine(res?.error) }), { tone: 'error' });
      } catch (err) {
        showToast(t('app.updateError', { name, error: lastLine(err?.message || err) }), { tone: 'error' });
      } finally {
        await refreshCatalog(true);
        setUpdatingAgents((prev) => {
          const next = new Set(prev);
          next.delete(agentId);
          return next;
        });
      }
    },
    [api, announce, refreshCatalog, showToast]
  );

  const bootstrap = useCallback(async () => {
    if (!api?.scheme?.load) {
      setBootError(t('app.bridge'));
      setLoading(false);
      return;
    }
    setLoading(true);
    setBootError(null);
    try {
      const loaded = await api.scheme.load();
      acceptScheme(loaded);
      setLoading(false);

      // History is read by the section effect below as soon as loading ends.
      refreshCatalog(false);
      refreshStatus(false, { background: true });
    } catch (err) {
      setBootError(err?.message || t('app.loadError'));
      setLoading(false);
    }
  }, [api, acceptScheme, refreshCatalog, refreshStatus]);

  // Re-read agents, models and limits every few minutes and whenever the window comes back.
  useEffect(() => {
    if (loading || bootError) return undefined;
    const timer = visible ? setInterval(() => refreshCatalog(false), CATALOG_POLL_MS) : null;
    const onFocus = () => {
      refreshCatalog(false);
      refreshStatus(false, { background: true });
    };
    window.addEventListener('focus', onFocus);
    return () => {
      clearInterval(timer);
      window.removeEventListener('focus', onFocus);
    };
  }, [loading, bootError, visible, refreshCatalog, refreshStatus]);

  useEffect(() => {
    bootstrap();
  }, [bootstrap]);

  // The open section re-reads its history on entry and periodically: a short run
  // can start and finish between two status polls without changing the live list.
  const reloadHistory = useCallback((options) => {
    if (view === 'history') loadHistory(statsDays, options);
    else loadHistory(1, { ...options, updateEvents: true });
  }, [view, statsDays, loadHistory]);

  useEffect(() => {
    if (loading || bootError) return;
    reloadHistory();
  }, [loading, bootError, reloadHistory]);

  // A minimized or hidden window waits; coming back reads what changed meanwhile.
  useEffect(() => {
    if (loading || bootError || !visible) return undefined;
    const timer = setInterval(() => reloadHistory({ background: true }), HISTORY_POLL_MS);
    return () => clearInterval(timer);
  }, [loading, bootError, visible, reloadHistory]);

  const wasVisible = useRef(visible);
  useEffect(() => {
    if (visible && !wasVisible.current && !loading && !bootError) {
      reloadHistory({ background: true });
      refreshStatus(false, { background: true });
    }
    wasVisible.current = visible;
  }, [visible, loading, bootError, reloadHistory, refreshStatus]);

  const liveIds = status.running.map((run) => run.id).join(',');
  const previousLive = useRef('');
  useEffect(() => {
    if (previousLive.current && liveIds !== previousLive.current) reloadHistory({ background: true });
    previousLive.current = liveIds;
  }, [liveIds, reloadHistory]);

  const refreshScheme = useCallback(async (notify = false) => {
    // A save checks its own etag. Never replace edits made while the read was in flight.
    const pending = () => dirtyRef.current || savingRef.current || conflictRef.current;
    if (pending()) return false;
    const previous = etagRef.current;
    const loaded = await api.scheme.load();
    if (pending() || etagRef.current !== previous) return false;
    if (loaded.etag === previous) return !loaded.readOnlyReason;
    if (keepWorkingScheme(loaded)) return false;
    acceptScheme(loaded);
    if (notify) showToast(t('app.external'));
    return !loaded.readOnlyReason;
  }, [api, acceptScheme, keepWorkingScheme, showToast]);

  async function refreshAll() {
    if (refreshingRef.current) return;
    refreshingRef.current = true;
    setRefreshing(true);
    announce(t('app.refreshingData'));
    const [settingsOk, snapshot, catalogOk, historyOk, eventsOk, sessionsOk] = await Promise.all([
      refreshScheme(), refreshStatus(true), refreshCatalog(true),
      view === 'history' ? loadHistory(statsDays) : Promise.resolve(true),
      loadHistory(1, { updateEvents: true }),
      sessionsRef.current?.refresh() ?? Promise.resolve(true),
    ].map((read) => read.catch(() => false)));
    const failed = [];
    if (!settingsOk) failed.push(t('app.settingsPart'));
    if (!catalogOk) failed.push(t('app.catalogPart'));
    if (!historyOk) failed.push(t('app.historyPart'));
    if (!eventsOk) failed.push(t('app.eventsPart'));
    if (!sessionsOk) failed.push(t('sessions.title'));
    if (!snapshot) failed.push(t('app.statusPart'));
    if (snapshot) {
      for (const source of schemeRef.current.sources) {
        if (source.off) continue;
        const reading = snapshot.sources?.[source.id];
        if (!reading?.ok || reading.problem === 'stale') failed.push(source.name || source.id);
      }
    }
    const message = failed.length
      ? t('app.refreshFailed', { parts: failed.join(', ') })
      : t('app.refreshed', { time: new Date().toLocaleTimeString(locale()) });
    refreshingRef.current = false;
    setRefreshing(false);
    setRefreshHint(message);
    showToast(message, { tone: failed.length ? 'error' : 'default' });
  }

  useEffect(() => {
    if (!api) return undefined;
    const unsubScheme = api.onSchemeChanged?.(() => refreshScheme(true).catch(() => {}));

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
  }, [api, refreshScheme]);

  // Fallback status polling (e.g. browser/Playwright where main isn't pushing)
  useEffect(() => {
    if (loading || bootError || !visible) return undefined;
    const timer = setInterval(() => {
      if (Date.now() - lastStatusPushRef.current >= STATUS_POLL_MS - 1500) {
        refreshStatus(false, { background: true });
      }
    }, STATUS_POLL_MS);
    return () => clearInterval(timer);
  }, [loading, bootError, visible, refreshStatus]);

  // A normal status update advances the clock. Only wake separately if a limit
  // is about to reset or a poll is late. Live durations have local clocks.
  const shownNow = Math.max(nowMs, statusUpdatedAt || 0);
  useEffect(() => {
    if (!visible) return;
    const next = Math.min(nextLimitChange(status.sources, shownNow), shownNow + STATUS_POLL_MS + 1000);
    const timer = setTimeout(() => setNowMs(Date.now()), Math.max(0, next - Date.now()));
    return () => clearTimeout(timer);
  }, [status.sources, shownNow, visible]);

  // Keep the entire sequence in one promise, including edits made while IPC
  // is writing. React may not render the first response before the next write.
  // Resolves true when saved, 'conflict' when the file changed outside, false on an error.
  const flushSave = useCallback((options) => {
    clearTimeout(saveTimerRef.current);
    if (savingRef.current) return savingRef.current;
    let force = options?.force === true;
    const write = async () => {
      while (dirtyRef.current) {
        if (readOnlyRef.current && !force) throw new Error(blockedText(readOnlyRef.current.reason));
        const sent = schemeRef.current;
        const res = await api.scheme.save(sent, etagRef.current, force ? { force: true } : undefined);
        if (res?.status === 409) {
          acceptScheme(res, { recoverable: schemeRef.current });
          setConflict(Date.now());
          return 'conflict';
        }
        if (res?.status === 423) {
          readOnlyRef.current = { reason: res.readOnlyReason || 'unreadable', kept: true };
          setReadOnly(readOnlyRef.current);
          throw new Error(res.error || blockedText(readOnlyRef.current.reason));
        }
        let applyError = null;
        if (res?.status === 200) {
          etagRef.current = res.etag || etagRef.current;
          setUnwritten(false);
          // A new or changed account brings its models into the catalog.
          const sources = JSON.stringify(sent.sources);
          if (sources !== savedSourcesRef.current) {
            savedSourcesRef.current = sources;
            refreshCatalog(false);
            refreshStatus(true, { background: true });
          }
          if (force) {
            // The core keeps a copy of the replaced file; a second forced write would copy the good one.
            force = false;
            readOnlyRef.current = null;
            setReadOnly(null);
            showToast(res.backup ? t('app.backup', { file: baseName(res.backup) }) : t('app.replaced'));
          }
          if (!res.applyError) setAppliedOff(!appEnabled(sent));
          if (res.applyError) {
            applyError = applyReason(res.applyError);
            showToast(t('app.applyError', { error: applyError }), { tone: 'error' });
          }
        }
        if (sent !== schemeRef.current) continue;
        if (res?.status !== 200) {
          const list = res?.problems || [];
          setProblems(list);
          throw new Error(problemText(list[0]) || res?.error || t('app.saveError'));
        }
        dirtyRef.current = false;
        setProblems([]);
        setSaveError(applyError);
        setSaveState(applyError ? 'unapplied' : 'saved');
      }
      return true;
    };
    savingRef.current = write().catch((err) => {
      const msg = err?.message || t('app.saveError');
      setSaveError(msg);
      setSaveState(readOnlyRef.current ? 'readonly' : 'error');
      showToast(msg, { tone: 'error', spoken: t('app.unsaved', { error: msg }) });
      return false;
    }).finally(() => { savingRef.current = null; });
    return savingRef.current;
  }, [acceptScheme, api, refreshCatalog, refreshStatus, setConflict, showToast]);

  const scheduleSave = useCallback(() => {
    clearTimeout(saveTimerRef.current);
    dirtyRef.current = true;
    setSaveState('saving');
    saveTimerRef.current = setTimeout(flushSave, SAVE_DEBOUNCE_MS);
  }, [flushSave]);

  // Writes the scheme on screen again: after an error, or so the lead agents get settings they missed.
  const retrySave = useCallback(() => {
    dirtyRef.current = true;
    setSaveState('saving');
    flushSave();
  }, [flushSave]);

  useEffect(() => {
    let closing = false;
    const beforeUnload = (event) => {
      window.dispatchEvent(new Event('orch:commit-fields'));
      if (!dirtyRef.current && !conflictRef.current) return;
      event.preventDefault();
      event.returnValue = false;
      if (closing) return;
      closing = true;
      flushSave().then((saved) => {
        closing = false;
        if (saved === 'conflict' || (saved === true && conflictRef.current)) {
          if (!window.confirm(t('app.confirmDiscard'))) return;
          conflictRef.current = false;
          window.close();
        } else if (saved === true) {
          if (!dirtyRef.current) window.close();
        } else if (dirtyRef.current && window.confirm(t('app.confirmClose'))) {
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
      applyQueueOrder(next, Array.isArray(result) ? result : order);
      setStacks([...undoRef.current.slice(-(UNDO_LIMIT - 1)), prev], []);
      schemeRef.current = next;
      setScheme(next);
      setConflict(null);
      const msg = typeof messageOrFn === 'function' ? messageOrFn() : messageOrFn;
      if (msg) showToast(msg, { canUndo: true });
      scheduleSave();
    },
    [scheduleSave, setConflict, setStacks, showToast]
  );

  // The global switch writes at once: the agents read it from the file, not from the window.
  // It changes the `disabled` key and nothing else, so it bypasses mutateScheme: no
  // updateSelection, no applyQueueOrder, the queue is written exactly as it is on screen.
  const toggleApp = useCallback(() => {
    const prev = schemeRef.current;
    if (!prev) return;
    const on = !appEnabled(prev);
    const next = setAppEnabled({ ...prev }, on);
    setStacks([...undoRef.current.slice(-(UNDO_LIMIT - 1)), prev], []);
    schemeRef.current = next;
    setScheme(next);
    setConflict(null);
    showToast(on ? appOnToast() : appOffToast(), { canUndo: true });
    dirtyRef.current = true;
    setSaveState('saving');
    flushSave();
  }, [flushSave, setConflict, setStacks, showToast]);

  const handleUndo = useCallback((message = t('app.undone')) => {
    const stack = undoRef.current;
    if (!stack.length) return;
    const previous = stack[stack.length - 1];
    const current = schemeRef.current;
    setStacks(stack.slice(0, -1), current ? [...redoRef.current, current] : redoRef.current);
    schemeRef.current = previous;
    setScheme(previous);
    setConflict(null);
    showToast(message);
    scheduleSave();
  }, [scheduleSave, setConflict, setStacks, showToast]);

  const handleRedo = useCallback(() => {
    const stack = redoRef.current;
    if (!stack.length) return;
    const restored = stack[stack.length - 1];
    const current = schemeRef.current;
    setStacks(current ? [...undoRef.current, current] : undoRef.current, stack.slice(0, -1));
    schemeRef.current = restored;
    setScheme(restored);
    setConflict(null);
    showToast(t('app.redone'));
    scheduleSave();
  }, [scheduleSave, setConflict, setStacks, showToast]);

  // The core answers where the next task goes for the scheme on screen, saved or not.
  // It waits for the first status: without it the gateway would read as down.
  const [routeResult, setRouteResult] = useState(null);
  const previous = routeResult?.scheme !== scheme ? routeResult : null;
  useEffect(() => {
    if (!previous) return undefined;
    const timer = setTimeout(() => {
      setRouteResult((result) => result === previous ? null : result);
    }, 600);
    return () => clearTimeout(timer);
  }, [previous]);

  useEffect(() => {
    // A switched-off app routes nothing: the core is not asked who would take a task.
    if (!scheme || !appEnabled(scheme) || !api?.routePreview || statusUpdatedAt === null) return undefined;
    let current = true;
    const accept = (preview) => {
      if (current) setRouteResult({ scheme, preview });
    };
    const timer = setTimeout(() => {
      api.routePreview(scheme)
        .then((next) => accept(next || { error: t('app.noResponse') }))
        .catch((err) => accept({ error: err?.message || t('app.noResponse') }));
    }, 120);
    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [api, scheme, status, statusUpdatedAt]);

  const recent = view === 'history' ? historyPages.history.recentRuns : activity.recentRuns;
  const runs = useMemo(() => mergeRuns(status, recent, scheme), [status, recent, scheme]);
  const executors = useMemo(() => queueExecutors(scheme), [scheme]);

  // A selected card, lead or account that no longer exists closes its panel.
  const panel = useMemo(() => {
    if (!scheme || !selected) return null;
    if (selected.type === 'executor') return executors.some((ex) => ex.id === selected.id) ? selected : null;
    if (selected.type === 'orchestrator') return scheme.orchestrators.some((lead) => lead.id === selected.id) ? selected : null;
    return null;
  }, [scheme, selected, executors]);

  const rereadScheme = useCallback(async () => {
    if (!api?.scheme?.load) return;
    try {
      const previous = schemeRef.current;
      const etag = etagRef.current;
      const loaded = await api.scheme.load();
      if (previous !== schemeRef.current || etag !== etagRef.current || savingRef.current) return;
      const recoverable = dirtyRef.current || readOnlyRef.current?.kept ? previous : null;
      if (!keepWorkingScheme(loaded)) acceptScheme(loaded, { recoverable });
    } catch (err) {
      showToast(t('app.readError', { error: err?.message || err }), { tone: 'error' });
    }
  }, [api, acceptScheme, keepWorkingScheme, showToast]);

  const revealScheme = useCallback(async () => {
    try {
      if (!(await api.scheme.reveal())) showToast(t('app.noFolder'), { tone: 'error' });
    } catch (err) {
      showToast(t('app.folderError', { error: err?.message || err }), { tone: 'error' });
    }
  }, [api, showToast]);

  const replaceFile = () => {
    if (!window.confirm(t('app.replacePrompt'))) return;
    dirtyRef.current = true;
    flushSave({ force: true });
  };

  const navigate = (target, id) => {
    const next = VIEW_OF[target] || 'subagents';
    setFindRuns(0);
    if (next === 'accounts') {
      setView('subagents');
      setSelected({ type: 'accounts', id: id ?? null });
      return;
    }
    setView(next);
    if (next === 'sessions' && view !== next) setSessionTarget(id ?? null);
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
  const openSource = (id, signedIn) => {
    setDialog(dialog?.fromAgent ? { kind: 'model', sourceId: id } : null);
    if (!dialog?.fromAgent) navigate('accounts', id);
    if (signedIn) {
      showToast(t('app.signedIn'));
      refreshStatus(true, { background: true });
      refreshCatalog(false);
    }
  };
  const addSource = (fields) => {
    const shared = fields.kind === 'subscription' && fields.vendor !== 'openai'
      && schemeRef.current.sources.find((s) => s.kind === fields.kind && s.vendor === fields.vendor);
    if (shared) return openSource(shared.id, true);
    let id;
    mutateScheme(t('app.addedAccount', { name: fields.name }), (draft) => {
      // Deleted logins may still have usage marks keyed by their old id.
      const base = fields.home ? 'openai-' + crypto.randomUUID() : fields.kind === 'api' ? 'api-' + fields.vendor : fields.vendor;
      id = makeUniqueId(base, draft.sources.map((s) => s.id));
      draft.sources.push({ id, ...fields });
    });
    openSource(id);
  };
  const loadModels = useCallback(async (id) => {
    // A new account can still be waiting for the debounced save. The main process
    // only reads connections from the saved scheme, never from renderer input.
    if (await flushSave() !== true) return { error: t('app.accountSaveError') };
    return api.accounts.models(id, etagRef.current);
  }, [api, flushSave]);
  const closeAccounts = () => {
    setSelected(null);
    requestAnimationFrame(() => document.querySelector('[data-accounts]')?.focus({ preventScroll: true }));
  };
  const duplicateExecutor = (id) => {
    let copy;
    mutateScheme(t('app.copied'), (draft) => {
      copy = duplicateCard(draft, id);
      return queueOrder(draft);
    });
    if (copy) setSelected({ type: 'executor', id: copy });
  };
  const deleteExecutor = (id) => {
    mutateScheme(t('app.deleted'), (draft) => deleteCard(draft, id));
    setSelected(null);
  };
  const deleteSource = (id) => {
    mutateScheme(t('app.accountRemoved'), (draft) => {
      draft.sources = draft.sources.filter((source) => source.id !== id);
    });
    setSettings(null);
  };

  useEffect(() => {
    if (dialog) return undefined;
    const keyDown = (event) => {
      if (!(event.ctrlKey || event.metaKey) || editsText(event.target)) return;
      if (event.code !== 'KeyZ' && event.code !== 'KeyY') return;
      event.preventDefault();
      window.dispatchEvent(new Event('orch:commit-fields'));
      if (event.code === 'KeyY' || event.shiftKey) handleRedo();
      else handleUndo();
    };
    window.addEventListener('keydown', keyDown);
    return () => window.removeEventListener('keydown', keyDown);
  }, [dialog, handleUndo, handleRedo]);

  const platform = api?.platform || 'win32';
  const statusStale = statusUpdatedAt !== null && statusError && nowMs - statusUpdatedAt > STATUS_STALE_MS
    ? { at: statusUpdatedAt, error: statusError }
    : null;
  const shownProblem = readOnly && READ_ONLY[readOnly.reason]?.showProblem ? problemText(problems[0]) : '';
  const appOn = appEnabled(scheme);
  const failedSave = saveState === 'error' || saveState === 'unapplied';
  const wasOn = useRef(appOn);
  useEffect(() => {
    if (appOn && !wasOn.current) {
      refreshStatus(true, { background: true });
      refreshCatalog(false);
    }
    wasOn.current = appOn;
  }, [appOn, refreshCatalog, refreshStatus]);

  const appBlocked = !scheme ? t('app.notLoaded')
    : readOnly ? t('app.noOverwrite') : '';

  const viewError = ({ error, reset }) => (
    <div className="state-center">
      <div className="error-box" role="alert" data-testid="view-error">
        <AlertCircle size={22} aria-hidden="true" />
        <h1>{t('app.sectionError')}</h1>
        <p>{t('app.error', { error: error?.message || String(error) })}</p>
        {problems.length > 0 && (
          <ul className="error-box-list">
            {problems.slice(0, 4).map((problem, index) => <li key={index}>{problemText(problem)}</li>)}
          </ul>
        )}
        <div className="error-box-actions">
          <button type="button" className="btn btn-primary" onClick={() => rereadScheme().then(reset)}>
            <RefreshCw size={14} aria-hidden="true" />
            {t('app.reloadFile')}
          </button>
          {api?.scheme?.reveal && (
            <button type="button" className="btn" onClick={revealScheme}>
              <FolderOpen size={14} aria-hidden="true" />
              {t('app.openFolder')}
            </button>
          )}
        </div>
      </div>
    </div>
  );

  return (
    <div className="app-shell" data-platform={platform}>
      <TopBar
        view={view}
        onChangeView={(next) => navigate(next)}
        runningCount={status.running.length}
        onRefresh={loading || bootError ? undefined : refreshAll}
        refreshing={refreshing}
        refreshHint={refreshHint}
        onOpenSettings={() => setSettings((open) => (open ? null : {}))}
        settingsOpen={Boolean(settings)}
        saveState={saveState}
        saveError={saveError}
        savedTo={schemePath}
        onRetrySave={retrySave}
        canUndo={undoRef.current.length > 0}
        canRedo={redoRef.current.length > 0}
        onUndo={() => handleUndo()}
        onRedo={handleRedo}
        appOn={appOn}
        onToggleApp={appBlocked ? undefined : toggleApp}
        appBlocked={appBlocked}
      />

      {/* Open settings cover part of the section: nothing under them stays reachable. */}
      <main className="app-main" inert={settings && scheme ? true : undefined}>
        {loading ? (
          <div className="state-center">
            <div className="skeleton-board" aria-label={t('app.loading')}>
              <div className="skel skel-top" />
              <div className="skel skel-lane" />
              <div className="skel skel-lane" />
            </div>
          </div>
        ) : bootError ? (
          <div className="state-center">
            <div className="error-box">
              <AlertCircle size={22} />
              <h1>{t('app.openError')}</h1>
              <p>{bootError}</p>
              <button type="button" className="btn btn-primary" onClick={bootstrap}>
                <RefreshCw size={14} />
                {t('app.retry')}
              </button>
            </div>
          </div>
        ) : (
          <div className="app-page">
            {!appOn && (
              <div className="app-banner" data-testid="app-off-banner">
                <PowerOff size={17} aria-hidden="true" />
                <div className="app-banner-text">
                  <span>{appliedOff ? t('app.native') : t('catalog.app.offRoute')}</span>
                  {failedSave ? (
                    <small role="alert">{!appliedOff ? t('app.offFailed')
                      : saveState === 'error' ? t('app.unsaved', { error: saveError }) : t('app.applyError', { error: saveError })}</small>
                  ) : (
                    <small>{saveState === 'saving' ? t('app.saving') : t('app.offSaved')}</small>
                  )}
                </div>
              </div>
            )}
            {readOnly && (
              <div className="app-banner" role="alert" data-testid="read-only-banner">
                <TriangleAlert size={17} aria-hidden="true" />
                <div className="app-banner-text">
                  <span>{readOnlyText(readOnly)}</span>
                  {(shownProblem || schemePath) && <small>{[shownProblem, schemePath].filter(Boolean).join(' · ')}</small>}
                </div>
                {api?.scheme?.reveal && (
                  <button type="button" className="btn btn-sm" onClick={revealScheme}>
                    <FolderOpen size={14} aria-hidden="true" />
                    {t('app.openFolder')}
                  </button>
                )}
                <button type="button" className="btn btn-sm" onClick={rereadScheme}>{t('app.reload')}</button>
                {!READ_ONLY[readOnly.reason]?.keep && (
                  <button type="button" className="btn btn-sm" onClick={replaceFile}>{t('app.replace')}</button>
                )}
              </div>
            )}
            {conflictAt && (
              <div className="app-banner" role="alert" data-testid="conflict-banner">
                <TriangleAlert size={17} aria-hidden="true" />
                <span>{t('app.conflict', { time: formatTimeHM(conflictAt) })}</span>
                <button type="button" className="btn btn-sm" onClick={() => handleUndo(t('app.restored'))}>{t('app.restore')}</button>
                <button type="button" className="btn btn-sm" onClick={() => setConflict(null)}>{t('app.keep')}</button>
              </div>
            )}
            {unwritten && !readOnly && (
              <div className="app-banner" data-tone="info" data-testid="seed-banner">
                <Info size={17} aria-hidden="true" />
                <span>{t('app.seed')}</span>
                <button type="button" className="btn btn-sm" onClick={retrySave}>{t('app.apply')}</button>
              </div>
            )}
            <ErrorBoundary resetKeys={[view, scheme]} fallback={viewError}>
              {view === 'subagents' ? (
                <SubagentsView
                  scheme={scheme}
                  catalog={catalog}
                  status={status}
                  statusPending={appOn && statusUpdatedAt === null && !statusError}
                  statusError={statusUpdatedAt === null ? statusError || '' : ''}
                  statusStale={statusStale}
                  routePreview={api?.routePreview ? (previous ? null : routeResult?.preview ?? null) : undefined}
                  previousPreview={previous?.preview}
                  nowMs={shownNow}
                  runs={runs}
                  events={activity.events}
                  problems={problems}
                  accountsPanel={selected?.type === 'accounts' ? (
                    <Suspense fallback={<aside className="ap-side" aria-busy="true" />}>
                      <AccountsView
                        scheme={scheme}
                        catalog={catalog}
                        status={status}
                        nowMs={shownNow}
                        statusUpdatedAt={statusUpdatedAt}
                        statusLoading={statusLoading || refreshing}
                        statusError={statusError}
                        onRefreshStatus={() => refreshStatus(true)}
                        sourceId={selected.id}
                        onClose={closeAccounts}
                        onAddAgent={readOnly ? null : (sourceId) => setDialog({ kind: 'model', sourceId })}
                        onNavigate={navigate}
                        onEdit={edit}
                        onMutate={mutateScheme}
                        onAddSource={readOnly ? null : (reconnect) => setDialog({ kind: 'source', reconnect })}
                        agentUpdates={agentUpdates}
                        updatingAgents={updatingAgents}
                        onUpdateAgent={updateAgent}
                      />
                    </Suspense>
                  ) : null}
                  selected={panel}
                  onSelect={setSelected}
                  onMutate={mutateScheme}
                  onAddCard={readOnly ? null : () => setDialog({ kind: 'model' })}
                  onOpenRun={(id) => navigate('history', id)}
                  onOpenSession={(target) => navigate('sessions', target)}
                  onOpenAccount={(id) => navigate('accounts', id)}
                  onDuplicateExecutor={duplicateExecutor}
                  onDeleteExecutor={deleteExecutor}
                  onDeleteSource={deleteSource}
                />
              ) : view === 'sessions' ? (
                <Suspense fallback={<div className="state-center" role="status">{t('runs.loading')}</div>}>
                  <SessionsView ref={sessionsRef} target={sessionTarget} running={status.running} visible={visible} />
                </Suspense>
              ) : (
                <Suspense fallback={<div className="state-center" role="status">{t('history.loading')}</div>}>
                  <HistoryView
                    scheme={scheme}
                    catalog={catalog}
                    status={status}
                    nowMs={shownNow}
                    runs={runs}
                    runId={runId}
                    findRuns={findRuns}
                    onPick={setRunId}
                    onNavigate={navigate}
                    days={statsDays}
                    onChangeDays={setStatsDays}
                    history={historyPages.history}
                    loading={statsLoading}
                    error={statsError}
                    onRefresh={() => { refreshStatus(false, { background: true }); loadHistory(statsDays); }}
                    onLoadMore={historyPages.loadMore}
                  />
                </Suspense>
              )}
            </ErrorBoundary>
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

      <Suspense fallback={null}>
        {dialog?.kind === 'source' ? (
          <SourceDialog sources={scheme.sources} reconnect={dialog.reconnect}
            onBack={dialog.fromAgent ? () => setDialog({ kind: 'model' }) : null}
            onCancel={() => setDialog(null)} onAdd={addSource} onOpen={openSource} />
        ) : dialog && (
          <ModelDialog sourceId={dialog.sourceId} scheme={scheme} catalog={catalog} status={status}
            loadModels={loadModels} onCancel={() => setDialog(null)}
            onConnect={() => setDialog({ kind: 'source', fromAgent: true })}
            onAdd={(model, program, source, tasks, tags) => {
              const { agent } = program;
              setCatalog((current) => withAccountModels(current, source, program));
              let id;
              mutateScheme(t('app.added'), (draft) => {
                id = addBinding(draft, model, agent, source, tasks);
                if (tags) updateModelProfile(draft, model, { tags });
              });
              setDialog(null);
              setView('subagents');
              if (id) setSelected({ type: 'executor', id });
            }} />
        )}
      </Suspense>
      <Toast
        toast={toast}
        onUndo={() => {
          setToast(null);
          handleUndo();
        }}
        onDismiss={dismissToast}
      />
      <Announcer message={announcement} />
    </div>
  );
}
