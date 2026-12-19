// Pure pieces of the main process, kept apart from Electron so tests can load them.

const fs = require('node:fs');
const path = require('node:path');

// Preserve language, zoom and sessions for installations under the old name.
function profileDirectory(appData) {
  const current = path.join(appData, 'AgentProfiles');
  const legacy = path.join(appData, 'Оркестрация');
  return !fs.existsSync(current) && fs.existsSync(legacy) ? legacy : current;
}

const ZOOM_STEPS = [0.67, 0.75, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2];

function clampInt(value, min, max, fallback) {
  if (value === null || value === undefined || value === '') return fallback;
  const number = Number(value);
  return Number.isFinite(number) ? Math.max(min, Math.min(max, Math.round(number))) : fallback;
}

// The window asks for history by days alone or by a page of runs.
function historyQuery(request) {
  const raw = request !== null && typeof request === 'object' ? request : { days: request };
  const filter = raw.filter;
  const labels = (value) => Object.fromEntries(Object.entries(value || {})
    .filter(([, label]) => typeof label === 'string').map(([id, label]) => [id, label.slice(0, 256)]));
  return {
    ...(typeof raw.through === 'string' && raw.through && { through: raw.through.slice(0, 256) }),
    ...(Number.isSafeInteger(raw.reuse) && { reuse: raw.reuse }),
    ...(Number.isSafeInteger(raw.snapshot) && { snapshot: raw.snapshot }),
    ...(filter && typeof filter === 'object' && { filter: {
      query: typeof filter.query === 'string' ? filter.query.slice(0, 256) : '',
      issues: filter.issues === true,
      liveIds: Array.isArray(filter.liveIds) ? filter.liveIds.filter(id => typeof id === 'string') : [],
      sources: labels(filter.sources), models: labels(filter.models),
    } }),
    days: clampInt(raw.days, 1, 365, 7),
    offset: clampInt(raw.offset, 0, Number.MAX_SAFE_INTEGER, 0),
    limit: clampInt(raw.limit, 1, 500, 100),
  };
}

// The next zoom step from the current factor; null at either end.
function zoomStep(current, direction) {
  const factor = Number(current) || 1;
  const next = direction > 0
    ? ZOOM_STEPS.find((step) => step > factor + 0.001)
    : ZOOM_STEPS.findLast((step) => step < factor - 0.001);
  return next ?? null;
}

function savedZoom(value) {
  const factor = Number(value);
  return ZOOM_STEPS.includes(factor) ? factor : 1;
}

// Watch the directory so atomic replacements of the file are visible. On first
// launch the directory itself might only appear when another client saves.
function watchSchemeFile(file, notify) {
  const name = path.basename(file).toLowerCase();
  let watcher;
  let retry;
  function attach() {
    try {
      watcher = fs.watch(path.dirname(file), { persistent: false }, (_type, filename) => {
        if (!filename || String(filename).toLowerCase() === name) notify();
      });
    } catch (error) {
      // A retry also runs outside the window's load handler.
      retry = setTimeout(attach, error.code === 'ENOENT' ? 1000 : 30000).unref();
      return;
    }
    watcher.once('error', () => {
      watcher.close();
      retry = setTimeout(attach, 1000).unref();
    });
    if (retry) notify();
  }
  attach();
  return () => {
    clearTimeout(retry);
    watcher?.close();
  };
}

module.exports = { profileDirectory, historyQuery, zoomStep, savedZoom, ZOOM_STEPS, watchSchemeFile };
