import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { previewRoutes } from '../core/index.mjs';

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
    });
  });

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
