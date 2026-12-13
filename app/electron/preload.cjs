const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld(
  'api',
  Object.freeze({
    platform: process.platform,
    scheme: Object.freeze({
      load: () => ipcRenderer.invoke('orch:scheme:load'),
      save: (scheme, etag, opts) => ipcRenderer.invoke('orch:scheme:save', scheme, etag, { force: opts?.force === true }),
    }),
    catalog: (opts) => ipcRenderer.invoke('orch:catalog', opts),
    updates: (opts) => ipcRenderer.invoke('orch:updates', opts),
    updateAgent: (agentId) => ipcRenderer.invoke('orch:agent:update', agentId),
    status: (opts) => ipcRenderer.invoke('orch:status', opts),
    history: (days) => ipcRenderer.invoke('orch:history', days),
    routePreview: (scheme) => ipcRenderer.invoke('orch:route:preview', scheme),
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
