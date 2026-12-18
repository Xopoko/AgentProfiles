import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const name = 'AgentProfiles';
export const identifier = 'com.xopoko.AgentProfiles';

// /Applications needs admin rights; a standard account installs into its own ~/Applications.
export function installDirectory(env = process.env) {
  if (env.AGENTPROFILES_INSTALL_DIR) return path.resolve(env.AGENTPROFILES_INSTALL_DIR);
  try {
    fs.accessSync('/Applications', fs.constants.W_OK);
    const target = path.join('/Applications', name + '.app');
    if (fs.existsSync(target)) fs.accessSync(target, fs.constants.W_OK);
    return '/Applications';
  } catch {
    return path.join(os.homedir(), 'Applications');
  }
}
const require = createRequire(import.meta.url);

function makeIcon(stage, output) {
  const icons = path.join(stage, name + '.iconset');
  fs.mkdirSync(icons);
  for (const size of [16, 32, 128, 256, 512]) {
    for (const scale of [1, 2]) {
      const pixels = String(size * scale);
      const file = `icon_${size}x${size}${scale === 2 ? '@2x' : ''}.png`;
      execFileSync('/usr/bin/sips', ['-s', 'format', 'png', '-z', pixels, pixels,
        path.join(root, 'assets/icon.svg'), '--out', path.join(icons, file)]);
    }
  }
  execFileSync('/usr/bin/iconutil', ['-c', 'icns', icons, '-o', output]);
}

function assemble(stage, bundle) {
  if (!fs.existsSync(path.join(root, 'dist', 'index.html'))) {
    throw new Error('Нет собранного интерфейса dist/index.html. Сначала выполните npm run build:ui.');
  }
  const electron = path.resolve(require('electron'), '../../..');
  execFileSync('/usr/bin/ditto', [electron, bundle]);
  const contents = path.join(bundle, 'Contents');
  const resources = path.join(contents, 'Resources');
  const plist = path.join(contents, 'Info.plist');
  const { version, main, type } = require('../package.json');
  fs.renameSync(path.join(contents, 'MacOS/Electron'), path.join(contents, 'MacOS', name));
  fs.unlinkSync(path.join(resources, 'default_app.asar'));
  fs.unlinkSync(path.join(resources, 'electron.icns'));
  execFileSync('/usr/bin/plutil', ['-remove', 'ElectronAsarIntegrity', plist]);
  // Only the interactive entry point should create a Dock tile.
  execFileSync('/usr/bin/plutil', ['-insert', 'LSUIElement', '-bool', 'true', plist]);
  for (const [key, value] of Object.entries({
    CFBundleName: name, CFBundleDisplayName: name, CFBundleExecutable: name,
    CFBundleIdentifier: identifier, CFBundleIconFile: name + '.icns',
    CFBundleVersion: version, CFBundleShortVersionString: version,
  })) {
    execFileSync('/usr/bin/plutil', ['-replace', key, '-string', value, plist]);
  }
  makeIcon(stage, path.join(resources, name + '.icns'));

  const app = path.join(resources, 'app');
  fs.mkdirSync(app);
  fs.writeFileSync(path.join(app, 'package.json'), JSON.stringify({ name, version, main, type }));
  for (const dir of ['dist', 'electron']) {
    fs.cpSync(path.join(root, dir), path.join(app, dir), { recursive: true });
  }
  // Vite bundles the window's translations. The main process needs only menus and core diagnostics.
  const localeDir = 'src/i18n/locales';
  fs.mkdirSync(path.join(app, localeDir), { recursive: true });
  for (const code of Object.keys(require('../electron/languages.json'))) {
    const file = path.join(localeDir, code + '.json');
    const messages = JSON.parse(fs.readFileSync(path.join(root, file), 'utf8'));
    const native = Object.entries(messages).filter(([key]) => /^(native|core)\./.test(key));
    fs.writeFileSync(path.join(app, file), JSON.stringify(Object.fromEntries(native)));
  }
  for (const file of ['core', 'runners', 'mcp.mjs']) {
    fs.cpSync(path.join(root, '../launcher', file), path.join(resources, 'launcher', file), { recursive: true });
  }
  execFileSync('/usr/bin/codesign', ['--force', '--deep', '--sign', '-', bundle]);
  execFileSync('/usr/bin/codesign', ['--verify', '--deep', '--strict', bundle]);
}

// Ask only the installed GUI to quit. The same executable also runs MCP servers as Node.
function quitIfRunning(target) {
  const script = `
    ObjC.import('AppKit');
    function run([id, target]) {
      const apps = ObjC.unwrap($.NSRunningApplication.runningApplicationsWithBundleIdentifier(id));
      const app = apps.find(item => Number(item.activationPolicy) === 0 && ObjC.unwrap(item.bundleURL.path) === target);
      if (!app) return 'closed';
      if (!app.terminate) throw new Error('AgentProfiles не удалось закрыть.');
      for (let i = 0; i < 300; i++) {
        if (app.terminated) return 'restart';
        $.NSRunLoop.currentRunLoop.runUntilDate($.NSDate.dateWithTimeIntervalSinceNow(0.1));
      }
      throw new Error('AgentProfiles не закрылся за 30 секунд. Установка отменена.');
    }
  `;
  return execFileSync('/usr/bin/osascript', ['-l', 'JavaScript', '-e', script, identifier, target],
    { encoding: 'utf8' }).trim() === 'restart';
}

export function installMacApp(directory) {
  fs.mkdirSync(directory, { recursive: true });
  const target = path.join(directory, name + '.app');
  const stage = fs.mkdtempSync(path.join(directory, '.' + name + '-'));
  const bundle = path.join(stage, name + '.app');
  const previous = path.join(stage, 'previous.app');
  let restart = false;
  try {
    if (fs.existsSync(target)) {
      const id = execFileSync('/usr/bin/plutil', ['-extract', 'CFBundleIdentifier', 'raw',
        path.join(target, 'Contents/Info.plist')], { encoding: 'utf8' }).trim();
      if (id !== identifier) throw new Error(`В ${target} находится другое приложение.`);
    }
    assemble(stage, bundle);
    restart = quitIfRunning(target);
    if (fs.existsSync(target)) fs.renameSync(target, previous);
    try {
      fs.renameSync(bundle, target);
    } catch (error) {
      if (fs.existsSync(previous)) fs.renameSync(previous, target);
      throw error;
    }
    console.log(`Установлено: ${target}`);
    fs.rmSync(previous, { recursive: true, force: true });
  } finally {
    // Also reopen the previous build if installation rolled back.
    if (restart && fs.existsSync(target)) execFileSync('/usr/bin/open', [target]);
    if (!fs.existsSync(previous)) fs.rmSync(stage, { recursive: true, force: true });
  }
  return restart;
}

// npm run install:mac: build the interface, then install the bundle.
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.platform !== 'darwin') {
    console.error('npm run install:mac работает только на macOS.');
    process.exit(1);
  }
  const { buildUi } = await import('./build.mjs');
  await buildUi();
  installMacApp(installDirectory());
}
