import { test, expect } from '@playwright/test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { buildCodexManagedBlock } from '../../launcher/core/apply.mjs';
import { installMacApp } from '../scripts/install-macos.mjs';
import freshBuild from '../electron/fresh-build.cjs';

function project() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orch-build-'));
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
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('macOS install replaces only our bundle and includes the standalone launcher', () => {
  test.skip(process.platform !== 'darwin');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'orch-install-'));
  const bundle = path.join(directory, 'AgentProfiles.app');
  const contents = path.join(bundle, 'Contents');
  const plist = path.join(contents, 'Info.plist');
  try {
    fs.mkdirSync(contents, { recursive: true });
    fs.writeFileSync(plist, JSON.stringify({ CFBundleIdentifier: 'org.example.other' }));
    expect(() => installMacApp(directory)).toThrow('другое приложение');
    expect(JSON.parse(fs.readFileSync(plist)).CFBundleIdentifier).toBe('org.example.other');
    fs.writeFileSync(plist, JSON.stringify({ CFBundleIdentifier: 'com.xopoko.AgentProfiles' }));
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
        env, input: '{"jsonrpc":"2.0","id":1,"method":"ping"}\n', encoding: 'utf8', timeout: 5000,
      });
      expect(JSON.parse(reply)).toEqual({ jsonrpc: '2.0', id: 1, result: {} });
    }
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
