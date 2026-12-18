import { test, expect } from '@playwright/test';
import { localStartEnabled } from '../../launcher/core/parallel.mjs';
import { fixture, installFakeApi, open, openCard, lastSaved } from './support.js';

async function openSettings(page) {
  await page.getByTestId('open-settings').click();
  return page.getByTestId('local-settings');
}

test('defaults to 2 and off, explains the refusal and the start on a task, writes both keys', async ({ page }) => {
  await installFakeApi(page, { ...fixture, status: { ...fixture.status, services: { ...fixture.status.services, localStart: true } } });
  await open(page);
  const block = await openSettings(page);
  const limit = block.getByRole('combobox', { name: 'Субагентов одновременно' });
  const autoStart = block.getByTestId('local-autostart');

  await expect(block.getByRole('heading', { name: 'Локальная модель' })).toBeVisible();
  await expect(limit).toHaveValue('2');
  await expect(autoStart).toHaveAttribute('aria-checked', 'false');
  await expect(block).toContainText('отказ с указанием лимита');

  await expect(limit.locator('option')).toHaveCount(32);
  await limit.selectOption('5');
  await expect.poll(async () => (await lastSaved(page))?.subagents.localLimit).toBe(5);

  await autoStart.click();
  await expect(autoStart).toHaveAttribute('aria-checked', 'true');
  await expect(block).toContainText('start-local');
  await expect(block).not.toContainText(/cyber-?frost/i);
  await expect.poll(async () => (await lastSaved(page))?.subagents.autoStartLocal).toBe(true);
  expect((await lastSaved(page)).subagents.localLimit).toBe(5);
});

test('shows stored values and only on the main settings', async ({ page }) => {
  const subagents = { ...fixture.scheme.subagents, localLimit: 7, autoStartQwen4: true };
  await installFakeApi(page, { ...fixture, scheme: { ...fixture.scheme, subagents } });
  await open(page);
  const block = await openSettings(page);
  await expect(block.getByTestId('local-limit')).toHaveValue('7');
  await expect(block.getByTestId('local-autostart')).toHaveAttribute('aria-checked', 'true');

  await block.getByTestId('local-autostart').click();
  await expect(block.getByTestId('local-autostart')).toHaveCount(0);
  await expect.poll(async () => (await lastSaved(page))?.subagents.autoStartLocal).toBe(false);
  expect((await lastSaved(page)).subagents).not.toHaveProperty('autoStartQwen4');
  await page.getByTestId('rules-card').click();
  await expect(page.getByTestId('local-settings')).toHaveCount(0);
});

test('the old autostart key is read until the switch replaces it, and the new key wins', async ({ page }) => {
  expect(localStartEnabled({ subagents: { autoStartQwen4: false, autoStartCyberfrost: true } })).toBe(false);
  expect(localStartEnabled({ subagents: {} })).toBe(false);

  const subagents = { ...fixture.scheme.subagents, autoStartCyberfrost: true };
  await installFakeApi(page, { ...fixture, scheme: { ...fixture.scheme, subagents } });
  await open(page);
  const autoStart = (await openSettings(page)).getByTestId('local-autostart');
  await expect(autoStart).toHaveAttribute('aria-checked', 'true');
  await autoStart.click();
  await expect(autoStart).toHaveCount(0);
  await expect.poll(async () => (await lastSaved(page))?.subagents.autoStartLocal).toBe(false);
  expect((await lastSaved(page)).subagents).not.toHaveProperty('autoStartCyberfrost');
});

test('subagent limits follow the model across accounts and share the global local pool', async ({ page }) => {
  await installFakeApi(page);
  await open(page);
  const concurrency = async id => (await openCard(page, id)).getByRole('combobox', { name: 'Субагентов одновременно' });
  const first = await concurrency('codex-main');
  await expect(first).toHaveValue('32');
  await first.selectOption('64');
  await expect(first).toHaveAccessibleDescription(/до 64 субагентов/);
  await expect.poll(async () => (await lastSaved(page))?.subagents.modelLimits).toEqual({ 'gpt-6.2-sol': 64 });
  await page.keyboard.press('Escape');
  await expect(await concurrency('codex-second')).toHaveValue('64');
  await page.keyboard.press('Escape');
  const agy = await concurrency('agy');
  await expect(agy).toHaveValue('32');
  await agy.selectOption('12');
  await expect.poll(async () => (await lastSaved(page))?.subagents.modelLimits).toEqual({
    'gpt-6.2-sol': 64, 'gemini-4-neon': 12,
  });
  await page.keyboard.press('Escape');
  const local = await concurrency('claude-local');
  await expect(local).toHaveValue('2');
  await local.selectOption('3');
  await expect.poll(async () => (await lastSaved(page))?.subagents.localLimit).toBe(3);
  await page.keyboard.press('Escape');
  await expect((await openSettings(page)).getByTestId('local-limit')).toHaveValue('3');
});
