import { test, expect } from '@playwright/test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { buildCodexManagedBlock } from '../../launcher/core/apply.mjs';
import { identifier, installDirectory, installMacApp } from '../scripts/install-macos.mjs';
import freshBuild from '../electron/fresh-build.cjs';
import { profileDirectory } from '../electron/helpers.cjs';

test('uses the product name for new profiles and keeps existing sessions in place', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'profiles-'));
  try {
    const current = path.join(root, 'AgentProfiles');
    const legacy = path.join(root, 'Оркестрация');
    expect(profileDirectory(root)).toBe(current);
    fs.mkdirSync(legacy);
    expect(profileDirectory(root)).toBe(legacy);
    fs.mkdirSync(current);
    expect(profileDirectory(root)).toBe(current);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

function project() {
  const root = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'orch-build-')), 'app');
  fs.mkdirSync(path.join(root, 'src', 'nodes'), { recursive: true });
  fs.writeFileSync(path.join(root, 'src', 'nodes', 'Node.jsx'), 'export {}');
  fs.writeFileSync(path.join(root, 'index.html'), '<html></html>');
  return root;
}

function setTime(file, seconds) {
  fs.utimesSync(file, seconds, seconds);
}

function built(root, seconds) {
  fs.mkdirSync(path.join(root, 'dist'), { recursive: true });
  const index = path.join(root, 'dist', 'index.html');
  fs.writeFileSync(index, '<html></html>');
  setTime(index, seconds);
}

test('the interface is rebuilt only when it is missing or older than its sources', () => {
  const root = project();
  try {
    for (const file of ['src', 'src/nodes', 'src/nodes/Node.jsx', 'index.html']) setTime(path.join(root, file), 1000);
    expect(freshBuild.needsBuild(root)).toBe(true);

    built(root, 2000);
    expect(freshBuild.needsBuild(root)).toBe(false);

    setTime(path.join(root, 'src', 'nodes', 'Node.jsx'), 3000);
    expect(freshBuild.needsBuild(root)).toBe(true);

    built(root, 4000);
    setTime(path.join(root, 'src', 'nodes'), 5000);
    expect(freshBuild.needsBuild(root)).toBe(true);

    // Main-process and installer edits do not change the interface.
    built(root, 6000);
    for (const dir of ['electron', 'assets', 'scripts']) {
      fs.mkdirSync(path.join(root, dir));
      setTime(path.join(root, dir), 7000);
    }
    expect(freshBuild.needsBuild(root)).toBe(false);

    const shared = path.resolve(root, '../launcher/core/parallel.mjs');
    fs.mkdirSync(path.dirname(shared), { recursive: true });
    fs.writeFileSync(shared, 'export {}');
    setTime(shared, 7000);
    expect(freshBuild.needsBuild(root)).toBe(true);
  } finally {
    fs.rmSync(path.dirname(root), { recursive: true, force: true });
  }
});

test('npm run build and the launch rebuild never install the macOS app', () => {
  const app = path.resolve(import.meta.dirname, '..');
  const { scripts } = JSON.parse(fs.readFileSync(path.join(app, 'package.json'), 'utf8'));
  expect(scripts.build).toBe('node scripts/build.mjs');
  expect(scripts['install:mac']).toBe('node scripts/install-macos.mjs');
  // The launch rebuild runs the same script as npm run build.
  expect(fs.readFileSync(path.join(app, 'electron/fresh-build.cjs'), 'utf8')).toContain("'scripts', 'build.mjs'");
  expect(fs.readFileSync(path.join(app, 'scripts/build.mjs'), 'utf8')).not.toMatch(/install-macos|installMacApp/);
  expect(freshBuild.INPUTS).not.toEqual(expect.arrayContaining(['electron', 'scripts', '../launcher/core']));
});

test('macOS install goes to an explicit, shared or per-user Applications folder', () => {
  expect(installDirectory({ AGENTPROFILES_INSTALL_DIR: 'relative/Apps' })).toBe(path.resolve('relative/Apps'));
  let shared = false;
  try {
    fs.accessSync('/Applications', fs.constants.W_OK);
    const installed = '/Applications/AgentProfiles.app';
    if (fs.existsSync(installed)) fs.accessSync(installed, fs.constants.W_OK);
    shared = true;
  } catch {}
  expect(installDirectory({})).toBe(shared ? '/Applications' : path.join(os.homedir(), 'Applications'));
});

test('macOS install replaces only our bundle and includes the standalone launcher', () => {
  test.skip(process.platform !== 'darwin');
  test.slow();
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'orch-install-'));
  const bundle = path.join(directory, 'AgentProfiles.app');
  const contents = path.join(bundle, 'Contents');
  const plist = path.join(contents, 'Info.plist');
  try {
    fs.mkdirSync(contents, { recursive: true });
    fs.writeFileSync(plist, JSON.stringify({ CFBundleIdentifier: 'org.example.other' }));
    expect(() => installMacApp(directory)).toThrow('другое приложение');
    expect(JSON.parse(fs.readFileSync(plist)).CFBundleIdentifier).toBe('org.example.other');
    fs.writeFileSync(plist, JSON.stringify({ CFBundleIdentifier: identifier }));
    expect(installMacApp(directory)).toBe(false);
    expect(fs.readdirSync(directory)).toEqual(['AgentProfiles.app']);
    for (const file of ['MacOS/AgentProfiles', 'Resources/AgentProfiles.icns', 'Resources/app/dist/index.html',
      'Resources/launcher/core/index.mjs', 'Resources/launcher/mcp.mjs', 'Resources/launcher/runners/index.mjs']) {
      expect(fs.existsSync(path.join(contents, file))).toBe(true);
    }
    const language = JSON.parse(fs.readFileSync(path.join(contents, 'Resources/app/src/i18n/locales/fr.json'), 'utf8'));
    expect(language['native.view']).toBe('Présentation');
    expect(language['core.schemeVersion']).toBeTruthy();
    execFileSync('/usr/bin/codesign', ['--verify', '--deep', '--strict', bundle]);
    expect(execFileSync('/usr/bin/plutil', ['-extract', 'LSUIElement', 'raw', plist], { encoding: 'utf8' }).trim()).toBe('true');

    // Both new and cached commands must speak MCP even if the client drops its env table.
    const app = path.join(contents, 'MacOS/AgentProfiles');
    const server = path.join(contents, 'Resources/launcher/mcp.mjs');
    const block = buildCodexManagedBlock(app, server, '\n', true);
    const command = JSON.parse(block.match(/^command = (.+)$/m)[1]);
    const args = JSON.parse(block.match(/^args = (.+)$/m)[1]);
    expect(command).toBe('/usr/bin/env');
    expect(args).toEqual(['ELECTRON_RUN_AS_NODE=1', app, server, '--workspace-writers']);
    const env = { ...process.env, ORCHESTRATION_HOME: directory, ORCHESTRATION_TEST_DATA: path.join(directory, 'profile') };
    delete env.ELECTRON_RUN_AS_NODE;
    for (const [bin, argv] of [[command, args], [app, [server]]]) {
      const reply = execFileSync(bin, argv, {
        env, input: '{"jsonrpc":"2.0","id":1,"method":"ping"}\n', encoding: 'utf8', timeout: 20000,
      });
      expect(JSON.parse(reply)).toEqual({ jsonrpc: '2.0', id: 1, result: {} });
    }
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
