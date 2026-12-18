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
  saveScheme,
  seedScheme,
  validateScheme,
} from '../core/index.mjs';

function makeFakeJwt(claims) {
  const header = Buffer.from(JSON.stringify({ alg: 'none' })).toString('base64url');
  const body = Buffer.from(JSON.stringify(claims)).toString('base64url');
  return `${header}.${body}.sig`;
}

describe('seedScheme, CLAUDE.md rules, and helpers', () => {
  async function fresh(t) {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'orch-seed-'));
    t.after(() => fs.rm(home, { recursive: true, force: true }));
    return { home, env: { HOME: home }, userEnv: {} };
  }

  it('saves a neutral first scheme without taking over either CLI', async t => {
    const ctx = await fresh(t);
    const file = path.join(ctx.home, '.claude', 'settings.json');
    await fs.mkdir(path.dirname(file));
    const original = JSON.stringify({ env: { ANTHROPIC_BASE_URL: 'http://localhost:8796' } });
    await fs.writeFile(file, original);
    const { scheme, source, etag } = await loadScheme(ctx);
    assert.equal(source, 'seed');
    assert.deepEqual(validateScheme(scheme), []);
    assert.deepEqual(scheme.sources.map(s => s.vendor), ['openai', 'anthropic']);
    assert.ok(scheme.orchestrators.every(lead => lead.off && !lead.models.length));
    assert.deepEqual(scheme.subagents.levels.flatMap(l => l.executors.map(e => e.model)), ['config']);
    const saved = await saveScheme(scheme, etag, ctx);
    assert.equal(saved.status, 200);
    assert.equal(saved.applyError, undefined);
    assert.equal(await fs.readFile(file, 'utf8'), original);
    await assert.rejects(fs.stat(path.join(ctx.home, '.codex')), { code: 'ENOENT' });
    ctx.env.CODEX_SUBAGENTS_MODEL = 'ignored-after-save';
    assert.deepEqual((await loadScheme(ctx)).scheme, scheme);
  });

  it('can connect Codex with no existing config and leaves the CLI model unset', async t => {
    const ctx = await fresh(t);
    ctx.env.ORCHESTRATION_HOME = path.join(ctx.home, 'custom state');
    const scheme = await seedScheme(ctx);
    const lead = scheme.orchestrators.find(o => o.agent === 'codex');
    lead.off = false;
    lead.models.push({ model: 'config' });
    const saved = await saveScheme(scheme, 'none', ctx);
    assert.equal(saved.status, 200);
    assert.equal(saved.applyError, undefined);
    const text = await fs.readFile(path.join(ctx.home, '.codex', 'config.toml'), 'utf8');
    assert.match(text, /\[mcp_servers\.orchestration\]/);
    const args = JSON.parse(text.match(/^args = (.+)$/m)[1]);
    assert.deepEqual(args.slice(-2), ['--orchestration-home', ctx.env.ORCHESTRATION_HOME]);
    assert.doesNotMatch(text, /^model\s*=/m);
  });

  it('discovers profiles only by opt-in, keeps them off and protects the active one', async t => {
    const ctx = await fresh(t);
    const profiles = path.join(ctx.home, 'profiles');
    const active = path.join(profiles, 'Work');
    const other = path.join(profiles, 'Test');
    await Promise.all([active, other].map(p => fs.mkdir(p, { recursive: true })));
    Object.assign(ctx.env, { CODEX_HOME: active, CODEX_SUBAGENTS_RESET_ACCOUNTS: 'Work' });
    ctx.env.AGENTPROFILES_CODEX_HOMES = 'profiles';
    assert.equal((await seedScheme(ctx)).sources.filter(s => s.vendor === 'openai').length, 1);
    ctx.env.AGENTPROFILES_CODEX_HOMES = profiles;
    const scheme = await seedScheme(ctx);
    const accounts = scheme.sources.filter(s => s.vendor === 'openai');
    assert.deepEqual(accounts.map(s => [s.name, !!s.off, !!s.resets]), [['Work', false, false], ['Test', true, false]]);
    assert.equal(scheme.subagents.levels[0].executors.length, 1);
    await fs.writeFile(path.join(active, 'config.toml'), 'profile = "fast"\nmodel = "top"\n[profiles.fast]\nmodel = "active"\nmodel_reasoning_effort = "high"');
    await fs.writeFile(path.join(other, 'config.toml'), 'model = "other"\nmodel_reasoning_effort = "unrecognized"');
    ctx.env.CODEX_SUBAGENTS_ACCOUNTS = 'A=' + other + ';B=' + active;
    const explicit = await seedScheme(ctx);
    assert.deepEqual(validateScheme(explicit), []);
    assert.deepEqual(explicit.subagents.levels[0].executors.map(e => [e.model, e.effort]), [['other', undefined], ['active', 'high']]);
  });

  it('honors explicit provider order, settings precedence, chain and sandbox on import', async t => {
    const ctx = await fresh(t);
    const dir = path.join(ctx.home, 'claude');
    await fs.mkdir(dir);
    ctx.env.CLAUDE_CONFIG_DIR = dir;
    ctx.env.CODEX_SUBAGENTS_MODEL = 'env';
    ctx.userEnv = { CODEX_SUBAGENTS_MODEL: 'registry', CODEX_SUBAGENTS_EFFORT: 'low' };
    await fs.writeFile(path.join(dir, 'settings.json'), JSON.stringify({ env: {
      CODEX_SUBAGENTS_MODEL: 'preferred', CODEX_SUBAGENTS_SANDBOX: 'read-only',
      CODEX_SUBAGENTS_FALLBACK: 'copilot,claude,copilot', CODEX_SUBAGENTS_CLAUDE_CHAIN: 'opus,sonnet',
    } }));
    await fs.writeFile(path.join(dir, 'CLAUDE.md'), '## Subagents\nChoose carefully\n- `org/model` - effort `medium`\n## Other\nignore');
    const scheme = await seedScheme(ctx);
    assert.deepEqual(validateScheme(scheme), []);
    assert.equal(scheme.subagents.sandbox, 'read-only');
    const cards = scheme.subagents.levels.flatMap(l => l.executors);
    assert.deepEqual(cards.map(e => e.agent), ['codex', 'copilot', 'claude-code']);
    assert.equal(cards[0].model, 'preferred');
    assert.equal(cards[0].effort, 'low');
    assert.deepEqual(scheme.orchestrators[1].models, [{ model: 'opus' }, { model: 'sonnet' }]);
    assert.deepEqual(scheme.rules, { guide: 'Choose carefully', models: [{ model: 'org/model', effort: 'medium', when: 'effort `medium`' }] });
    const legacy = parseClaudeMdRules('# Субагенты\r\n- `local` — `low` (по умолчанию)\r\n# Далее\r\n');
    assert.equal(legacy.models[0].effort, 'low');
    assert.equal(legacy.guide, '');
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
