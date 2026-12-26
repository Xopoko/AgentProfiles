const path = require('node:path');
const fs = require('node:fs');

// Older clients can cache the direct app command but drop its Node-mode env.
// Replace this process before it can create a window or focus an existing one.
if (process.platform === 'darwin' && process.argv[1]?.endsWith('/mcp.mjs') &&
    fs.existsSync(process.argv[1]) && fs.realpathSync(process.argv[1]) === path.resolve(__dirname, '../../launcher/mcp.mjs')) {
  if (process.env.ELECTRON_RUN_AS_NODE === '1') process.exit(1);
  process.execve(process.execPath, process.argv, { ...process.env, ELECTRON_RUN_AS_NODE: '1' });
}

const { app, BrowserWindow, dialog, ipcMain, Menu, session, nativeTheme, shell, systemPreferences } = require('electron');
const os = require('node:os');
const crypto = require('node:crypto');
const { pathToFileURL } = require('node:url');
const freshBuild = require('./fresh-build.cjs');
const { historyQuery, zoomStep, savedZoom, profileDirectory, watchSchemeFile } = require('./helpers.cjs');

const languages = require('./languages.json');
const english = require('../src/i18n/locales/en.json');

const appName = 'AgentProfiles';
app.setName(appName);
app.setPath('userData', process.env.ORCHESTRATION_TEST_DATA || profileDirectory(app.getPath('appData')));
const single = process.env.ORCHESTRATION_MULTI_INSTANCE === '1' || app.requestSingleInstanceLock();
if (!single) app.quit();
else if (process.platform === 'darwin' && app.isPackaged) app.setActivationPolicy('regular');

const root = path.resolve(__dirname, '..');
const corePath = path.resolve(root, '..', 'launcher', 'core', 'index.mjs');
const devUrl = app.isPackaged ? '' : process.env.VITE_DEV_SERVER_URL || '';
const uiFile = path.join(root, 'dist', 'index.html');
const uiUrl = devUrl || pathToFileURL(uiFile).href;
const STATUS_POLL_MS = 15000;
// A status read that never settles would hold every later poll behind it.
const STATUS_TIMEOUT_MS = 45_000;
const AGENT_NAMES = { codex: 'Codex', 'claude-code': 'Claude Code', copilot: 'Copilot', antigravity: 'Antigravity' };

// Keep in sync with --titlebar-bg and --titlebar-h in src/styles.css: window controls sit on the title bar.
const CHROME = {
  light: { color: '#f6f7fb', symbolColor: '#1d1d1f' },
  dark: { color: '#18191f', symbolColor: '#f2f2f3' },
};

let win = null;
let core = null;
let coreMessages = null;
let coreLoadError = null;
let activeWrites = 0;
let quitAfterWrites = false;
let closePromptOpen = false;
const updatingAgents = new Set();
let activeLogin = null;
let statusTimer = null;
let statusInFlight = null;
let lastStatus = null;
let lastStatusAt = 0;
let sessionReader;
let schemeWatcher = null;
let watchDebounce = null;
let selfWriteUntil = 0;
let savesInFlight = 0;
let windowEtag = null;

function closeSessions() {
  const reader = sessionReader;
  sessionReader = null;
  return reader?.close();
}

const chrome = () => (nativeTheme.shouldUseDarkColors ? CHROME.dark : CHROME.light);
const orchestrationHome = () => process.env.ORCHESTRATION_HOME || path.join(os.homedir(), '.orchestration');
const schemeFilePath = () => path.join(orchestrationHome(), 'scheme.json');
const windowStateFile = () => path.join(app.getPath('userData'), 'window.json');

// Same etag as the core computes for scheme.json: sha1 of its text, 'none' when absent.
function schemeFileEtag() {
  try {
    const text = fs.readFileSync(schemeFilePath(), 'utf8');
    return crypto.createHash('sha1').update(text, 'utf8').digest('hex');
  } catch (err) {
    return err?.code === 'ENOENT' ? 'none' : null;
  }
}

// Tell the window about a change of scheme.json unless the file is what the window
// last loaded or saved. While a save is running or just finished, wait and then compare,
// so an outside edit landing right after our write still reaches the window.
function notifySchemeChange() {
  watchDebounce = null;
  if (!win || win.isDestroyed()) return;
  const wait = savesInFlight > 0 ? 300 : selfWriteUntil - Date.now();
  if (wait > 0) {
    watchDebounce = setTimeout(notifySchemeChange, wait + 50);
    return;
  }
  if (windowEtag && schemeFileEtag() === windowEtag) return;
  win.webContents.send('orch:scheme:changed');
}

function readWindowState() {
  try {
    const state = JSON.parse(fs.readFileSync(windowStateFile(), 'utf8'));
    return { zoom: savedZoom(state?.zoom), language: state?.language };
  } catch {
    return {};
  }
}

const windowState = readWindowState();
const zoom = () => savedZoom(windowState.zoom);
let language = 'en';
let messages = english;

function useLanguage(code) {
  if (typeof code !== 'string' || !Object.hasOwn(languages, code)) return false;
  const catalog = require(`../src/i18n/locales/${code}.json`);
  language = code;
  messages = code === 'en' ? english : { ...english, ...catalog };
  coreMessages?.setAppMessages(messages);
  return true;
}

try {
  useLanguage(windowState.language);
} catch {
  // Keep the built-in English UI if the saved catalog is missing.
}

function t(key, values = {}) {
  return messages[key].replace(/\{(\w+)\}/g, (_, name) => String(values[name]));
}

function saveWindowState() {
  fs.writeFileSync(windowStateFile(), JSON.stringify({ zoom: zoom(), language }) + '\n');
}

// Ctrl+=, Ctrl+−, Ctrl+0 and Ctrl+wheel scale the window; the size is kept between launches.
function setZoom(factor) {
  if (!win || win.isDestroyed() || !factor) return;
  win.webContents.setZoomFactor(factor);
  try {
    windowState.zoom = factor;
    saveWindowState();
  } catch {
    // The size still applies until the window closes.
  }
}

function stepZoom(direction) {
  if (!win || win.isDestroyed()) return;
  setZoom(zoomStep(win.webContents.getZoomFactor(), direction));
}

// The window has no visible menu, but its shortcuts still work: zoom everywhere and,
// on macOS, the standard menus that copy, paste and undo in fields need.
function applicationMenu() {
  const item = (label, accelerator, click, visible = true) => ({ label, accelerator, click, visible });
  const mac = process.platform === 'darwin';
  return Menu.buildFromTemplate([
    ...(mac ? [{ role: 'appMenu' }, { role: 'editMenu' }] : []),
    {
      label: t('native.view'),
      submenu: [
        item(t('native.resetZoom'), 'CommandOrControl+0', () => setZoom(1)),
        item(t('native.resetZoom'), 'CommandOrControl+num0', () => setZoom(1), false),
        item(t('native.zoomIn'), 'CommandOrControl+=', () => stepZoom(1)),
        item(t('native.zoomIn'), 'CommandOrControl+Plus', () => stepZoom(1), false),
        item(t('native.zoomIn'), 'CommandOrControl+numadd', () => stepZoom(1), false),
        item(t('native.zoomOut'), 'CommandOrControl+-', () => stepZoom(-1)),
        item(t('native.zoomOut'), 'CommandOrControl+numsub', () => stepZoom(-1), false),
      ],
    },
    ...(mac ? [{ role: 'windowMenu' }] : []),
  ]);
}

async function ensureCore() {
  if (core) return core;
  if (!fs.existsSync(corePath)) {
    coreLoadError = t('native.missingCore', { path: corePath });
    throw new Error(coreLoadError);
  }
  try {
    coreMessages = await import(pathToFileURL(path.join(path.dirname(corePath), 'messages.mjs')).href);
    coreMessages.setAppMessages(messages);
    core = await import(pathToFileURL(corePath).href);
    coreLoadError = null;
    return core;
  } catch (err) {
    coreLoadError = err?.message || t('native.coreFailed');
    throw new Error(coreLoadError);
  }
}

function isAllowedUrl(url) {
  if (!url) return false;
  if (devUrl) {
    try {
      return new URL(url).origin === new URL(devUrl).origin;
    } catch {
      return false;
    }
  }
  return url === uiUrl || url.startsWith(uiUrl + '#') || url.startsWith(uiUrl + '?');
}

function quitIfPending() {
  if (quitAfterWrites && activeWrites === 0 && updatingAgents.size === 0) app.quit();
}

function handle(channel, run, { isWrite = false } = {}) {
  ipcMain.handle('orch:' + channel, async (event, ...args) => {
    const frame = event.senderFrame;
    if (!win || event.sender !== win.webContents || frame !== win.webContents.mainFrame || !isAllowedUrl(frame.url)) {
      throw new Error(t('native.invalidOrigin'));
    }
    if (isWrite) activeWrites++;
    try {
      return await run(...args);
    } finally {
      if (isWrite) {
        activeWrites--;
        quitIfPending();
      }
    }
  });
}

// An agent update runs npm for minutes and quitting would cut it off: ask first.
async function confirmCloseAfterUpdate() {
  if (closePromptOpen || !win || win.isDestroyed()) return;
  closePromptOpen = true;
  const names = [...updatingAgents].map((id) => AGENT_NAMES[id] || id).join(', ');
  let response = 1;
  try {
    ({ response } = await dialog.showMessageBox(win, {
      type: 'question',
      title: appName,
      message: t('native.updating', { names }),
      detail: t('native.closePrompt'),
      buttons: [t('native.closeAfter'), t('native.keepOpen')],
      defaultId: 0,
      cancelId: 1,
      noLink: true,
    }));
  } finally {
    closePromptOpen = false;
  }
  if (response !== 0 || !win || win.isDestroyed()) {
    quitAfterWrites = false;
    return;
  }
  quitAfterWrites = true;
  if (activeWrites === 0 && updatingAgents.size === 0) app.quit();
  else win.minimize();
}

function attachSchemeWatcher() {
  if (schemeWatcher) return;
  schemeWatcher = watchSchemeFile(schemeFilePath(), () => {
    clearTimeout(watchDebounce);
    watchDebounce = setTimeout(notifySchemeChange, 260);
  });
}

function stopSchemeWatcher() {
  clearTimeout(watchDebounce);
  watchDebounce = null;
  schemeWatcher?.();
  schemeWatcher = null;
}

function withTimeout(promise, ms, message) {
  let timer;
  const timeout = new Promise((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

async function fetchStatus({ force = false, poll = false, scheme } = {}) {
  const mod = await ensureCore();
  if (typeof mod.status !== 'function') {
    return { at: new Date().toISOString(), sources: {}, services: {}, running: [] };
  }
  if (!force && !poll && lastStatus && Date.now() - lastStatusAt < STATUS_POLL_MS - 1000) return lastStatus;
  if (statusInFlight) {
    if (!force || statusInFlight.force) {
      // The window already gets this result through the IPC reply.
      if (!poll) statusInFlight.push = false;
      return statusInFlight.promise;
    }
    // A forced refresh must not inherit probes a running poll took from the cache.
    await statusInFlight.promise.catch(() => {});
    return fetchStatus({ force: true });
  }
  if (force) mod.clearStatusCache?.();
  const flight = { force, push: poll };
  statusInFlight = flight;
  flight.promise = withTimeout(Promise.resolve().then(() => mod.status({ scheme })), STATUS_TIMEOUT_MS, t('native.timeout'))
    .then((result) => {
      lastStatus = result;
      lastStatusAt = Date.now();
      if (flight.push && win && !win.isDestroyed()) {
        win.webContents.send('orch:status:updated', result);
      }
      return result;
    })
    .finally(() => { statusInFlight = null; });
  return flight.promise;
}

async function pollStatus() {
  const mod = await ensureCore();
  const loaded = await mod.loadScheme();
  if (!loaded.scheme?.disabled) await fetchStatus({ poll: true, scheme: loaded.scheme });
}

function startStatusPolling() {
  stopStatusPolling();
  statusTimer = setInterval(() => {
    if (!win || win.isDestroyed() || win.isMinimized() || !win.isVisible()) return;
    pollStatus().catch(() => {});
  }, STATUS_POLL_MS);
}

// A minimized or hidden window polls nothing; coming back reads the state at once.
function resumeStatusPolling() {
  if (statusTimer || !win || win.isDestroyed()) return;
  startStatusPolling();
  pollStatus().catch(() => {});
}

function stopStatusPolling() {
  if (statusTimer) {
    clearInterval(statusTimer);
    statusTimer = null;
  }
}

function registerIpc() {
  handle('language:get', () => language);
  handle('language:set', (code) => {
    const previous = language;
    if (!useLanguage(code)) throw new Error('Invalid language');
    try {
      saveWindowState();
    } catch (error) {
      useLanguage(previous);
      throw error;
    }
    Menu.setApplicationMenu(applicationMenu());
    lastStatus = null;
    core?.clearStatusCache?.();
    core?.clearUpdatesCache?.();
  });

  handle('accounts:models', async (id, version) => {
    const mod = await ensureCore();
    const { scheme, etag } = await mod.loadScheme();
    if (version !== etag) return { programs: [], error: t('native.changed') };
    return mod.accountModels(scheme?.sources?.find((source) => source.id === id));
  });
  handle('accounts:login', async (vendor, sourceId) => {
    if (activeLogin) return { error: t('native.loginBusy') };
    activeLogin = new AbortController();
    try {
      const mod = await ensureCore();
      return await mod.loginProvider(vendor, {
        sourceId, signal: activeLogin.signal, openBrowser: (url) => shell.openExternal(url),
      });
    } finally {
      activeLogin = null;
    }
  }, { isWrite: true });

  handle('accounts:cancel', () => activeLogin?.abort());
  handle('accounts:folder', async () => {
    const { canceled, filePaths } = await dialog.showOpenDialog(win, {
      title: t('native.codexFolder'), properties: ['openDirectory', 'showHiddenFiles'],
    });
    return canceled ? null : filePaths[0];
  });

  handle('scheme:load', async () => {
    const mod = await ensureCore();
    attachSchemeWatcher();
    const loaded = await mod.loadScheme();
    windowEtag = loaded?.etag || null;
    return { ...loaded, path: schemeFilePath() };
  });

  handle(
    'scheme:save',
    async (scheme, etag, opts) => {
      const mod = await ensureCore();
      if (!scheme || typeof scheme !== 'object') {
        return { status: 400, problems: [t('native.invalidScheme')] };
      }
      savesInFlight++;
      try {
        const result = await mod.saveScheme(scheme, typeof etag === 'string' ? etag : 'none', undefined, {
          force: opts?.force === true,
        });
        // A conflict hands the window the file's version, so it holds that etag too.
        if (result?.etag && (result.status === 200 || result.status === 409)) windowEtag = result.etag;
        if (result && result.status === 200) {
          selfWriteUntil = Date.now() + 1000;
          attachSchemeWatcher();
        }
        return result;
      } finally {
        savesInFlight--;
      }
    },
    { isWrite: true }
  );

  // Shows scheme.json in the file manager, or its folder when the file is not there yet.
  handle('scheme:reveal', async () => {
    const file = schemeFilePath();
    if (fs.existsSync(file)) {
      shell.showItemInFolder(file);
      return true;
    }
    const dir = orchestrationHome();
    return fs.existsSync(dir) && (await shell.openPath(dir)) === '';
  });

  handle('catalog', async (opts) => {
    const mod = await ensureCore();
    if (opts?.force) mod.clearCatalogCache?.();
    const loaded = await mod.loadScheme().catch(() => null);
    return await mod.catalog(loaded?.scheme ? { scheme: loaded.scheme } : undefined);
  });

  handle('updates', async (opts) => {
    const mod = await ensureCore();
    if (typeof mod.checkUpdates !== 'function') return {};
    if (opts?.force) mod.clearUpdatesCache?.();
    return await mod.checkUpdates();
  });

  handle('agent:update', async (agentId) => {
    const mod = await ensureCore();
    if (typeof agentId !== 'string' || typeof mod.updateAgent !== 'function') {
      return { ok: false, error: t('native.unknownAgent') };
    }
    updatingAgents.add(agentId);
    try {
      return await mod.updateAgent(agentId);
    } finally {
      updatingAgents.delete(agentId);
      quitIfPending();
    }
  });

  handle('status', async (opts) => {
    const force = Boolean(opts && opts.force);
    return await fetchStatus({ force });
  });

  // The route of the next task for the scheme the window shows, saved or not.
  handle('route:preview', async (scheme) => {
    const mod = await ensureCore();
    if (!scheme || typeof scheme !== 'object' || typeof mod.previewRoutes !== 'function') return null;
    return await mod.previewRoutes(scheme, { status: lastStatus });
  });

  let readHistory;
  handle('activity', async () => (await ensureCore()).activity());
  handle('history', async (request) => {
    const mod = await ensureCore();
    const query = historyQuery(request);
    readHistory ??= mod.createHistoryReader();
    return readHistory(query);
  });

  handle('sessions:list', async (query) => {
    const mod = await ensureCore();
    sessionReader ??= mod.createSessionReader();
    return sessionReader.list(query);
  });
  handle('sessions:read', (id, cursor) => sessionReader?.read(id, cursor) ?? null);
  handle('sessions:close', closeSessions);

  let readAnalytics;
  handle('analytics', async (includeLogs) => {
    const mod = await ensureCore();
    readAnalytics ??= mod.createAnalyticsReader();
    return readAnalytics({ includeLogs: includeLogs === true });
  });
}

function createWindow() {
  win = new BrowserWindow({
    width: 1440,
    height: 920,
    minWidth: 1100,
    minHeight: 700,
    show: false,
    title: appName,
    icon: process.platform === 'darwin' ? undefined : path.join(root, 'assets', 'icon.ico'),
    backgroundColor: chrome().color,
    titleBarStyle: 'hidden',
    titleBarOverlay: { ...chrome(), height: 64 },
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      spellcheck: false,
      zoomFactor: zoom(),
    },
  });

  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  function resetPage() {
    activeLogin?.abort();
    closeSessions();
  }
  win.webContents.on('render-process-gone', resetPage);
  win.webContents.on('did-start-loading', resetPage);
  win.webContents.on('will-navigate', (event, url) => {
    if (!isAllowedUrl(url)) event.preventDefault();
  });
  win.webContents.on('will-attach-webview', (event) => event.preventDefault());
  win.webContents.on('zoom-changed', (_event, direction) => stepZoom(direction === 'in' ? 1 : -1));
  // The page kept itself open (a save to finish or a question to the user):
  // a close that waited for writes must not fire later on its own.
  win.webContents.on('will-prevent-unload', () => {
    quitAfterWrites = false;
  });

  win.once('ready-to-show', () => {
    if (process.env.ORCHESTRATION_HEADLESS === '1') win.showInactive();
    else win.show();
    resumeStatusPolling();
    attachSchemeWatcher();
  });

  // macOS may keep document.visibilityState at "visible" after a native hide.
  // Stop the renderer's fallback polls and live counters at the same time.
  let lastVisible;
  const visibility = (shown) => {
    if (!win || win.isDestroyed()) return;
    const visible = shown && win.isVisible() && !win.isMinimized();
    if (visible === lastVisible) return;
    lastVisible = visible;
    win.webContents.send('orch:visibility', visible);
    if (visible) resumeStatusPolling();
    else stopStatusPolling();
  };
  win.on('minimize', () => visibility(false));
  win.on('hide', () => visibility(false));
  win.on('restore', () => visibility(true));
  win.on('show', () => visibility(true));
  if (process.platform === 'darwin') {
    // Unhiding the app in the background does not emit a window show or focus.
    for (const [event, shown] of [['NSApplicationDidHideNotification', false], ['NSApplicationDidUnhideNotification', true]]) {
      const id = systemPreferences.subscribeLocalNotification(event, () => visibility(shown));
      win.once('closed', () => systemPreferences.unsubscribeLocalNotification(id));
    }
  }

  win.on('close', (event) => {
    activeLogin?.abort();
    if (updatingAgents.size > 0) {
      event.preventDefault();
      confirmCloseAfterUpdate();
    } else if (activeWrites > 0) {
      event.preventDefault();
      quitAfterWrites = true;
    }
  });

  win.on('closed', () => {
    closeSessions();
    stopStatusPolling();
    stopSchemeWatcher();
    win = null;
  });

  nativeTheme.on('updated', () => {
    if (!win || win.isDestroyed()) return;
    win.setBackgroundColor(chrome().color);
    if (process.platform !== 'darwin') {
      win.setTitleBarOverlay({ ...chrome(), height: 64 });
    }
  });

  win.on('page-title-updated', (event) => event.preventDefault());
  loadUi();
}

async function loadUi() {
  if (devUrl) {
    win.loadURL(devUrl);
    return;
  }
  if (!app.isPackaged && freshBuild.needsBuild(root)) {
    try {
      await freshBuild.build(root);
    } catch (err) {
      const hasOld = fs.existsSync(uiFile);
      await dialog.showMessageBox({
        type: hasOld ? 'warning' : 'error',
        title: appName,
        message: hasOld ? t('native.oldBuild') : t('native.buildError'),
        detail: String(err?.message || err).slice(-1500),
      });
      if (!hasOld) {
        app.quit();
        return;
      }
    }
  }
  if (win && !win.isDestroyed()) win.loadFile(uiFile);
}

app.on('second-instance', () => {
  if (!win) return;
  if (win.isMinimized()) win.restore();
  if (!win.isVisible()) win.show();
  win.focus();
});

app.whenReady().then(() => {
  if (!single) return;
  session.defaultSession.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  Menu.setApplicationMenu(applicationMenu());
  registerIpc();
  createWindow();
});

app.on('window-all-closed', () => {
  stopStatusPolling();
  stopSchemeWatcher();
  app.quit();
});
