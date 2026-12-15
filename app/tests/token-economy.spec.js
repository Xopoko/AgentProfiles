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
