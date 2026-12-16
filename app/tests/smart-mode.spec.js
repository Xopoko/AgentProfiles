import { test, expect } from '@playwright/test';
import { fixture, installFakeApi, open, lastSaved, card, openCard } from './support.js';

const SOL = 'gpt-6.2-sol';
const savedSelection = async (page) => (await lastSaved(page))?.rules.selection;
const tagsOf = (selection, model) => selection?.models.find((row) => row.model === model)?.tags;

function withSelection(mode) {
  const data = structuredClone(fixture);
  data.scheme.rules.selection = { mode, fallback: SOL, models: [{ model: SOL, tags: ['код'] }] };
  return data;
}

test('smart mode keeps the tag profiles and the fallback, explains itself and survives edits and a reload', async ({ page }) => {
  const stats = {
    read: { n: 3, blocked: 1, failed: 0, p50s: 9, effort: { medium: { n: 3 } } },
    write: { n: 0 }, benchmarks: { sweep: { reward: 39, parallel: true } },
  };
  const plan = { ok: true, executor: 'codex-main', source: 'openai-main', model: SOL, skipped: [] };
  await installFakeApi(page, withSelection('lead'), {
    routePreview: { at: fixture.status.at, writers: plan, readOnly: plan, smart: { agy: stats } },
  });
  await open(page);
  const smart = page.getByRole('radio', { name: 'Интеллектуальный' });
  await smart.click();
  await expect.poll(() => savedSelection(page)).toMatchObject({ mode: 'smart', fallback: SOL });
  expect(tagsOf(await savedSelection(page), SOL)).toEqual(['код']);

  await expect(page.getByTestId('queue-status')).toContainText('Если Primary Agent не выбрал модель — Sol 6.2');
  const hint = page.locator('.sa-mode-hint');
  await expect(hint).toContainText('Primary Agent сам выбирает модель и effort');
  await hint.getByText('Что учитывает Primary Agent').click();
  await expect(hint.locator('dt')).toHaveText(['Теги', 'Измерения', 'История', 'Переиспользование', 'Проверка', 'Экономия']);
  await expect(hint.locator('dd').nth(1)).toBeVisible();

  await openCard(page, 'agy');
  const panel = page.getByTestId('model-stats');
  await panel.locator('summary').click();
  await expect(panel).toContainText('Чтение · 3');
  await expect(panel).toContainText('39% с параллельным поиском');
  const input = page.getByTestId('model-tag-input');
  await input.fill('обзор');
  await input.press('Enter');
  await expect.poll(async () => tagsOf(await savedSelection(page), 'gemini-4-neon-high')).toEqual(['обзор']);
  await card(page, 'agy').getByRole('switch').click();
  await card(page, 'codex-main').locator('.sa-grip').press('End');
  await page.getByRole('checkbox', { name: 'Учитывать сильные стороны и ограничения' }).uncheck();
  await expect.poll(() => savedSelection(page)).toMatchObject({ mode: 'smart', useNotes: false });
  await expect(smart).toHaveAttribute('aria-checked', 'true');

  const saved = await lastSaved(page);
  const reopened = await page.context().newPage();
  await installFakeApi(reopened, { ...fixture, scheme: saved });
  await open(reopened);
  await expect(reopened.getByRole('radio', { name: 'Интеллектуальный' })).toHaveAttribute('aria-checked', 'true');
});

test('a smart choice shows its reason and tags, and a replacement is told apart from the choice', async ({ page }) => {
  const data = withSelection('smart');
  const at = data.status.at;
  const run = (id, extra) => ({
    id, status: 'completed', task: `Задача ${id}`, startedAt: at, finishedAt: at, durationMs: 1000,
    executor: 'codex-main', agent: 'codex', source: 'openai-main', model: SOL, effort: 'high', ...extra,
  });
  const selection = { mode: 'smart', requestedModel: SOL, reason: 'Похожие правки прошли без ошибок', matchedTags: ['код'] };
  data.status.running = [];
  data.history = { ...data.history, total: 2, recentRuns: [
    run('kept', { selection, effortTurns: [
      { at, requested: 'medium', applied: 'medium', ms: 2100, status: 'completed' },
      { at, requested: 'high', applied: 'high', ms: 4200, reused: true, status: 'completed' },
    ] }),
    run('moved', {
      model: 'gpt-6.1-terra', selection: { ...selection, matchedTags: undefined, tags: ['код'] },
      events: [{ at, kind: 'skipped', executor: 'codex-main', model: SOL, reason: 'model-exhausted' }],
    }),
  ] };
  await installFakeApi(page, data);
  await open(page);
  await expect(page.getByRole('button', { name: /Задача moved/ })).toContainText('Замена по очереди');
  const recent = page.getByRole('button', { name: /Задача kept/ });
  await expect(recent).toContainText('Похожие правки прошли без ошибок');
  await recent.click();

  const details = page.getByTestId('run-inspector');
  await expect(details).toContainText('Модель и effort выбрал Primary Agent');
  await expect(details.getByTestId('run-effort-turns')).toContainText('Продолжение сессии · Завершено · 4.2 с');
  await expect(details).toContainText('Похожие правки прошли без ошибок');
  await expect(details.getByRole('list', { name: 'Учтённые теги' })).toHaveText('код');
  await expect(details).not.toContainText('Модель заменена');
  await expect(page.getByTestId('run-row-kept').locator('.ap-run-basis'))
    .toHaveText('Интеллектуальный · Похожие правки прошли без ошибок · код');

  const moved = page.getByTestId('run-row-moved');
  await expect(moved.locator('.ap-run-replaced')).toHaveText('Вместо Sol 6.2');
  await moved.click();
  await expect(details).toContainText('Primary Agent выбрал Sol 6.2');
  await expect(details).toContainText('Модель заменена: кончился лимит этой модели');
  await expect(details).toContainText('Теги предложенной модели');
  await expect(details).not.toContainText('Модель и effort выбрал');
});
