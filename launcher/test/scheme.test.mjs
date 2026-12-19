import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { setAppMessages } from '../core/messages.mjs';
import {
  loadScheme,
  readUsage,
  saveScheme,
  etagOf,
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
  it('uses desktop translations for validation and restores standalone messages', () => {
    const input = { version: 2, sources: [{ id: '$&/{id}', kind: 'unknown' }] };
    const original = validateScheme(input);
    try {
      setAppMessages({ 'core.sourceKindUnknown': 'Unknown source type for {id}.' });
      assert.ok(validateScheme(input).includes('Unknown source type for $&/{id}.'));
      assert.deepEqual(validateScheme(null), ['Схема должна быть объектом с version = 2.']);
    } finally {
      setAppMessages(null);
    }
    assert.deepEqual(validateScheme(input), original);
  });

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
      raw.constructor = { label: 'custom' };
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
      assert.deepEqual(second.scheme.constructor, raw.constructor);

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
      broken.subagents.levels[0].executors[0].bypassPermissions = 'false';
      const probs = validateScheme(broken);
      assert.ok(probs.some(p => /bypassPermissions/.test(p)));
      assert.ok(probs.some((p) => /sandbox/i.test(p)));
      assert.ok(probs.some((p) => /неизвестный источник/i.test(p)));
    } finally {
      await tmp.cleanup();
    }
  });

  it('refuses damaged marks and preserves metadata, estimates and unchanged files', async (t) => {
    const tmp = await makeTempHome();
    t.after(tmp.cleanup);
    const file = path.join(tmp.home, '.orchestration', 'usage.json');
    await fs.mkdir(path.dirname(file));
    for (const bad of ['{"sources":', '{"models":[]}', 'null']) {
      await fs.writeFile(file, bad);
      await assert.rejects(updateUsage(() => {}, tmp));
      assert.equal(await fs.readFile(file, 'utf8'), bad);
    }
    const original = { extra: 1, sources: { a: { exhaustedUntil: 10, estimated: true, lastResetAttempt: 2 } } };
    await fs.writeFile(file, JSON.stringify(original));
    await updateUsage(() => {}, tmp);
    assert.equal(await fs.readFile(file, 'utf8'), JSON.stringify(original));
    await Promise.all(['x', 'y'].map((key) => updateUsage((usage) => { usage.models[key] = 4; }, tmp)));
    assert.deepEqual(JSON.parse(await fs.readFile(file)), { ...original, models: { x: 4, y: 4 } });
    await updateUsage(async () => { await fs.writeFile(file + '.lock', 'replacement'); }, tmp);
    assert.equal(await fs.readFile(file + '.lock', 'utf8'), 'replacement');
  });

  it('retries a busy rename but refuses to overwrite an external edit', async (t) => {
    const tmp = await makeTempHome();
    t.after(tmp.cleanup);
    const file = path.join(tmp.home, '.orchestration', 'usage.json');
    const rename = fs.rename;
    let attempts = 0;
    t.mock.method(fs, 'rename', async (...args) => {
      if (++attempts === 1) throw Object.assign(new Error('busy'), { code: 'EPERM' });
      return rename(...args);
    });
    await updateUsage((usage) => { usage.models.x = 1; }, tmp);
    assert.equal(attempts, 2);
    await assert.rejects(updateUsage(async (usage) => {
      usage.models.x = 2;
      await fs.writeFile(file, '{"models":{"y":3}}');
    }, tmp), /изменился/);
    assert.deepEqual((await readUsage(tmp)).models, { y: 3 });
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
      assert.ok(badJson.problems.some((p) => /JSON/i.test(p.message)));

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
  it('protects the current Codex account by identity even when it is absent from the source list', async t => {
    const tmp = await makeTempHome();
    t.after(tmp.cleanup);
    tmp.env.CODEX_HOME = path.join(tmp.home, 'primary');
    const scheme = validScheme(tmp.home);
    scheme.sources.find(s => s.id === 'openai-main').name = 'Another account';
    await signIn(tmp.env.CODEX_HOME, 'shared');
    await signIn(path.join(tmp.home, 'second'), 'shared');
    const result = await saveScheme(scheme, 'none', tmp);
    assert.equal(result.status, 400);
    assert.match(result.error, /основной аккаунт/);
  });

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
      assert.match(sameAsMain.problems.join(' '), /основной аккаунт/);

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

describe('saving never loses someone else\'s change', () => {
  it('lets only one of two saves with the same etag through and returns the etag of the written bytes', async () => {
    const tmp = await makeTempHome();
    try {
      const scheme = validScheme(tmp.home);
      delete scheme.sources[0].resets;
      const first = await saveScheme(scheme, 'none', tmp);
      const a = structuredClone(scheme);
      const b = structuredClone(scheme);
      a.rules.guide = 'A';
      b.rules.guide = 'B';
      const results = await Promise.all([saveScheme(a, first.etag, tmp), saveScheme(b, first.etag, tmp)]);
      assert.deepEqual(results.map((r) => r.status).sort(), [200, 409]);
      const winner = results.find((r) => r.status === 200);
      const text = await fs.readFile(path.join(tmp.home, '.orchestration', 'scheme.json'), 'utf8');
      assert.equal(winner.etag, etagOf(text));
      assert.equal(JSON.parse(text).rules.guide, winner.scheme.rules.guide);
    } finally {
      await tmp.cleanup();
    }
  });

  it('does not replace a broken or newer scheme without force', async () => {
    const tmp = await makeTempHome();
    try {
      const schemeFile = path.join(tmp.home, '.orchestration', 'scheme.json');
      await fs.mkdir(path.dirname(schemeFile), { recursive: true });
      for (const [text, reason] of [['{not-json', 'unreadable'], ['{}', 'unknown-version'], ['{"version":"2"}', 'unknown-version'], ['{"version":3,"levels":[1]}', 'newer-version']]) {
        await fs.writeFile(schemeFile, text, 'utf8');
        const loaded = await loadScheme(tmp);
        assert.equal(loaded.readOnlyReason, reason);
        const refused = await saveScheme(loaded.scheme, loaded.etag, tmp);
        assert.deepEqual([refused.status, refused.readOnlyReason], [423, reason]);
        assert.equal(await fs.readFile(schemeFile, 'utf8'), text);
      }
      const loaded = await loadScheme(tmp);
      const forced = await saveScheme(loaded.scheme, loaded.etag, tmp, { force: true });
      assert.equal(forced.status, 200);
      assert.match(path.basename(forced.backup), /^scheme\.broken-\d{8}-\d{4}\.json$/);
      assert.equal(await fs.readFile(forced.backup, 'utf8'), '{"version":3,"levels":[1]}');
      assert.equal((await loadScheme(tmp)).readOnlyReason, undefined);
    } finally {
      await tmp.cleanup();
    }
  });

  it('drops null entries from lists on load and reports them', async () => {
    const tmp = await makeTempHome();
    try {
      const schemeFile = path.join(tmp.home, '.orchestration', 'scheme.json');
      await fs.mkdir(path.dirname(schemeFile), { recursive: true });
      await fs.writeFile(schemeFile, '{"version":2,"sources":[null],"subagents":{"levels":[{"id":"l1","executors":[null,7]}]}}');
      const loaded = await loadScheme(tmp);
      assert.equal(loaded.source, 'file');
      assert.deepEqual(loaded.scheme.sources, []);
      assert.deepEqual(loaded.scheme.subagents.levels[0].executors, []);
      assert.ok(loaded.problems.some((p) => p.includes('subagents.levels.l1.executors')));
    } finally {
      await tmp.cleanup();
    }
  });

  it('keeps the scheme when applying fails and applies it on the next save', async () => {
    const tmp = await makeTempHome();
    try {
      const settingsPath = path.join(tmp.home, '.claude', 'settings.json');
      await fs.mkdir(path.dirname(settingsPath), { recursive: true });
      await fs.writeFile(settingsPath, '{broken');
      const scheme = validScheme(tmp.home);
      delete scheme.sources[0].resets;
      scheme.orchestrators[0].models = [{ model: 'claude-opus-5-5' }];
      const first = await saveScheme(scheme, 'none', tmp);
      assert.equal(first.status, 200);
      assert.match(first.applyError, /не применены/);
      const text = await fs.readFile(path.join(tmp.home, '.orchestration', 'scheme.json'), 'utf8');
      assert.equal(first.etag, etagOf(text));

      await fs.writeFile(settingsPath, '{}');
      scheme.rules.guide = 'Next edit.';
      const second = await saveScheme(scheme, first.etag, tmp);
      assert.equal(second.status, 200);
      assert.equal(second.applyError, undefined);
      assert.equal(JSON.parse(await fs.readFile(settingsPath, 'utf8')).model, 'claude-opus-5-5');
    } finally {
      await tmp.cleanup();
    }
  });

  it('does not reapply Claude on every save while only Codex fails', async () => {
    const tmp = await makeTempHome();
    try {
      const settingsPath = path.join(tmp.home, '.claude', 'settings.json');
      const tomlPath = path.join(tmp.home, '.codex', 'config.toml');
      await fs.mkdir(path.dirname(tomlPath), { recursive: true });
      await fs.writeFile(tomlPath, '[mcp_servers.orchestration]\ncommand = "node"\n');
      const scheme = validScheme(tmp.home);
      delete scheme.sources[0].resets;
      scheme.orchestrators[1].off = false;
      scheme.orchestrators[0].models = [{ model: 'claude-opus-5-5' }];
      const first = await saveScheme(scheme, 'none', tmp);
      assert.match(first.applyError, /orchestration/);
      assert.equal(JSON.parse(await fs.readFile(settingsPath, 'utf8')).model, 'claude-opus-5-5');

      await fs.writeFile(settingsPath, '{"model":"claude-sonnet-5-5"}');
      scheme.rules.guide = 'Next edit.';
      const second = await saveScheme(scheme, first.etag, tmp);
      assert.match(second.applyError, /orchestration/);
      assert.equal(JSON.parse(await fs.readFile(settingsPath, 'utf8')).model, 'claude-sonnet-5-5');

      await fs.writeFile(tomlPath, '');
      scheme.rules.guide = 'Third edit.';
      const third = await saveScheme(scheme, second.etag, tmp);
      assert.equal(third.applyError, undefined);
      assert.match(await fs.readFile(tomlPath, 'utf8'), /^model = "gpt-6\.2-astra"/m);
      assert.equal(JSON.parse(await fs.readFile(settingsPath, 'utf8')).model, 'claude-sonnet-5-5');
    } finally {
      await tmp.cleanup();
    }
  });
});
