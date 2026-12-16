// The local model block in the main settings: scheme.subagents.localLimit and autoStartQwen4.
import { test, expect } from '@playwright/test';
import { startsQwen4 } from '../src/domain/executorStatus.js';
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
  await expect(block).toContainText('оригинальную Qwen 4 на ПК и подключать туннель через LocalTunnel');
  await expect(block).not.toContainText(/cyber-?frost/i);
  await expect.poll(async () => (await lastSaved(page))?.subagents.autoStartQwen4).toBe(true);
  expect((await lastSaved(page)).subagents.localLimit).toBe(5);
});

test('shows stored values and only on the main settings', async ({ page }) => {
  const subagents = { ...fixture.scheme.subagents, localLimit: 7, autoStartQwen4: true };
  await installFakeApi(page, { ...fixture, scheme: { ...fixture.scheme, subagents } });
  await open(page);
  const block = await openSettings(page);
  await expect(block.getByTestId('local-limit')).toHaveValue('7');
  await expect(block.getByTestId('local-autostart')).toHaveAttribute('aria-checked', 'true');

  await page.getByTestId('rules-card').click();
  await expect(page.getByTestId('local-settings')).toHaveCount(0);
});

test('the old autostart key is read until the switch replaces it, and the new key wins', async ({ page }) => {
  expect(startsQwen4({ subagents: { autoStartQwen4: false, autoStartCyberfrost: true } })).toBe(false);
  expect(startsQwen4({ subagents: {} })).toBe(false);

  const subagents = { ...fixture.scheme.subagents, autoStartCyberfrost: true };
  await installFakeApi(page, { ...fixture, scheme: { ...fixture.scheme, subagents } });
  await open(page);
  const autoStart = (await openSettings(page)).getByTestId('local-autostart');
  await expect(autoStart).toHaveAttribute('aria-checked', 'true');
  await autoStart.click();
  await expect(autoStart).toHaveAttribute('aria-checked', 'false');
  await expect.poll(async () => (await lastSaved(page))?.subagents.autoStartQwen4).toBe(false);
  expect((await lastSaved(page)).subagents).not.toHaveProperty('autoStartCyberfrost');
});
