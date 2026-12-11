import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  loadScheme,
  readUsage,
  saveScheme,
  updateUsage,
  validateScheme,
} from '../core/index.mjs';

async function makeTempHome() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'orch-scheme-'));
  return {
    home: dir,
    env: { USERPROFILE: dir, LOCALAPPDATA: path.join(dir, 'AppData', 'Local') },
    userEnv: {},
    cleanup: () => fs.rm(dir, { recursive: true, force: true }),
  };
}

function validScheme(home) {
  return {
    version: 2,
    sources: [
      { id: 'openai-second', kind: 'subscription', vendor: 'openai', name: 'Second', home: path.join(home, 'second'), resets: true },
      { id: 'openai-main', kind: 'subscription', vendor: 'openai', name: 'Main', home: path.join(home, 'main') },
      { id: 'openai-own', kind: 'subscription', vendor: 'openai', name: 'Codex', home: path.join(home, '.codex') },
      { id: 'anthropic', kind: 'subscription', vendor: 'anthropic', name: 'Claude' },
    ],
    orchestrators: [
      { id: 'claude', agent: 'claude-code', source: 'anthropic', models: [{ model: 'claude-fable-5-2' }] },
      { id: 'codex', agent: 'codex', source: 'openai-own', models: [{ model: 'gpt-6.2-astra', effort: 'high' }], off: true },
    ],
    subagents: {
      enabled: true,
      sandbox: 'full-access',
      levels: [
        {
          id: 'l1',
          executors: [
            { id: 'codex-second', agent: 'codex', source: 'openai-second', model: 'gpt-6.2-sol', effort: 'xhigh', clean: true },
          ],
        },
      ],
    },
    rules: {
      guide: 'Use subagents.',
      models: [{ model: 'gpt-6.2-sol', effort: 'high', when: 'Multi-file edits.' }],
    },
  };
}

describe('scheme load, validate, save, and usage locking', () => {
  it('loads seeded scheme with etag=none when scheme.json does not exist', async () => {
    const tmp = await makeTempHome();
    try {
      const loaded = await loadScheme(tmp);
      assert.equal(loaded.source, 'seed');
      assert.equal(loaded.etag, 'none');
      assert.deepEqual(loaded.problems, []);
      assert.equal(loaded.scheme.version, 2);
    } finally {
      await tmp.cleanup();
    }
  });

  it('saves atomically, preserves unknown keys, and rejects stale etags with 409', async () => {
    const tmp = await makeTempHome();
    try {
      const scheme = validScheme(tmp.home);
      await signIn(path.join(tmp.home, 'second'), 'acc-second');
      scheme.customTopMeta = { layout: 'compact' };
      scheme.sources[0].extraBadge = 'fast';

      const first = await saveScheme(scheme, 'none', tmp);
      assert.equal(first.status, 200);
      assert.equal(first.source, 'file');
      assert.notEqual(first.etag, 'none');
      assert.deepEqual(first.scheme.customTopMeta, { layout: 'compact' });
      assert.equal(first.scheme.sources[0].extraBadge, 'fast');

      // Externally add another unknown top-level key directly to scheme.json
      const schemeFile = path.join(tmp.home, '.orchestration', 'scheme.json');
      const raw = JSON.parse(await fs.readFile(schemeFile, 'utf8'));
      raw.externalUiState = { zoom: 1.25 };
      await fs.writeFile(schemeFile, JSON.stringify(raw, null, 2) + '\n', 'utf8');

      // Saving with the old etag returns 409 and the fresh file
      const conflict = await saveScheme(scheme, first.etag, tmp);
      assert.equal(conflict.status, 409);
      assert.equal(conflict.source, 'file');
      assert.deepEqual(conflict.scheme.externalUiState, { zoom: 1.25 });

      // Saving with the fresh etag preserves the external unknown key even if not in submitted object
      const second = await saveScheme(validScheme(tmp.home), conflict.etag, tmp);
      assert.equal(second.status, 200);
      assert.deepEqual(second.scheme.externalUiState, { zoom: 1.25 });

      // Ensure no leftover .tmp files remain in ~/.orchestration
      const files = await fs.readdir(path.join(tmp.home, '.orchestration'));
      assert.ok(!files.some((f) => f.endsWith('.tmp')));
    } finally {
      await tmp.cleanup();
    }
  });

  it('returns 400 with Russian problems for invalid schemes and blocks resets:true on Main', async () => {
    const tmp = await makeTempHome();
    try {
      const badVersion = await saveScheme({ version: 1 }, 'none', tmp);
      assert.equal(badVersion.status, 400);
      assert.ok(badVersion.problems[0].includes('version = 2'));

      // Main account with resets: true (by name)
      const mainResets = validScheme(tmp.home);
      mainResets.sources.find((s) => s.id === 'openai-main').resets = true;
      const res1 = await saveScheme(mainResets, 'none', tmp);
      assert.equal(res1.status, 400);
      assert.ok(res1.problems.some((p) => /Main/i.test(p) && /resets/i.test(p)));

      // Main account case-insensitive
      const mainLower = validScheme(tmp.home);
      const mainSrc = mainLower.sources.find((s) => s.id === 'openai-main');
      mainSrc.name = 'main';
      mainSrc.resets = true;
      assert.ok(validateScheme(mainLower).some((p) => /Main/i.test(p)));

      // Unknown source reference & bad sandbox
      const broken = validScheme(tmp.home);
      broken.subagents.sandbox = 'yolo';
      broken.subagents.levels[0].executors[0].source = 'nonexistent';
      const probs = validateScheme(broken);
      assert.ok(probs.some((p) => /sandbox/i.test(p)));
      assert.ok(probs.some((p) => /неизвестный источник/i.test(p)));
    } finally {
      await tmp.cleanup();
    }
  });

  it('updates usage.json under lock and recovers from a stale lock older than 10s', async () => {
    const tmp = await makeTempHome();
    try {
      const orchDir = path.join(tmp.home, '.orchestration');
      await fs.mkdir(orchDir, { recursive: true });
      const lockPath = path.join(orchDir, 'usage.json.lock');
      await fs.writeFile(lockPath, 'stale', 'utf8');
      const oldTime = new Date(Date.now() - 20_000);
      await fs.utimes(lockPath, oldTime, oldTime);

      const updated = await updateUsage((u) => {
        u.sources['openai-second'] = { exhaustedUntil: 1797515176000 };
        return u;
      }, tmp);

      assert.equal(updated.sources['openai-second'].exhaustedUntil, 1797515176000);
      const reread = await readUsage(tmp);
      assert.equal(reread.sources['openai-second'].exhaustedUntil, 1797515176000);
      await assert.rejects(fs.stat(lockPath));
    } finally {
      await tmp.cleanup();
    }
  });

  it('falls back to seed with Russian problems when scheme.json is corrupt or wrong version', async () => {
    const tmp = await makeTempHome();
    try {
      const orchDir = path.join(tmp.home, '.orchestration');
      await fs.mkdir(orchDir, { recursive: true });
      await fs.writeFile(path.join(orchDir, 'scheme.json'), '{not-json', 'utf8');

      const badJson = await loadScheme(tmp);
      assert.equal(badJson.source, 'seed');
      assert.notEqual(badJson.etag, 'none');
      assert.ok(badJson.problems.some((p) => /JSON/i.test(p)));

      await fs.writeFile(path.join(orchDir, 'scheme.json'), '{"version":1}', 'utf8');
      const wrongVer = await loadScheme(tmp);
      assert.equal(wrongVer.source, 'seed');
      assert.ok(wrongVer.problems.some((p) => /version = 2/.test(p)));
    } finally {
      await tmp.cleanup();
    }
  });
});

async function signIn(codexHome, accountId) {
  await fs.mkdir(codexHome, { recursive: true });
  await fs.writeFile(path.join(codexHome, 'auth.json'), JSON.stringify({ tokens: { account_id: accountId } }));
}

describe('resets follow the account, not the name', () => {
  it('refuses resets on a source signed in to Main and on a source whose account is unknown', async () => {
    const tmp = await makeTempHome();
    try {
      const scheme = validScheme(tmp.home);
      const main = path.join(tmp.home, 'main');
      const own = path.join(tmp.home, 'own');
      await signIn(path.join(tmp.home, 'second'), 'acc-second');
      await signIn(main, 'acc-main');
      await signIn(own, 'acc-main');
      const byId = (id) => scheme.sources.find((s) => s.id === id);
      Object.assign(byId('openai-main'), { name: 'Main', home: main });
      Object.assign(byId('openai-own'), { name: 'Codex', home: own, resets: true });
      const sameAsMain = await saveScheme(scheme, 'none', tmp);
      assert.equal(sameAsMain.status, 400);
      assert.match(sameAsMain.problems.join(' '), /тот же аккаунт, что Main/);

      scheme.sources.find((s) => s.id === 'openai-own').resets = false;
      await fs.rm(path.join(tmp.home, 'second', 'auth.json'));
      const unknown = await saveScheme(scheme, 'none', tmp);
      assert.equal(unknown.status, 400);
      assert.match(unknown.problems.join(' '), /Не удалось узнать аккаунт источника «Second»/);
    } finally {
      await tmp.cleanup();
    }
  });
});
