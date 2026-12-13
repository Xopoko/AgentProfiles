const { app, BrowserWindow, dialog, ipcMain, Menu, session, nativeTheme } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const crypto = require('node:crypto');
const { pathToFileURL } = require('node:url');
const freshBuild = require('./fresh-build.cjs');

app.setName('Оркестрация');
if (process.env.ORCHESTRATION_TEST_DATA) app.setPath('userData', process.env.ORCHESTRATION_TEST_DATA);
const single = process.env.ORCHESTRATION_MULTI_INSTANCE === '1' || app.requestSingleInstanceLock();
if (!single) app.quit();

const root = path.resolve(__dirname, '..');
const corePath = path.resolve(root, '..', 'launcher', 'core', 'index.mjs');
const devUrl = process.env.VITE_DEV_SERVER_URL || '';
const uiFile = path.join(root, 'dist', 'index.html');
const uiUrl = devUrl || pathToFileURL(uiFile).href;
const STATUS_POLL_MS = 15000;

// Keep in sync with --titlebar-bg and --titlebar-h in src/styles.css: window controls sit on the title bar.
const CHROME = {
  light: { color: '#f6f7fb', symbolColor: '#1d1d1f' },
  dark: { color: '#18191f', symbolColor: '#f2f2f3' },
};

let win = null;
let core = null;
let coreLoadError = null;
let activeWrites = 0;
let quitAfterWrites = false;
let statusTimer = null;
let statusInFlight = null;
let lastStatus = null;
let lastStatusAt = 0;
let schemeWatcher = null;
let watchDebounce = null;
let selfWriteUntil = 0;
let savesInFlight = 0;
let lastWrittenEtag = null;

const chrome = () => (nativeTheme.shouldUseDarkColors ? CHROME.dark : CHROME.light);
const orchestrationHome = () => process.env.ORCHESTRATION_HOME || path.join(os.homedir(), '.orchestration');

// Same etag as the core computes for scheme.json: sha1 of its text, 'none' when absent.
function schemeFileEtag() {
  try {
    const text = fs.readFileSync(path.join(orchestrationHome(), 'scheme.json'), 'utf8');
    return crypto.createHash('sha1').update(text, 'utf8').digest('hex');
  } catch (err) {
    return err?.code === 'ENOENT' ? 'none' : null;
  }
}

// Tell the window about a change of scheme.json unless it is our own last write.
// While a save is running or just finished, wait and then compare the file with it,
// so an outside edit landing right after our write still reaches the window.
function notifySchemeChange() {
  watchDebounce = null;
  if (!win || win.isDestroyed()) return;
  const wait = savesInFlight > 0 ? 300 : selfWriteUntil - Date.now();
  if (wait > 0) {
    watchDebounce = setTimeout(notifySchemeChange, wait + 50);
    return;
  }
  if (lastWrittenEtag && schemeFileEtag() === lastWrittenEtag) return;
  win.webContents.send('orch:scheme:changed');
}

async function ensureCore() {
  if (core) return core;
  if (!fs.existsSync(corePath)) {
    coreLoadError = `Ядро не найдено: ${corePath}`;
    throw new Error(coreLoadError);
  }
  try {
    core = await import(pathToFileURL(corePath).href);
    coreLoadError = null;
    return core;
  } catch (err) {
    coreLoadError = err?.message || 'Не удалось загрузить ядро оркестрации.';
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

function handle(channel, run, { isWrite = false } = {}) {
  ipcMain.handle('orch:' + channel, async (event, ...args) => {
    const frame = event.senderFrame;
    if (!win || event.sender !== win.webContents || frame !== win.webContents.mainFrame || !isAllowedUrl(frame.url)) {
      throw new Error('Запрос из неизвестного источника.');
    }
    if (isWrite) activeWrites++;
    try {
      return await run(...args);
    } finally {
      if (isWrite && --activeWrites === 0 && quitAfterWrites) app.quit();
    }
  });
}

function attachSchemeWatcher() {
  if (schemeWatcher) return;
  const dir = orchestrationHome();
  if (!fs.existsSync(dir)) return;
  try {
    schemeWatcher = fs.watch(dir, { persistent: false }, (_eventType, filename) => {
      if (filename && String(filename).toLowerCase() !== 'scheme.json') return;
      clearTimeout(watchDebounce);
      watchDebounce = setTimeout(notifySchemeChange, 260);
    });
    schemeWatcher.on('error', () => {
      stopSchemeWatcher();
    });
  } catch {
    schemeWatcher = null;
  }
}

function stopSchemeWatcher() {
  clearTimeout(watchDebounce);
  watchDebounce = null;
  if (schemeWatcher) {
    try {
      schemeWatcher.close();
    } catch {
      // ignore close errors
    }
    schemeWatcher = null;
  }
}

async function fetchStatus({ bypassAppCache = false, clearCoreCache = false } = {}) {
  const mod = await ensureCore();
  if (typeof mod.status !== 'function') {
    return { at: new Date().toISOString(), sources: {}, services: {}, running: [] };
  }
  const fresh = !bypassAppCache && lastStatus && Date.now() - lastStatusAt < STATUS_POLL_MS - 1000;
  if (fresh) return lastStatus;
  if (statusInFlight) return statusInFlight;
  if (clearCoreCache && typeof mod.clearStatusCache === 'function') {
    mod.clearStatusCache();
  }
  statusInFlight = Promise.resolve()
    .then(() => mod.status())
    .then((result) => {
      lastStatus = result;
      lastStatusAt = Date.now();
      if (win && !win.isDestroyed()) {
        win.webContents.send('orch:status:updated', result);
      }
      return result;
    })
    .finally(() => {
      statusInFlight = null;
    });
  return statusInFlight;
}

function startStatusPolling() {
  stopStatusPolling();
  statusTimer = setInterval(() => {
    if (!win || win.isDestroyed()) return;
    fetchStatus({ bypassAppCache: true, clearCoreCache: false }).catch(() => {});
  }, STATUS_POLL_MS);
}

function stopStatusPolling() {
  if (statusTimer) {
    clearInterval(statusTimer);
    statusTimer = null;
  }
}

function registerIpc() {
  handle('scheme:load', async () => {
    const mod = await ensureCore();
    attachSchemeWatcher();
    return await mod.loadScheme();
  });

  handle(
    'scheme:save',
    async (scheme, etag, opts) => {
      const mod = await ensureCore();
      if (!scheme || typeof scheme !== 'object') {
        return { status: 400, problems: ['Схема должна быть объектом.'] };
      }
      savesInFlight++;
      try {
        const result = await mod.saveScheme(scheme, typeof etag === 'string' ? etag : 'none', undefined, {
          force: opts?.force === true,
        });
        if (result && result.status === 200) {
          lastWrittenEtag = result.etag;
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

  handle(
    'agent:update',
    async (agentId) => {
      const mod = await ensureCore();
      if (typeof agentId !== 'string' || typeof mod.updateAgent !== 'function') {
        return { ok: false, error: 'Неизвестный агент.' };
      }
      return await mod.updateAgent(agentId);
    },
    { isWrite: true }
  );

  handle('status', async (opts) => {
    const force = Boolean(opts && opts.force);
    return await fetchStatus({ bypassAppCache: force, clearCoreCache: force });
  });

  // The route of the next task for the scheme the window shows, saved or not.
  handle('route:preview', async (scheme) => {
    const mod = await ensureCore();
    if (!scheme || typeof scheme !== 'object' || typeof mod.previewRoutes !== 'function') return null;
    return await mod.previewRoutes(scheme, { status: lastStatus });
  });

  handle('history', async (days) => {
    const mod = await ensureCore();
    const parsed = Number.isFinite(Number(days)) ? Math.max(1, Math.min(365, Math.round(Number(days)))) : 7;
    if (typeof mod.history !== 'function') return { days: parsed, byDay: [], byModel: [], byProject: [], events: [] };
    return await mod.history({ days: parsed });
  });
}

function createWindow() {
  win = new BrowserWindow({
    width: 1440,
    height: 920,
    minWidth: 1100,
    minHeight: 700,
    show: false,
    title: 'Оркестрация',
    icon: path.join(root, 'assets', 'icon.ico'),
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
    },
  });

  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (event, url) => {
    if (!isAllowedUrl(url)) event.preventDefault();
  });
  win.webContents.on('will-attach-webview', (event) => event.preventDefault());

  win.once('ready-to-show', () => {
    if (process.env.ORCHESTRATION_HEADLESS === '1') win.showInactive();
    else win.show();
    startStatusPolling();
    attachSchemeWatcher();
  });

  win.on('close', (event) => {
    if (activeWrites > 0) {
      event.preventDefault();
      quitAfterWrites = true;
    }
  });

  win.on('closed', () => {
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

  loadUi();
}

async function loadUi() {
  if (devUrl) {
    win.loadURL(devUrl);
    return;
  }
  if (freshBuild.needsBuild(root)) {
    try {
      await freshBuild.build(root);
    } catch (err) {
      const hasOld = fs.existsSync(uiFile);
      await dialog.showMessageBox({
        type: hasOld ? 'warning' : 'error',
        title: 'Оркестрация',
        message: hasOld ? 'Не удалось собрать свежую версию, открываю прошлую.' : 'Не удалось собрать окно.',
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
  win.focus();
});

app.whenReady().then(() => {
  if (!single) return;
  session.defaultSession.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  Menu.setApplicationMenu(null);
  registerIpc();
  createWindow();
});

app.on('window-all-closed', () => {
  stopStatusPolling();
  stopSchemeWatcher();
  app.quit();
});
