import { test, expect } from '@playwright/test';
import { quotaView } from '../src/domain/limits.js';
import { fixture, installFakeApi, open, lastSaved } from './support.js';

async function openAccounts(page, data = fixture) {
  await installFakeApi(page, data);
  await open(page);
  await page.getByRole('button', { name: 'Аккаунты', exact: true }).click();
}

const details = (page) => page.getByRole('complementary', { name: 'Настройки аккаунта' });
const backToList = (page) => page.getByTestId('accounts-back').click();
const savedSource = (page, id) => lastSaved(page).then((scheme) => scheme?.sources.find((source) => source.id === id) ?? null);
const saveCount = (page) => page.evaluate(() => window.__savedCalls.length);

test('estimated limits show a check time and known resets keep their deadline', async ({ page }) => {
  const data = structuredClone(fixture);
  const exhaustedUntil = new Date(Date.parse(data.status.at) + 30 * 60_000).toISOString();
  const mark = { exhaustedUntil, estimated: true };
  Object.assign(data.status.sources['openai-second'], { exhaustedUntil, exhaustedEstimated: true, quotaGroups: { gemini: {} } });
  Object.assign(data.status.sources['openai-main'], {
    exhaustedUntil,
    quotaGroups: { gemini: mark },
    models: { 'claude-opus-4-6': mark, sonnet: { exhaustedUntil } },
  });
  await openAccounts(page, data);
  const row = page.getByTestId('source-row-openai-second');
  await expect(row.locator('.accounts-state')).toHaveText(/^Исчерпан · проверю в \d\d:\d\d$/);
  await row.click();
  const panel = details(page);
  await expect(panel.locator('.accounts-message')).toHaveText(/^Лимит исчерпан · проверю в \d\d:\d\d$/);

  await backToList(page);
  const known = page.getByTestId('source-row-openai-main');
  await expect(known.locator('.accounts-state')).toHaveText(/^Исчерпан до /);
  await known.click();
  await expect(panel.locator('.accounts-message')).toHaveText([/^Лимит исчерпан до /, /Gemini · лимит исчерпан · проверю в /]);
  await expect(panel.locator('.accounts-model-limit')).toHaveText([/Лимит исчерпан · проверю в /, /До /]);
});

test.describe('Google with all quota groups exhausted', () => {
  test.use({ timezoneId: 'Europe/Warsaw' });

  // The row names the first moment a group may be back: a known reset reads «до», a guess reads as a check.
  const at = (minutes) => Date.parse(fixture.status.at) + minutes * 60_000;
  const mark = (minutes, exhaustedEstimated) => ({ exhaustedUntil: new Date(at(minutes)).toISOString(), exhaustedEstimated });
  const full = (minutes) => [{ name: 'week', usedPercent: 100, resetsAt: new Date(at(minutes)).toISOString() }];
  for (const [name, gemini, claude, expected] of [
    ['two checks: the earlier one', mark(30, true), mark(22, true), 'Исчерпан · проверю в 13:22'],
    ['a known reset before a check', mark(30, true), mark(22, false), 'Исчерпан до 13:22'],
    ['two known resets: the earlier one', mark(30, false), mark(22, false), 'Исчерпан до 13:22'],
    ['a known reset wins a tie with a check', mark(22, true), mark(22, false), 'Исчерпан до 13:22'],
    ['a known reset wins a tie in either order', mark(22, false), mark(22, true), 'Исчерпан до 13:22'],
    ['a reserve reset is known', mark(45, true), {
      windows: full(22), reserve: { percent: 0, remaining: 0, blocked: true, reason: 'exhausted', resetsAt: at(22) },
    }, 'Исчерпан до 13:22'],
    ['a full window outlasts the check of its group', { ...mark(22, true), windows: full(50) }, mark(40, false), 'Исчерпан до 13:40'],
  ]) {
    test(name, async ({ page }) => {
      const data = structuredClone(fixture);
      data.status.sources.google.quotaGroups = { gemini, 'claude-gpt': claude };
      await openAccounts(page, data);
      await expect(page.getByTestId('source-row-google').locator('.accounts-state')).toHaveText(expected);
    });
  }
});

test('auto reset left on for a locked account stays visible and can only be turned off', async ({ page }) => {
  const data = structuredClone(fixture);
  data.scheme.sources.find((source) => source.id === 'openai-own').resets = true;
  await openAccounts(page, data);
  await page.getByTestId('source-row-openai-own').click();
  const resets = page.getByTestId('source-autoreset');
  await expect(resets).toHaveAttribute('aria-checked', 'true');
  await expect(details(page)).toContainText('пока он включён, настройки не сохраняются');
  await resets.click();
  await expect.poll(() => savedSource(page, 'openai-own')).toEqual(fixture.scheme.sources.find((source) => source.id === 'openai-own'));
  await expect(resets).toHaveAttribute('aria-checked', 'false');
  await expect(resets).toBeDisabled();
});

test('a folder is saved once, on leaving the field, and only as a full path', async ({ page }) => {
  await openAccounts(page);
  await page.getByTestId('source-row-openai-second').click();
  await details(page).getByText('Дополнительно', { exact: true }).click();
  const folder = details(page).getByRole('textbox', { name: 'Папка CODEX_HOME' });
  const stored = fixture.scheme.sources[0].home;
  await folder.fill('');
  await folder.press('Enter');
  await expect(folder).toHaveValue(stored);
  await folder.fill('codex-homes\\second');
  await folder.press('Enter');
  await expect(folder).toHaveAccessibleDescription('Нужен полный путь к папке');
  await folder.fill('D:\\codex\\second');
  await page.waitForTimeout(600);
  expect(await saveCount(page)).toBe(0);
  await folder.blur();
  await expect.poll(() => savedSource(page, 'openai-second')).toMatchObject({ home: 'D:\\codex\\second' });
  expect(await saveCount(page)).toBe(1);
  await expect(page.getByTestId('toast')).toContainText('Папка аккаунта изменена');
});

test('a card listed on an account opens that very card', async ({ page }) => {
  await openAccounts(page);
  await page.getByTestId('source-row-openai-main').click();
  await details(page).getByRole('button', { name: /Sol 6\.2.*2-й в очереди/ }).click();
  await expect(page.getByTestId('inspector').getByRole('combobox', { name: 'Аккаунт' })).toHaveValue('openai-main');
});

test('a missing profile can sign in again by id without adding a duplicate', async ({ page }) => {
  const data = structuredClone(fixture);
  const work = { id: 'work', kind: 'subscription', vendor: 'openai', name: 'Work', home: 'C:\\Users\\me\\.codex-work' };
  data.scheme.sources.push(work, { id: 'hand', vendor: 'openai', name: 'Вручную', home: 'C:\\Users\\me\\.codex-hand' });
  data.status.sources.work = { ok: false, error: 'Папка аккаунта не найдена.', problem: 'home-missing' };
  await openAccounts(page, data);
  const row = page.getByTestId('source-row-work');
  await expect(row.locator('.accounts-state')).toHaveText(quotaView(null, work, data.status.sources, Date.parse(fixture.status.at)).label);
  await expect(page.getByRole('list', { name: 'Другие' }).getByTestId('source-row-hand')).toBeVisible();

  await row.click();
  await page.evaluate(() => {
    window.api.accounts = { ...window.api.accounts, login: async (...args) => { window.loginArgs = args; return { ok: true }; } };
  });
  await details(page).getByRole('button', { name: 'Войти через ChatGPT' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Войти через ChatGPT' }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  expect(await page.evaluate(() => window.loginArgs)).toEqual(['openai', 'work']);
  expect(await saveCount(page)).toBe(0);
  await details(page).getByRole('button', { name: 'Добавить субагента' }).click();
  const dialog = page.getByRole('dialog', { name: 'Добавить субагента' });
  await dialog.getByRole('combobox', { name: 'Модель' }).selectOption('gpt-6.2-sol');
  await dialog.getByRole('button', { name: 'Добавить субагента' }).click();
  await expect(dialog).toHaveCount(0);
  await expect.poll(() => lastSaved(page).then((scheme) => scheme?.subagents.levels.flatMap((level) => level.executors)
    .filter((executor) => executor.source === 'work').map((executor) => executor.model))).toEqual(['gpt-6.2-sol']);
  // The new subagent opens in the side panel; the account list then names its agent.
  await expect(page.getByTestId('inspector')).toBeVisible();
  await page.getByRole('button', { name: 'Аккаунты', exact: true }).click();
  await expect(row.locator('.accounts-source-meta small')).toHaveText(/ · Codex$/);
});

test('a reserve set on another login of the account explains the larger one in effect', async ({ page }) => {
  const data = structuredClone(fixture);
  data.scheme.sources.find((source) => source.id === 'openai-own').reservePercent = 20;
  data.status.sources['openai-main'].reserve = { percent: 20, remaining: 66, blocked: false, accountSources: ['openai-main', 'openai-own'] };
  await openAccounts(page, data);
  await page.getByTestId('source-row-openai-main').click();
  await expect(details(page)).toContainText('Действует 20%, как у Codex: у них общий лимит.');
  await expect(details(page)).toContainText('Если в любом окне осталось не больше 20%');

  const slider = page.getByTestId('source-reserve');
  await slider.focus();
  for (let step = 0; step < 3; step += 1) await page.keyboard.down('ArrowRight');
  await page.keyboard.up('ArrowRight');
  await expect.poll(() => savedSource(page, 'openai-main')).toMatchObject({ reservePercent: 3 });
  // A held key is one edit: a single undo brings the reserve back.
  await page.getByTestId('toast').getByRole('button', { name: 'Отменить' }).click();
  await expect.poll(() => savedSource(page, 'openai-main')).toEqual(fixture.scheme.sources[1]);
});

test('a failed update check says so and keeps the reason in the tooltip', async ({ page }) => {
  await openAccounts(page, {
    ...fixture,
    updates: { codex: { installed: true, via: 'npm', current: '0.174.0', available: false, error: 'npm view: ETIMEDOUT' } },
  });
  const note = page.getByTestId('agent-check-codex');
  await expect(note).toContainText('Не удалось проверить обновления');
  await expect(note).toHaveAttribute('title', 'npm view: ETIMEDOUT');
  await expect(page.getByTestId('agent-update-codex')).toHaveCount(0);
});

test('the provider picker keeps manual import separate, validates its path and restores focus', async ({ page }) => {
  await openAccounts(page);
  const add = page.getByRole('button', { name: 'Добавить аккаунт' });
  await add.click();
  const dialog = page.getByRole('dialog', { name: 'Добавить аккаунт' });
  await expect(dialog.getByRole('textbox')).toHaveCount(0);
  await expect(dialog.getByRole('button', { name: /OpenAI/ })).toBeFocused();
  await dialog.getByText('Дополнительно').click();
  await dialog.getByRole('button', { name: 'Импорт профиля Codex' }).click();
  const folder = dialog.getByRole('textbox', { name: 'Папка CODEX_HOME' });
  await expect(folder).toBeFocused();
  await folder.fill('.codex-work');
  await dialog.getByRole('button', { name: 'Добавить' }).click();
  await expect(folder).toHaveAccessibleDescription('Нужен полный путь к папке');
  await expect(folder).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await expect(add).toBeFocused();
  expect(await saveCount(page)).toBe(0);
});

test('an account no card uses is deleted from its page', async ({ page }) => {
  await openAccounts(page);
  const remove = details(page).getByRole('button', { name: 'Удалить аккаунт' });
  await page.getByTestId('source-row-openai-second').click();
  await expect(remove).toBeDisabled();
  await backToList(page);
  await page.getByTestId('source-row-openrouter').click();
  await remove.click();
  await expect.poll(() => lastSaved(page).then((scheme) => scheme?.sources.map((source) => source.id)))
    .toEqual(fixture.scheme.sources.map((source) => source.id).filter((id) => id !== 'openrouter'));
  // The list is back, without the deleted account.
  await expect(page.getByTestId('source-row-openai-second')).toBeVisible();
  await expect(page.getByTestId('source-row-openrouter')).toHaveCount(0);
  await expect(page.getByTestId('toast')).toContainText('Аккаунт «OpenRouter» удалён');
});

test('a retry, a duplicate login and a late success after Escape never add an account', async ({ page }) => {
  await openAccounts(page);
  await page.evaluate(() => {
    const replies = [{ error: 'Попробуйте снова' }, { duplicateId: 'openai-main' }];
    window.api.accounts = { ...window.api.accounts,
      login: () => replies.shift() || new Promise((resolve) => { window.finishLogin = resolve; }),
      cancel: async () => { window.cancelled = true; },
    };
  });
  await page.getByRole('button', { name: 'Добавить аккаунт' }).click();
  const modal = page.getByRole('dialog');
  await modal.getByRole('button', { name: /OpenAI/ }).click();
  await expect(modal.getByRole('alert')).toHaveText('Попробуйте снова');
  await modal.getByText('Повторить вход').click();
  await expect(modal.getByRole('button', { name: /Открыть аккаунт «Main»/ })).toBeVisible();
  await modal.getByText('Повторить вход').click();
  await expect(modal.getByRole('status')).toHaveText('Завершите вход в браузере');
  await page.keyboard.press('Escape');
  await expect(modal).toHaveCount(0);
  expect(await page.evaluate(() => {
    window.finishLogin({ ok: true, home: '/late' });
    return window.cancelled;
  })).toBe(true);
  await expect(page.getByTestId('source-row-openai-main')).toBeVisible();
  await expect(page.getByTestId('sources-view')).not.toContainText('ChatGPT');
  expect(await saveCount(page)).toBe(0);
});

test('shared service login selects its existing account or adds one if absent', async ({ page }) => {
  const data = structuredClone(fixture);
  data.scheme.sources = data.scheme.sources.filter((s) => s.vendor !== 'google');
  await openAccounts(page, data);
  await page.evaluate(() => {
    window.logins = [];
    window.api.accounts = { ...window.api.accounts, login: async (provider) => { window.logins.push(provider); return { ok: true }; } };
  });
  for (const [provider, service, selected] of [['Anthropic', 'Claude', 'Claude'], ['Google', 'Google', 'Google']]) {
    await page.getByRole('button', { name: 'Добавить аккаунт' }).click();
    const modal = page.getByRole('dialog');
    await modal.getByRole('button', { name: new RegExp(provider) }).click();
    await expect(modal).toContainText('один общий вход');
    await modal.getByRole('button', { name: 'Войти через ' + service }).click();
    await expect(page.getByTestId('source-detail')).toContainText(selected);
    await backToList(page);
  }
  expect(await page.evaluate(() => window.logins)).toEqual(['anthropic', 'google']);
  await expect.poll(() => lastSaved(page).then((s) => s?.sources)).toEqual([
    ...data.scheme.sources, { id: 'google', name: 'Google', kind: 'subscription', vendor: 'google' },
  ]);
});

test('switching manual methods keeps only the selected server or key variable', async ({ page }) => {
  await openAccounts(page);
  await page.getByRole('button', { name: 'Добавить аккаунт' }).click();
  const modal = page.getByRole('dialog');
  await modal.getByRole('button', { name: /Ключ API/ }).click();
  await expect(modal).toContainText('Запуск субагентов по ключу пока недоступен');
  await modal.getByLabel('Переменная окружения с ключом').fill('not a variable');
  await modal.getByText('Добавить', { exact: true }).click();
  await expect(modal.getByRole('alert')).toContainText('Только латинские буквы');
  await modal.getByRole('button', { name: 'Назад' }).click();
  await modal.getByText('Локальный сервер').click();
  await modal.getByText('Добавить', { exact: true }).click();
  await expect.poll(() => lastSaved(page).then((s) => s?.sources.at(-1))).toEqual({
    id: 'ollama', kind: 'local', vendor: 'ollama', name: 'Ollama', url: 'http://127.0.0.1:11434',
  });
});
