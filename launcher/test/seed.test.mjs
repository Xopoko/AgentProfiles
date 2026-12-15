import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  loadScheme,
  parseClaudeMdRules,
  parseRegEnvironment,
  planFromCodexAuth,
  seedScheme,
  validateScheme,
} from '../core/index.mjs';

function makeFakeJwt(claims) {
  const header = Buffer.from(JSON.stringify({ alg: 'none' })).toString('base64url');
  const body = Buffer.from(JSON.stringify(claims)).toString('base64url');
  return `${header}.${body}.sig`;
}

describe('seedScheme, CLAUDE.md rules, and helpers', () => {
  it('seeds a valid v2 scheme from settings.json env, userEnv, ProfileStore homes, config.toml, and CLAUDE.md', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'orch-seed-'));
    try {
      const localAppData = path.join(dir, 'AppData', 'Local');
      const secondHome = path.join(localAppData, 'ProfileStore', 'codex-homes', 'second');
      const mainHome = path.join(localAppData, 'ProfileStore', 'codex-homes', 'account-2');
      const extraHome = path.join(localAppData, 'ProfileStore', 'codex-homes', 'spare');
      const codexHome = path.join(dir, '.codex');
      const claudeDir = path.join(dir, '.claude');

      await Promise.all([
        fs.mkdir(secondHome, { recursive: true }),
        fs.mkdir(mainHome, { recursive: true }),
        fs.mkdir(extraHome, { recursive: true }),
        fs.mkdir(codexHome, { recursive: true }),
        fs.mkdir(claudeDir, { recursive: true }),
      ]);

      await fs.writeFile(
        path.join(claudeDir, 'settings.json'),
        JSON.stringify({
          env: {
            CODEX_SUBAGENTS_SANDBOX: 'full-access',
            CODEX_SUBAGENTS_MODEL: 'gpt-6.2-sol',
            CODEX_SUBAGENTS_EFFORT: 'xhigh',
          },
        }),
        'utf8',
      );

      await fs.writeFile(
        path.join(codexHome, 'config.toml'),
        'model = "gpt-6.1-terra"\nmodel_reasoning_effort = "ultra"\n\n[agents]\ndefault_subagent_model = "gpt-6.2-sol"\n',
        'utf8',
      );

      await fs.writeFile(
        path.join(claudeDir, 'CLAUDE.md'),
        [
          '# Intro',
          'General rules.',
          '',
          '# Сабагенты',
          '',
          'Общее описание оркестрации.',
          '',
          '- Выбирай модель по задаче:',
          '  - `gpt-6.1-terra` — всё, что только читает. Effort `medium`, для сверки `high`.',
          '  - `qwen4` — локальная модель. Effort `low`, `high` или `xhigh`.',
          '  - `gpt-6.2-sol` — пишет код. Effort: `medium` — простые правки, `high` (по умолчанию) — обычная реализация.',
          '- Проверяй diff сам.',
          '',
          '# Следующий раздел',
          'Не должен попасть.',
        ].join('\n'),
        'utf8',
      );

      const scheme = await seedScheme({
        home: dir,
        env: { USERPROFILE: dir, LOCALAPPDATA: localAppData },
        userEnv: {
          CODEX_SUBAGENTS_ACCOUNTS: `Second=${secondHome};Main=${mainHome}`,
          // Even if Main is listed in RESET_ACCOUNTS, seedScheme must never mark Main with resets: true
          CODEX_SUBAGENTS_RESET_ACCOUNTS: 'Second,Main',
        },
      });

      assert.deepEqual(validateScheme(scheme), []);
      assert.equal(scheme.version, 2);
      assert.equal(scheme.subagents.enabled, true);
      assert.equal(scheme.subagents.sandbox, 'full-access');

      // Sources: Second (resets:true), Main (no resets), spare (off:true), openai-own, anthropic, google, github, strata, openrouter
      const secondSrc = scheme.sources.find((s) => s.id === 'openai-second');
      const mainSrc = scheme.sources.find((s) => s.id === 'openai-main');
      const spareSrc = scheme.sources.find((s) => s.id === 'openai-spare');
      const ownSrc = scheme.sources.find((s) => s.id === 'openai-own');
      assert.equal(secondSrc.resets, true);
      assert.equal(mainSrc.resets, undefined);
      assert.equal(spareSrc.off, true);
      assert.equal(ownSrc.home, codexHome);

      // Orchestrators
      const claudeOrch = scheme.orchestrators.find((o) => o.id === 'claude');
      const codexOrch = scheme.orchestrators.find((o) => o.id === 'codex');
      assert.deepEqual(
        claudeOrch.models.filter((m) => !m.off).map((m) => m.model),
        ['claude-fable-5-2', 'claude-opus-5-5', 'claude-sonnet-5-5'],
      );
      assert.equal(claudeOrch.models.find((m) => m.model === 'claude-haiku-5-5').off, true);
      assert.equal(codexOrch.off, true);
      assert.equal(codexOrch.source, 'openai-own');
      assert.deepEqual(codexOrch.models, [{ model: 'gpt-6.1-terra', effort: 'ultra' }]);

      // Levels: l1 (Second, Main), l2 (agy, copilot), l3 (qwen), l4 (claude-writers, claude-local)
      assert.equal(scheme.subagents.levels.length, 4);
      assert.deepEqual(
        scheme.subagents.levels[0].executors.map((e) => [e.id, e.model, e.effort, e.clean]),
        [
          ['codex-second', 'gpt-6.2-sol', 'xhigh', true],
          ['codex-main', 'gpt-6.2-sol', 'xhigh', true],
        ],
      );
      assert.deepEqual(
        scheme.subagents.levels[1].executors.map((e) => [e.id, e.model]),
        [
          ['agy', 'gemini-4-neon-high'],
          ['copilot', 'auto'],
        ],
      );
      assert.deepEqual(
        scheme.subagents.levels[2].executors.map((e) => [e.id, e.source, e.model]),
        [['qwen', 'strata', 'qwen4']],
      );
      assert.deepEqual(
        scheme.subagents.levels[3].executors.map((e) => [e.id, e.tasks, e.model]),
        [
          ['claude-writers', 'writers', 'claude-sonnet-5-5'],
          ['claude-local', 'read-only', 'local'],
        ],
      );

      // Rules parsed from CLAUDE.md
      assert.deepEqual(
        scheme.rules.models.map((r) => [r.model, r.effort]),
        [
          ['gpt-6.1-terra', 'medium'],
          ['qwen4', 'low'],
          ['gpt-6.2-sol', 'high'],
        ],
      );
      assert.ok(scheme.rules.guide.includes('Общее описание оркестрации.'));
      assert.ok(scheme.rules.guide.includes('Проверяй diff сам.'));
      assert.ok(!scheme.rules.guide.includes('`gpt-6.1-terra` —'));
      assert.ok(!scheme.rules.guide.includes('Не должен попасть.'));
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('defaults to the current Codex home, with discovered homes off and resets only by explicit opt-in', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'orch-seed-default-'));
    try {
      const homes = path.join(dir, 'ProfileStore', 'codex-homes');
      const mainHome = path.join(homes, 'account-2');
      const secondHome = path.join(homes, 'second');
      const codexHome = path.join(dir, '.codex');
      for (const home of [mainHome, secondHome, codexHome]) await fs.mkdir(home, { recursive: true });
      const optsFor = (env = {}) => ({ home: dir, env: { LOCALAPPDATA: dir, ...env }, userEnv: {} });
      const seed = async (env) => {
        const scheme = await seedScheme(optsFor(env));
        assert.deepEqual(validateScheme(scheme), []);
        return {
          scheme,
          openai: scheme.sources
            .filter((s) => s.vendor === 'openai')
            .map((s) => [s.name, s.home, !s.off, s.resets === true]),
          executors: scheme.subagents.levels[0].executors.map((e) => [e.id, e.source]),
        };
      };

      const fresh = await seed();
      assert.deepEqual(fresh.openai, [
        ['Codex', codexHome, true, false],
        ['Main', mainHome, false, false],
        ['Second', secondHome, false, false],
      ]);
      assert.deepEqual(fresh.executors, [['codex-codex', 'openai-own']]);

      // An explicit opt-in survives on a home that is off, but never for Main.
      const optedIn = await seed({ CODEX_SUBAGENTS_RESET_ACCOUNTS: 'Second,Main' });
      assert.deepEqual(optedIn.openai.map((s) => s[3]), [false, false, true]);

      // Explicit accounts are kept, without an implied reset for Second.
      const explicit = await seed({ CODEX_SUBAGENTS_ACCOUNTS: `Second=${secondHome}` });
      assert.deepEqual(explicit.executors, [['codex-second', 'openai-second']]);
      assert.deepEqual(explicit.openai[0], ['Second', secondHome, true, false]);

      // Main keeps its protected name when it is the current home.
      const onMain = await seed({ CODEX_HOME: mainHome, CODEX_SUBAGENTS_RESET_ACCOUNTS: 'Codex,Main' });
      assert.deepEqual(onMain.openai, [
        ['Main', mainHome, true, false],
        ['Second', secondHome, false, false],
      ]);

      // A saved scheme wins over the defaults.
      const saved = structuredClone(explicit.scheme);
      saved.sources[0].resets = true;
      await fs.mkdir(path.join(dir, '.orchestration'));
      await fs.writeFile(path.join(dir, '.orchestration', 'scheme.json'), JSON.stringify(saved), 'utf8');
      const loaded = await loadScheme(optsFor());
      assert.equal(loaded.source, 'file');
      assert.deepEqual(loaded.scheme, saved);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('respects custom fallback order and disabled fallbacks in seedScheme', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'orch-seed-fb-'));
    try {
      const scheme = await seedScheme({
        home: dir,
        env: {
          USERPROFILE: dir,
          CODEX_SUBAGENTS_FALLBACK: 'copilot,claude',
          CODEX_SUBAGENTS_COPILOT_MODEL: 'gpt-6-mini',
          CODEX_SUBAGENTS_CLAUDE_MODEL: 'claude-opus-5-5',
          CODEX_SUBAGENTS_CLAUDE_CHAIN: 'off',
        },
        userEnv: {},
      });

      const l2 = scheme.subagents.levels[1].executors;
      assert.equal(l2[0].id, 'copilot');
      assert.equal(l2[0].model, 'gpt-6-mini');
      assert.equal(l2[0].off, undefined);
      assert.equal(l2[1].id, 'agy');
      assert.equal(l2[1].off, true);

      const claudeOrch = scheme.orchestrators.find((o) => o.id === 'claude');
      assert.ok(claudeOrch.models.every((m) => m.off === true));
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('decodes ChatGPT plan from auth.json id_token and parses reg.exe output', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'orch-auth-'));
    try {
      await fs.writeFile(
        path.join(dir, 'auth.json'),
        JSON.stringify({
          tokens: {
            id_token: makeFakeJwt({
              'https://api.openai.com/auth': { chatgpt_plan_type: 'pro' },
            }),
          },
        }),
        'utf8',
      );
      assert.equal(await planFromCodexAuth(dir), 'Pro');

      const regOut = [
        '',
        'HKEY_CURRENT_USER\\Environment',
        '    CODEX_SUBAGENTS_ACCOUNTS    REG_SZ    Second=C:\\second;Main=C:\\main',
        '    MY_PATH    REG_EXPAND_SZ    %USERPROFILE%\\bin',
      ].join('\r\n');
      const parsed = parseRegEnvironment(regOut, { USERPROFILE: 'C:\\Users\\test' });
      assert.equal(parsed.CODEX_SUBAGENTS_ACCOUNTS, 'Second=C:\\second;Main=C:\\main');
      assert.equal(parsed.MY_PATH, 'C:\\Users\\test\\bin');

      assert.deepEqual(parseClaudeMdRules('# Other\ntext'), { guide: '', models: [] });
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});
