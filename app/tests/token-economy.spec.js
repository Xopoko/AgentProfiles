// The token economy switch next to routing: scheme.subagents.economy, off by default.
import { test, expect } from '@playwright/test';
import { installFakeApi, open, lastSaved } from './support.js';

test('economy is off by default, explains itself and writes the key', async ({ page }) => {
  await installFakeApi(page);
  await open(page);
  await page.getByTestId('open-settings').click();
  const economy = page.getByRole('switch', { name: 'Экономия токенов' });

  await expect(economy).toHaveAttribute('aria-checked', 'false');
  await expect(page.locator('#economy-hint')).toContainText('полный отчёт — по запросу');
  await economy.click();
  await expect(economy).toHaveAttribute('aria-checked', 'true');
  await expect.poll(async () => (await lastSaved(page))?.subagents.economy).toBe(true);
  expect((await lastSaved(page)).subagents.enabled).toBe(true);
});

test('feedback is opt-in and its switch leaves model selection unchanged', async ({ page }) => {
  await installFakeApi(page);
  await open(page);
  await page.getByTestId('open-settings').click();
  const feedback = page.getByRole('switch', { name: 'Оценки субагентов' });
  await expect(feedback).toHaveAttribute('aria-checked', 'false');
  await feedback.click();
  await expect.poll(async () => (await lastSaved(page))?.subagents.feedback).toBe(true);
  const enabled = await lastSaved(page);
  await feedback.click();
  await expect.poll(async () => (await lastSaved(page))?.subagents.feedback).toBe(false);
  expect((await lastSaved(page)).rules).toEqual(enabled.rules);
});

test('Codex workspace writers are off by default and shown only for workspace-write', async ({ page }) => {
  await installFakeApi(page);
  await open(page);
  await page.getByTestId('open-settings').click();
  await page.getByRole('radio', { name: 'Песочница' }).check();
  const writers = page.getByRole('switch', { name: 'Запись без подтверждения Codex' });

  await expect(writers).toHaveAttribute('aria-checked', 'false');
  await expect(page.locator('#workspace-writers-hint')).toContainText('read-only сохраняется');
  await writers.click();
  await expect(writers).toHaveAttribute('aria-checked', 'true');
  await expect.poll(async () => (await lastSaved(page))?.subagents.workspaceWriters).toBe(true);

  for (const name of ['Полный доступ', 'Только чтение']) {
    await page.getByRole('radio', { name }).check();
    await expect(writers).toHaveCount(0);
  }
});
