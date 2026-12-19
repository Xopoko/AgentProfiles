import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { previewRoutes, status } from '../core/index.mjs';

const NOW = 5_000_000;
const codexModels = [{ id: 'gpt-6.2-sol', efforts: ['low', 'medium', 'high', 'xhigh'] }];

function scheme() {
  return {
    version: 2,
    sources: [
      { id: 'openai-second', kind: 'subscription', vendor: 'openai', name: 'Second', home: '/homes/second' },
      { id: 'openai-main', kind: 'subscription', vendor: 'openai', name: 'Main', home: '/homes/main' },
      { id: 'anthropic', kind: 'subscription', vendor: 'anthropic', name: 'Claude' },
      { id: 'strata', kind: 'local', vendor: 'strata', name: 'Strata', url: 'http://127.0.0.1:8081' },
    ],
    orchestrators: [],
    subagents: {
      enabled: true,
      levels: [
        { id: 'l1', executors: [{ id: 'codex-second', agent: 'codex', source: 'openai-second', model: 'gpt-6.2-sol' }] },
        { id: 'l2', executors: [{ id: 'codex-main', agent: 'codex', source: 'openai-main', model: 'gpt-6.2-sol' }] },
        { id: 'l3', executors: [{ id: 'claude-writers', agent: 'claude-code', source: 'anthropic', model: 'claude-sonnet-5-5', tasks: 'writers' }] },
        { id: 'l4', executors: [{ id: 'claude-local', agent: 'claude-code', source: 'strata', model: 'local', tasks: 'read-only' }] },
      ],
    },
    rules: { guide: '', models: [] },
  };
}

async function withHome(run) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'orch-preview-'));
  try {
    return await run({
      home,
      env: { USERPROFILE: home, ORCHESTRATION_HOME: home },
      userEnv: {},
      now: () => NOW,
      codexModelsByHome: { '/homes/second': codexModels, '/homes/main': codexModels },
      usage: { sources: {}, models: {} },
    });
  } finally {
    await fs.rm(home, { recursive: true, force: true });
  }
}

describe('route preview', () => {
  it('uses the saved status to reject a newly enabled card with a missing CLI', async () => {
    await withHome(async (opts) => {
      const draft = scheme();
      draft.sources = draft.sources.filter((s) => s.id === 'anthropic');
      draft.subagents.levels = [draft.subagents.levels[2]];
      const card = draft.subagents.levels[0].executors[0];
      card.off = true;
      const saved = await status({ ...opts, scheme: draft, resolveAgentBinary: () => null, fetch: async () => ({ ok: false }) });
      card.off = false;
      const { writers } = await previewRoutes(draft, { ...opts, status: saved });
      assert.equal(writers.ok, false);
      assert.equal(writers.skipped[0].reason, 'agent-missing');
    });
  });

  it('names the card each kind of task goes to and why the cards above are passed over', async () => {
    await withHome(async (opts) => {
      const until = NOW + 3_600_000;
      const preview = await previewRoutes(scheme(), {
        ...opts,
        usage: { sources: { 'openai-second': { exhaustedUntil: until } }, models: {} },
        status: { services: { gateway: { up: true } } },
      });
      assert.equal(preview.writers.ok, true);
      assert.equal(preview.writers.executor, 'codex-main');
      assert.deepEqual(preview.writers.skipped.find((skip) => skip.executor === 'codex-second'),
        { executor: 'codex-second', reason: 'source-exhausted', model: 'gpt-6.2-sol', resetsAt: new Date(until).toISOString() });
      assert.equal(preview.readOnly.executor, 'codex-main');
      assert.equal(preview.at, new Date(NOW).toISOString());
    });
  });

  it('follows task kinds and a gateway the last status saw down', async () => {
    await withHome(async (opts) => {
      const exhausted = { exhaustedUntil: NOW + 60_000 };
      const usage = { sources: { 'openai-second': exhausted, 'openai-main': exhausted }, models: {} };
      const up = await previewRoutes(scheme(), { ...opts, usage, status: { services: { gateway: { up: true } } } });
      assert.equal(up.writers.executor, 'claude-writers');
      assert.equal(up.readOnly.executor, 'claude-local');

      const down = await previewRoutes(scheme(), { ...opts, usage, status: { services: { gateway: { up: false } } } });
      assert.equal(down.readOnly.ok, false);
      assert.ok(down.readOnly.skipped.some((skip) => skip.executor === 'claude-local' && skip.reason === 'gateway-down'));
    });
  });

  it('previews the available readers and their fallback by card even for a shared model', () =>
    withHome(async (opts) => {
      const config = scheme();
      config.subagents.levels[0].executors[0].bypassPermissions = true;
      const { writers, readOnly } = await previewRoutes(config, {
        ...opts, status: { services: { gateway: { up: true } } },
      });
      assert.equal(writers.executor, 'codex-second');
      assert.equal(readOnly.executor, 'codex-main');
      assert.equal(readOnly.next.executor, 'claude-local');
    }));

  it('passes over accounts the last status read as used up, even before any runner mark', async () => {
    await withHome(async (opts) => {
      const iso = (ms) => new Date(ms).toISOString();
      const hour = NOW + 3_600_000;
      const week = NOW + 5 * 86_400_000;
      const status = {
        services: { gateway: { up: true } },
        sources: {
          'openai-second': { ok: true, windows: [
            { name: '5h', usedPercent: 100, resetsAt: iso(hour) },
            { name: 'week', usedPercent: 100, resetsAt: iso(week) },
          ] },
          'openai-main': { ok: true, windows: [{ name: 'week', usedPercent: 100, resetsAt: null }] },
          anthropic: { ok: true, windows: [{ name: '5h', usedPercent: 100, resetsAt: iso(NOW - 1000) }] },
        },
      };
      const preview = await previewRoutes(scheme(), { ...opts, status });
      assert.equal(preview.writers.executor, 'claude-writers');
      const skip = (id) => preview.writers.skipped.find((item) => item.executor === id);
      assert.equal(skip('codex-second').reason, 'source-exhausted');
      assert.equal(skip('codex-second').resetsAt, iso(week));
      assert.equal(skip('codex-main').reason, 'source-exhausted');
      assert.equal(skip('codex-main').resetsAt, undefined);
      assert.equal(skip('codex-main').estimated, true);
    });
  });

  it('simulates account exhaustion once per task without probes or permanent marks', () =>
    withHome(async (opts) => {
      const config = scheme();
      const last = new Date(NOW + 100_000).toISOString();
      const status = { sources: { 'openai-second': { windows: [
        { resetsAt: new Date(NOW + 1000).toISOString() }, { resetsAt: last },
      ] } } };
      const aliases = ['openai-main', 'openai-second'];
      const reserveSnapshot = { sources: Object.fromEntries(aliases.map((id) => [id, { accountSources: aliases }])) };
      let calls = 0;
      const probe = () => { calls++; throw Error('unexpected probe'); };
      const preview = await previewRoutes(config, { ...opts, status, reserveSnapshot, fetch: probe, runCommand: probe });
      assert.equal(calls, 0);
      assert.deepEqual(preview.writers.next, {
        ok: true, executor: 'claude-writers', source: 'anthropic', model: 'claude-sonnet-5-5', takerResetsAt: last,
      });
      assert.equal(preview.readOnly.next.ok, false);
      assert.equal(preview.readOnly.next.takerResetsAt, last);
      assert.deepEqual(opts.usage.sources, {});
    }));

  it('keeps Antigravity quota groups separate and reports estimated marks and missing programs', () =>
    withHome(async (opts) => {
      const config = scheme();
      config.sources.push({ id: 'google', kind: 'subscription', vendor: 'google' });
      config.subagents.levels.push({ executors: ['gemini', 'gpt'].map((model) =>
        ({ id: model, agent: 'antigravity', source: 'google', model })) });
      const until = NOW + 1000;
      const result = await previewRoutes(config, {
        ...opts, status: { missingAgents: ['codex'], sources: { google: {
          problem: 'stale', windows: [],
          quotaGroups: { gemini: { windows: [{ resetsAt: new Date(until).toISOString() }] } },
        } } },
        usage: { models: { 'claude-sonnet-5-5': { exhaustedUntil: until, estimated: true } } },
      });
      assert.equal(result.writers.executor, 'gemini');
      assert.equal(result.writers.next.executor, 'gpt');
      assert.equal(result.writers.next.takerResetsAt, undefined);
      assert.equal(result.writers.skipped[0].reason, 'agent-missing');
      const skip = result.writers.skipped.find((s) => s.reason === 'model-exhausted');
      assert.equal(skip.estimated, true);
      assert.equal(skip.resetsAt, new Date(until).toISOString());
    }));

  it('matches Ollama tags with an optional latest suffix and skips unloaded models', () =>
    withHome(async (opts) => {
      const config = scheme();
      config.sources.push({ id: 'ollama', vendor: 'ollama', kind: 'local' });
      config.subagents.levels.unshift({ executors: [
        { id: 'local', agent: 'copilot', source: 'ollama', model: 'qwen' },
      ] });
      const preview = (models) => previewRoutes(config, {
        ...opts, copilotProviders: { ollama: [{ id: 'qwen:latest' }] },
        status: { sources: { ollama: { ok: true, models } } },
      });
      assert.equal((await preview(['qwen:latest'])).writers.executor, 'local');
      assert.equal((await preview(['qwen:8b'])).writers.executor, 'codex-second');
    }));

  it('reports switched-off routing instead of a card', async () => {
    await withHome(async (opts) => {
      const off = scheme();
      off.subagents.enabled = false;
      const preview = await previewRoutes(off, opts);
      assert.deepEqual([preview.writers.ok, preview.writers.reason], [false, 'disabled']);
      assert.deepEqual([preview.readOnly.ok, preview.readOnly.reason], [false, 'disabled']);
    });
  });
});
