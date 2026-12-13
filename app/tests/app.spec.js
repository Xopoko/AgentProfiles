import { test, expect } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { addBinding, buildProfiles } from '../src/domain/selection.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const fixture = JSON.parse(fs.readFileSync(path.join(here, 'fixture.json'), 'utf8'));

async function installFakeApi(page, initialFixture = fixture) {
  await page.addInitScript((data) => {
    let currentScheme = JSON.parse(JSON.stringify(data.scheme));
    let etag = 'etag-1';
    let saveCount = 0;
    window.__savedCalls = [];

    window.api = {
      platform: 'win32',
      scheme: {
        load: async () => ({
          scheme: JSON.parse(JSON.stringify(currentScheme)),
          source: 'file',
          problems: [],
          etag,
        }),
        save: async (nextScheme, prevEtag) => {
          saveCount += 1;
          window.__savedCalls.push({
            scheme: JSON.parse(JSON.stringify(nextScheme)),
            etag: prevEtag,
          });
          currentScheme = JSON.parse(JSON.stringify(nextScheme));
          etag = `etag-${saveCount + 1}`;
          return { status: 200, etag, source: 'file' };
        },
      },
      catalog: async () => JSON.parse(JSON.stringify(data.catalog)),
      status: async () => JSON.parse(JSON.stringify(data.status)),
      history: async () => JSON.parse(JSON.stringify(data.history)),
      updates: async () => JSON.parse(JSON.stringify(data.updates || {})),
      updateAgent: async (agentId) => {
        window.__updatedAgents = [...(window.__updatedAgents || []), agentId];
        data.updates = { ...data.updates, [agentId]: { installed: true, available: false } };
        return { ok: true, output: 'done' };
      },
      onSchemeChanged: () => () => {},
      onStatusUpdated: () => () => {},
    };
  }, initialFixture);
}

async function openLevels(page) {
  await page.goto('/');
  await page.getByTestId('open-levels').click();
}

test('renders levels and executors in order', async ({ page }) => {
  await installFakeApi(page);
  await openLevels(page);

  await expect(page.getByTestId('scheme-canvas')).toHaveAttribute('data-ready', 'true');
  await expect(page.getByTestId('level-l1')).toBeVisible();
  await expect(page.getByTestId('level-l2')).toBeVisible();
  await expect(page.getByTestId('level-l3')).toBeVisible();
  await expect(page.getByTestId('level-l4')).toBeVisible();

  // Verify vertical order of levels l1 < l2 < l3 < l4
  const l1Box = await page.getByTestId('level-l1').boundingBox();
  const l2Box = await page.getByTestId('level-l2').boundingBox();
  const l3Box = await page.getByTestId('level-l3').boundingBox();
  const l4Box = await page.getByTestId('level-l4').boundingBox();
  expect(l1Box.y).toBeLessThan(l2Box.y);
  expect(l2Box.y).toBeLessThan(l3Box.y);
  expect(l3Box.y).toBeLessThan(l4Box.y);

  // Verify horizontal order of executors inside l1 (codex-second before codex-main)
  const ex1Box = await page.getByTestId('executor-codex-second').boundingBox();
  const ex2Box = await page.getByTestId('executor-codex-main').boundingBox();
  expect(ex1Box.x).toBeLessThan(ex2Box.x);
  expect(Math.abs(ex1Box.y - ex2Box.y)).toBeLessThan(8);

  // Running badge visible on codex-second
  await expect(page.getByTestId('executor-codex-second')).toContainText('1 работает');

  // Deduplicated title: Copilot · Copilot -> Copilot
  await expect(page.getByTestId('executor-copilot').locator('.exec-title')).toHaveText('Copilot');

  // Hover connects the card to its source in the inspector in both directions.
  const second = page.getByTestId('source-openai-second');
  await page.getByTestId('executor-codex-second').hover();
  await expect(second).toHaveAttribute('data-highlighted', 'true');
  await page.getByTestId('source-openai-main').hover();
  await expect(page.getByTestId('executor-codex-main')).toHaveClass(/is-linked/);
  await expect(second).not.toHaveAttribute('data-highlighted', 'true');
});

test('dragging an executor to another level calls save with the new order', async ({ page }) => {
  await installFakeApi(page);
  await openLevels(page);

  await expect(page.getByTestId('scheme-canvas')).toHaveAttribute('data-ready', 'true');
  const sourceCard = page.getByTestId('executor-codex-main');
  const targetLevel = page.getByTestId('level-l2');
  await expect(sourceCard).toBeVisible();
  await expect(targetLevel).toBeVisible();

  const srcBox = await sourceCard.boundingBox();
  const dstBox = await targetLevel.boundingBox();

  // Drag codex-main from l1 into the right side of l2
  await page.mouse.move(srcBox.x + srcBox.width / 2, srcBox.y + srcBox.height / 2);
  await page.mouse.down();
  await page.mouse.move(srcBox.x + srcBox.width / 2, srcBox.y + srcBox.height / 2 + 14, { steps: 4 });
  await page.mouse.move(dstBox.x + dstBox.width - 40, dstBox.y + dstBox.height / 2, { steps: 12 });
  await page.mouse.up();

  // Wait for debounced autosave (400ms)
  await expect
    .poll(async () => page.evaluate(() => window.__savedCalls.length), { timeout: 5000 })
    .toBeGreaterThan(0);

  const saved = await page.evaluate(() => window.__savedCalls[window.__savedCalls.length - 1].scheme);
  const l1Ids = saved.subagents.levels.find((l) => l.id === 'l1').executors.map((e) => e.id);
  const l2Ids = saved.subagents.levels.find((l) => l.id === 'l2').executors.map((e) => e.id);

  expect(l1Ids).toEqual(['codex-second']);
  expect(l2Ids).toContain('codex-main');
  expect(l2Ids).toHaveLength(3);
});

test('toggling an executor off keeps the card in place and saves off: true', async ({ page }) => {
  await installFakeApi(page);
  await openLevels(page);

  const card = page.getByTestId('executor-codex-second');
  await expect(card).toBeVisible();
  const beforeBox = await card.boundingBox();

  const toggle = card.getByRole('switch');
  await expect(toggle).toHaveAttribute('aria-checked', 'true');
  await toggle.click();

  await expect(toggle).toHaveAttribute('aria-checked', 'false');
  await expect(card).toHaveAttribute('data-off', 'true');

  // Card stays in the same position
  const afterBox = await card.boundingBox();
  expect(Math.abs(afterBox.x - beforeBox.x)).toBeLessThan(2);
  expect(Math.abs(afterBox.y - beforeBox.y)).toBeLessThan(2);

  await expect
    .poll(async () => page.evaluate(() => window.__savedCalls.length), { timeout: 5000 })
    .toBeGreaterThan(0);

  const saved = await page.evaluate(() => window.__savedCalls[window.__savedCalls.length - 1].scheme);
  const ex = saved.subagents.levels[0].executors.find((e) => e.id === 'codex-second');
  expect(ex.off).toBe(true);
});

test('a Codex card with a set model runs only it until more models are added', async ({ page }) => {
  await installFakeApi(page);
  await openLevels(page);
  await page.getByTestId('executor-codex-second').click();
  await expect(page.getByText('Запускает только свою модель')).toBeVisible();
  await page.getByRole('button', { name: 'добавить модели' }).click();
  await page.locator('.check-chip', { hasText: 'Terra 6.1' }).click();

  await expect
    .poll(async () => page.evaluate(() => window.__savedCalls.at(-1)?.scheme.subagents.levels[0].executors[0].models))
    .toEqual(['gpt-6.2-sol', 'gpt-6.1-terra']);
});

test('Main source resets switch is locked', async ({ page }) => {
  await installFakeApi(page);
  await openLevels(page);

  const close = page.getByRole('button', { name: 'Закрыть инспектор' });
  const mainNode = page.getByTestId('source-openai-main');
  await expect(mainNode).toBeVisible();
  await expect(mainNode).toHaveAttribute('title', /ресеты: нельзя/);

  // Click Main source to open Inspector
  await mainNode.click();
  const resetsSwitch = page.getByTestId('source-resets-switch');
  await expect(resetsSwitch).toBeVisible();
  await expect(resetsSwitch).toBeDisabled();
  await expect(resetsSwitch).toHaveAttribute('aria-checked', 'false');

  // Another source signed into Main's account (mainAccount: true) is also locked with hint
  await close.click();
  const codexOwnNode = page.getByTestId('source-openai-own');
  await expect(codexOwnNode).toHaveAttribute('title', /ресеты: нельзя/);
  await codexOwnNode.click();
  await expect(resetsSwitch).toBeDisabled();
  await expect(resetsSwitch).toHaveAttribute('aria-checked', 'false');
  await expect(page.getByTestId('source-resets-hint')).toContainText(
    'тот же аккаунт, что Main — ресеты нельзя'
  );

  // Non-main subscription source (Second) has unlocked switch
  await close.click();
  await page.getByTestId('source-openai-second').click();
  await expect(resetsSwitch).toBeEnabled();
  await expect(resetsSwitch).toHaveAttribute('aria-checked', 'true');
});

test('monitoring shows running agents and stats renders chart', async ({ page }) => {
  await installFakeApi(page);
  await page.goto('/');

  await page.getByRole('tab', { name: 'Мониторинг' }).click();
  await expect(page.getByTestId('monitoring-view')).toBeVisible();

  const table = page.getByTestId('running-table');
  await expect(table).toBeVisible();
  await expect(page.getByTestId('running-row-a1b2')).toContainText('Починить ретраи при 429');
  await expect(page.getByTestId('running-row-a1b2')).toContainText('AgentProfiles');
  await expect(page.getByTestId('running-row-c3d4')).toContainText('ExampleStore');

  // Also verify Stats view opens cleanly with SVG bars
  await page.getByRole('tab', { name: 'Статистика' }).click();
  await expect(page.getByTestId('stats-view')).toBeVisible();
  await expect(page.locator('.stacked-svg rect')).not.toHaveCount(0);
});

test('an agent behind its latest release gets an update button that updates it', async ({ page }) => {
  await installFakeApi(page, {
    ...fixture,
    updates: {
      codex: { installed: true, via: 'npm', current: '0.174.0', latest: '0.177.3', available: true },
      copilot: { installed: true, via: 'self', current: '1.0.125', latest: '1.0.125', available: false },
    },
  });
  await openLevels(page);
  const button = page.getByTestId('lib-update-codex');
  await expect(button).toBeVisible();
  await expect(button).toHaveAttribute('title', /→ 0\.177\.3/);
  await expect(page.getByTestId('lib-update-copilot')).toHaveCount(0);

  await button.click();
  await expect.poll(() => page.evaluate(() => window.__updatedAgents)).toEqual(['codex']);
  await expect(button).toHaveCount(0);
});

test('a level accepts a new executor without a drag, undo restores its slot', async ({ page }) => {
  await installFakeApi(page);
  await openLevels(page);
  const slot = page.getByTestId('level-l3').getByRole('button', { name: 'Добавить исполнителя' });
  await slot.click();
  const dialog = page.getByRole('dialog', { name: 'Новый исполнитель' });
  await dialog.getByLabel('Агент').selectOption('codex');
  await dialog.getByLabel('Источник').selectOption('openai-main');
  await dialog.getByRole('button', { name: 'Добавить' }).click();
  await expect(slot).toHaveCount(0);
  await expect.poll(() => page.evaluate(() =>
    window.__savedCalls.at(-1)?.scheme.subagents.levels[2].executors.at(-1)?.source
  )).toBe('openai-main');
  await page.locator('.titlebar').getByRole('button', { name: 'Отменить', exact: true }).click();
  await expect(slot).toBeVisible();
  await page.keyboard.press('Control+y');
  await expect(slot).toHaveCount(0);
});

test('collapsed panels reopen via settings and search without losing access to sources and rules', async ({ page }) => {
  await installFakeApi(page);
  await openLevels(page);
  await page.getByRole('button', { name: 'Свернуть настройки' }).click();
  await expect(page.getByTestId('inspector')).toHaveCount(0);
  await page.getByRole('button', { name: 'Настройки схемы' }).click();
  await page.getByRole('button', { name: 'Все 8' }).click();
  await page.getByTestId('source-strata').click();
  await expect(page.getByTestId('executor-qwen')).toHaveClass(/is-linked/);
  await page.getByRole('button', { name: 'Закрыть инспектор' }).click();
  await page.getByTestId('rules-card').click();
  await expect(page.getByLabel('Общие указания')).toHaveValue(fixture.scheme.rules.guide);
  await page.getByRole('button', { name: 'Свернуть библиотеку' }).click();
  await page.keyboard.press('/');
  const search = page.getByRole('searchbox');
  await expect(search).toBeFocused();
  await search.fill('gemini-4-neon-high');
  await expect(page.getByTestId('lib-model-gemini-4-neon-high')).toBeVisible();
  expect(await page.evaluate(() => window.__savedCalls)).toEqual([]);
});

test('exhausted, unavailable and unreported sources stay distinct from switches', async ({ page }) => {
  const data = structuredClone(fixture);
  data.status.sources.github.windows = [{ name: 'month', usedPercent: 100, hasQuota: false }];
  data.status.sources.strata = { ok: false, error: 'Сервер не отвечает' };
  delete data.status.sources.google;
  await installFakeApi(page, data);
  await openLevels(page);
  const copilot = page.getByTestId('executor-copilot');
  await expect(copilot).toContainText('Лимит исчерпан');
  await expect(copilot.getByRole('switch')).toHaveAttribute('aria-checked', 'true');
  await expect(page.getByTestId('source-github')).toContainText('100%');
  await expect(page.getByTestId('executor-qwen')).toContainText('Нет связи');
  await expect(page.getByTestId('executor-agy')).toContainText('Нет данных');
  await page.getByRole('switch', { name: 'Маршрутизация субагентов' }).click();
  await expect(copilot).toHaveAttribute('data-status', 'disabled');
  await expect(page.locator('.junction.primary')).toHaveCount(0);
  await page.getByRole('tab', { name: 'Мониторинг' }).click();
  await page.getByRole('button', { name: 'Показать Copilot на схеме' }).click();
  await expect(page.getByTestId('source-resets-switch')).toBeVisible();
});

test('the initial route fits small and wide windows and resizes with the panels', async ({ page }) => {
  await page.emulateMedia({ colorScheme: 'dark', reducedMotion: 'reduce' });
  await installFakeApi(page);
  await page.setViewportSize({ width: 1100, height: 700 });
  await openLevels(page);
  await expect(page.getByTestId('scheme-canvas')).toHaveAttribute('data-ready', 'true');
  const routeFits = () => page.evaluate(() => {
    const canvas = document.querySelector('.canvas-shell').getBoundingClientRect();
    const nodes = [...document.querySelectorAll('.rf-card,.level-header,.add-level-frame > span')];
    return nodes.length === 14 && nodes.every((el) => {
      const r = el.getBoundingClientRect();
      return r.left >= canvas.left && r.right <= canvas.right && r.top >= canvas.top && r.bottom <= canvas.bottom;
    });
  });
  await expect.poll(routeFits).toBe(true);
  await page.getByRole('button', { name: 'Развернуть библиотеку' }).click();
  await expect.poll(routeFits).toBe(true);
  await page.setViewportSize({ width: 2560, height: 1377 });
  await expect.poll(routeFits).toBe(true);
  await page.getByRole('button', { name: 'Горячие клавиши' }).click();
  await expect(page.getByText('Поменять порядок')).toBeVisible();
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: 'Приблизить' }).click();
  await page.getByRole('button', { name: 'Вписать всю схему' }).click();
  await expect.poll(routeFits).toBe(true);
});

test('dropping an agent on a full level adds a second row and keeps the following level clear', async ({ page }) => {
  await installFakeApi(page);
  await openLevels(page);
  await expect(page.getByTestId('scheme-canvas')).toHaveAttribute('data-ready', 'true');
  await page.getByTestId('lib-agent-copilot').dragTo(page.getByTestId('executor-codex-main'));
  const dialog = page.getByRole('dialog', { name: 'Новый исполнитель' });
  await expect(dialog.getByLabel('Источник')).toHaveValue('github');
  await dialog.getByRole('button', { name: 'Добавить' }).click();
  await expect.poll(() => page.evaluate(() =>
    window.__savedCalls.at(-1)?.scheme.subagents.levels[0].executors.map((ex) => ex.agent)
  )).toEqual(['codex', 'codex', 'copilot']);
  const extra = await page.getByTestId('executor-copilot-copilot').boundingBox();
  const first = await page.getByTestId('executor-codex-second').boundingBox();
  const next = await page.getByTestId('executor-agy').boundingBox();
  expect(extra.y).toBeGreaterThan(first.y + first.height);
  expect(next.y).toBeGreaterThan(extra.y + extra.height);
});

test('moving an entire level preserves the order of its executors', async ({ page }) => {
  await installFakeApi(page);
  await openLevels(page);
  await expect(page.getByTestId('scheme-canvas')).toHaveAttribute('data-ready', 'true');
  const from = await page.getByTestId('level-l1').locator('.level-header').boundingBox();
  const to = await page.getByTestId('level-l2').locator('.level-header').boundingBox();
  await page.mouse.move(from.x + 8, from.y + from.height / 2);
  await page.mouse.down();
  await page.mouse.move(to.x + 8, to.y + to.height * 0.85, { steps: 14 });
  await page.mouse.up();
  await expect.poll(() => page.evaluate(() =>
    window.__savedCalls.at(-1)?.scheme.subagents.levels.map((level) => level.id)
  )).toEqual(['l2', 'l1', 'l3', 'l4']);
  const saved = await page.evaluate(() => window.__savedCalls.at(-1).scheme.subagents.levels[1]);
  expect(saved).toEqual(fixture.scheme.subagents.levels[0]);
});

test('edits free-form tags and notes, swaps accounts and keeps the original routing guide', async ({ page }) => {
  await installFakeApi(page);
  await page.goto('/');
  await expect(page.getByTestId('profile-gpt-6.2-sol')).toHaveClass(/lit/);
  await page.getByRole('button', { name: 'Добавить тег для Sol 6.2' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel('Новый тег').fill('отладка');
  await dialog.getByRole('button', { name: 'Добавить' }).click();
  await page.getByRole('tab', { name: 'Модели' }).click();
  const editor = page.getByTestId('model-tag-input');
  await editor.fill('проблемы синхронизации');
  await editor.press('Enter');
  await page.getByTestId('model-strong').fill('Многофайловые правки');
  await page.getByTestId('model-avoid').click();
  await page.getByTestId('model-account-up-codex-main').click();
  await expect.poll(() => page.evaluate(() => window.__savedCalls.at(-1)?.scheme.subagents.levels[0].executors[0].id))
    .toBe('codex-main');
  const saved = await page.evaluate(() => window.__savedCalls.at(-1).scheme);
  expect(saved.rules.selection.mode).toBe('lead');
  expect(saved.rules.selection.models[0]).toMatchObject({
    model: 'gpt-6.2-sol', tags: ['отладка', 'проблемы синхронизации'], strong: 'Многофайловые правки',
  });
  expect(saved.rules.models).toEqual(fixture.scheme.rules.models);
  expect(saved.rules.guide).toEqual(fixture.scheme.rules.guide);
  expect(saved.subagents.levels.slice(1)).toEqual(fixture.scheme.subagents.levels.slice(1));
});

test('shows only connected integration types, supports reserves, and does not fabricate explanations', async ({ page }) => {
  await installFakeApi(page);
  await page.goto('/');
  await expect(page.locator('.pg-host')).toHaveCount(2);
  await expect(page.getByTestId('run-inspector')).not.toContainText('Почему эта модель');
  await page.getByRole('button', { name: 'Следующий запуск' }).click();
  await expect(page.getByTestId('profile-gemini-4-neon-high')).toHaveClass(/lit/);
  await page.getByRole('tab', { name: 'Агенты' }).click();
  await expect(page.getByTestId('lead-switch-codex')).toHaveAttribute('aria-checked', 'false');
  await expect(page.getByTestId('agent-row-antigravity').getByRole('switch')).toHaveCount(0);
  await page.getByRole('tab', { name: 'Источники' }).click();
  await page.getByTestId('source-row-openai-main').click();
  const slider = page.getByTestId('source-reserve');
  await slider.press('ArrowRight');
  await expect.poll(() => page.evaluate(() =>
    window.__savedCalls.at(-1)?.scheme.sources.find(s => s.id === 'openai-main').reservePercent || 0
  )).toBeGreaterThan(0);
  await expect(page.getByTestId('source-autoreset')).toBeDisabled();
});

test('the actual report, including reasons and a failed first choice, can be opened on the graph', async ({ page }) => {
  const data = structuredClone(fixture);
  data.status.running = [];
  data.history.recentRuns = [{
    ...fixture.status.running[0], status: 'completed', durationMs: 2000, source: 'openai-second',
    selection: { mode: 'lead', tags: ['тесты'], reason: 'Нужен регрессионный тест' },
    events: [{ kind: 'skipped', executor: 'codex-main', source: 'openai-main', reason: 'reserve-threshold' }],
  }];
  await installFakeApi(page, data);
  await page.goto('/');
  await page.getByRole('tab', { name: 'Запуски' }).click();
  await page.getByTestId('run-row-a1b2').click();
  await expect(page.getByTestId('run-inspector')).toContainText('Нужен регрессионный тест');
  await expect(page.getByTestId('run-timeline')).toContainText('Достигнут личный резерв');
  await page.getByRole('button', { name: 'Показать на схеме' }).click();
  await expect(page.getByTestId('profile-gpt-6.2-sol')).toHaveClass(/lit/);
  expect(await page.evaluate(() => window.__savedCalls)).toEqual([]);
});

test('auto mode changes and model ordering are persisted separately from executor levels', async ({ page }) => {
  await installFakeApi(page);
  await page.goto('/');
  await page.getByTestId('open-selection').click();
  await page.getByRole('radio', { name: 'Ведущий агент' }).check();
  await page.getByRole('button', { name: 'Заполнить пустые теги' }).click();
  await expect(page.getByTestId('profile-gemini-4-neon-high')).toContainText('поиск');
  await page.getByRole('radio', { name: 'Локальная модель' }).check();
  await page.getByRole('button', { name: 'Повысить приоритет gemini-4-neon-high' }).click();
  await expect.poll(() => page.evaluate(() =>
    window.__savedCalls.at(-1)?.scheme.rules.selection.models[0].model
  )).toBe('gemini-4-neon-high');
  const saved = await page.evaluate(() => window.__savedCalls.at(-1).scheme);
  expect(saved.rules.selection.mode).toBe('local');
  expect(saved.subagents).toEqual(fixture.scheme.subagents);
  await page.getByRole('button', { name: 'Вернуться к правилам уровней' }).click();
  await expect.poll(() => page.evaluate(() => window.__savedCalls.at(-1)?.scheme.rules.selection)).toBeUndefined();
  await page.getByRole('radio', { name: 'Ведущий агент' }).check();
  await expect.poll(() => page.evaluate(() => window.__savedCalls.at(-1)?.scheme.rules.selection?.models)).toEqual(saved.rules.selection.models);
});

test('adds an existing catalog model to the graph with a compatible account', async ({ page }) => {
  const data = structuredClone(fixture);
  data.catalog.models = {
    'claude-code': { anthropic: [{ id: 'claude-opus-5-5', name: 'Opus 5.5' }] },
    antigravity: { google: [{ id: 'gemini-4-neon-high', name: 'Gemini 4 Neon' }] },
    copilot: { github: [{ id: 'auto', name: 'Auto' }] },
  };
  await installFakeApi(page, data);
  await page.goto('/');
  await page.getByRole('button', { name: 'Модель', exact: true }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('combobox', { name: 'Модель', exact: true }).selectOption('claude-opus-5-5');
  await expect(dialog.getByRole('combobox', { name: 'Агент и источник' }).locator('option:checked')).toContainText('Claude Code');
  await dialog.getByRole('button', { name: 'Добавить', exact: true }).click();
  await expect(page.getByTestId('models-view')).toBeVisible();
  await page.getByRole('tab', { name: 'Схема' }).click();
  await expect(page.getByTestId('profile-claude-opus-5-5')).toBeVisible();
  await expect.poll(() => page.evaluate(() => window.__savedCalls.at(-1)?.scheme.subagents.levels.at(-1).executors[0]))
    .toMatchObject({ model: 'claude-opus-5-5', agent: 'claude-code', source: 'anthropic' });
});

test('maps the qualified local model in a Copilot report to the right account', async ({ page }) => {
  const data = structuredClone(fixture);
  data.status.running = [{
    ...fixture.status.running[0], model: 'strata/qwen4', executor: 'qwen', agent: 'copilot', source: 'strata',
  }];
  await installFakeApi(page, data);
  await page.goto('/');
  await expect(page.getByTestId('profile-qwen4').locator('.pg-account.actual')).toBeVisible();
});

test('preparing notes and tags in the catalog leaves the active rules intact', async ({ page }) => {
  await installFakeApi(page);
  await page.goto('/');
  await page.getByRole('tab', { name: 'Модели' }).click();
  await page.getByTestId('model-item-claude-opus-5-5').click();
  await page.getByTestId('model-strong').fill('Работа с персонажами');
  const field = page.getByTestId('model-tag-input');
  await field.fill('#сюжет');
  await field.press('Enter');
  await expect.poll(() => page.evaluate(() => window.__savedCalls.at(-1)?.scheme.rules.savedSelection?.models.at(-1)))
    .toMatchObject({ model: 'claude-opus-5-5', strong: 'Работа с персонажами', tags: ['сюжет'] });
  const saved = await page.evaluate(() => window.__savedCalls.at(-1).scheme);
  expect(saved.rules.selection).toBeUndefined();
  expect(saved.subagents).toEqual(fixture.scheme.subagents);
});

test('serializes overlapping saves using the version returned by the first write', async ({ page }) => {
  await installFakeApi(page);
  await page.goto('/');
  await page.getByTestId('open-selection').click();
  await page.evaluate(() => {
    const save = window.api.scheme.save;
    const wait = new Promise((resolve) => { window.finishFirst = resolve; });
    window.api.scheme.save = async (...args) => {
      const result = await save(...args);
      if (window.__savedCalls.length === 1) await wait;
      return result;
    };
  });
  await page.getByRole('radio', { name: 'Ведущий агент' }).check();
  await expect.poll(() => page.evaluate(() => window.__savedCalls.length)).toBe(1);
  await page.getByRole('radio', { name: 'По порядку' }).check();
  // Let the second debounce expire while the first write is still waiting for its reply.
  await page.waitForTimeout(500);
  await page.evaluate(() => window.finishFirst());
  await expect.poll(() => page.evaluate(() => window.__savedCalls.map((item) => item.etag))).toEqual(['etag-1', 'etag-2']);
  expect(await page.evaluate(() => window.__savedCalls.at(-1).scheme.rules.selection.mode)).toBe('priority');
});

test('closing an inactive window commits a focused note before it exits', async ({ page }) => {
  await installFakeApi(page);
  await page.goto('/');
  await page.getByRole('tab', { name: 'Модели' }).click();
  await page.getByTestId('model-strong').fill('Работа со схемами');
  const prevented = await page.evaluate(() => {
    window.close = () => { window.savedAtClose = window.__savedCalls.at(-1)?.scheme; };
    return !window.dispatchEvent(new Event('beforeunload', { cancelable: true }));
  });
  expect(prevented).toBe(true);
  await expect.poll(() => page.evaluate(() => window.savedAtClose?.rules.savedSelection.models[0]))
    .toMatchObject({ strong: 'Работа со схемами' });
});

test('pausing and restoring a model preserves the individually disabled account', async ({ page }) => {
  const data = structuredClone(fixture);
  data.scheme.subagents.levels[0].executors[1].off = true;
  await installFakeApi(page, data);
  await page.goto('/');
  await page.getByRole('tab', { name: 'Модели' }).click();
  await page.getByTestId('model-on-scheme').click();
  await expect(page.getByTestId('model-on-scheme')).toHaveAttribute('aria-checked', 'false');
  await page.getByTestId('model-on-scheme').click();
  await expect.poll(() => page.evaluate(() => window.__savedCalls.at(-1)?.scheme.subagents.levels[0].executors))
    .toEqual(data.scheme.subagents.levels[0].executors);
});

test('a minimal v2 scheme can be opened and edited without any sources', async ({ page }) => {
  await installFakeApi(page, { ...fixture, scheme: { version: 2 }, status: { running: [] } });
  await page.goto('/');
  await expect(page.getByTestId('selection-panel')).toBeVisible();
  await page.getByRole('radio', { name: 'По порядку' }).check();
  await expect.poll(() => page.evaluate(() => window.__savedCalls.at(-1)?.scheme.rules.selection.mode)).toBe('priority');
});

test('navigates from the only running task to a completed task in the full list', async ({ page }) => {
  const data = structuredClone(fixture);
  data.status.running = data.status.running.slice(0, 1);
  data.history.recentRuns = [{ id: 'previous', task: 'Предыдущая задача', status: 'completed' }];
  await installFakeApi(page, data);
  await page.goto('/');
  await page.getByRole('tab', { name: 'Запуски' }).click();
  await page.getByRole('button', { name: 'Следующий запуск' }).click();
  await expect(page.getByTestId('run-inspector')).toContainText('Предыдущая задача');
});

test('model balances reflect the relevant quota group and the measured reserve', async ({ page }) => {
  const data = structuredClone(fixture);
  const reset = Date.now() + 3600000;
  const resetsAt = new Date(reset).toISOString();
  const gemini = { name: 'week', usedPercent: 79.9, resetsAt };
  const claude = { name: 'week', group: 'Claude and GPT models', usedPercent: 100, resetsAt };
  data.scheme.sources.find((source) => source.id === 'google').reservePercent = 20;
  data.status.sources.google = {
    ok: true, windows: [gemini, claude],
    reserve: { percent: 20, remaining: 0, blocked: true, reason: 'exhausted', resetsAt: reset },
    quotaGroups: {
      gemini: { windows: [gemini], reserve: { percent: 20, remaining: 20.1, blocked: false } },
      'claude-gpt': { windows: [claude], reserve: { percent: 20, remaining: 0, blocked: true, reason: 'exhausted', resetsAt: reset } },
    },
  };
  data.status.sources.github = {
    ok: false, windows: [],
    reserve: { percent: 0, remaining: 0, blocked: true, reason: 'exhausted', resetsAt: reset },
  };
  data.status.sources['openai-own'] = {
    ok: true, windows: [{ name: 'week', usedPercent: null, hasQuota: false, resetsAt }],
  };
  await installFakeApi(page, data);
  await page.goto('/');
  await expect(page.getByTestId('profile-gemini-4-neon-high').locator('.ap-balance')).toHaveText('20%');
  await page.getByRole('tab', { name: 'Источники' }).click();
  await expect(page.getByTestId('source-row-google')).toContainText('Не все группы доступны');
  await expect(page.getByTestId('source-row-openai-own')).toContainText('Нет данных');
  await page.getByTestId('source-row-github').click();
  await expect(page.getByTestId('source-row-github')).toContainText('Исчерпан');
  await expect(page.getByRole('complementary', { name: 'Настройки источника' })).not.toContainText('Нет свежих данных');
});

test('a late response for 7 days cannot replace the selected 30-day statistics', async ({ page }) => {
  await installFakeApi(page);
  await page.goto('/');
  await page.getByTestId('profile-graph').waitFor();
  await page.evaluate(() => {
    window.api.history = async (days) => {
      if (days === 7) await new Promise(resolve => { window.releaseWeek = resolve; });
      return { total: days * 2 };
    };
  });
  await page.getByRole('tab', { name: 'Статистика' }).click();
  await page.waitForFunction(() => Boolean(window.releaseWeek));
  await page.getByRole('radio', { name: '30 дней' }).click();
  const total = page.getByTestId('stats-view').locator('.kpi-value').first();
  await expect(total).toHaveText('60');
  await page.evaluate(() => {
    window.releaseWeek();
    return new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
  });
  await expect(total).toHaveText('60');
});

test('highlights exactly one binding when two executors use the same account', async ({ page }) => {
  const data = structuredClone(fixture);
  const executors = data.scheme.subagents.levels[0].executors;
  executors.push({ ...executors[0], id: 'alternate', tasks: 'read-only' });
  data.status.running[0].source = executors[0].source;
  await installFakeApi(page, data);
  await page.goto('/');
  const rows = page.getByTestId('profile-gpt-6.2-sol').locator('.pg-account');
  await expect(rows.first()).toHaveClass(/actual/);
  await expect(rows.last()).not.toHaveClass(/actual/);
});

test('adding a third account keeps the first two in order across levels', () => {
  const scheme = structuredClone(fixture.scheme);
  const model = 'gpt-6.2-sol';
  const levels = scheme.subagents.levels;
  levels[1].executors.push(levels[0].executors.pop());
  addBinding(scheme, model, 'codex', 'openai-own', 'all');
  const accounts = buildProfiles(scheme).find((p) => p.model === model).executors.map((ex) => ex.source);
  expect(accounts).toEqual(['openai-second', 'openai-main', 'openai-own']);
});
