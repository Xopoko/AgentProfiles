const { contextBridge, ipcRenderer } = require('electron');

let visible = true;
const visibilityListeners = new Set();
ipcRenderer.on('orch:visibility', (_event, shown) => {
  visible = shown;
  for (const listener of visibilityListeners) listener(shown);
});

contextBridge.exposeInMainWorld(
  'api',
  Object.freeze({
    platform: process.platform,
    language: Object.freeze({
      get: () => ipcRenderer.invoke('orch:language:get'),
      set: (code) => ipcRenderer.invoke('orch:language:set', code),
    }),
    accounts: Object.freeze({
      models: (id, version) => ipcRenderer.invoke('orch:accounts:models', id, version),
      login: (vendor, sourceId) => ipcRenderer.invoke('orch:accounts:login', vendor, sourceId),
      cancel: () => ipcRenderer.invoke('orch:accounts:cancel'),
      folder: () => ipcRenderer.invoke('orch:accounts:folder'),
    }),
    scheme: Object.freeze({
      load: () => ipcRenderer.invoke('orch:scheme:load'),
      save: (scheme, etag, opts) => ipcRenderer.invoke('orch:scheme:save', scheme, etag, { force: opts?.force === true }),
      reveal: () => ipcRenderer.invoke('orch:scheme:reveal'),
    }),
    catalog: (opts) => ipcRenderer.invoke('orch:catalog', opts),
    updates: (opts) => ipcRenderer.invoke('orch:updates', opts),
    updateAgent: (agentId) => ipcRenderer.invoke('orch:agent:update', agentId),
    status: (opts) => ipcRenderer.invoke('orch:status', opts),
    activity: () => ipcRenderer.invoke('orch:activity'),
    sessions: Object.freeze({
      list: ({ limit, offset, provider, threadId } = {}) => ipcRenderer.invoke('orch:sessions:list', { limit, offset, provider, threadId }),
      read: (id, cursor) => ipcRenderer.invoke('orch:sessions:read', id, cursor),
      close: () => ipcRenderer.invoke('orch:sessions:close'),
    }),
    analytics: (includeLogs = false) => ipcRenderer.invoke('orch:analytics', includeLogs === true),
    // Days alone, or a page of runs: { days, offset, limit }.
    history: (opts) => ipcRenderer.invoke(
      'orch:history',
      opts !== null && typeof opts === 'object' ? {
        days: opts.days, offset: opts.offset, limit: opts.limit, snapshot: opts.snapshot, filter: opts.filter,
        through: opts.through, reuse: opts.reuse,
      } : opts
    ),
    routePreview: (scheme) => ipcRenderer.invoke('orch:route:preview', scheme),
    onVisibilityChanged: (callback) => {
      if (typeof callback !== 'function') return () => {};
      visibilityListeners.add(callback);
      callback(visible);
      return () => visibilityListeners.delete(callback);
    },
    onSchemeChanged: (callback) => {
      if (typeof callback !== 'function') return () => {};
      const listener = () => callback();
      ipcRenderer.on('orch:scheme:changed', listener);
      return () => ipcRenderer.removeListener('orch:scheme:changed', listener);
    },
    onStatusUpdated: (callback) => {
      if (typeof callback !== 'function') return () => {};
      const listener = (_event, status) => callback(status);
      ipcRenderer.on('orch:status:updated', listener);
      return () => ipcRenderer.removeListener('orch:status:updated', listener);
    },
  })
);
