import { test, expect } from '@playwright/test';
import { addBinding, buildProfiles } from '../src/domain/selection.js';
import {
  fixture,
  STORED,
  installFakeApi,
  open,
  shownOrder,
  lastSaved,
  savedLevels,
  oneCardPerLevel,
  card,
  savedCard,
  openCard,
  openModelTags,
  dragGrip,
} from './support.js';

test('the queue lists the cards in stored order and marks the running one', async ({ page }) => {
  await installFakeApi(page);
  await open(page);
  expect(await shownOrder(page)).toEqual(STORED);
  await expect(page.getByRole('radio', { name: 'По порядку' })).toHaveAttribute('aria-checked', 'true');
  await expect(card(page, 'codex-second').locator('.sa-running-count')).toHaveText('В работе');
  await expect(card(page, 'codex-main').locator('.sa-running-count')).toHaveCount(0);
  await expect(page.getByTestId('queue-status')).toContainText('Задачи берёт Sol 6.2');
  expect(await page.evaluate(() => window.__savedCalls)).toEqual([]);
});

test('before the first limits arrive the status line waits instead of raising an alarm', async ({ page }) => {
  await installFakeApi(page, fixture, { statusPending: true });
  await open(page);
  await expect(page.getByTestId('queue-status')).toHaveText('Проверяю лимиты аккаунтов…');
  await expect(page.getByTestId('queue-status')).not.toHaveAttribute('data-tone', 'danger');
});

const SECOND_OUT = { executor: 'codex-second', reason: 'source-exhausted', model: 'gpt-6.2-sol', resetsAt: '2026-12-17T14:46:00.000Z' };
const takenByMain = (skipped) => ({ ok: true, executor: 'codex-main', source: 'openai-main', model: 'gpt-6.2-sol', substituted: false, skipped });

test('the core route names who takes tasks and why the cards above are skipped', async ({ page }) => {
  await installFakeApi(page, fixture, {
    routePreview: {
      at: fixture.status.at,
      writers: takenByMain([SECOND_OUT, { executor: 'claude-local', reason: 'tasks-mismatch', tasks: 'read-only' }]),
      readOnly: takenByMain([SECOND_OUT]),
    },
  });
  await open(page);
  const status = page.getByTestId('queue-status');
  await expect(status).toContainText('Задачи берёт Sol 6.2 · Codex · Main');
  await expect(status).toContainText('Sol 6.2 · Second — лимит до 17 дек');
  await expect(card(page, 'codex-second').locator('.sa-pill')).toHaveText('Лимит до 17 дек');
  await expect(card(page, 'codex-main').locator('.sa-pill')).toHaveText('Берёт задачи');
  await expect(card(page, 'claude-local').locator('.sa-pill')).toHaveCount(0);
});

test('when nobody can take a task the headline names the nearest reset', async ({ page }) => {
  const none = { ok: false, reason: 'exhausted', error: '', skipped: [SECOND_OUT] };
  await installFakeApi(page, fixture, { routePreview: { at: fixture.status.at, writers: none, readOnly: none } });
  await open(page);
  const status = page.getByTestId('queue-status');
  await expect(status).toHaveAttribute('data-tone', 'danger');
  await expect(status).toContainText('Сейчас задачу взять некому. Ближайший сброс: Second, 17 дек.');
});

test('the model name opens a picker, and a model another agent runs moves the card there', async ({ page }) => {
  await installFakeApi(page);
  await open(page);
  await card(page, 'codex-second').locator('.sa-model').click();
  const picker = page.getByTestId('model-picker');
  await picker.getByRole('textbox', { name: 'Найти модель' }).fill('opus');
  await picker.locator('[data-model="claude-opus-5-6"]').click();
  await expect(picker).toHaveCount(0);
  await expect(card(page, 'codex-second').locator('.sa-model')).toContainText('Opus 5.6');
  await expect(page.getByTestId('toast')).toContainText('субагент переключён на Claude Code · Claude');
  await expect.poll(() => lastSaved(page).then((scheme) => savedCard(scheme, 'codex-second')))
    .toMatchObject({ agent: 'claude-code', source: 'anthropic', model: 'claude-opus-5-6' });
});

test('a large picker can scroll, jump beyond visible choices by keyboard and find a late model', async ({ page }) => {
  const data = structuredClone(fixture);
  data.catalog.models = Array.from({ length: 600 }, (_, i) => ({
    id: 'gpt-test-' + i, label: 'Option ' + i, agents: ['codex'], vendor: 'openai',
  }));
  await installFakeApi(page, data);
  await open(page);
  await card(page, 'codex-main').locator('.sa-model').click();
  const picker = page.getByTestId('model-picker');
  const input = picker.getByRole('textbox');
  expect(await picker.locator('[data-model]').count()).toBeLessThan(60);
  await input.press('ArrowUp');
  const end = picker.locator('[data-model="gpt-test-599"]');
  await expect(end).toBeFocused();
  await expect(end).toBeInViewport();
  await end.press('ArrowUp');
  await expect(picker.locator('[data-model="gpt-test-598"]')).toBeFocused();
  await end.focus();
  await picker.locator('.mp-list').evaluate(el => { el.scrollTop = el.scrollHeight / 2; });
  await expect(picker.locator('[data-model="gpt-test-302"]')).toBeInViewport();
  await expect(end).toBeFocused();
  await input.fill('gpt-test-567');
  await expect(picker.locator('[data-model="gpt-test-567"]')).toBeInViewport();
  await input.press('Enter');
  await expect(card(page, 'codex-main').locator('.sa-model')).toHaveText('Option 567');
});

test('Enter on the current model ID never picks a longer match', async ({ page }) => {
  const data = structuredClone(fixture);
  data.catalog.models.unshift({ id: 'gpt-6.2-sol-preview', label: 'Sol preview', vendor: 'openai' });
  await installFakeApi(page, data);
  await open(page);
  const trigger = card(page, 'codex-main').locator('.sa-model');
  await trigger.click();
  const picker = page.getByTestId('model-picker');
  await picker.getByRole('textbox').fill('GPT-6.2-SOL');
  await expect(picker.locator('[data-model="gpt-6.2-sol-preview"]')).toBeEnabled();
  await page.keyboard.press('Enter');
  await expect(picker).toHaveCount(0);
  await expect(trigger).toBeFocused();
  await expect(trigger).toContainText('Sol 6.2');
  expect(await page.evaluate(() => window.__savedCalls)).toEqual([]);
});

test('Escape closes the model picker without a change and returns focus to the model name', async ({ page }) => {
  await installFakeApi(page);
  await open(page);
  const trigger = card(page, 'codex-main').locator('.sa-model');
  await trigger.click();
  await expect(page.getByTestId('model-picker')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('model-picker')).toHaveCount(0);
  await expect(trigger).toBeFocused();
  expect(await page.evaluate(() => window.__savedCalls)).toEqual([]);
});

test('dragging a card saves one card per level, a card dragged out of its model group takes the group along', async ({ page }) => {
  await installFakeApi(page);
  await open(page);
  await dragGrip(page, 'agy', 'codex-second', 'above');
  const first = ['agy', 'codex-second', 'codex-main', 'copilot', 'qwen', 'claude-writers', 'claude-local'];
  await expect.poll(() => shownOrder(page)).toEqual(first);
  await expect.poll(() => savedLevels(page)).toEqual(oneCardPerLevel(first));

  await dragGrip(page, 'codex-main', 'copilot', 'below');
  const second = ['agy', 'copilot', 'codex-second', 'codex-main', 'qwen', 'claude-writers', 'claude-local'];
  await expect.poll(() => shownOrder(page)).toEqual(second);
  await expect.poll(() => savedLevels(page)).toEqual(oneCardPerLevel(second));
});

test('a keyboard move is undone with Ctrl+Z and repeated with Ctrl+Y', async ({ page }) => {
  await installFakeApi(page);
  await open(page);
  const moved = ['agy', ...STORED.filter((id) => id !== 'agy')];
  await card(page, 'agy').locator('.sa-grip').press('ArrowUp');
  await expect.poll(() => shownOrder(page)).toEqual(moved);
  await expect.poll(() => savedLevels(page)).toEqual(oneCardPerLevel(moved));

  await card(page, 'agy').locator('.sa-model').click();
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Control+z');
  expect(await shownOrder(page)).toEqual(moved);
  await page.keyboard.press('Escape');
  await page.keyboard.press('Control+z');
  await expect.poll(() => shownOrder(page)).toEqual(STORED);
  await expect.poll(() => lastSaved(page).then((scheme) => scheme?.subagents)).toEqual(fixture.scheme.subagents);

  await page.keyboard.press('Control+y');
  await expect.poll(() => shownOrder(page)).toEqual(moved);
  await expect.poll(() => savedLevels(page)).toEqual(oneCardPerLevel(moved));
});

test('switching a card off saves off: true and keeps its place', async ({ page }) => {
  await installFakeApi(page);
  await open(page);
  const toggle = card(page, 'codex-second').getByRole('switch');
  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-checked', 'false');
  await expect.poll(() => lastSaved(page).then((scheme) => savedCard(scheme, 'codex-second')?.off)).toBe(true);
  expect(await shownOrder(page)).toEqual(STORED);
  expect((await savedLevels(page)).flat()).toEqual(STORED);
  await expect(page.getByTestId('queue-status')).toContainText('Задачи берёт Sol 6.2 · Codex · Main');
});

test('choosing by tags follows the queue: models in order, fallback from the top card', async ({ page }) => {
  await installFakeApi(page);
  await open(page);
  await page.getByRole('radio', { name: 'По тегам' }).click();
  await expect.poll(() => lastSaved(page).then((scheme) => scheme?.rules.selection?.mode)).toBe('lead');
  let selection = (await lastSaved(page)).rules.selection;
  expect(selection.fallback).toBe('gpt-6.2-sol');
  expect(selection.models.map((profile) => profile.model))
    .toEqual(['gpt-6.2-sol', 'gemini-4-neon-high', 'auto', 'qwen4', 'claude-sonnet-5-5', 'local']);

  const grip = card(page, 'claude-writers').locator('.sa-grip');
  for (let step = 0; step < 4; step += 1) await grip.press('ArrowUp');
  await expect.poll(() => shownOrder(page).then((ids) => ids[0])).toBe('claude-writers');
  await expect.poll(() => lastSaved(page).then((scheme) => scheme?.rules.selection.fallback)).toBe('claude-sonnet-5-5');
  selection = (await lastSaved(page)).rules.selection;
  expect(selection.models[0].model).toBe('claude-sonnet-5-5');

  await page.getByRole('radio', { name: 'Локальной моделью' }).click();
  await expect.poll(() => lastSaved(page).then((scheme) => scheme?.rules.selection.mode)).toBe('local');
  expect((await shownOrder(page))[0]).toBe('claude-writers');
});

test('picking a model another agent runs moves the card to that agent and account', async ({ page }) => {
  await installFakeApi(page);
  await open(page);
  const inspector = await openCard(page, 'codex-second');
  await inspector.getByRole('button', { name: /^Модель/ }).click();
  const picker = page.getByTestId('model-picker');
  await picker.getByRole('textbox', { name: 'Найти модель' }).fill('opus');
  await picker.locator('[data-model="claude-opus-5-6"]').click();
  await expect(page.getByTestId('executor-retarget-note')).toContainText('Claude Code');
  await expect(inspector.getByRole('combobox', { name: /^Агент/ })).toHaveValue('claude-code');
  await expect(inspector.getByRole('combobox', { name: /^Аккаунт/ })).toHaveValue('anthropic');
  await expect.poll(() => lastSaved(page).then((scheme) => savedCard(scheme, 'codex-second')))
    .toMatchObject({ agent: 'claude-code', source: 'anthropic', model: 'claude-opus-5-6' });
});

test('a tag typed in the card panel turns on choosing by tags and is shared by every card of the model', async ({ page }) => {
  await installFakeApi(page);
  await open(page);
  await openModelTags(page, 'codex-second');
  const input = page.getByTestId('model-tag-input');
  await input.fill('отладка');
  await input.press('Enter');
  await expect(page.getByTestId('toast')).toContainText('Включён выбор по тегам');
  await expect(page.getByRole('radio', { name: 'По тегам' })).toHaveAttribute('aria-checked', 'true');
  await expect(card(page, 'codex-second').locator('.sa-tags')).toContainText('отладка');
  await expect(card(page, 'codex-main').locator('.sa-tags')).toContainText('отладка');
  await expect.poll(() => lastSaved(page).then((scheme) => scheme?.rules.selection?.models[0]))
    .toMatchObject({ model: 'gpt-6.2-sol', tags: ['отладка'] });
  expect((await lastSaved(page)).rules.selection.mode).toBe('lead');

  await page.getByTestId('model-strong').fill('Многофайловые правки');
  await page.getByTestId('model-strong').blur();
  await expect.poll(() => lastSaved(page).then((scheme) => scheme?.rules.selection.models[0]))
    .toMatchObject({ model: 'gpt-6.2-sol', tags: ['отладка'], strong: 'Многофайловые правки' });
  expect((await lastSaved(page)).rules.guide).toBe(fixture.scheme.rules.guide);
});

test('a new card lands after its model group or last for a new model, and opens', async ({ page }) => {
  await installFakeApi(page);
  await open(page);
  const dialog = page.getByRole('dialog', { name: 'Добавить субагента' });

  await page.getByTestId('add-card').click();
  await dialog.getByTestId('account-openai-own').click();
  await dialog.getByRole('combobox', { name: 'Модель' }).selectOption('gpt-6.2-sol');
  await dialog.getByRole('button', { name: 'Добавить субагента' }).click();
  const sol = 'codex-openai-own-gpt-6-2-sol';
  const withSol = [...STORED.slice(0, 2), sol, ...STORED.slice(2)];
  await expect.poll(() => shownOrder(page)).toEqual(withSol);
  await expect(card(page, sol).locator('.sa-open')).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByTestId('inspector').getByRole('combobox', { name: /^Аккаунт/ })).toHaveValue('openai-own');
  await expect.poll(() => savedLevels(page)).toEqual(oneCardPerLevel(withSol));

  await page.getByTestId('add-card').click();
  await dialog.getByTestId('account-anthropic').click();
  await dialog.getByRole('combobox', { name: 'Модель' }).selectOption('claude-opus-5-6');
  await dialog.getByRole('button', { name: 'Добавить субагента' }).click();
  const opus = 'claude-code-anthropic-claude-opus-5-6';
  await expect.poll(() => shownOrder(page)).toEqual([...withSol, opus]);
  await expect(card(page, opus).locator('.sa-open')).toHaveAttribute('aria-pressed', 'true');
  await expect.poll(() => savedLevels(page)).toEqual(oneCardPerLevel([...withSol, opus]));
});

test('a duplicate follows its card, a deleted card leaves no empty level', async ({ page }) => {
  await installFakeApi(page);
  await open(page);
  let inspector = await openCard(page, 'agy');
  await inspector.getByRole('button', { name: 'Дублировать' }).click();
  const duplicated = [...STORED.slice(0, 3), 'agy-2', ...STORED.slice(3)];
  await expect.poll(() => shownOrder(page)).toEqual(duplicated);
  await expect(card(page, 'agy-2').locator('.sa-open')).toHaveAttribute('aria-pressed', 'true');
  await expect.poll(() => savedLevels(page)).toEqual(oneCardPerLevel(duplicated));

  inspector = await openCard(page, 'qwen');
  await inspector.getByRole('button', { name: 'Удалить', exact: true }).click();
  const remaining = duplicated.filter((id) => id !== 'qwen');
  await expect(card(page, 'qwen')).toHaveCount(0);
  await expect(page.getByTestId('inspector')).toHaveCount(0);
  await expect.poll(() => savedLevels(page)).toEqual(oneCardPerLevel(remaining));
  expect(savedCard(await lastSaved(page), 'agy-2')).toMatchObject({ agent: 'antigravity', source: 'google', model: 'gemini-4-neon-high' });
});

test('settings turn routing off, Escape closes them and returns focus to the gear', async ({ page }) => {
  await installFakeApi(page);
  await open(page);
  const gear = page.getByTestId('open-settings');
  await gear.click();
  const drawer = page.getByTestId('settings-drawer');
  await expect(drawer).toBeVisible();
  await drawer.getByRole('switch', { name: 'Маршрутизация субагентов' }).click();
  await expect.poll(() => lastSaved(page).then((scheme) => scheme?.subagents.enabled)).toBe(false);
  await expect(page.getByTestId('queue-status')).toContainText('Субагенты выключены');
  await page.keyboard.press('Escape');
  await expect(drawer).toHaveCount(0);
  await expect(gear).toBeFocused();
});

test('a conflicting save shows the newer settings and keeps the local edit one undo away', async ({ page }) => {
  const newer = structuredClone(fixture.scheme);
  newer.subagents.levels = newer.subagents.levels.filter((level) => level.id !== 'l3');
  await installFakeApi(page, fixture, { saveReplies: [{ status: 409, scheme: newer, etag: 'etag-9' }] });
  await open(page);
  const toggle = card(page, 'codex-second').getByRole('switch');
  await toggle.click();
  await expect(page.getByTestId('conflict-banner')).toContainText('ваши правки не записаны');
  await expect(card(page, 'qwen')).toHaveCount(0);
  await expect(toggle).toHaveAttribute('aria-checked', 'true');

  await page.keyboard.press('Control+z');
  await expect(card(page, 'qwen')).toBeVisible();
  await expect(toggle).toHaveAttribute('aria-checked', 'false');
  await expect.poll(() => page.evaluate(() => window.__savedCalls.length)).toBe(2);
  const retry = await page.evaluate(() => window.__savedCalls[1]);
  expect(retry.etag).toBe('etag-9');
  expect(savedCard(retry.scheme, 'codex-second').off).toBe(true);
});

test('a late manual reload cannot replace edits made while the file was being read', async ({ page }) => {
  await installFakeApi(page, fixture, { load: { readOnlyReason: 'unreadable' } });
  await open(page);
  await page.evaluate(() => {
    const read = window.api.scheme.load;
    window.api.scheme.load = () => new Promise(resolve => {
      window.finishRead = async () => resolve({ ...await read(), readOnlyReason: null, etag: 'new' });
    });
  });
  const banner = page.getByTestId('read-only-banner');
  await banner.getByRole('button', { name: 'Перечитать' }).click();
  const toggle = card(page, 'codex-second').getByRole('switch');
  await toggle.click();
  await page.evaluate(() => window.finishRead());
  await page.keyboard.press('Control+z');
  await expect(toggle).toHaveAttribute('aria-checked', 'true');
  await page.keyboard.press('Control+y');
  await expect(toggle).toHaveAttribute('aria-checked', 'false');
  await expect(banner).toBeVisible();
});

test('a read-only file refuses saves until it is replaced on purpose', async ({ page }) => {
  await installFakeApi(page, fixture, { load: { readOnlyReason: 'unreadable' } });
  await open(page);
  const banner = page.getByTestId('read-only-banner');
  await expect(banner).toContainText('не читается');
  await card(page, 'codex-second').getByRole('switch').click();
  await expect(page.getByTestId('toast')).toContainText('ничего не сохраняет');
  expect(await page.evaluate(() => window.__savedCalls.length)).toBe(0);

  page.once('dialog', (dialog) => dialog.accept());
  await banner.getByRole('button', { name: 'Заменить файл' }).click();
  await expect.poll(() => page.evaluate(() => window.__savedCalls.length)).toBe(1);
  const call = await page.evaluate(() => window.__savedCalls[0]);
  expect(call.options).toEqual({ force: true });
  expect(savedCard(call.scheme, 'codex-second').off).toBe(true);
  await expect(banner).toHaveCount(0);
});

test('a save the lead agent did not receive is reported', async ({ page }) => {
  await installFakeApi(page, fixture, {
    saveReplies: [{ status: 200, etag: 'etag-2', source: 'file', applyError: 'Claude Code не отвечает' }],
  });
  await open(page);
  await card(page, 'agy').getByRole('switch').click();
  await expect(page.getByTestId('toast')).toContainText('Primary Agent не получил настройки: Claude Code не отвечает');
});

test('serializes overlapping saves using the version returned by the first write', async ({ page }) => {
  await installFakeApi(page);
  await open(page);
  await page.evaluate(() => {
    const save = window.api.scheme.save;
    const wait = new Promise((resolve) => { window.finishFirst = resolve; });
    window.api.scheme.save = async (...args) => {
      const result = await save(...args);
      if (window.__savedCalls.length === 1) await wait;
      return result;
    };
  });
  await page.getByRole('radio', { name: 'По тегам' }).click();
  await expect.poll(() => page.evaluate(() => window.__savedCalls.length)).toBe(1);
  await page.getByRole('radio', { name: 'По порядку' }).click();
  // Let the second debounce expire while the first write is still waiting for its reply.
  await page.waitForTimeout(500);
  await page.evaluate(() => window.finishFirst());
  await expect.poll(() => page.evaluate(() => window.__savedCalls.map((item) => item.etag))).toEqual(['etag-1', 'etag-2']);
  const rules = await page.evaluate(() => window.__savedCalls.at(-1).scheme.rules);
  expect(rules.selection).toBeUndefined();
  expect(rules.savedSelection.mode).toBe('lead');
});

test('closing the window commits a focused note before it exits', async ({ page }) => {
  await installFakeApi(page);
  await open(page);
  await openModelTags(page, 'codex-second');
  await page.getByTestId('model-strong').fill('Работа со схемами');
  const prevented = await page.evaluate(() => {
    window.close = () => { window.savedAtClose = window.__savedCalls.at(-1)?.scheme; };
    return !window.dispatchEvent(new Event('beforeunload', { cancelable: true }));
  });
  expect(prevented).toBe(true);
  await expect.poll(() => page.evaluate(() =>
    window.savedAtClose?.rules.savedSelection.models.find((profile) => profile.model === 'gpt-6.2-sol')
  )).toMatchObject({ strong: 'Работа со схемами' });
});

test('a minimal v2 scheme opens without errors and accepts a first change', async ({ page }) => {
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('console', (message) => { if (message.type() === 'error') errors.push(message.text()); });
  await installFakeApi(page, { ...fixture, scheme: { version: 2 }, status: { running: [] } });
  await page.goto('/');
  await expect(page.getByText('Очередь пуста')).toBeVisible();
  await expect(page.getByTestId('queue-status')).toContainText('Добавьте первого субагента');
  await page.getByRole('radio', { name: 'По тегам' }).click();
  await expect.poll(() => lastSaved(page).then((scheme) => scheme?.rules.selection.mode)).toBe('lead');
  expect((await lastSaved(page)).subagents.levels).toEqual([]);
  expect(errors).toEqual([]);
});

test('accounts show what is left and lock auto resets for the Main account', async ({ page }) => {
  await installFakeApi(page);
  await open(page);
  await page.getByRole('button', { name: 'Аккаунты', exact: true }).click();
  const left = (id, name) => page.getByTestId(`source-row-${id}`).getByRole('meter', { name });
  await expect(left('openai-main', /^5 ч: осталось 88%/)).toBeVisible();
  await expect(left('openai-main', /^неделя: осталось 66%/)).toBeVisible();
  await expect(left('openai-second', /^неделя: осталось 1%/)).toBeVisible();
  await expect(left('anthropic', /^неделя: осталось 38%/)).toBeVisible();
  await expect(page.getByTestId('source-row-openai-second').locator('.accounts-state')).toHaveText('Доступен');

  const details = page.getByRole('complementary', { name: 'Настройки аккаунта' });
  const resets = page.getByTestId('source-autoreset');
  await page.getByTestId('source-row-openai-main').click();
  await expect(details).toContainText('Автосброс отключён для основного аккаунта');
  await expect(resets).toBeDisabled();
  await expect(resets).toHaveAttribute('aria-checked', 'false');

  await page.getByTestId('accounts-back').click();
  await page.getByTestId('source-row-openai-own').click();
  await expect(details).toContainText('У этого входа общий лимит с основным аккаунтом');
  await expect(resets).toBeDisabled();

  await page.getByTestId('accounts-back').click();
  await page.getByTestId('source-row-openai-second').click();
  await expect(resets).toBeEnabled();
  await expect(resets).toHaveAttribute('aria-checked', 'true');
  expect(await page.evaluate(() => window.__savedCalls)).toEqual([]);
});

test('an agent behind its latest release gets an update button that updates it', async ({ page }) => {
  await installFakeApi(page, {
    ...fixture,
    updates: {
      codex: { installed: true, via: 'npm', current: '0.174.0', latest: '0.177.3', available: true },
      copilot: { installed: true, via: 'self', current: '1.0.125', latest: '1.0.125', available: false },
    },
  });
  await open(page);
  await page.getByRole('button', { name: 'Аккаунты', exact: true }).click();
  const button = page.getByTestId('agent-update-codex');
  await expect(button).toHaveAttribute('title', /0\.177\.3/);
  await expect(page.getByTestId('agent-update-copilot')).toHaveCount(0);
  await button.click();
  await expect.poll(() => page.evaluate(() => window.__updatedAgents)).toEqual(['codex']);
  await expect(button).toHaveCount(0);
  await expect(page.getByTestId('toast')).toContainText('Codex обновлён');
});

test('a second ChatGPT login saves only the new profile, selects it and offers a first subagent', async ({ page }) => {
  const data = structuredClone(fixture);
  data.scheme.sources = data.scheme.sources.filter((s) => s.vendor !== 'openai' || s.id === 'openai-own');
  data.scheme.subagents.levels = [];
  await installFakeApi(page, data);
  await page.goto('/');
  await page.getByRole('button', { name: 'Аккаунты', exact: true }).click();
  await page.evaluate(() => {
    window.api.accounts = {
      ...window.api.accounts,
      login: async (vendor, sourceId) => {
        if (vendor !== 'openai' || sourceId !== undefined) throw new Error('Unexpected target');
        return { ok: true, home: '/accounts/openai-new', extra: 'not for storage' };
      },
    };
  });
  await page.getByRole('button', { name: 'Добавить аккаунт' }).click();
  await page.getByRole('dialog').getByRole('button', { name: /Войти через ChatGPT/ }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect.poll(() => lastSaved(page).then((scheme) => scheme?.sources.at(-1))).toEqual({
    id: expect.stringMatching(/^openai-/), kind: 'subscription', vendor: 'openai', home: '/accounts/openai-new', name: 'ChatGPT 2',
  });
  expect((await lastSaved(page)).sources.slice(0, -1)).toEqual(data.scheme.sources);
  await expect(page.getByTestId('source-detail')).toContainText('ChatGPT 2');
  await page.getByRole('complementary', { name: 'Настройки аккаунта' }).getByRole('button', { name: 'Добавить субагента' }).click();
  const dialog = page.getByRole('dialog', { name: 'Добавить субагента' });
  await dialog.getByRole('combobox', { name: 'Модель' }).selectOption('gpt-6.2-sol');
  await dialog.getByRole('button', { name: 'Добавить субагента' }).click();
  await expect(dialog).toHaveCount(0);
  await expect.poll(() => lastSaved(page).then((scheme) => {
    const added = scheme.sources.at(-1).id;
    return scheme.subagents.levels.flatMap((level) => level.executors)
      .map(({ agent, model, source }) => ({ agent, model, newAccount: source === added }));
  })).toEqual([{ agent: 'codex', model: 'gpt-6.2-sol', newAccount: true }]);
});

test('a picked run shows its details and opens its card', async ({ page }) => {
  await installFakeApi(page);
  await open(page);
  await page.getByRole('tab', { name: 'История' }).click();
  await page.getByTestId('run-row-c3d4').click();
  const details = page.getByTestId('run-inspector');
  await expect(details).toContainText('Сравнить схему БД и проверить индексы');
  await expect(details).toContainText('Gemini 4 Neon');
  await details.getByRole('button', { name: 'Открыть субагента' }).click();
  await expect(page.getByRole('tab', { name: 'Субагенты' })).toHaveAttribute('aria-selected', 'true');
  await expect(card(page, 'agy').locator('.sa-open')).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByTestId('inspector').getByRole('combobox', { name: /^Аккаунт/ })).toHaveValue('google');
});

test('a late response for 7 days cannot replace the selected 30-day statistics', async ({ page }) => {
  await installFakeApi(page);
  await open(page);
  await page.evaluate(() => {
    window.api.history = async (days) => {
      if (days === 7) await new Promise((resolve) => { window.releaseWeek = resolve; });
      return { total: days * 2 };
    };
  });
  await page.getByRole('tab', { name: 'История' }).click();
  await page.waitForFunction(() => Boolean(window.releaseWeek));
  await page.getByRole('radio', { name: '30 дней' }).click();
  const total = page.getByTestId('history-total');
  await expect(total).toHaveText('60');
  await page.evaluate(() => {
    window.releaseWeek();
    return new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
  });
  await expect(total).toHaveText('60');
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
