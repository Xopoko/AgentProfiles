import { test, expect } from '@playwright/test';
import { cardAccess, dropMovedAccess } from '../src/domain/access.js';
import { duplicateCard } from '../src/domain/queue.js';
import { retargetExecutor } from '../src/domain/selection.js';
import { fixture, installFakeApi, open, lastSaved, card, openCard, savedCard } from './support.js';

function withAccess(sandbox, patch = {}) {
  const data = structuredClone(fixture);
  data.scheme.subagents.sandbox = sandbox;
  Object.assign(savedCard(data.scheme, 'codex-main'), patch);
  return data;
}

test('shared access and read-only tasks outrank the permission of a card', () => {
  const allowed = { bypassPermissions: true };
  expect(cardAccess(allowed, undefined)).toEqual({ personal: true, over: null, active: true });
  expect(cardAccess({ bypassPermissions: 'true' }, 'workspace-write').personal).toBe(false);
  expect(cardAccess(allowed, 'full-access')).toMatchObject({ over: 'global', active: false });
  expect(cardAccess(allowed, 'read-only')).toMatchObject({ over: 'read-only', active: false });
  expect(cardAccess({ ...allowed, tasks: 'read-only' }, 'workspace-write')).toMatchObject({ over: 'tasks', active: false });
});

test('a copy, another agent, account or model loses the permission', () => {
  const { scheme } = withAccess('workspace-write', { bypassPermissions: true });
  const copy = duplicateCard(scheme, 'codex-main');
  expect(savedCard(scheme, copy)).not.toHaveProperty('bypassPermissions');
  expect(savedCard(scheme, 'codex-main').bypassPermissions).toBe(true);
  expect(retargetExecutor(scheme, 'codex-main', 'gpt-6.2-astra', fixture.catalog).switched).toBe(false);
  expect(savedCard(scheme, 'codex-main')).not.toHaveProperty('bypassPermissions');

  const before = { agent: 'claude-code', source: 'anthropic', model: 'opus' };
  const after = (patch) => {
    const executor = { ...before, bypassPermissions: true, ...patch };
    dropMovedAccess(executor, before);
    return executor.bypassPermissions;
  };
  expect(after({ model: 'claude-opus-5-6' })).toBe(true);
  for (const patch of [{ agent: 'codex' }, { source: 'other' }, { model: 'sonnet' }]) expect(after(patch)).toBeUndefined();
});

test('full access needs a confirmation, marks the card, and goes away at once or with the account', async ({ page }) => {
  await installFakeApi(page, withAccess('workspace-write'));
  await open(page);
  const inspector = await openCard(page, 'codex-main');
  const toggle = inspector.getByRole('switch', { name: 'Полный доступ' });
  const mark = card(page, 'codex-main').locator('.sa-access');
  const dialog = page.getByRole('alertdialog', { name: 'Включить полный доступ?' });
  const saved = async () => savedCard(await lastSaved(page), 'codex-main');

  await expect(toggle).not.toHaveAccessibleDescription(/По умолчанию/);
  await toggle.click();
  await expect(dialog).toContainText('в том числе вне проекта');
  await expect(dialog).toContainText('Удалять файлы');
  await expect(dialog).toContainText('«Только чтение» сохраняется');
  await expect(dialog.getByRole('button', { name: 'Отмена' })).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await expect(toggle).toBeFocused();
  await expect(toggle).toHaveAttribute('aria-checked', 'false');
  expect(await lastSaved(page)).toBeNull();

  const allow = async () => {
    await toggle.click();
    await dialog.getByRole('button', { name: 'Включить' }).click();
    await expect(mark).toHaveText('Полный доступ');
    await expect(toggle).toHaveAccessibleDescription(/По умолчанию.*вне проекта/);
    await expect.poll(async () => (await saved())?.bypassPermissions).toBe(true);
  };
  await allow();
  expect((await lastSaved(page)).subagents.sandbox).toBe('workspace-write');
  await toggle.click();
  await expect(dialog).toHaveCount(0);
  await expect(mark).toHaveCount(0);
  await expect.poll(async () => 'bypassPermissions' in await saved()).toBe(false);

  await allow();
  await inspector.getByRole('combobox', { name: /^Аккаунт/ }).selectOption('openai-own');
  await expect(toggle).toHaveAttribute('aria-checked', 'false');
  await expect.poll(saved).toMatchObject({ source: 'openai-own' });
  expect(await saved()).not.toHaveProperty('bypassPermissions');
});

test('shared full access offers no switch, only the removal of the card’s own permission', async ({ page }) => {
  await installFakeApi(page, withAccess('full-access', { bypassPermissions: true }));
  await open(page);
  await expect(page.locator('.sa-access')).toHaveCount(0);
  const block = (await openCard(page, 'codex-main')).getByTestId('full-access');
  await expect(block).toContainText('Полный доступ у всех');
  await expect(block.getByRole('switch')).toHaveCount(0);
  await block.getByRole('button', { name: 'Снять личное разрешение' }).click();
  await expect.poll(async () => savedCard(await lastSaved(page), 'codex-main')?.bypassPermissions ?? null).toBeNull();
  await expect(block.getByRole('button')).toHaveCount(0);
});

test('under shared read-only access a permission can be removed but not given', async ({ page }) => {
  await installFakeApi(page, withAccess('read-only', { bypassPermissions: true }));
  await open(page);
  await expect(page.locator('.sa-access')).toHaveCount(0);
  const block = (await openCard(page, 'codex-main')).getByTestId('full-access');
  await expect(block).toContainText('Сейчас не действует');
  await block.getByRole('switch').click();
  await expect(block.getByRole('switch')).toBeDisabled();
  await expect(block).toContainText('Недоступен');
});
