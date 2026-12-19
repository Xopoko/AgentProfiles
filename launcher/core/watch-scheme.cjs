const fs = require('node:fs');
const path = require('node:path');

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

module.exports = { watchSchemeFile };
