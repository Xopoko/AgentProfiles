// First run: a real seed from an empty home, no CLIs installed, English UI.
import { test, expect } from '@playwright/test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { seedScheme } from '../../launcher/core/seed.mjs';
import { fixture, installFakeApi, lastSaved } from './support.js';

let home;
let scheme;

test.beforeAll(async () => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'ap-first-run-'));
  scheme = await seedScheme({ home, env: {}, userEnv: {} });
});
test.afterAll(() => fs.rmSync(home, { recursive: true, force: true }));

const cleanInstall = () => ({
  scheme,
  catalog: { ...fixture.catalog, agents: fixture.catalog.agents.map((a) => ({ ...a, installed: false, version: null, path: null })) },
  status: { at: fixture.status.at, sources: {}, services: {}, running: [] },
  history: { total: 0, completed: 0, failed: 0, medianDurationMs: 0, fallbacks: 0, resets: 0, byDay: [], byModel: [], byProject: [], events: [] },
});

test('the seed has only the own Codex and Claude accounts and both Primary Agents off', () => {
  expect(fs.readdirSync(home)).toEqual([]);
  expect(scheme.sources).toEqual([
    { id: 'openai-own', kind: 'subscription', vendor: 'openai', name: 'Codex', home: path.join(home, '.codex') },
    { id: 'anthropic', kind: 'subscription', vendor: 'anthropic', name: 'Claude' },
  ]);
  expect(scheme.orchestrators).toEqual([
    { id: 'codex', agent: 'codex', source: 'openai-own', models: [], off: true },
    { id: 'claude', agent: 'claude-code', source: 'anthropic', models: [], off: true },
  ]);
  expect(scheme.subagents).toEqual({
    enabled: true,
    sandbox: 'workspace-write',
    levels: [{ id: 'l1', executors: [{ id: 'codex-own', agent: 'codex', source: 'openai-own', model: 'config', clean: true }] }],
  });
});

for (const [agent, id, name, vendor] of [['codex', 'codex', 'Codex', 'gpt-'], ['claude-code', 'claude', 'Claude Code', 'claude-']]) {
  test(`${name} can be set up as the Primary Agent on a clean install`, async ({ page }) => {
    await installFakeApi(page, cleanInstall(), { language: 'en' });
    await page.goto('/');
    await expect(page.getByTestId('queue')).toBeVisible();
    await expect(page.locator('[data-lead]')).toHaveCount(1);
    await expect(page.locator('[data-lead]')).toContainText('off');

    await page.getByRole('button', { name: 'Accounts', exact: true }).click();
    for (const program of ['codex', 'claude-code']) {
      await expect(page.getByTestId('agent-row-' + program)).toContainText('Not installed');
      await expect(page.getByTestId('lead-switch-' + program)).toHaveAttribute('aria-checked', 'false');
    }

    await page.getByTestId('lead-switch-' + agent).click();
    await expect(page.getByTestId('lead-switch-' + agent)).toHaveAttribute('aria-checked', 'true');
    await expect.poll(() => lastSaved(page).then((s) => s?.orchestrators.map((o) => [o.id, Boolean(o.off)])))
      .toEqual([['codex', id !== 'codex'], ['claude', id !== 'claude']]);

    await page.getByRole('button', { name: `Primary Agent settings — ${name}` }).click();
    const inspector = page.getByTestId('inspector');
    await expect(inspector.getByRole('switch', { name: `Run subagents from ${name}` })).toHaveAttribute('aria-checked', 'true');
    await inspector.getByRole('button', { name: 'Add model to chain' }).click();

    await expect.poll(() => lastSaved(page).then((s) => s.orchestrators.find((o) => o.id === id).models.length)).toBe(1);
    const saved = await lastSaved(page);
    const lead = saved.orchestrators.find((o) => o.id === id);
    expect(lead).toMatchObject({ agent, source: scheme.orchestrators.find((o) => o.id === id).source });
    expect(lead.off).toBeUndefined();
    expect(lead.models[0].model.startsWith(vendor)).toBe(true);
    expect(saved.sources).toEqual(scheme.sources);
    expect(saved.subagents).toEqual(scheme.subagents);
  });
}
