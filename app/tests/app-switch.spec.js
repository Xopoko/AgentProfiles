// The global AgentProfiles switch: top-level `disabled: true` in the scheme.
import { test, expect } from '@playwright/test';
import { appEnabled, setAppEnabled } from '../src/domain/appSwitch.js';
import { executorStatus } from '../src/domain/executorStatus.js';
import { routeSummary } from '../src/domain/routeView.js';
import { fixture, installFakeApi, open, openCard, lastSaved, levelsOf, shownOrder } from './support.js';
import { setLanguage } from '../src/i18n/index.js';

test.beforeAll(() => setLanguage('ru'));
test.afterAll(() => setLanguage('en'));

const offFixture = { ...fixture, scheme: { ...fixture.scheme, disabled: true } };
const appSwitch = (page) => page.getByRole('switch', { name: 'AgentProfiles' });

test('the switch is the top-level disabled key, and an enabled scheme carries none', () => {
  expect(appEnabled(null)).toBe(true);
  expect(appEnabled({ disabled: false })).toBe(true);
  expect(appEnabled({ disabled: true })).toBe(false);
  expect(setAppEnabled({ version: 1 }, false)).toEqual({ version: 1, disabled: true });
  expect(setAppEnabled({ version: 1, disabled: true }, true)).toEqual({ version: 1 });

  const summary = routeSummary([], new Map(), { appOff: true, enabled: false, statusStale: { at: 0 } });
  expect(summary).toMatchObject({ tone: 'warn', text: 'Очередь приостановлена', lines: [], next: [], skipped: [], warnings: [] });
  expect(executorStatus({ agent: 'codex', model: 'gpt-6.2-sol' }, {}, { ok: true }, 0, { appOff: true }))
    .toMatchObject({ kind: 'disabled', title: 'AgentProfiles выключен' });
});

test('switching off writes at once, keeps the queue and warns about open sessions; on drops the key', async ({ page }) => {
  await installFakeApi(page);
  await open(page);
  const toggle = appSwitch(page);
  await expect(toggle).toHaveAttribute('aria-checked', 'true');
  await expect(page.getByTestId('app-off-banner')).toHaveCount(0);
  const order = await shownOrder(page);

  // The write leaves in the same task as the click, not after the edit debounce.
  const written = await page.evaluate(() => {
    document.querySelector('[data-testid="app-switch"]').click();
    return window.__savedCalls.at(-1)?.scheme.disabled;
  });
  expect(written).toBe(true);

  await expect(toggle).toHaveAttribute('aria-checked', 'false');
  await expect(page.locator('.topbar-app-off')).toBeVisible();
  await expect(page.getByTestId('toast')).toContainText('AgentProfiles выключен');
  const banner = page.getByTestId('app-off-banner');
  await expect(banner).toContainText('встроенные средства');
  await expect(banner).toContainText('Очередь и настройки сохранены');
  await expect(banner).toContainText('перезапуск');
  await expect(page.getByTestId('queue-status')).toHaveText('Очередь приостановлена');

  // Only `disabled` changes. The fixture shares a level between two cards, so a queue
  // rebuilt by applyQueueOrder or updateSelection would not match it.
  expect(levelsOf(fixture.scheme)[0]).toHaveLength(2);
  expect(await shownOrder(page)).toEqual(order);
  expect(await lastSaved(page)).toEqual({ ...fixture.scheme, disabled: true });

  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-checked', 'true');
  await expect(banner).toHaveCount(0);
  await expect(page.getByTestId('toast')).toContainText('AgentProfiles включён');
  await expect.poll(() => lastSaved(page)).toEqual(fixture.scheme);
});

test('the off banner distinguishes a failed switch from an invalid edit while already off', async ({ page }) => {
  await installFakeApi(page, fixture, { saveReplies: [{ status: 400, error: 'Ошибка записи' }] });
  await open(page);
  await appSwitch(page).click();
  const banner = page.getByTestId('app-off-banner');
  await expect(banner.getByRole('alert')).toContainText('выключить AgentProfiles');
  await page.getByTestId('save-state').click();
  await expect(banner).toContainText('Очередь и настройки сохранены');
  await page.evaluate(() => window.__saveReplies.push({ status: 400, error: 'Неверный аккаунт' }));
  await page.getByTestId('card-agy').locator('.sa-grip').press('ArrowDown');
  await expect(banner.getByRole('alert')).toContainText('Неверный аккаунт');
  await expect(banner).toContainText('встроенные средства');
  await expect(banner).not.toContainText('выключить AgentProfiles');
});

test('a file switched off opens off; a read-only file keeps the switch from writing', async ({ page }) => {
  await installFakeApi(page, offFixture, { load: { source: 'seed', readOnlyReason: 'newer-version' } });
  await open(page);
  const toggle = appSwitch(page);
  await expect(toggle).toHaveAttribute('aria-checked', 'false');
  await expect(toggle).toBeDisabled();
  await expect(toggle).toHaveAttribute('title', /нельзя перезаписать/);
  await expect(page.getByTestId('app-off-banner')).toBeVisible();
  await expect(page.getByTestId('queue-status')).toHaveText('Очередь приостановлена');
  await expect((await openCard(page, 'codex-second')).locator('.insp-pill')).toHaveText('AgentProfiles выключен');
  expect(await page.evaluate(() => window.__savedCalls.length)).toBe(0);
});

// 1100px is the narrowest window; 880 and 733 are that window at 125% and 150% zoom.
for (const width of [1100, 880, 733]) {
  test(`at ${width}px the switch stays whole beside the logo and the top bar fits`, async ({ page }) => {
    await page.setViewportSize({ width, height: 760 });
    await installFakeApi(page, offFixture);
    await open(page);
    const bar = page.locator('.titlebar');
    expect(await bar.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);

    const toggle = await page.getByTestId('app-switch').boundingBox();
    const tabs = await page.getByRole('tablist', { name: 'Разделы' }).boundingBox();
    const settings = await page.getByTestId('open-settings').boundingBox();
    expect(toggle.width).toBe(32);
    expect(toggle.x + toggle.width).toBeLessThanOrEqual(tabs.x);
    expect(settings.x + settings.width).toBeLessThanOrEqual(width);

    // The word beside the switch gives way first; the banner still says it in full.
    await expect(page.locator('.topbar-app-off')).toBeVisible({ visible: width > 800 });
    const banner = page.getByTestId('app-off-banner');
    await expect(banner).toContainText('перезапуск');
    expect(await banner.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
  });
}
