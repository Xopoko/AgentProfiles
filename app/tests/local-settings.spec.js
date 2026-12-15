// The local model block in the main settings: scheme.subagents.localLimit and autoStartCyberfrost.
import { test, expect } from '@playwright/test';
import { fixture, installFakeApi, open, lastSaved } from './support.js';

async function openSettings(page) {
  await page.getByTestId('open-settings').click();
  return page.getByTestId('local-settings');
}

test('defaults to 2 and off, explains the refusal and the start on a task, writes both keys', async ({ page }) => {
  await installFakeApi(page);
  await open(page);
  const block = await openSettings(page);
  const limit = block.getByRole('combobox', { name: 'Субагентов одновременно' });
  const autoStart = block.getByRole('switch', { name: 'Автозапуск Qwen 4' });

  await expect(block.getByRole('heading', { name: 'Локальная модель' })).toBeVisible();
  await expect(limit).toHaveValue('2');
  await expect(autoStart).toHaveAttribute('aria-checked', 'false');
  await expect(block).toContainText('отказ с указанием лимита');

  await expect(limit.locator('option')).toHaveCount(32);
  await limit.selectOption('5');
  await expect.poll(async () => (await lastSaved(page))?.subagents.localLimit).toBe(5);

  await autoStart.click();
  await expect(autoStart).toHaveAttribute('aria-checked', 'true');
  await expect(block).toContainText('local-model start');
  await expect.poll(async () => (await lastSaved(page))?.subagents.autoStartCyberfrost).toBe(true);
  expect((await lastSaved(page)).subagents.localLimit).toBe(5);
});

test('shows stored values and only on the main settings', async ({ page }) => {
  const subagents = { ...fixture.scheme.subagents, localLimit: 7, autoStartCyberfrost: true };
  await installFakeApi(page, { ...fixture, scheme: { ...fixture.scheme, subagents } });
  await open(page);
  const block = await openSettings(page);
  await expect(block.getByTestId('local-limit')).toHaveValue('7');
  await expect(block.getByTestId('local-autostart')).toHaveAttribute('aria-checked', 'true');

  await page.getByTestId('rules-card').click();
  await expect(page.getByTestId('local-settings')).toHaveCount(0);
});
