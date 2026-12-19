import { test, expect } from '@playwright/test';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createAnalyticsReader } from '../../launcher/core/analytics.mjs';
import { fixture, installFakeApi, open } from './support.js';

async function openArchive(page, snapshots) {
  await installFakeApi(page, { ...fixture, history: { ...fixture.history, total: 0, recentRuns: [] } });
  await page.addInitScript(data => {
    window.reads = 0;
    window.api.analytics = async includeLogs => {
      window.logsRequested = includeLogs;
      const result = data[window.reads++];
      if (!result) throw new Error('unavailable');
      return result;
    };
  }, snapshots);
  await open(page);
  await page.getByRole('tab', { name: 'История' }).click();
  const entry = page.getByTestId('open-analytics');
  await expect(entry).toBeVisible();
  expect(await page.evaluate(() => window.reads)).toBe(0);
  await entry.click();
  return page.getByTestId('analytics-view');
}

test('drills into archived turns without recent runs and keeps filters on refresh', async ({ page }, info) => {
  const home = info.outputPath('archive');
  const dir = join(home, '.orchestration', 'reports');
  await mkdir(dir, { recursive: true });
  const read = createAnalyticsReader({ home, env: { USERPROFILE: home } });
  const at = '2024-01-01T00:00:00Z';
  const review = { at, model: 'alpha', phase: 'review', applied: 'high', status: 'completed', ms: 46000 };
  await writeFile(join(dir, 'a.md'), [
    '- Started: ' + at, '- Status: completed', '- Model: alpha',
    '- Effort turns: ' + JSON.stringify([
      { ...review, checksPassed: false }, { ...review, phase: 'fix', applied: 'low', ms: 610000, reused: true },
    ]),
    '- Metrics: [{"model":"alpha","usage":{"fresh":50},"permissions":{"denied":3}}]',
  ].join('\n'));
  const first = await read();
  await writeFile(join(dir, 'b.md'), '- Model: beta\n- Status: failed\n- Failure: HTTP 403');
  const view = await openArchive(page, [first, await read()]);
  const select = view.getByRole('combobox');
  await expect(view.locator('.pa-checks')).toContainText('· 1');
  await select.first().selectOption('efforts');
  await select.nth(1).selectOption('alpha');
  await select.nth(2).selectOption('review');
  await expect(view.locator('tbody tr')).toHaveCount(1);
  await expect(view.locator('tbody')).toContainText('46 с');
  await view.getByRole('button', { name: 'Обновить историю' }).click();
  await expect(view.locator('.pa-stats strong').first()).toHaveText('2');
  await expect(select.nth(2)).toHaveValue('review');
  await select.first().selectOption('reuse');
  await select.nth(2).selectOption('fix');
  await expect(view.locator('tbody')).toContainText('В том же контексте');
  await view.getByRole('button', { name: 'Сессии' }).click();
  await expect(view.locator('.pa-details')).toContainText('HTTP 403');
  await view.getByRole('button', { name: 'Токены и доступ' }).click();
  await expect(view.locator('tbody')).toContainText('≈ 50');
  await view.getByRole('button', { name: 'Выбор модели' }).click();
  await expect(view).toContainText('Пока нет сопоставимых прогнозов');
  await view.getByRole('button', { name: 'История', exact: true }).click();
  await expect(page.getByTestId('open-analytics')).toBeVisible();
});

test('shows recognized builds, tests and overlapping assignments separately from tool checks', async ({ page }, info) => {
  const home = info.outputPath('archive');
  const dir = join(home, '.orchestration', 'reports');
  await mkdir(dir, { recursive: true });
  const turn = { at: '2024-01-01T00:00:00Z', model: 'alpha', duplicateOf: 'aaaaaaaa',
    validation: { test: { passed: 3, failed: 1 }, build: { unknown: 2 } } };
  await writeFile(join(dir, 'a.md'), '- Model: alpha\n- Status: completed\n- Effort turns: ' + JSON.stringify([turn]));
  const snapshot = await createAnalyticsReader({ home, env: { USERPROFILE: home } })();
  const view = await openArchive(page, [snapshot, snapshot]);
  const tab = view.getByRole('button', { name: 'Сборки и тесты' });
  await expect(tab).toBeVisible();
  expect(await page.evaluate(() => window.logsRequested)).toBe(false);
  await tab.click();
  await expect(view.locator('tbody').first().getByRole('cell')).toHaveText(['0', '0', '2']);
  await expect(view.locator('tbody').last().getByRole('cell')).toHaveText(['3', '1', '0']);
  await expect(view).toContainText('Возможные дубли · 1');
  expect(await page.evaluate(() => window.logsRequested)).toBe(true);
});

test('allows retry and distinguishes a missing archive from sessions without turn logs', async ({ page }, info) => {
  const home = info.outputPath('archive');
  const read = createAnalyticsReader({ home, env: { USERPROFILE: home } });
  const empty = await read();
  const dir = join(home, '.orchestration', 'reports');
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'old.md'), '- Model: alpha\n- Status: completed');
  const view = await openArchive(page, [null, empty, await read()]);
  await expect(view.getByRole('alert')).toContainText('unavailable');
  const refresh = view.getByRole('button', { name: 'Обновить историю' });
  await refresh.click();
  await expect(view).toContainText('Отчётов пока нет');
  await refresh.click();
  await expect(view).toContainText('данные только по сессиям');
  await expect(view.locator('.pa-stats strong').nth(2)).toHaveText('—');
});
