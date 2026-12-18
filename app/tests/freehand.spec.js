import { expect, test } from '@playwright/test';
import {
  checkModelCompatibility, checkSourceCompatibility, compatibleModelsFor, defaultEffortFor, defaultModelFor, modelEfforts,
} from '../src/domain/catalog.js';
import { executorStatus } from '../src/domain/executorStatus.js';
import { quotaView } from '../src/domain/limits.js';
import { normalizeCatalog } from '../src/domain/normalize.js';
import { LEADERS, addBinding, availableBindings, retargetExecutor } from '../src/domain/selection.js';
import { fixture, installFakeApi, open, lastSaved, card, openCard, savedCard } from './support.js';

const MODEL = 'qwen4-35b-a3b';
const strata = { id: 'strata', kind: 'local', vendor: 'strata', name: 'Strata', url: 'http://127.0.0.1:8081' };
const raw = {
  agents: Object.fromEntries(['codex', 'claude-code', 'copilot', 'freehand'].map((id) => [id, { id, installed: true }])),
  models: {
    codex: { openai: [{ id: 'gpt-6.2-sol', efforts: ['high', 'xhigh'] }] },
    'claude-code': { strata: [{ id: 'local' }] },
    copilot: { strata: [{ id: 'qwen4', name: 'Qwen 4' }] },
    freehand: { strata: [{ id: MODEL, name: 'Qwen 4 35B' }] },
  },
};
const catalog = normalizeCatalog(raw);
const ids = (agent) => compatibleModelsFor(agent, strata, catalog).map((model) => model.id);

test('FreeHand runs only its own model and only on a local Strata, the other Strata agents keep theirs', () => {
  expect(ids('freehand')).toEqual([MODEL]);
  expect(ids('claude-code')).toEqual(['local']);
  expect(ids('copilot')).toEqual(['qwen4']);
  for (const model of ['local', 'qwen4', 'gpt-6.2-sol']) {
    expect(checkModelCompatibility('freehand', model, strata, catalog).ok).toBe(false);
  }
  for (const source of [{ kind: 'api', vendor: 'strata' }, { kind: 'local', vendor: 'ollama' }, { kind: 'subscription', vendor: 'openai' }]) {
    expect(checkSourceCompatibility('freehand', source, catalog).ok).toBe(false);
  }
  for (const url of [undefined, 'http://127.0.0.1:8081/', 'http://localhost:8081', 'http://localhost:8081/v1', 'http://127.0.0.1:8081/v1/']) {
    expect(checkSourceCompatibility('freehand', { ...strata, url }, catalog).ok, String(url)).toBe(true);
  }
  for (const url of [
    'http://127.0.0.1:8082', 'https://127.0.0.1:8081', 'http://192.168.1.5:8081', 'http://localhost:8081/v2',
    'http://localhost:8081.example.com', 'http://localhost:8081@example.com',
  ]) {
    expect(checkSourceCompatibility('freehand', { ...strata, url }, catalog).ok, url).toBe(false);
    expect(checkSourceCompatibility('claude-code', { ...strata, url }, catalog).ok, url).toBe(true);
  }
  expect(modelEfforts(MODEL, 'freehand', catalog)).toEqual(['low', 'medium', 'high', 'xhigh', 'max']);
  expect(defaultEffortFor(MODEL, 'freehand', catalog)).toBe('low');
  expect(modelEfforts('custom-model-35b', 'freehand', catalog)).toEqual([]);
  expect(modelEfforts('qwen4', 'copilot', catalog)).toEqual([]);
  expect(LEADERS.has('freehand')).toBe(false);

  // FreeHand without a readable config has no list: only the known model is offered.
  const bare = normalizeCatalog({ ...raw, models: { ...raw.models, freehand: undefined } });
  expect(defaultModelFor('freehand', strata, bare)).toBe(MODEL);
  expect(checkModelCompatibility('freehand', 'qwen4', strata, bare).ok).toBe(false);
});

test('picking the FreeHand model moves a card to FreeHand with low effort, and back to Claude Code', () => {
  const scheme = {
    sources: [{ id: 'openai', kind: 'subscription', vendor: 'openai', name: 'Main' }, strata],
    subagents: { levels: [{ id: 'l1', executors: [{ id: 'a', agent: 'codex', source: 'openai', model: 'gpt-6.2-sol', effort: 'xhigh', clean: true }] }] },
    rules: {},
  };
  expect(availableBindings(MODEL, scheme, catalog).map((pair) => `${pair.agent}:${pair.source.id}`)).toEqual(['freehand:strata']);
  expect(retargetExecutor(scheme, 'a', MODEL, catalog)).toMatchObject({ ok: true, switched: true });
  expect(scheme.subagents.levels[0].executors[0]).toEqual({ id: 'a', agent: 'freehand', source: 'strata', model: MODEL, effort: 'low' });
  expect(retargetExecutor(scheme, 'a', 'local', catalog)).toMatchObject({ ok: true, agent: 'claude-code', source: 'strata' });
  expect(scheme.subagents.levels[0].executors[0].effort).toBeUndefined();
  const added = addBinding(scheme, MODEL, 'freehand', 'strata', 'all');
  expect(savedCard(scheme, added)).toMatchObject({ agent: 'freehand', effort: 'low' });
});

test('FreeHand needs Strata but not the Claude gateway, and its server id is not another model', () => {
  const executor = { agent: 'freehand', model: MODEL };
  const reading = { ok: true, model: MODEL, family: 'qwen4' };
  expect(executorStatus(executor, strata, reading, Date.now(), { gateway: { up: false } }).kind).toBe('ready');
  expect(executorStatus(executor, strata, { ok: false }, Date.now()).kind).toBe('offline');
  expect(executorStatus(executor, { ...strata, vendor: 'ollama' }, reading, Date.now()).reason).toBe('unsupported-source');
  expect(quotaView(executor, strata, { strata: reading }, Date.now()).kind).toBe('local');
  expect(quotaView(executor, strata, { strata: { ...reading, model: 'qwen4-other' } }, Date.now()).kind).toBe('other-model');
  expect(quotaView(executor, strata, { strata: { ok: true, model: 'llama5-70b', family: 'llama5' } }, Date.now()).kind).toBe('other-model');
});

test('a card switches to FreeHand, and the history and the programs tell it from the other Strata agents', async ({ page }) => {
  const data = structuredClone(fixture);
  data.status.sources.strata.model = MODEL;
  data.catalog.agents.push({ id: 'freehand', name: 'FreeHand', installed: true, version: '1.0.0' });
  data.catalog.models.push({ id: MODEL, label: 'Qwen 4 35B', vendor: 'local', agents: ['freehand'], efforts: [] });
  const run = (id, agent, model) => ({
    id, agent, model, source: 'strata', status: 'completed', task: id, startedAt: data.status.at, finishedAt: data.status.at, durationMs: 1000,
  });
  data.status.running = [];
  data.history = { ...data.history, total: 3, recentRuns: [
    run('direct', 'freehand', MODEL), run('gateway', 'claude-code', 'local'), run('byok', 'copilot', 'qwen4'),
  ] };
  await installFakeApi(page, data);
  await open(page);

  const inspector = await openCard(page, 'qwen');
  await inspector.getByRole('combobox', { name: /^Агент/ }).selectOption('freehand');
  await expect.poll(() => lastSaved(page).then((scheme) => savedCard(scheme, 'qwen')))
    .toEqual({ id: 'qwen', agent: 'freehand', source: 'strata', model: MODEL, effort: 'low' });
  expect(savedCard(await lastSaved(page), 'claude-local')).toMatchObject({ agent: 'claude-code', model: 'local' });
  await expect(card(page, 'qwen').locator('.sa-via')).toContainText('FreeHand · Strata');
  await expect(card(page, 'qwen').locator('.sa-limits')).not.toContainText('другая модель');
  const effort = inspector.getByRole('combobox', { name: /effort/ });
  await expect(effort).toHaveValue('low');
  expect(await effort.locator('option').evaluateAll((options) => options.map((option) => option.value)))
    .toEqual(['', 'low', 'medium', 'high', 'xhigh', 'max']);
  await effort.selectOption('max');
  await expect.poll(() => lastSaved(page).then((scheme) => savedCard(scheme, 'qwen').effort)).toBe('max');

  await page.getByRole('tab', { name: 'История' }).click();
  for (const [id, name] of [['direct', 'FreeHand'], ['gateway', 'Claude Code'], ['byok', 'Copilot']]) {
    await expect(page.getByTestId(`run-row-${id}`).locator('.ap-run-agent')).toHaveText(name);
  }

  await page.getByRole('tab', { name: 'Субагенты' }).click();
  await page.getByRole('button', { name: 'Аккаунты', exact: true }).click();
  const program = page.getByTestId('agent-row-freehand');
  await expect(program).toContainText('Исполняет задачи');
  await expect(program.getByRole('switch')).toHaveCount(0);
});
