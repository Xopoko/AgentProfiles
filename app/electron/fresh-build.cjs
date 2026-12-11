// Rebuilds the interface on launch when its sources are newer than dist/, so a shortcut always opens the current code.
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const INPUTS = ['src', 'index.html', 'vite.config.js', 'package.json', 'package-lock.json'];

// A folder's own mtime changes when files are added, removed or renamed in it.
function newestMtime(target) {
  let stat;
  try {
    stat = fs.statSync(target);
  } catch {
    return 0;
  }
  if (!stat.isDirectory()) return stat.mtimeMs;
  let newest = stat.mtimeMs;
  for (const entry of fs.readdirSync(target)) newest = Math.max(newest, newestMtime(path.join(target, entry)));
  return newest;
}

function needsBuild(root) {
  let builtAt;
  try {
    builtAt = fs.statSync(path.join(root, 'dist', 'index.html')).mtimeMs;
  } catch {
    return true;
  }
  return INPUTS.some((input) => newestMtime(path.join(root, input)) > builtAt);
}

// Runs Vite with Electron's own Node, so no console window and no system Node are needed.
function build(root) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(root, 'node_modules', 'vite', 'bin', 'vite.js'), 'build'], {
      cwd: root,
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    const keep = (chunk) => {
      output = (output + chunk).slice(-4000);
    };
    child.stdout.on('data', keep);
    child.stderr.on('data', keep);
    child.on('error', reject);
    child.on('exit', (code) => {
      if (code === 0) resolve();
      else reject(new Error(output.trim() || `Сборка завершилась с кодом ${code}.`));
    });
  });
}

module.exports = { needsBuild, build };
