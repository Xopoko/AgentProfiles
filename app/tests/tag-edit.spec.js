import { test, expect } from '@playwright/test';
import { fixture, installFakeApi, open, lastSaved, card, openCard, openModelTags } from './support.js';

const MODEL = 'gemini-4-neon-high';
const savedTags = async (page) => (await lastSaved(page))?.rules.selection?.models.find((row) => row.model === MODEL)?.tags;
const withTags = (tags) => {
  const data = structuredClone(fixture);
  data.scheme.rules.selection = { mode: 'lead', models: [{ model: MODEL, tags }] };
  return data;
};

test('the inspector switches tabs by keyboard and keeps edits when leaving the model profile', async ({ page }) => {
  await page.setViewportSize({ width: 733, height: 510 });
  await installFakeApi(page, withTags(['обзор']));
  await open(page);
  const panel = await openCard(page, 'agy');
  const settings = panel.getByRole('tab', { name: 'Настройки' });
  const tags = panel.getByRole('tab', { name: 'Теги модели' });
  await settings.press('ArrowRight');
  await expect(tags).toBeFocused();
  await expect(panel.getByRole('tabpanel', { name: 'Теги модели' })).toBeVisible();
  await expect(panel.getByRole('combobox', { name: 'Агент', exact: true })).toBeHidden();
  expect(await lastSaved(page)).toBeNull();

  const input = panel.getByTestId('model-tag-input');
  await input.fill('архитектура');
  await settings.click();
  await expect.poll(() => savedTags(page)).toEqual(['обзор', 'архитектура']);
  await expect(panel.getByRole('combobox', { name: 'Агент', exact: true })).toHaveValue('antigravity');
  await card(page, 'agy').locator('.sa-tags').click();
  await expect(input).toBeFocused();
  await expect(panel.locator('.mn-heading')).toContainText('2 / 32');
  const note = panel.getByTestId('model-strong');
  await note.fill('Короткое ревью');
  await settings.click();
  await expect.poll(async () => (await lastSaved(page))?.rules.selection.models.find((m) => m.model === MODEL)?.strong)
    .toBe('Короткое ревью');
  await settings.press('End');
  await expect(note).toHaveValue('Короткое ревью');
  await tags.press('Home');
  await expect(settings).toBeFocused();
  await expect(panel.getByRole('button', { name: 'Дублировать' })).toBeInViewport();
});

test('a typed tag survives a click on another card and a closing window', async ({ page }) => {
  await installFakeApi(page);
  await open(page);
  await openModelTags(page, 'agy');
  const input = page.getByTestId('model-tag-input');
  await input.fill('схемы');
  // The first tag moves the queue; the click still has to reach its card.
  await card(page, 'qwen').locator('.sa-open').click();
  await expect(card(page, 'qwen').locator('.sa-open')).toHaveAttribute('aria-pressed', 'true');
  await expect.poll(() => savedTags(page)).toEqual(['схемы']);

  await openModelTags(page, 'agy');
  await input.fill('карты');
  await page.evaluate(() => window.dispatchEvent(new Event('orch:commit-fields')));
  await expect.poll(() => savedTags(page)).toEqual(['схемы', 'карты']);
});

test('a list is added at once, Escape drops the draft first and closes the panel second', async ({ page }) => {
  await installFakeApi(page);
  await open(page);
  const inspector = await openModelTags(page, 'agy');
  const input = page.getByTestId('model-tag-input');
  await input.fill('#схемы, карты,, Схемы');
  await input.press('Enter');
  await expect.poll(() => savedTags(page)).toEqual(['схемы', 'карты']);
  await input.evaluate((field) => {
    const clipboardData = new DataTransfer();
    clipboardData.setData('text/plain', 'планы\nотчёты\n');
    field.dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }));
  });
  await expect(input).toHaveValue('планы, отчёты');
  await input.press('Enter');
  await expect.poll(() => savedTags(page)).toEqual(['схемы', 'карты', 'планы', 'отчёты']);

  await input.fill('лишнее');
  await input.press('Escape');
  await expect(input).toHaveValue('');
  await expect(inspector).toBeVisible();
  await input.press('Escape');
  await expect(inspector).toHaveCount(0);
  expect(await savedTags(page)).toEqual(['схемы', 'карты', 'планы', 'отчёты']);
});

test('a suggestion and a removal keep the draft', async ({ page }) => {
  await installFakeApi(page, withTags(['схемы']));
  await open(page);
  const inspector = await openModelTags(page, 'agy');
  const input = page.getByTestId('model-tag-input');
  await input.fill('карты');
  const suggestion = inspector.locator('.mn-suggestions button').first();
  const suggested = (await suggestion.textContent()).replace('+ ', '');
  await suggestion.click();
  await expect.poll(() => savedTags(page)).toEqual(['схемы', suggested]);
  await inspector.getByRole('button', { name: 'Удалить тег «схемы»' }).click();
  await expect.poll(() => savedTags(page)).toEqual([suggested]);
  await expect(input).toHaveValue('карты');
  await expect(input).toBeFocused();
  await input.blur();
  await expect.poll(() => savedTags(page)).toEqual([suggested, 'карты']);
});

test('tags over a limit stay in the field', async ({ page }) => {
  const stored = Array.from({ length: 31 }, (_, index) => `тег ${index + 1}`);
  await installFakeApi(page, withTags(stored));
  await open(page);
  const inspector = await openModelTags(page, 'agy');
  const input = page.getByTestId('model-tag-input');
  await input.fill('я'.repeat(65));
  await input.press('Enter');
  await expect(inspector.locator('.mn-help')).toContainText('длиннее 64 символов');
  await expect(input).toHaveValue('я'.repeat(65));
  await input.fill('схемы, карты');
  await input.press('Enter');
  await expect.poll(() => savedTags(page)).toEqual([...stored, 'схемы']);
  await expect(input).toHaveValue('карты');
  await expect(inspector.locator('.mn-help')).toContainText('Сверх лимита — 1');
  await input.press('Escape');
  await expect(input).toHaveAttribute('placeholder', 'Лимит — 32');
});
