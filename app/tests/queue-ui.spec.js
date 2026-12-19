import { test, expect } from '@playwright/test';
import { fixture, STORED, installFakeApi, open, shownOrder, lastSaved, card, savedCard, openCard } from './support.js';

const withStatus = (patch) => ({ ...fixture, status: { ...fixture.status, ...patch } });
const clock = (iso) => {
  const time = new Date(iso);
  return `${String(time.getHours()).padStart(2, '0')}:${String(time.getMinutes()).padStart(2, '0')}`;
};

test('the compact header opens the primary agent and each read/write destination', async ({ page }) => {
  await page.setViewportSize({ width: 1100, height: 760 });
  await installFakeApi(page, fixture, { routePreview: {
    writers: { ok: true, executor: 'codex-main' },
    readOnly: { ok: true, executor: 'agy' },
  } });
  await open(page);
  const header = page.locator('.sa-head');
  const primary = header.getByRole('button', { name: /Primary Agent.*Fable/ });
  const panel = page.getByTestId('inspector');
  await primary.click();
  await expect(panel).toContainText('Цепочка моделей');
  await primary.click();
  await expect(panel).toHaveCount(0);
  for (const [label, model] of [['Для записи', 'Sol 6.2'], ['Для чтения', 'Gemini 4 Neon']]) {
    const target = header.getByRole('button', { name: new RegExp(label) });
    await target.click();
    await expect(panel.getByRole('button', { name: `Модель: ${model}. Сменить` })).toBeVisible();
    await panel.getByRole('button', { name: 'Закрыть настройки субагента' }).press('Escape');
    await expect(target).toBeFocused();
  }
  expect(await header.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
  expect(await page.evaluate(() => window.__savedCalls)).toHaveLength(0);
});

test('the queue keeps settings and limits in view at high zoom and counts enabled subagents', async ({ page }) => {
  const data = structuredClone(fixture);
  data.scheme.subagents.sandbox = 'workspace-write';
  savedCard(data.scheme, 'codex-second').bypassPermissions = true;
  data.scheme.rules.selection = { mode: 'smart', models: [
    { model: 'gpt-6.2-sol', tags: ['разработка интерфейсов', 'проверка изменений', 'документация'] },
  ] };
  await installFakeApi(page, data);
  await open(page);
  const row = card(page, 'codex-second');
  const count = page.locator('.sa-column-name');
  await expect(count).toContainText('Включено 7 из 7');
  for (const width of [1100, 880, 733]) {
    await page.setViewportSize({ width, height: 780 });
    await expect(row.locator('.sa-access')).toBeVisible();
    await expect(row.getByRole('meter').first()).toBeVisible();
    expect(await page.locator('.sa-main').evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
  }
  await row.getByRole('button', { name: /Настройки субагента/ }).click();
  await expect(page.getByTestId('inspector')).toBeVisible();
  await row.getByRole('switch').click();
  await expect(count).toContainText('Включено 6 из 7');
  expect(await shownOrder(page)).toEqual(STORED);
});

test('the headline says who takes over, and a guessed reset reads as a check', async ({ page }) => {
  const guess = { executor: 'codex-second', reason: 'source-exhausted', model: 'gpt-6.2-sol', resetsAt: '2026-12-11T12:30:00.000Z', estimated: true };
  const plan = {
    ok: true, executor: 'codex-main', source: 'openai-main', model: 'gpt-6.2-sol', substituted: false, skipped: [guess],
    next: { ok: true, executor: 'agy', source: 'google', model: 'gemini-4-neon-high' },
  };
  await installFakeApi(page, fixture, { routePreview: { at: fixture.status.at, writers: plan, readOnly: plan } });
  await open(page);
  const status = page.getByTestId('queue-status');
  await expect(status).toContainText('Когда у Main кончится лимит, задачи возьмёт Gemini 4 Neon · Google AI.');
  await expect(status).toContainText(`Sol 6.2 · Second — лимит исчерпан, проверю в ${clock(guess.resetsAt)}`);
  await expect(card(page, 'codex-second').locator('.sa-pill')).toHaveText('Лимит исчерпан');
  await expect(card(page, 'codex-second').locator('.sa-role-note')).toHaveText(`проверю в ${clock(guess.resetsAt)}`);
  await expect(card(page, 'agy').locator('.sa-pill')).toHaveText('Следующий');
});

test('a lead without the subagent mod and quiet subagents are named', async ({ page }) => {
  const [first, second] = fixture.status.running;
  await installFakeApi(page, withStatus({
    services: { ...fixture.status.services, claudeMod: { installed: false, enabled: false } },
    running: [{ ...first, quietMs: 4 * 60_000 }, { ...second, quietMs: 45 * 60_000 }],
  }));
  await open(page);
  // The Codex lead is off, so nothing reaches the queue.
  await expect(page.getByTestId('queue-status'))
    .toHaveText('В Claude Code не установлен мод субагентов: Claude Code выполняет поручения сам.');
  const list = page.getByTestId('running-list');
  await expect(list).toContainText('нет вестей 4 мин');
  await expect(list).toContainText('похоже, прервался');
});

test('cards say why they will not take tasks: a missing agent, writers under read-only access', async ({ page }) => {
  const data = structuredClone(fixture);
  data.catalog.agents.find((agent) => agent.id === 'antigravity').installed = false;
  data.scheme.subagents.sandbox = 'read-only';
  await installFakeApi(page, data);
  await open(page);
  await expect(card(page, 'agy').locator('.sa-pill')).toHaveText('Не установлен');
  await expect(card(page, 'claude-writers').locator('.sa-pill')).toHaveText('Не берёт задачи');
});

test('the card panel opens on its heading, Escape and delete leave focus in the queue', async ({ page }) => {
  await installFakeApi(page);
  await open(page);
  const opener = card(page, 'agy').locator('.sa-open');
  await opener.focus();
  await page.keyboard.press('Enter');
  const inspector = page.getByTestId('inspector');
  await expect(inspector.getByRole('heading', { level: 2 })).toBeFocused();
  await expect(page.getByRole('complementary', { name: 'Gemini 4 Neon' })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(inspector).toHaveCount(0);
  await expect(opener).toBeFocused();

  await openCard(page, 'agy');
  await inspector.getByRole('button', { name: 'Удалить', exact: true }).click();
  await expect(card(page, 'copilot').locator('.sa-open')).toBeFocused();
});

test('find cycles through matching cards without hiding siblings, changing order or saving', async ({ page }) => {
  const data = structuredClone(fixture);
  data.scheme.rules.selection = { mode: 'smart', models: [{ model: 'gpt-6.2-sol', tags: ['интерфейсы'] }] };
  await installFakeApi(page, data);
  await open(page);
  await page.keyboard.press('Control+f');
  const field = page.getByRole('searchbox', { name: 'Найти субагента' });
  await expect(field).toBeFocused();
  await field.fill('ИНТЕРФЕЙСЫ sol');
  const hit = page.locator('.sa-card[data-found]');
  await expect(hit).toHaveAttribute('data-card', 'codex-second');
  await field.press('Enter');
  await expect(hit).toHaveAttribute('data-card', 'codex-main');
  await field.press('Shift+Enter');
  await expect(hit).toHaveAttribute('data-card', 'codex-second');
  await field.fill('missing');
  await expect(hit).toHaveCount(0);
  await field.fill('google');
  await expect(hit).toHaveAttribute('data-card', 'agy');
  await field.press('Escape');
  await expect(card(page, 'agy').locator('.sa-grip')).toBeFocused();
  expect(await shownOrder(page)).toEqual(STORED);
  expect(await lastSaved(page)).toBeNull();
});

test('a jump across a long queue reveals the entire match below the sticky search field', async ({ page }) => {
  const data = structuredClone(fixture);
  const base = savedCard(data.scheme, 'codex-main');
  for (let i = 0; i < 80; i++) {
    const executor = { ...base, id: 'item-' + i, model: 'gpt-test-' + i, off: i % 4 === 0 };
    data.scheme.subagents.levels.push({ id: 'extra-' + i, executors: [executor] });
  }
  await page.setViewportSize({ width: 880, height: 660 });
  await installFakeApi(page, data);
  await open(page);
  await page.keyboard.press('Control+f');
  for (const id of ['item-74', 'item-21']) {
    await page.locator('.sa-find input').fill(id);
    await expect(card(page, id)).toHaveAttribute('data-found', 'true');
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    const row = await card(page, id).boundingBox();
    const search = await page.locator('.sa-find').boundingBox();
    expect(row.y).toBeGreaterThanOrEqual(search.y + search.height - 1);
    expect(row.y + row.height).toBeLessThanOrEqual(661);
  }
  await page.keyboard.press('Escape');
  await expect(card(page, 'item-21').locator('.sa-grip')).toBeFocused();
});

test('busy sidebar shows six tasks, expands and opens a hidden run by ID', async ({ page }) => {
  const running = Array.from({ length: 24 }, (_, i) => ({
    ...fixture.status.running[0], id: 'check-' + i, task: 'Проверка ' + i,
  }));
  await installFakeApi(page, withStatus({ running }));
  await open(page);
  const items = page.getByTestId('running-list').getByRole('button');
  await expect(items).toHaveCount(6);
  await expect(items.first()).toBeInViewport();
  await page.getByRole('button', { name: 'Показать все · 24' }).click();
  await expect(items).toHaveCount(24);
  const search = page.getByRole('searchbox', { name: 'Найти запуск' });
  await search.fill('CHECK-19');
  await expect(items).toHaveCount(1);
  await items.first().click();
  await expect(page.getByTestId('run-inspector').locator('h3').first()).toHaveText('Проверка 19');
});

test('losing pointer capture or window focus discards the preview and allows a fresh drag', async ({ page }) => {
  await installFakeApi(page);
  await open(page);
  const grip = card(page, 'agy').locator('.sa-grip');
  for (const type of ['pointercancel', 'lostpointercapture', 'blur']) {
    await grip.scrollIntoViewIfNeeded();
    const box = await grip.boundingBox();
    await page.mouse.move(box.x + 8, box.y + 8);
    await page.mouse.down();
    await page.keyboard.press('Meta+f');
    await expect(page.locator('.sa-find')).toHaveCount(0);
    await page.mouse.move(box.x + 8, box.y - 85);
    await expect(page.locator('.sa-queue.is-sorting')).toBeVisible();
    if (type === 'blur') await page.evaluate(() => window.dispatchEvent(new Event('blur')));
    else await grip.dispatchEvent(type, { pointerId: 1 });
    await expect(page.locator('.sa-queue.is-sorting')).toHaveCount(0);
    await page.mouse.up();
    expect(await shownOrder(page)).toEqual(STORED);
  }
  expect(await lastSaved(page)).toBeNull();
});

test('dragging a scrolled queue tracks the pointer through reversals and commits just the final position', async ({ page }) => {
  await page.setViewportSize({ width: 1150, height: 620 });
  await installFakeApi(page);
  // The shared fixture disables motion, which used to hide jumping rows.
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await open(page);
  await page.evaluate(() => document.fonts.ready);
  await page.locator('.sa-main').evaluate(el => { el.scrollTop = 230; });
  const grip = card(page, 'agy').locator('.sa-grip');
  const start = await grip.boundingBox();
  const x = start.x + 8;
  const edge = (await card(page, 'copilot').boundingBox()).y;
  const stationary = await card(page, 'codex-second').boundingBox();
  await page.mouse.move(x, start.y + 12);
  await page.mouse.down();
  for (const [dy, rank] of [[6, 4], [1, 4], [-1, 4], [-8, 3], [8, 4]]) {
    await page.mouse.move(x, edge + dy);
    await expect(grip.locator('.sa-rank')).toHaveText(String(rank));
    expect(Math.abs((await grip.boundingBox()).y + 12 - (edge + dy))).toBeLessThan(1);
    expect((await card(page, 'codex-second').boundingBox()).y).toBe(stationary.y);
  }
  expect(await lastSaved(page)).toBeNull();
  await page.mouse.up();
  const expected = ['codex-second', 'codex-main', 'copilot', 'agy', ...STORED.slice(4)];
  await expect.poll(() => shownOrder(page)).toEqual(expected);
  await expect.poll(() => page.evaluate(() => window.__savedCalls.length)).toBe(1);
});

test('resizing during a drag uses the new row heights and keeps the grip under the pointer', async ({ page }) => {
  await installFakeApi(page);
  await open(page);
  const grip = card(page, 'agy').locator('.sa-grip');
  const start = await grip.boundingBox();
  const x = start.x + 8;
  await page.mouse.move(x, start.y + 16);
  await page.mouse.down();
  await page.mouse.move(x, start.y + 42);
  await page.setViewportSize({ width: 880, height: 1400 });
  await page.evaluate(async () => {
    await document.fonts.ready;
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  });
  const destination = await card(page, 'qwen').locator('.sa-grip').boundingBox();
  await page.mouse.move(x, destination.y + 16);
  await expect(grip.locator('.sa-rank')).toHaveText('5');
  await expect.poll(async () => Math.abs((await grip.boundingBox()).y - destination.y)).toBeLessThan(1);
  await page.mouse.up();
  await expect.poll(() => shownOrder(page)).toEqual(['codex-second', 'codex-main', 'copilot', 'qwen', 'agy', ...STORED.slice(5)]);
});

test('dragging across a sibling and then outside the group previews both accounts in their original order', async ({ page }) => {
  await installFakeApi(page);
  await open(page);
  const first = card(page, 'codex-second');
  const second = card(page, 'codex-main');
  const grip = await first.locator('.sa-grip').boundingBox();
  const x = grip.x + 8;
  await page.mouse.move(x, grip.y + 16);
  await page.mouse.down();
  await page.mouse.move(x, (await second.boundingBox()).y + 22);
  await expect(first.locator('.sa-rank')).toHaveText('2');
  await page.mouse.move(x, (await card(page, 'copilot').boundingBox()).y + 32);
  await expect(first.locator('.sa-rank')).toHaveText('3');
  await expect(second.locator('.sa-rank')).toHaveText('4');
  await expect.poll(async () => {
    const box = await first.boundingBox();
    return Math.abs((await second.boundingBox()).y - box.y - box.height);
  }).toBeLessThan(1);
  await page.mouse.up();
  await expect.poll(() => shownOrder(page)).toEqual(['agy', 'copilot', 'codex-second', 'codex-main', ...STORED.slice(4)]);
});

test('dragging at the edge scrolls through the queue and Escape cancels the entire move', async ({ page }) => {
  await page.setViewportSize({ width: 1150, height: 620 });
  await installFakeApi(page);
  await open(page);
  const grip = card(page, 'agy').locator('.sa-grip');
  const start = await grip.boundingBox();
  const scroller = page.locator('.sa-main');
  const area = await scroller.boundingBox();
  await page.mouse.move(start.x + 8, start.y + 16);
  await page.mouse.down();
  await page.mouse.move(start.x + 8, area.y + area.height - 6);
  await expect(grip.locator('.sa-rank')).toHaveText(String(STORED.length));
  expect(await scroller.evaluate(el => el.scrollTop)).toBeGreaterThan(0);
  await page.keyboard.press('Escape');
  await page.mouse.up();
  await expect(page.locator('.sa-card.is-dragging')).toHaveCount(0);
  expect(await shownOrder(page)).toEqual(STORED);
  expect(await lastSaved(page)).toBeNull();
});

test('Home and End move a card to the ends; arrows, Home and End pick a mode', async ({ page }) => {
  await installFakeApi(page);
  await open(page);
  const rest = STORED.filter((id) => id !== 'qwen');
  await card(page, 'qwen').locator('.sa-grip').press('Home');
  await expect.poll(() => shownOrder(page)).toEqual(['qwen', ...rest]);
  await card(page, 'qwen').locator('.sa-grip').press('End');
  await expect.poll(() => shownOrder(page)).toEqual([...rest, 'qwen']);

  await page.getByRole('radio', { name: 'По порядку' }).focus();
  await page.keyboard.press('Home');
  const tags = page.getByRole('radio', { name: 'По тегам' });
  await expect(tags).toBeFocused();
  await expect(tags).toHaveAttribute('aria-checked', 'true');
  await expect(page.getByTestId('toast')).toContainText('Правила по моделям (2) в этом режиме не действуют');
  await expect(page.locator('.sa-mode-gap')).toContainText('Тегов нет ни у одной модели');
  await page.keyboard.press('ArrowDown');
  await expect(page.getByRole('radio', { name: 'Интеллектуальный' })).toHaveAttribute('aria-checked', 'true');
  await page.keyboard.press('ArrowDown');
  await expect(page.getByRole('radio', { name: 'Локальной моделью' })).toHaveAttribute('aria-checked', 'true');
  await expect.poll(() => lastSaved(page).then((scheme) => scheme?.rules.selection?.mode)).toBe('local');
});

test('order mode tells about rules by model and frees rules a tag choice left blocked', async ({ page }) => {
  const data = structuredClone(fixture);
  data.scheme.rules.selection = { mode: 'priority', models: [] };
  await installFakeApi(page, data);
  await open(page);
  const hint = page.locator('.sa-mode-hint');
  await expect(hint).toContainText('Правила по моделям сейчас не доходят до Primary Agent');
  await page.getByRole('radio', { name: 'По порядку' }).click();
  await expect.poll(() => lastSaved(page).then((scheme) => scheme && 'selection' in scheme.rules)).toBe(false);
  await expect(hint).toContainText('Primary Agent может сам назвать модель по правилам в «Указаниях для Primary Agent» (2).');
});

test('the new agent dialog opens on the first account and gives focus back when cancelled', async ({ page }) => {
  await installFakeApi(page);
  await open(page);
  const add = page.getByTestId('add-card');
  await add.click();
  const dialog = page.getByRole('dialog', { name: 'Добавить субагента' });
  await expect(dialog.getByTestId('account-openai-second')).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await expect(add).toBeFocused();
});

test('a new agent keeps a model it runs, and a missing account is named instead of a wrong one', async ({ page }) => {
  const data = structuredClone(fixture);
  data.scheme.subagents.levels[0].executors[1].source = 'gone';
  await installFakeApi(page, data);
  await open(page);
  let inspector = await openCard(page, 'codex-main');
  const account = inspector.getByRole('combobox', { name: /^Аккаунт/ });
  await expect(account).toHaveValue('gone');
  await expect(account.locator('option:checked')).toHaveText('Аккаунт не найден: gone');

  inspector = await openCard(page, 'codex-second');
  const agent = inspector.getByRole('combobox', { name: /^Агент/ });
  await agent.selectOption('copilot');
  await expect.poll(() => lastSaved(page).then((scheme) => savedCard(scheme, 'codex-second')))
    .toMatchObject({ agent: 'copilot', source: 'github', model: 'gpt-6.2-sol' });
  await agent.selectOption('claude-code');
  await expect(page.getByTestId('toast')).toContainText('модель: Sonnet 5.5');
});

test('rule text is written once when the field is left, not on every key', async ({ page }) => {
  await installFakeApi(page);
  await open(page);
  await page.getByTestId('open-settings').click();
  await page.getByTestId('rules-card').click();
  const guide = page.getByTestId('settings-drawer').getByRole('textbox', { name: 'Общие указания (Markdown)' });
  await guide.focus();
  await guide.evaluate((field) => field.setSelectionRange(field.value.length, field.value.length));
  await guide.pressSequentially(' Проверяй тесты.');
  await page.waitForTimeout(600);
  expect(await page.evaluate(() => window.__savedCalls.length)).toBe(0);
  await guide.blur();
  await expect.poll(() => lastSaved(page).then((scheme) => scheme?.rules.guide)).toBe(`${fixture.scheme.rules.guide} Проверяй тесты.`);
  expect(await page.evaluate(() => window.__savedCalls.length)).toBe(1);
});

test('the day’s events name cards by account and model, not by their ids', async ({ page }) => {
  await installFakeApi(page);
  await open(page);
  const events = page.getByTestId('events-list');
  await expect(events.locator('li[data-type="fallback"] strong')).toHaveText('Переезд: Second → Main');
  await expect(events).not.toContainText('codex-second');
});

test('tag routing distinguishes the default from recent choices and opens the right editor and report', async ({ page }) => {
  const data = structuredClone(fixture);
  const tags = ['обзор', 'документация', 'сравнение', 'разбор', 'ревью', 'аудит'];
  data.scheme.rules.selection = {
    mode: 'lead', fallback: 'gpt-6.2-sol',
    models: [{ model: 'gpt-6.2-sol', tags: ['код'] }, { model: 'gemini-4-neon-high', tags }],
  };
  data.history.recentRuns = [{
    id: 'choice', status: 'completed', task: 'Сверить инструкции', startedAt: data.status.at,
    executor: 'agy', agent: 'antigravity', source: 'google', model: 'gemini-4-neon-low',
    selection: { mode: 'lead', requestedModel: 'gemini-4-neon-high', tags: ['документация'], reason: 'Сравнить README' },
  }];
  await installFakeApi(page, data);
  await page.setViewportSize({ width: 1100, height: 760 });
  await open(page);
  await expect(page.getByTestId('queue-status')).toContainText('Субагент по умолчанию Sol 6.2');
  await expect(card(page, 'codex-second').locator('.sa-pill')).toHaveText('По умолчанию');
  await expect(card(page, 'claude-local').locator('.sa-model')).toContainText('Qwen 4');
  const row = card(page, 'agy');
  await expect(row.locator('.sa-tags')).toContainText('+1');
  await row.locator('.sa-tags').click();
  await expect(page.getByTestId('model-tag-input')).toBeFocused();
  await expect(page.getByTestId('model-tags')).toContainText('аудит');
  await page.keyboard.press('Escape');
  const recent = page.getByRole('button', { name: /Сверить инструкции/ });
  await expect(recent).toContainText('документация');
  await recent.click();
  await expect(page.getByTestId('run-inspector')).toContainText('Сравнить README');
});
