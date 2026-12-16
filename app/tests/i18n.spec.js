import fs from 'node:fs';
import { expect, test } from '@playwright/test';
import { languages, locale, setLanguage, t } from '../src/i18n/index.js';
import { fixture, installFakeApi, lastSaved, open, shownOrder } from './support.js';

const catalog = (code) => JSON.parse(fs.readFileSync(new URL('../src/i18n/locales/' + code + '.json', import.meta.url), 'utf8'));
const parameters = (value) => (value.match(/\{\w+\}/g) ?? []).sort().join();

test('all languages cover the English messages, parameters and local plural forms', () => {
  const en = catalog('en');
  const issues = [];
  for (const code of Object.keys(languages)) {
    const messages = catalog(code);
    const plurals = new Intl.PluralRules(code).resolvedOptions().pluralCategories;
    expect(Object.keys(messages).sort(), code).toEqual(Object.keys(en).sort());
    for (const [key, original] of Object.entries(en)) {
      const entry = messages[key];
      const plural = typeof original === 'object';
      const expected = parameters(plural ? original.other : original);
      if (typeof entry !== typeof original || !entry || (plural && plurals.some((form) => !entry[form]))
          || (plural ? Object.values(entry) : [entry]).some((text) => !text.trim() || parameters(text) !== expected)) {
        issues.push(code + ' ' + key);
      }
    }
  }
  expect(issues).toEqual([]);
});

test('language fallback, plurals and literal user-supplied values', async () => {
  try {
    await setLanguage('ru');
    expect([1, 2, 11, 21].map((count) => t('history.runs', { count })))
      .toEqual(['1 запуск', '2 запуска', '11 запусков', '21 запуск']);
    await setLanguage('__proto__');
    expect(locale()).toBe('en');
    expect(t('app.savedTo', { path: '$&/{path}' })).toBe('Saved to $&/{path}');
  } finally {
    await setLanguage('en');
  }
});

test.describe('interface language', () => {
  test.use({ locale: 'ru-RU' });

  test('opens in English, switches live and remembers the choice independently of the scheme', async ({ page }) => {
    const errors = [];
    page.on('pageerror', (error) => errors.push(error.message));
    await installFakeApi(page, fixture, { language: null });
    await open(page);
    const order = await shownOrder(page);
    const settings = page.getByTestId('open-settings');
    await expect(settings).toHaveAccessibleName('Settings');
    await settings.click();
    const picker = page.getByTestId('language');
    await expect(picker).toHaveValue('en');
    await expect(picker.locator('option')).toHaveCount(Object.keys(languages).length);
    for (const code of [...Object.keys(languages), 'ar']) {
      await picker.selectOption(code);
      await expect(page.locator('html')).toHaveAttribute('lang', code);
      await expect(page.locator('html')).toHaveAttribute('dir', ['ar', 'he'].includes(code) ? 'rtl' : 'ltr');
      await expect(settings).toHaveAccessibleName(catalog(code)['app.settings']);
    }
    await page.keyboard.press('Escape');
    expect(await shownOrder(page)).toEqual(order);
    expect(await lastSaved(page)).toBeNull();
    await page.reload();
    await expect(settings).toHaveAccessibleName('الإعدادات');
    await page.getByRole('tab', { name: catalog('ar')['app.history'] }).click();
    await expect(page.getByRole('radio').first()).toBeVisible();
    expect(errors).toEqual([]);
  });
});
