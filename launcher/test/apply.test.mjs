import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  MANAGED_END,
  MANAGED_START,
  applyOrchestrators,
  loadScheme,
  saveScheme,
  updateCodexConfigToml,
} from '../core/index.mjs';

describe('applyOrchestrators edits only its keys and managed block', () => {
  it('updates only model in Claude settings.json, preserving other keys, and skips writing when unchanged', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'orch-apply-claude-'));
    try {
      const claudeDir = path.join(dir, '.claude');
      await fs.mkdir(claudeDir, { recursive: true });
      const settingsPath = path.join(claudeDir, 'settings.json');
      const original = JSON.stringify(
        {
          env: { CODEX_SUBAGENTS_SANDBOX: 'full-access' },
          permissions: { allow: ['Read'] },
          model: 'claude-sonnet-5-5',
        },
        null,
        2,
      ) + '\n';
      await fs.writeFile(settingsPath, original, 'utf8');

      const scheme = {
        version: 2,
        sources: [{ id: 'anthropic', kind: 'subscription', vendor: 'anthropic', name: 'Claude' }],
        orchestrators: [
          {
            id: 'claude',
            agent: 'claude-code',
            source: 'anthropic',
            models: [
              { model: 'claude-fable-5-2', off: true },
              { model: 'claude-opus-5-6' },
              { model: 'claude-sonnet-5-5' },
            ],
          },
        ],
      };

      const res1 = await applyOrchestrators(scheme, { home: dir, env: { USERPROFILE: dir }, userEnv: {} });
      assert.equal(res1.changed.length, 1);
      assert.deepEqual(res1.changed[0].changes, ['model=claude-opus-5-6']);

      const updated = JSON.parse(await fs.readFile(settingsPath, 'utf8'));
      assert.equal(updated.model, 'claude-opus-5-6');
      assert.deepEqual(updated.env, { CODEX_SUBAGENTS_SANDBOX: 'full-access' });
      assert.deepEqual(updated.permissions, { allow: ['Read'] });

      // Second run with same model skips writing
      const beforeMtime = (await fs.stat(settingsPath)).mtimeMs;
      await new Promise((r) => setTimeout(r, 20));
      const res2 = await applyOrchestrators(scheme, { home: dir, env: { USERPROFILE: dir }, userEnv: {} });
      assert.equal(res2.changed.length, 0);
      assert.equal((await fs.stat(settingsPath)).mtimeMs, beforeMtime);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('updates top-level Codex keys and manages the MCP block without touching other tables or servers', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'orch-apply-codex-'));
    try {
      const codexHome = path.join(dir, '.codex');
      await fs.mkdir(codexHome, { recursive: true });
      const configPath = path.join(codexHome, 'config.toml');

      const initialToml = [
        '# Top comment',
        'model = "gpt-6.1-terra"',
        'model_reasoning_effort = "low"',
        'approval_policy = "never"',
        '',
        '[agents]',
        'model = "do-not-touch-nested"',
        '',
        '[mcp_servers.other]',
        'command = "node"',
        'args = ["other.mjs"]',
        '',
      ].join('\n');
      await fs.writeFile(configPath, initialToml, 'utf8');

      const ctx = {
        home: dir,
        env: { USERPROFILE: dir },
        userEnv: {},
        nodePath: 'C:\\Program Files\\nodejs\\node.exe',
        launcherDir: 'D:\\Examples\\AgentProfiles\\launcher',
      };

      const schemeOn = {
        version: 2,
        sources: [
          { id: 'openai-own', kind: 'subscription', vendor: 'openai', name: 'Codex', home: codexHome },
          { id: 'anthropic', kind: 'subscription', vendor: 'anthropic', name: 'Claude' },
        ],
        orchestrators: [
          {
            id: 'codex',
            agent: 'codex',
            source: 'openai-own',
            models: [{ model: 'gpt-6.2-astra', effort: 'high' }],
            off: false,
          },
        ],
      };

      // Save through saveScheme to verify saveScheme invokes applyOrchestrators
      const saved = await saveScheme(schemeOn, 'none', ctx);
      assert.equal(saved.status, 200);
      assert.equal(saved.applied.changed.length, 1);

      const afterOn = await fs.readFile(configPath, 'utf8');
      assert.ok(afterOn.includes('model = "gpt-6.2-astra"'));
      assert.ok(afterOn.includes('model_reasoning_effort = "high"'));
      assert.ok(afterOn.includes('approval_policy = "never"'));
      assert.ok(afterOn.includes('model = "do-not-touch-nested"'));
      assert.ok(afterOn.includes('[mcp_servers.other]'));
      assert.ok(afterOn.includes(MANAGED_START));
      assert.ok(afterOn.includes('[mcp_servers.orchestration]'));
      assert.ok(afterOn.includes('startup_timeout_sec = 20'));
      assert.ok(afterOn.includes('tool_timeout_sec = 3600'));
      assert.ok(afterOn.includes('mcp.mjs'));
      assert.ok(afterOn.includes(MANAGED_END));

      assert.ok(!afterOn.includes('--workspace-writers'));
      schemeOn.subagents = { workspaceWriters: true, sandbox: 'workspace-write' };
      const auto = await saveScheme(schemeOn, saved.etag, ctx);
      assert.equal(auto.status, 200);
      const automatic = await fs.readFile(configPath, 'utf8');
      assert.ok(automatic.includes('"--workspace-writers"'));
      assert.ok(automatic.includes('tools.agent_start.approval_mode = "approve"'));
      assert.ok(automatic.includes('tools.agent_message.approval_mode = "approve"'));
      assert.equal(automatic.match(/approval_mode = "approve"/g).length, 2);
      schemeOn.subagents.sandbox = 'full-access';
      const full = await saveScheme(schemeOn, auto.etag, ctx);
      assert.equal(full.status, 200);
      assert.equal(await fs.readFile(configPath, 'utf8'), afterOn);

      // Turning Codex orchestrator off removes ONLY the managed block
      const schemeOff = structuredClone(schemeOn);
      schemeOff.orchestrators[0].off = true;
      const savedOff = await saveScheme(schemeOff, full.etag, ctx);
      assert.equal(savedOff.status, 200);

      const afterOff = await fs.readFile(configPath, 'utf8');
      assert.ok(!afterOff.includes(MANAGED_START));
      assert.ok(!afterOff.includes('[mcp_servers.orchestration]'));
      assert.ok(!afterOff.includes(MANAGED_END));
      assert.ok(afterOff.includes('[mcp_servers.other]'));
      assert.ok(afterOff.includes('model = "do-not-touch-nested"'));
      assert.ok(afterOff.includes('approval_policy = "never"'));
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('inserts top-level Codex keys when missing and updates managed block in-place without disturbing trailing tables', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'orch-apply-insert-'));
    try {
      const codexHome = path.join(dir, '.codex');
      await fs.mkdir(codexHome, { recursive: true });
      const configPath = path.join(codexHome, 'config.toml');
      await fs.writeFile(
        configPath,
        [
          '[agents]',
          'max_concurrent_threads_per_session = 8',
          '',
          MANAGED_START,
          '[mcp_servers.orchestration]',
          'command = "old-node"',
          MANAGED_END,
          '',
          '[tui]',
          'theme = "dark"',
          '',
        ].join('\n'),
        'utf8',
      );

      const scheme = {
        version: 2,
        sources: [{ id: 'openai-own', kind: 'subscription', vendor: 'openai', name: 'Codex', home: codexHome }],
        orchestrators: [
          { id: 'codex', agent: 'codex', source: 'openai-own', models: [{ model: 'gpt-6.2-sol', effort: 'xhigh' }], off: false },
        ],
      };

      const ctx = {
        home: dir,
        env: { USERPROFILE: dir },
        userEnv: {},
        nodePath: path.join(dir, 'node', 'node.exe'),
        launcherDir: path.join(dir, 'launcher'),
      };

      const res1 = await applyOrchestrators(scheme, ctx);
      assert.equal(res1.changed.length, 1);

      const text = await fs.readFile(configPath, 'utf8');
      assert.ok(text.startsWith('model = "gpt-6.2-sol"\nmodel_reasoning_effort = "xhigh"\n[agents]'));
      assert.ok(text.includes(`command = ${JSON.stringify(ctx.nodePath)}`));
      assert.ok(text.includes('[tui]\ntheme = "dark"'));

      // Re-applying same scheme skips writing
      const res2 = await applyOrchestrators(scheme, ctx);
      assert.equal(res2.changed.length, 0);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});

describe('saveScheme applies only orchestrator changes', () => {
  it('saving the seed leaves Claude settings alone, changing the main model writes it', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'orch-apply-diff-'));
    try {
      const ctx = { home: dir, env: { USERPROFILE: dir }, userEnv: {} };
      const settingsPath = path.join(dir, '.claude', 'settings.json');
      await fs.mkdir(path.dirname(settingsPath), { recursive: true });
      await fs.writeFile(settingsPath, '{\n  "theme": "dark"\n}\n');

      const seeded = await loadScheme(ctx);
      const first = await saveScheme(seeded.scheme, seeded.etag, ctx);
      assert.equal(first.status, 200);
      assert.deepEqual(first.applied.changed, []);
      assert.equal(JSON.parse(await fs.readFile(settingsPath, 'utf8')).model, undefined);

      const changed = structuredClone(first.scheme);
      const claude = changed.orchestrators.find((o) => o.agent === 'claude-code');
      claude.off = false;
      claude.models = [{ model: 'claude-opus-5-6' }, ...claude.models.filter((m) => m.model !== 'claude-opus-5-6')];
      const second = await saveScheme(changed, first.etag, ctx);
      assert.equal(second.status, 200);
      const settings = JSON.parse(await fs.readFile(settingsPath, 'utf8'));
      assert.equal(settings.model, 'claude-opus-5-6');
      assert.equal(settings.theme, 'dark');
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});

describe('applyOrchestrators follows the agent of each entry', () => {
  const ctxFor = (dir) => ({ home: dir, env: { USERPROFILE: dir }, userEnv: {}, nodePath: 'C:\\node\\node.exe', launcherDir: 'D:\\launcher' });
  const sources = (dir) => [
    { id: 'anthropic', kind: 'subscription', vendor: 'anthropic' },
    { id: 'a', kind: 'subscription', vendor: 'openai', home: path.join(dir, 'a') },
    { id: 'b', kind: 'subscription', vendor: 'openai', home: path.join(dir, 'b') },
  ];
  const codex = (source, extra = {}) => ({ id: 'codex', agent: 'codex', source, models: [{ model: 'gpt-6.2-sol', effort: 'high' }], ...extra });

  it('detaches the managed terminal gateway for Codex and respects user overrides', async (t) => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'orch-direct-'));
    t.after(() => fs.rm(dir, { recursive: true, force: true }));
    const ctx = ctxFor(dir);
    const file = path.join(dir, '.claude', 'settings.json');
    await fs.mkdir(path.dirname(file));
    await fs.mkdir(path.join(dir, 'a'));
    const gateway = 'http://localhost:8796/';
    const original = { env: { KEEP: 'yes', ANTHROPIC_BASE_URL: gateway }, model: 'opus' };
    await fs.writeFile(file, JSON.stringify(original));
    const claude = { id: 'c', agent: 'claude-code', source: 'anthropic', models: [{ model: 'opus' }] };
    const on = { version: 2, sources: sources(dir), orchestrators: [claude, codex('a')] };
    const off = { ...on, orchestrators: [claude, codex('a', { off: true })] };
    const read = async () => JSON.parse(await fs.readFile(file, 'utf8'));
    await applyOrchestrators(on, ctx, on);
    assert.deepEqual(await read(), { env: { KEEP: 'yes' }, model: 'opus' });
    await applyOrchestrators(off, ctx, on);
    assert.deepEqual(await read(), original);
    await applyOrchestrators(on, ctx, off);
    assert.equal((await read()).env.ANTHROPIC_BASE_URL, undefined);
    original.env.ANTHROPIC_BASE_URL = 'http://localhost:9001';
    await fs.writeFile(file, JSON.stringify(original));
    await applyOrchestrators(off, ctx, on);
    assert.deepEqual(await read(), original);
  });

  it('never writes a Claude model into config.toml, whatever the entry id', async (t) => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'orch-apply-agent-'));
    t.after(() => fs.rm(dir, { recursive: true, force: true }));
    const scheme = {
      version: 2,
      sources: sources(dir),
      orchestrators: [
        { id: 'claude', agent: 'codex', source: 'a', models: [{ model: 'claude-fable-5-2' }] },
        codex('b'),
      ],
    };
    await fs.mkdir(path.join(dir, 'a'));
    await applyOrchestrators(scheme, ctxFor(dir));
    const toml = await fs.readFile(path.join(dir, 'a', 'config.toml'), 'utf8');
    assert.ok(!toml.includes('claude-fable-5-2'));
    assert.ok(toml.includes(MANAGED_START));
    await assert.rejects(fs.stat(path.join(dir, '.claude', 'settings.json')));
  });

  it('repairs Electron startup, preserves local choices and refuses a missing destination', async (t) => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'orch-bridge-'));
    t.after(() => fs.rm(dir, { recursive: true, force: true }));
    const ctx = { ...ctxFor(dir), nodePath: path.join(dir, 'electron.exe') };
    const scheme = { sources: sources(dir), orchestrators: [codex('a')] };
    const file = path.join(dir, 'a', 'config.toml');
    await fs.mkdir(path.dirname(file));
    await applyOrchestrators(scheme, ctxFor(dir));
    const local = 'model = "local-choice"\nmodel_reasoning_effort = "low"\n';
    await fs.writeFile(file, local + '\n' + (await fs.readFile(file, 'utf8')).split('\n').slice(3).join('\n'));
    await applyOrchestrators(scheme, ctx, scheme);
    const repaired = await fs.readFile(file, 'utf8');
    assert.match(repaired, /ELECTRON_RUN_AS_NODE = "1"/);
    await assert.rejects(applyOrchestrators({ ...scheme, orchestrators: [codex('b')] }, ctx, scheme), /Нет папки/);
    await assert.rejects(fs.stat(path.join(dir, 'b')), { code: 'ENOENT' });
    assert.equal(await fs.readFile(file, 'utf8'), repaired);
    await applyOrchestrators({ ...scheme, orchestrators: [codex('a', { off: true })] }, ctx, scheme);
    assert.equal(await fs.readFile(file, 'utf8'), local);
  });

  it('removes the bridge from the old home when Codex moves, and a cleared effort from config.toml', async (t) => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'orch-apply-move-'));
    t.after(() => fs.rm(dir, { recursive: true, force: true }));
    const ctx = ctxFor(dir);
    const first = { version: 2, sources: sources(dir), orchestrators: [codex('a')] };
    await fs.mkdir(path.join(dir, 'a'));
    await applyOrchestrators(first, ctx);
    assert.match(await fs.readFile(path.join(dir, 'a', 'config.toml'), 'utf8'), /model_reasoning_effort = "high"/);

    const noEffort = structuredClone(first);
    delete noEffort.orchestrators[0].models[0].effort;
    await applyOrchestrators(noEffort, ctx, first);
    const cleared = await fs.readFile(path.join(dir, 'a', 'config.toml'), 'utf8');
    assert.ok(!cleared.includes('model_reasoning_effort'));
    assert.ok(cleared.includes('model = "gpt-6.2-sol"'));

    const moved = structuredClone(noEffort);
    Object.assign(moved.orchestrators[0], { source: 'b', off: true });
    await applyOrchestrators(moved, ctx, noEffort);
    assert.ok(!(await fs.readFile(path.join(dir, 'a', 'config.toml'), 'utf8')).includes(MANAGED_START));
  });
});

describe('updateCodexConfigToml respects TOML structure', () => {
  const opts = { model: 'gpt-6.2-sol', enabled: true, nodePath: 'node', mcpPath: 'mcp.mjs' };

  it('does not edit a model line inside a multi-line string', () => {
    const existing = ['developer_instructions = """', 'model = "example"', '[not-a-table]', '"""', '', '[tui]', 'theme = "dark"', ''].join('\n');
    const { content } = updateCodexConfigToml(existing, opts);
    assert.ok(content.startsWith('model = "gpt-6.2-sol"\ndeveloper_instructions = """\nmodel = "example"\n[not-a-table]\n"""'));
  });

  it('refuses to add a second orchestration table next to a hand-written one', () => {
    const existing = '[mcp_servers.orchestration]\ncommand = "node"\n';
    assert.throws(() => updateCodexConfigToml(existing, opts), /orchestration/);
    assert.equal(updateCodexConfigToml(existing, { ...opts, enabled: false }).content.match(/\[mcp_servers\.orchestration\]/g).length, 1);
  });
});

describe('global switch', () => {
  it('detaches both clients, leaves the queue editable and restores only managed settings', async (t) => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'orch-switch-'));
    t.after(() => fs.rm(home, { recursive: true, force: true }));
    const ctx = { home, env: { HOME: home }, userEnv: {} };
    const codex = path.join(home, '.codex', 'config.toml');
    const claude = path.join(home, '.claude', 'settings.json');
    const plugin = 'subagents-on-codex@agentprofiles';
    const gateway = 'http://127.0.0.1:8796';
    const settings = { env: { ANTHROPIC_BASE_URL: gateway, KEEP: 'yes' }, enabledPlugins: { [plugin]: true, other: true } };
    for (const file of [codex, claude]) await fs.mkdir(path.dirname(file));
    await fs.writeFile(claude, JSON.stringify(settings));
    await fs.writeFile(codex, '[agents]\nenabled = false # bridge\nmax_threads = 5\n[other]\nenabled = false\n');
    const scheme = {
      version: 2,
      sources: [{ id: 'own', vendor: 'openai', kind: 'subscription' }],
      orchestrators: [{ id: 'lead', agent: 'codex', source: 'own', models: [{ model: 'gpt-6.3-astra' }] }],
      subagents: { enabled: true, levels: [{ id: 'work', executors: [{ id: 'codex', agent: 'codex', source: 'own', model: 'gpt-6.2-sol' }] }] },
    };
    async function save(next) {
      const loaded = await loadScheme(ctx);
      const result = await saveScheme(next, loaded.etag, ctx);
      assert.equal(result.status, 200, result.error);
      assert.equal(result.applyError, undefined);
      return result;
    }
    await save(scheme);
    const active = (await fs.readFile(codex, 'utf8')).replace('gpt-6.3-astra', 'gpt-6.2-sol');
    await fs.writeFile(codex, active);
    assert.ok(active.includes(MANAGED_START));
    await save({ ...scheme, disabled: true });
    const paused = await fs.readFile(codex, 'utf8');
    assert.ok(!paused.includes(MANAGED_START));
    assert.match(paused, /^enabled = false # bridge/m);
    assert.match(paused, /max_threads = 5\n\[other\]\nenabled = false/);
    const native = JSON.parse(await fs.readFile(claude, 'utf8'));
    assert.deepEqual(native, { env: { KEEP: 'yes' }, enabledPlugins: { [plugin]: false, other: true } });
    assert.deepEqual((await loadScheme(ctx)).scheme.subagents, scheme.subagents);
    native.theme = 'light';
    await fs.writeFile(claude, JSON.stringify(native));
    const edited = { ...scheme, rules: { guide: 'new guide' } };
    await save({ ...edited, disabled: true });
    assert.equal(await fs.readFile(codex, 'utf8'), paused);
    await save(edited);
    assert.deepEqual((await loadScheme(ctx)).scheme, edited);
    assert.equal(await fs.readFile(codex, 'utf8'), active);
    assert.deepEqual(JSON.parse(await fs.readFile(claude, 'utf8')), { ...settings, env: { KEEP: 'yes' }, theme: 'light' });
    const withClaude = structuredClone(edited);
    withClaude.sources.push({ id: 'anthropic', vendor: 'anthropic', kind: 'subscription' });
    withClaude.orchestrators = [{ id: 'lead', agent: 'claude-code', source: 'anthropic', models: [{ model: 'opus' }] }];
    await save(withClaude);
    assert.deepEqual(JSON.parse(await fs.readFile(claude, 'utf8')), { ...settings, model: 'opus', theme: 'light' });
  });

  it('leaves unrelated bridges and manual plugin choices untouched', async (t) => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'orch-manual-'));
    t.after(() => fs.rm(home, { recursive: true, force: true }));
    const ctx = { home, env: { HOME: home }, userEnv: {} };
    const claude = path.join(home, '.claude', 'settings.json');
    await fs.mkdir(path.dirname(claude));
    const settings = { env: { ANTHROPIC_BASE_URL: 'http://localhost:9001' }, enabledPlugins: { 'subagents-on-codex@agentprofiles': false } };
    await fs.writeFile(claude, JSON.stringify(settings));
    const scheme = { version: 2, orchestrators: [] };
    await applyOrchestrators({ ...scheme, disabled: true }, ctx, scheme);
    await applyOrchestrators(scheme, ctx, { ...scheme, disabled: true });
    assert.equal(await fs.readFile(claude, 'utf8'), JSON.stringify(settings));
    const config = '[agents]\nenabled = false\n';
    assert.equal(updateCodexConfigToml(config, { enabled: false, nodePath: 'node', mcpPath: 'server' }).content, config);
  });
});
