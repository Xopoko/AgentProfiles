import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { checkUpdates, isNewer, updateAgent } from '../core/index.mjs';

async function machine() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'orch-updates-'));
  const appData = path.join(dir, 'AppData', 'Roaming');
  const npmDir = path.join(appData, 'npm');
  const pkgDir = path.join(npmDir, 'node_modules', '@openai', 'codex');
  await fs.mkdir(pkgDir, { recursive: true });
  await fs.writeFile(path.join(pkgDir, 'package.json'), JSON.stringify({ version: '0.174.0' }), 'utf8');
  const updaterDir = path.join(dir, '.gemini', 'antigravity-cli', 'updater');
  await fs.mkdir(updaterDir, { recursive: true });
  await fs.writeFile(
    path.join(updaterDir, 'update_status.json'),
    JSON.stringify({ success: false, message: 'Download failed.' }),
    'utf8',
  );
  const bins = {
    codex: path.join(npmDir, 'codex.cmd'),
    copilot: path.join(dir, 'GitHubCopilotCLI', 'copilot.exe'),
    agy: path.join(dir, 'agy', 'agy.exe'),
  };
  const calls = [];
  const runCommand = async (cmd, args) => {
    calls.push([path.basename(cmd), ...args]);
    if (cmd === 'where.exe') {
      return bins[args[0]] ? { stdout: bins[args[0]] + '\n', stderr: '', exitCode: 0 } : { stdout: '', stderr: '', exitCode: 1 };
    }
    if (cmd === 'npm.cmd' && args[0] === 'view') return { stdout: '0.177.3\n', stderr: '', exitCode: 0 };
    if (cmd === bins.copilot && args[0] === 'version') {
      return { stdout: 'GitHub Copilot CLI 1.0.124\n\nUpdate available: 1.0.125\n', stderr: '', exitCode: 0 };
    }
    if (cmd === bins.agy && args[0] === '--version') return { stdout: '1.5.29\n', stderr: '', exitCode: 0 };
    return { stdout: 'done\n', stderr: '', exitCode: 0 };
  };
  const opts = {
    home: dir,
    platform: 'win32',
    env: { USERPROFILE: dir, APPDATA: appData, LOCALAPPDATA: path.join(dir, 'AppData', 'Local') },
    userEnv: {},
    runCommand,
  };
  return { dir, opts, calls, bins };
}

describe('agent updates', () => {
  it('reports failed probes and unparseable versions', async (t) => {
    const { dir, opts } = await machine();
    t.after(() => fs.rm(dir, { recursive: true, force: true }));
    const run = opts.runCommand;
    opts.runCommand = (cmd, args) => cmd === 'where.exe' ? run(cmd, args)
      : { stdout: 'unknown', stderr: 'offline', exitCode: cmd === 'npm.cmd' ? 1 : 0 };
    const updates = await checkUpdates(opts);
    assert.equal(updates.codex.error, 'offline');
    assert.match(updates.copilot.error, /версию/);
  });

  it('compares versions by number', () => {
    assert.equal(isNewer('0.177.3', 'codex-cli 0.174.0'), true);
    assert.equal(isNewer('1.0.9', '1.0.10'), false);
    assert.equal(isNewer('2.1.346', '2.1.346 (Claude Code)'), false);
    assert.equal(isNewer(null, '1.0.0'), false);
  });

  it('finds npm and self-updating installs that are behind and updates each its own way', async () => {
    const { dir, opts, calls, bins } = await machine();
    try {
      const updates = await checkUpdates(opts);
      assert.deepEqual(updates.codex, { installed: true, via: 'npm', current: '0.174.0', latest: '0.177.3', available: true });
      assert.equal(updates.copilot.available, true);
      assert.equal(updates.copilot.latest, '1.0.125');
      assert.equal(updates.antigravity.available, true);
      assert.equal(updates.antigravity.note, 'Download failed.');
      assert.deepEqual(updates['claude-code'], { installed: false, available: false });

      calls.length = 0;
      assert.deepEqual(await updateAgent('codex', opts), { ok: true, output: 'done' });
      assert.deepEqual(await updateAgent('copilot', opts), { ok: true, output: 'done' });
      assert.deepEqual(
        calls.filter(([cmd]) => cmd !== 'where.exe'),
        [
          ['npm.cmd', 'install', '-g', '@openai/codex@latest'],
          [path.basename(bins.copilot), 'update'],
        ],
      );
      assert.equal((await updateAgent('opencode', opts)).ok, false);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});
