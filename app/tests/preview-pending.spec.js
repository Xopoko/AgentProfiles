import { test, expect } from '@playwright/test';
import { card, fixture, installFakeApi, open } from './support.js';

test('turning off the taker clears its route until the new preview arrives', async ({ page }) => {
  const plan = { ok: true, executor: 'codex-main', next: { ok: true, executor: 'agy' } };
  await installFakeApi(page, fixture, { routePreview: { writers: plan, readOnly: plan } });
  await open(page);
  const main = card(page, 'codex-main');
  const status = page.getByTestId('queue-status');
  await expect(main.locator('.sa-pill')).toHaveText('Берёт задачи');
  await expect(status).toContainText('Задачи берёт Sol 6.2 · Codex · Main');
  await page.evaluate(() => {
    window.api.routePreview = () => new Promise((resolve) => {
      const next = { ok: true, executor: 'agy' };
      window.releasePreview = () => resolve({ writers: next, readOnly: next });
    });
  });
  await main.getByRole('switch').click();
  expect(await status.textContent()).toBe('Проверяю, кто возьмёт задачу…');
  expect(await main.getByText('Берёт задачи').count()).toBe(0);
  await expect(card(page, 'agy').getByText('Следующая')).toHaveCount(0);
  await page.waitForFunction(() => Boolean(window.releasePreview));
  await expect(status).not.toContainText('Main');
  await page.evaluate(() => window.releasePreview());
  await expect(status).toContainText('Задачи берёт Gemini 4 Neon');
  await expect(card(page, 'agy').locator('.sa-pill')).toHaveText('Берёт задачи');
});
