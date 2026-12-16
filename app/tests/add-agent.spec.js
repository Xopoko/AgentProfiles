import { expect, test } from '@playwright/test';
import { installFakeApi, lastSaved, open } from './support.js';

test.beforeEach(async ({ page }) => {
  await installFakeApi(page);
  await open(page);
  await page.getByTestId('add-card').click();
});

test('only the selected Codex login supplies models, even after a late reply or an empty refresh', async ({ page }) => {
  const modal = page.getByRole('dialog');
  const model = modal.getByRole('combobox', { name: 'Модель' });
  const submit = modal.getByRole('button', { name: 'Добавить субагента' });
  await page.evaluate(() => {
    window.requests = [];
    window.api.accounts.models = (id) => {
      window.requests.push(id);
      const reply = { programs: [{ agent: 'codex', models: [{ id: id + '-A' }, { id: id + '-B' }] }] };
      if (id === 'openai-main') return new Promise((resolve) => { window.release = () => resolve(reply); });
      return window.requests.length === 3 ? { programs: [] } : reply;
    };
  });
  await modal.getByTestId('account-openai-main').click();
  await expect(submit).toBeDisabled();
  await modal.getByRole('button', { name: 'Изменить' }).click();
  await modal.getByTestId('account-openai-own').click();
  await expect(model).toHaveValue('openai-own-A');
  await page.evaluate(() => window.release());
  await expect(model.locator('option')).toHaveText(['openai-own-A', 'openai-own-B']);
  await modal.getByRole('button', { name: 'Обновить модели' }).click();
  await expect(modal.getByRole('alert')).toContainText('нет доступных моделей');
  await expect(model).toHaveCount(0);
  await expect(submit).toBeDisabled();
  await modal.getByRole('button', { name: 'Повторить' }).click();
  await expect(model).toHaveValue('openai-own-A');
  expect(await page.evaluate(() => window.requests)).toEqual(['openai-main', 'openai-own', 'openai-own', 'openai-own']);
});

test('connect from the picker, then query the saved profile and keep its model, tasks and tag', async ({ page }) => {
  const modal = page.getByRole('dialog');
  const connect = modal.getByRole('button', { name: 'Подключить новый аккаунт' });
  await connect.click();
  await modal.getByRole('button', { name: 'Назад' }).click();
  await connect.click();
  await page.evaluate(() => {
    window.api.accounts.login = async () => ({ ok: true, home: '/accounts/new' });
    window.api.accounts.models = async (id) => {
      const { scheme } = await window.api.scheme.load();
      const source = scheme.sources.find((s) => s.id === id);
      return source?.home === '/accounts/new'
        ? { programs: [{ agent: 'codex', models: [{ id: 'gpt-new-profile' }] }] } : { programs: [] };
    };
  });
  await modal.getByRole('button', { name: /Войти через ChatGPT/ }).click();
  await expect(modal.getByTestId('single-model')).toContainText('gpt-new-profile');
  await modal.getByRole('combobox', { name: 'Задачи' }).selectOption('read-only');
  await modal.getByPlaceholder('Например, разбор ошибок').fill('обзор');
  await modal.getByRole('button', { name: 'Добавить субагента' }).click();
  await expect.poll(async () => {
    const scheme = await lastSaved(page);
    return scheme?.subagents.levels.flatMap((l) => l.executors).find((ex) => ex.source === scheme.sources.at(-1).id);
  }).toMatchObject({ agent: 'codex', model: 'gpt-new-profile', tasks: 'read-only' });
  const rules = (await lastSaved(page)).rules.selection;
  expect(rules.models.find((p) => p.model === 'gpt-new-profile').tags).toEqual(['обзор']);
});

test('the local program determines which model identifier is saved', async ({ page }) => {
  const modal = page.getByRole('dialog');
  await page.evaluate(() => {
    window.api.accounts.models = async () => ({ programs: [
      { agent: 'freehand', models: [{ id: 'qwen4-35b-a3b' }] },
      { agent: 'claude-code', models: [{ id: 'local', name: 'Qwen 4', wireModel: 'qwen4-35b-a3b' }] },
    ] });
  });
  await expect(modal.getByTestId('account-openrouter')).toBeDisabled();
  await modal.getByTestId('account-strata').click();
  await expect(modal.getByRole('button', { name: 'FreeHand' })).toHaveAttribute('aria-pressed', 'true');
  await modal.getByRole('button', { name: 'Claude Code' }).click();
  await expect(modal.getByTestId('single-model')).toContainText('qwen4-35b-a3b');
  await modal.getByRole('button', { name: 'Добавить субагента' }).click();
  await expect.poll(async () => (await lastSaved(page))?.subagents.levels.flatMap((l) => l.executors))
    .toContainEqual(expect.objectContaining({ source: 'strata', model: 'local', agent: 'claude-code' }));
});
