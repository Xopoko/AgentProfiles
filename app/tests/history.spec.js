import { test, expect } from '@playwright/test';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { joinHistory, readHistoryRange } from '../src/hooks/useHistoryPages.js';
import { createHistoryReader } from '../../launcher/core/history.mjs';
import { formatShortDate, formatShortDateTime, formatTimeHM } from '../src/domain/format.js';
import { normalizeHistory } from '../src/domain/normalize.js';
import { fallbackText } from '../src/domain/reasons.js';
import { fixture, installFakeApi, open } from './support.js';
import { setLanguage } from '../src/i18n/index.js';

test.beforeAll(() => setLanguage('ru'));
test.afterAll(() => setLanguage('en'));

const AT = Date.parse(fixture.status.at);
const iso = (ms) => new Date(ms).toISOString();

// A finished run, twenty minutes apart from the previous one.
function run(i, extra = {}) {
  const start = AT - (i + 1) * 20 * 60_000;
  return {
    id: `r${i}`, status: 'completed', orchestrator: 'claude', executor: 'codex-main', agent: 'codex',
    source: 'openai-main', model: 'gpt-6.2-sol', task: `Поручение ${i}`, cwd: 'D:\\Examples\\AgentProfiles',
    startedAt: iso(start), finishedAt: iso(start + 90_000), durationMs: 90_000, ...extra,
  };
}

// The core answers with one page of the period's runs at a time.
async function openHistory(page, history, data = structuredClone(fixture)) {
  data.history = history;
  await installFakeApi(page, data);
  await page.addInitScript((full) => {
    window.api.onStatusUpdated = (push) => { window.pushStatus = push; return () => {}; };
    window.api.history = async (request) => {
      const { offset = 0, limit = 100 } = request && typeof request === 'object' ? request : {};
      return { ...full, recentRuns: (full.recentRuns || []).slice(offset, offset + limit), runsOffset: offset, runsLimit: limit };
    };
  }, history);
  await open(page);
  await page.getByRole('tab', { name: 'История' }).click();
}

test('find, navigate and copy a run ID while the chart keeps the period totals', async ({ page }) => {
  const recentRuns = [run(1, { status: 'failed' }), run(2), run(3, { status: 'blocked' })];
  await openHistory(page, { ...fixture.history, total: 3, recentRuns });
  await page.evaluate(() => { navigator.clipboard.writeText = async value => { window.copied = value; }; });
  await page.keyboard.press('Meta+f');
  const field = page.getByRole('searchbox', { name: 'Найти запуск' });
  await expect(field).toBeFocused();
  await field.fill('AgentProfiles ПОРУЧЕНИЕ');
  await page.getByRole('button', { name: /^Проблемы/ }).click();
  await expect(page.getByTestId('history-total')).toHaveText('3');
  await expect(page.locator('.ap-run-table tbody tr')).toHaveCount(2);
  await field.press('Enter');
  await expect(page.getByTestId('run-row-r1').getByRole('button')).toBeFocused();
  await page.keyboard.press('ArrowDown');
  await page.getByRole('button', { name: 'Скопировать ID запуска r3' }).click();
  await expect(page.getByText('ID скопирован')).toBeVisible();
  expect(await page.evaluate(() => window.copied)).toBe('r3');
  await field.fill('missing');
  await expect(page.getByText('Запуски не найдены')).toBeVisible();
  await field.press('Escape');
  await expect(field).toHaveValue('');
  await expect(page.locator('.ap-run-table tbody tr')).toHaveCount(2);
});

test('finds runs past page one, ignores late search results and pages through only matching issues', async ({ page }, info) => {
  const home = info.outputPath('home');
  const dir = join(home, '.orchestration', 'reports');
  await mkdir(dir, { recursive: true });
  const reader = createHistoryReader({ home, env: { USERPROFILE: home } });
  await Promise.all(Array.from({ length: 130 }, (_, i) => writeFile(join(dir, 'job' + i + '.md'), [
    '- Status: ' + (i % 9 === 0 ? 'completed' : 'failed'), '- Started: ' + new Date(Date.now() - i * 1000).toISOString(),
    '- Source: openai-main', '- Task: Проверка ' + i,
  ].join('\n'))));
  await page.exposeFunction('readHistory', q => reader(typeof q === 'number' ? { days: q } : q));
  await installFakeApi(page);
  await page.addInitScript(() => {
    let fail = true;
    window.api.history = async q => {
      if (q.filter && q.offset && fail) {
        fail = false;
        throw new Error('test outage');
      }
      const result = await window.readHistory(q);
      if (q.filter?.query === 'job105') await new Promise(resolve => { window.release = resolve; });
      return result;
    };
  });
  await open(page);
  await page.getByRole('tab', { name: 'История' }).click();
  await expect(page.getByTestId('history-total')).toHaveText('130');
  const input = page.getByRole('searchbox');
  await input.fill('job105');
  await page.waitForFunction(() => window.release != null);
  await input.fill('JOB119 main');
  await expect(page.getByTestId('run-row-job119')).toBeVisible();
  await page.evaluate(() => window.release());
  await expect(page.getByTestId('run-inspector')).toContainText('Проверка 119');
  // Evict the displayed snapshot. Retry must refresh the period before searching again.
  await reader();
  await reader();
  await input.fill('job114');
  await page.getByTestId('runs-view').getByRole('alert').getByRole('button', { name: 'Повторить' }).click();
  await expect(page.getByTestId('run-row-job114')).toBeVisible();
  await input.fill('проверка');
  await page.getByRole('button', { name: /^Проблемы/ }).click();
  await expect(page.getByTestId('runs-count')).toHaveText('Показаны 15 из 115');
  await expandRuns(page);
  await expect(page.getByTestId('runs-view').getByRole('alert')).toContainText('test outage');
  await page.getByRole('button', { name: 'Показать ещё 15' }).click();
  await expect(page.getByTestId('runs-count')).toHaveText('Показаны 105 из 115');
  await expect(page.getByTestId('run-row-job117')).toHaveCount(0);
  await page.getByTestId('run-row-job118').click();
  await expect(page.getByTestId('run-inspector')).toContainText('Проверка 118');
  await writeFile(join(dir, 'new.md'), '- Status: failed\n- Task: Проверка 130');
  await page.getByRole('button', { name: 'Обновить историю' }).click();
  await expect(page.getByTestId('runs-count')).toHaveText('Показаны 106 из 116');
  await expect(page.getByTestId('run-inspector')).toContainText('Проверка 118');
});

test('polling updates changed reports on later pages and stops at a moved or deleted boundary', async ({}, info) => {
  const home = info.outputPath('home');
  const dir = join(home, '.orchestration', 'reports');
  await mkdir(dir, { recursive: true });
  const reader = createHistoryReader({ home, env: { USERPROFILE: home }, now: () => AT });
  const write = (i, task) => writeFile(join(dir, 'r' + i + '.md'),
    '- Status: completed\n- Started: ' + iso(AT - i * 1000) + '\n- Task: ' + task);
  await Promise.all(Array.from({ length: 170 }, (_, i) => write(i, 'Task ' + i)));
  let history = await reader({ days: 7, limit: 130 });
  async function poll() {
    const fresh = await readHistoryRange({ history: reader }, 7, history.recentRuns, true, history.snapshot);
    history = joinHistory(history, fresh);
    return fresh.recentRuns.length;
  }
  expect(await poll()).toBe(100);
  await rm(join(dir, 'r112.md'));
  await write(121, 'Edited');
  expect(await poll()).toBe(129);
  expect(history.recentRuns[120].task).toBe('Edited');
  expect(history.recentRuns.at(-1).id).toBe('r129');
  await rm(join(dir, 'r129.md'));
  expect(await poll()).toBe(129);
  expect(history.recentRuns.at(-1).id).toBe('r130');
  expect(await poll()).toBe(100);
});

test('the runs list counts the whole period, not just the loaded page', async ({ page }) => {
  const recentRuns = Array.from({ length: 130 }, (_, i) => run(i));
  await openHistory(page, { ...fixture.history, total: 130, recentRuns });
  await expect(page.getByTestId('history-total')).toHaveText('130');
  await expect(page.getByRole('button', { name: /^Все/ })).toHaveText('Все · 132');
  await expect(page.getByTestId('runs-count')).toHaveText('Показаны 15 из 132');
  await page.getByRole('button', { name: 'Показать ещё 15' }).click();
  await expect(page.getByTestId('runs-count')).toHaveText('Показаны 30 из 132');
});

async function expandRuns(page) {
  const more = page.getByRole('button', { name: 'Показать ещё 15' });
  for (let i = 0; i < 6; i++) await more.click();
}

test('a page that arrives during a poll cannot restore a deleted run or skip its successor', async ({ page }) => {
  const rows = Array.from({ length: 130 }, (_, i) => run(i));
  await openHistory(page, { ...fixture.history, total: 130, recentRuns: rows, snapshot: 1 });
  await expect(page.getByTestId('run-row-r0')).toBeVisible();
  await page.evaluate(rows => {
    window.api.history = async ({ offset = 0, snapshot }) => {
      if (snapshot === 1) {
        await new Promise(resolve => { window.releasePage = resolve; });
        return { total: 130, snapshot, recentRuns: rows.slice(offset) };
      }
      if (!offset) await new Promise(resolve => { window.releasePoll = resolve; });
      const current = rows.filter(r => r.id !== 'r100');
      return { total: current.length, snapshot: 2, recentRuns: current.slice(offset, offset + 100) };
    };
  }, rows);
  await expandRuns(page);
  await page.waitForFunction(() => window.releasePage);
  await page.evaluate(() => window.pushStatus({ running: [] }));
  await page.waitForFunction(() => window.releasePoll);
  await page.evaluate(() => window.releasePage());
  await page.evaluate(() => window.releasePoll());
  await expect(page.getByTestId('runs-count')).toHaveText('Показаны 105 из 129');
  await expect(page.getByTestId('run-row-r100')).toHaveCount(0);
  await expect(page.getByTestId('run-row-r105')).toHaveCount(1);
});

test('a live run on the next page counts once and does not advance the offset', async ({ page }) => {
  const data = structuredClone(fixture);
  const recentRuns = Array.from({ length: 130 }, (_, i) => run(i));
  recentRuns[120] = run(120, { status: 'running', finishedAt: null, durationMs: null });
  data.status.running = [recentRuns[120]];
  await openHistory(page, { ...fixture.history, total: 130, activeIds: ['r120'], recentRuns }, data);
  const all = page.getByRole('button', { name: /^Все/ });
  await expect(all).toHaveText('Все · 130');
  await expect(page.getByTestId('runs-count')).toHaveText('Показаны 15 из 130');
  await expandRuns(page);
  await expect(page.getByTestId('runs-count')).toHaveText('Показаны 105 из 130');
  await expect(all).toHaveText('Все · 130');
  await expect(page.getByTestId('run-row-r100')).toHaveCount(1);
  await expect(page.getByTestId('run-row-r120')).toHaveCount(1);
});

for (const background of [false, true]) {
  test(`${background ? 'background' : 'manual'} refresh shows a finished run from page two`, async ({ page }) => {
    const data = structuredClone(fixture);
    const recentRuns = Array.from({ length: 130 }, (_, i) => run(i));
    recentRuns[120] = run(120, { status: 'running', finishedAt: null, durationMs: null });
    data.status.running = [recentRuns[120]];
    await openHistory(page, { ...fixture.history, total: 130, activeIds: ['r120'], recentRuns }, data);
    await expandRuns(page);
    await expect(page.getByTestId('run-row-r100')).toBeVisible();
    await page.getByTestId('run-row-r120').click();
    await page.evaluate(({ finished, background }) => {
      const history = window.api.history;
      window.api.history = async (request) => {
        const result = await history(request);
        return { ...result, activeIds: [], recentRuns: result.recentRuns.map((r) => r.id === finished.id ? finished : r) };
      };
      window.api.status = async () => ({ running: [] });
      if (background) window.pushStatus({ running: [] });
    }, { finished: run(120, { summary: 'Разбор завершён' }), background });
    if (!background) await page.getByRole('button', { name: 'Обновить историю' }).click();
    const details = page.getByTestId('run-inspector');
    await expect(details).toContainText('Разбор завершён');
    await expect(details).toContainText('Завершено');
    await expect(page.getByTestId('run-row-r120')).toHaveCount(1);
  });
}

test('switching back to a period before the other one answers reads only its first page', async ({ page }) => {
  const recentRuns = Array.from({ length: 130 }, (_, i) => run(i));
  await openHistory(page, { ...fixture.history, total: 130, recentRuns });
  await expect(page.getByTestId('run-row-r0')).toHaveCount(1);
  await page.evaluate(({ history, runs }) => {
    const rows = [{ ...runs[0], id: 'new' }, ...runs];
    window.calls = [];
    window.api.history = (request) => {
      const { days = request, offset = 0, limit = 100 } = request && typeof request === 'object' ? request : {};
      window.calls.push([days, offset, limit]);
      if (days === 30) return new Promise(() => {});
      return Promise.resolve({ ...history, total: rows.length, recentRuns: rows.slice(offset, offset + limit) });
    };
  }, { history: fixture.history, runs: recentRuns });
  await page.getByRole('radio', { name: '30 дней' }).click();
  await page.getByRole('radio', { name: '7 дней' }).click();
  await expect(page.getByTestId('run-row-new')).toHaveCount(1);
  expect(await page.evaluate(() => window.calls.filter(([days]) => days === 7))).toEqual([[7, 0, 100]]);
});

test('estimated checks and known resets have distinct timeline labels', async ({ page }) => {
  const events = [0, 1, 2].map((days) => ({
    at: iso(AT), kind: 'skipped', reason: 'source-exhausted', estimated: days < 2,
    resetsAt: iso(AT + days * 86400000),
  }));
  await openHistory(page, { ...fixture.history, recentRuns: [run(0, { events })] });
  await page.getByTestId('run-row-r0').click();
  const steps = page.getByTestId('run-timeline');
  await expect(steps).toContainText(`проверю в ${formatTimeHM(AT)}`);
  await expect(steps).toContainText(`проверю в ${formatTimeHM(AT)} (${formatShortDate(events[1].resetsAt)})`);
  await expect(steps).toContainText(`сброс ${formatShortDateTime(events[2].resetsAt)}`);
  await expect(steps).not.toContainText(`сброс ${formatShortDateTime(AT)}`);
});

test('changing period resets paging, keeps focus and filter and ignores a late page', async ({ page }) => {
  const recentRuns = Array.from({ length: 130 }, (_, i) => run(i));
  await openHistory(page, { ...fixture.history, total: 130, recentRuns });
  await page.evaluate(() => {
    const history = window.api.history;
    window.api.history = (request) => request?.days === 7 && request.offset
      ? new Promise((resolve) => { window.finishPage = () => resolve({ recentRuns: [{ id: 'old' }] }); })
      : history(request);
  });
  await expandRuns(page);
  await expect(page.getByTestId('runs-count')).toHaveText('Показаны 102 из 132');
  const active = page.getByRole('button', { name: /^В работе ·/ });
  await active.click();
  const month = page.getByRole('radio', { name: '30 дней' });
  await month.click();
  await expect(month).toBeFocused();
  await expect(active).toHaveAttribute('aria-pressed', 'true');
  await page.getByRole('button', { name: /^Все/ }).click();
  await expect(page.getByTestId('runs-count')).toHaveText('Показаны 15 из 132');
  await expandRuns(page);
  await expect(page.getByTestId('runs-count')).toHaveText('Показаны 105 из 132');
  await page.evaluate(() => window.finishPage());
  await page.getByRole('button', { name: 'Показать ещё 15' }).click();
  await expect(page.getByTestId('runs-count')).toHaveText('Показаны 120 из 132');
  await expect(page.getByTestId('run-row-r100')).toHaveCount(1);
});

test('a previous pick below the first page does not expand the new period', async ({ page }) => {
  const recentRuns = Array.from({ length: 130 }, (_, i) => run(i));
  await openHistory(page, { ...fixture.history, total: 130, recentRuns });
  await page.getByRole('button', { name: 'Показать ещё 15' }).click();
  const row = page.getByTestId('run-row-r25');
  await row.click();
  await page.getByRole('button', { name: 'Закрыть сведения о запуске' }).click();
  await page.getByRole('radio', { name: '30 дней' }).click();
  await expect(page.getByTestId('runs-count')).toHaveText('Показаны 15 из 132');
  await expect(row).toHaveCount(0);
});

test('paging waits for the selected period and keeps keyboard focus', async ({ page }) => {
  const recentRuns = Array.from({ length: 130 }, (_, i) => run(i));
  await openHistory(page, { ...fixture.history, total: 130, recentRuns });
  await page.evaluate(() => {
    const history = window.api.history;
    const pending = new Promise((resolve) => { window.finishMonth = resolve; });
    window.api.onStatusUpdated = (push) => { window.pushStatus = push; return () => {}; };
    window.api.history = async (request) => {
      const result = await history(request);
      if (request !== 30) return result;
      await pending;
      return { ...result, total: 160 };
    };
  });
  await page.getByRole('radio', { name: '30 дней' }).click();
  const more = page.getByRole('button', { name: 'Показать ещё 15' });
  await expect(more).toHaveAttribute('aria-disabled', 'true');
  await more.press('Enter');
  const count = page.getByTestId('runs-count');
  await expect(count).toHaveText('Показаны 15 из 132');
  await page.evaluate(() => window.finishMonth());
  await expect(count).toHaveText('Показаны 15 из 162');
  await expect(more).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(count).toHaveText('Показаны 30 из 162');
});

test('the daily chart has a bar for every day and reads each one from the keyboard', async ({ page }) => {
  const history = structuredClone(fixture.history);
  history.byDay = history.byDay.filter((day) => day.date !== '2026-12-07' && day.date !== '2026-12-08');
  Object.assign(history.byDay.at(-1), { total: 8, failed: 1 });
  history.byDay.at(-1).byExecutor.unassigned = 1;
  await openHistory(page, history);

  const bars = page.getByRole('group', { name: 'Запуски по дням за 7 дней' }).getByRole('img');
  await expect(bars).toHaveCount(7);
  await expect(bars.nth(2)).toHaveAttribute('aria-label', '7 дек: 0 запусков');
  await expect(bars.last()).toHaveAttribute('aria-label', /^11 дек: 8 запусков, с ошибкой 1, .*Без субагента 1$/);
  await expect(page.getByTestId('stats-view')).not.toContainText('unassigned');

  await bars.last().focus();
  await page.keyboard.press('ArrowLeft');
  await expect(bars.nth(5)).toBeFocused();
  await expect(page.locator('.hv-readout')).toContainText('10 дек');
  await page.keyboard.press('Home');
  await expect(bars.first()).toBeFocused();
  await expect(page.locator('.hv-readout')).toContainText('5 дек');
});

test('a run that moved shows where it came from and how long each card held it', async ({ page }) => {
  const t0 = AT - 60 * 60_000;
  const moved = run(0, {
    id: 'moved', startedAt: iso(t0), finishedAt: iso(t0 + 119_000), durationMs: 119_000,
    summary: 'Ретраи при 429 теперь ждут Retry-After.',
    events: [
      { at: iso(t0), kind: 'assigned', executor: 'codex-second', source: 'openai-second', model: 'gpt-6.2-sol' },
      { at: iso(t0 + 42_000), kind: 'fallback', executor: 'codex-second', source: 'openai-second', reason: 'source-exhausted' },
      { at: iso(t0 + 42_000), kind: 'assigned', executor: 'codex-main', source: 'openai-main', model: 'gpt-6.2-sol' },
    ],
  });
  await openHistory(page, { ...fixture.history, total: 1, recentRuns: [moved] });

  const row = page.getByTestId('run-row-moved');
  await expect(row).toContainText('Main');
  await expect(row).toContainText('переезд с Second');
  await row.click();
  const details = page.getByTestId('run-inspector');
  await expect(details.getByRole('heading', { name: 'Итог' })).toBeVisible();
  await expect(details).toContainText('Ретраи при 429 теперь ждут Retry-After.');
  const steps = details.getByTestId('run-timeline').getByRole('listitem');
  await expect(steps.nth(1)).toContainText('Codex · Second');
  await expect(steps.nth(1)).toContainText('0:42');
  await expect(steps.nth(1)).toContainText('Переезд: кончился лимит аккаунта');
  await expect(steps.nth(2)).toContainText('Codex · Main');
  await expect(steps.nth(2)).toContainText('1:17');
  await expect(steps.nth(3)).toHaveText(/Завершено/);
});

test('effort shows the last choice in the row and every turn in the details', async ({ page }) => {
  const turn = (i, requested, applied = requested, model = 'gpt-6.2-sol') => ({ at: iso(AT + i * 60_000), requested, applied, model });
  const turns = [turn(0, 'high'), turn(1, 'max', 'xhigh'), turn(2, 'low', null, 'claude-haiku-5-5'), turn(3, null)];
  const long = Array.from({ length: 12 }, (_, i) => turn(i, i === 11 ? 'medium' : 'high'));
  await openHistory(page, { ...fixture.history, recentRuns: [
    run(0, { readOnly: false, fullAccess: true, effort: 'high', effortTurns: turns }), run(1, { effortTurns: long }),
    run(2, { effort: 'default' }), run(3, { effort: 'xhigh' }), run(4),
  ] });
  await page.setViewportSize({ width: 900, height: 760 });

  const effort = (id) => page.getByTestId(`run-row-${id}`).locator('.ap-run-effort-cell');
  await expect(effort('r0')).toHaveText('Effort · по умолчанию');
  await expect(effort('r1')).toHaveText('Effort · medium');
  await expect(effort('r2')).toHaveText('Effort · по умолчанию');
  await expect(effort('r3')).toHaveText('Effort · xhigh');
  await expect(effort('r4')).toHaveCount(0);
  expect(await effort('r0').evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);

  const details = page.getByTestId('run-inspector');
  const items = details.getByTestId('run-effort-turns').getByRole('listitem');
  await page.getByTestId('run-row-r0').click();
  await expect(details).toContainText('Полный доступ');
  await expect(items).toHaveCount(4);
  await expect(items.nth(0)).toContainText('Первое обращение');
  await expect(items.nth(0)).toContainText(formatShortDateTime(turns[0].at));
  await expect(items.nth(0)).toContainText('Выбрано — Высокое (high)');
  await expect(items.nth(0)).not.toContainText('Применено');
  await expect(items.nth(1)).toContainText('Продолжение 1');
  await expect(items.nth(1)).toContainText('Применено — Очень высокое (xhigh)');
  await expect(items.nth(2)).toContainText('Не поддерживается');
  await expect(items.nth(2)).toContainText('Haiku');
  await expect(items.nth(3)).toContainText('Выбрано — по умолчанию');

  await page.getByTestId('run-row-r1').click();
  await expect(items).toHaveCount(5);
  await expect(items.nth(1)).toContainText('Продолжение 8');
  await details.getByRole('button', { name: 'Показать все обращения · 12' }).click();
  await expect(items).toHaveCount(12);

  await page.getByTestId('run-row-r3').click();
  await expect(details).toContainText('В отчёте — Очень высокое (xhigh)');
  await expect(items).toHaveCount(0);
  await page.getByTestId('run-row-r4').click();
  await expect(details).not.toContainText('Рассуждение (effort)');
});

test('a choice by tags shows its basis and a replaced model in the row and the details', async ({ page }) => {
  const lead = (extra) => ({ mode: 'lead', requestedModel: 'gpt-6.2-sol', tags: [], reason: null, ...extra });
  const tags = ['отладка', 'код', 'оченьдлинныйтегбезпробелов'.repeat(2)];
  const skipped = { at: iso(AT), kind: 'skipped', executor: 'codex-main', model: 'gpt-6.2-sol', reason: 'model-exhausted' };
  const moved = { ...skipped, kind: 'fallback', source: 'openai-main' };
  await openHistory(page, { ...fixture.history, recentRuns: [
    run(0, { selection: lead({ tags, reason: 'Починить фильтр' }) }),
    run(1, { model: 'gpt-6.1-terra', selection: lead({ tags: ['код'] }), events: [skipped] }),
    run(2, { model: 'gpt-6.1-terra', selection: lead({ tags: ['код'] }), events: [moved] }),
    run(3, { model: 'claude-opus-5-5', agent: 'claude-code', selection: lead({ requestedModel: 'opus' }) }),
    run(4, { selection: { mode: 'local', tags: ['код'] } }), run(5),
    run(6, { agent: 'antigravity', model: 'gemini-4-neon-low', selection: lead({ requestedModel: 'gemini-4-neon-high', tags: ['ревью'] }) }),
  ] });
  await page.setViewportSize({ width: 900, height: 760 });

  const row = (i) => page.getByTestId(`run-row-r${i}`);
  await expect(row(0).locator('.ap-run-basis')).toHaveText(`По тегам · ${tags.join(', ')}`);
  await expect(row(0).locator('.ap-run-replaced')).toHaveCount(0);
  for (const i of [1, 2]) {
    await expect(row(i).locator('.ap-run-basis')).toHaveText('По тегам · код');
    await expect(row(i).locator('.ap-run-replaced')).toHaveText('Вместо Sol 6.2');
    await expect(row(i)).not.toContainText('переезд с');
  }
  for (const i of [3, 4, 5]) await expect(row(i).locator('.ap-run-basis, .ap-run-replaced')).toHaveCount(0);
  await expect(row(6).locator('.ap-run-basis')).toContainText('ревью');
  await expect(row(6).locator('.ap-run-replaced')).toHaveCount(0);
  const fits = (el) => el.scrollWidth <= el.clientWidth;
  expect(await page.locator('.ap-run-section').evaluate(fits)).toBe(true);

  const details = page.getByTestId('run-inspector');
  await row(0).click();
  await expect(details).toContainText('Primary Agent выбрал по тегам');
  await expect(details.getByRole('list', { name: 'Учтённые теги' }).getByRole('listitem')).toHaveText(tags);
  await expect(details).toContainText('Починить фильтр');
  await expect(details).not.toContainText('Модель заменена');
  expect(await details.locator('.ap-side-body').evaluate(fits)).toBe(true);
  await row(1).click();
  await expect(details).toContainText('Изначально предложена Sol 6.2');
  await expect(details).toContainText('Модель заменена: кончился лимит этой модели');
  await expect(details).toContainText('Теги предложенной модели');
});

test('failed, abandoned and silent runs say what is wrong', async ({ page }) => {
  const data = structuredClone(fixture);
  data.status.running[0].quietMs = 12 * 60_000;
  data.status.running[1].quietMs = 45 * 60_000;
  const failed = run(0, { id: 'failed', status: 'failed', error: 'codex.exe exited with code 66' });
  const lost = run(1, { id: 'lost', status: 'abandoned', finishedAt: null, durationMs: null, updatedAt: iso(AT - 7 * 3600_000) });
  await openHistory(page, { ...fixture.history, total: 2, recentRuns: [failed, lost] }, data);

  await expect(page.getByTestId('run-row-a1b2')).toContainText('Нет вестей 12 мин');
  await expect(page.getByTestId('run-row-c3d4')).toContainText('Похоже, прервался');
  await expect(page.getByTestId('run-row-lost').getByRole('img', { name: 'Прервался' })).toBeVisible();
  await page.getByTestId('run-row-failed').click();
  const details = page.getByTestId('run-inspector');
  await expect(details.getByRole('heading', { name: 'Почему не получилось' })).toBeVisible();
  await expect(details).toContainText('codex.exe exited with code 66');
});

test('a blocked run shows its reason and partial result apart from errors', async ({ page }) => {
  const blocked = run(0, { status: 'blocked', error: 'Нет доступа к репозиторию', summary: 'Проверена половина файлов' });
  const history = { total: 3, byStatus: { completed: 2, blocked: 1 }, recentRuns: [blocked, run(1), run(2)] };
  expect(normalizeHistory(history)).toMatchObject({ total: 3, completed: 2, failed: 0 });
  await openHistory(page, { ...fixture.history, ...history });

  const row = page.getByTestId('run-row-r0');
  await expect(row.getByRole('img', { name: 'Заблокирован' })).toHaveClass(/is-blocked/);
  await row.click();
  const details = page.getByTestId('run-inspector');
  await expect(details.getByRole('heading', { name: 'Заблокирован', exact: true })).toBeVisible();
  await expect(details.getByRole('heading', { name: 'Почему заблокирован' })).toBeVisible();
  await expect(details.getByText('Нет доступа к репозиторию')).toBeVisible();
  await expect(details.getByRole('heading', { name: 'Частичный результат' })).toBeVisible();
  await expect(details.getByText('Проверена половина файлов')).toBeVisible();
  await expect(details.getByTestId('run-timeline').getByRole('listitem').last()).toHaveAttribute('data-tone', 'warn');
});

test('a period without runs is one message, not empty figures and panels', async ({ page }) => {
  const data = structuredClone(fixture);
  data.status.running = [];
  await openHistory(page, { total: 0, byDay: [], byModel: [], byProject: [], recentRuns: [] }, data);
  await expect(page.getByText('За 7 дней запусков не было')).toBeVisible();
  await expect(page.getByTestId('stats-view')).toHaveCount(0);
  await expect(page.getByTestId('run-inspector')).toHaveCount(0);
});

test('feedback separates missing ratings from low ratings for the selected period', async ({ page }) => {
  const row = {
    model: 'gpt-6.2-sol', cli: 'codex', effort: 'medium', requested: 5, reviewed: 3,
    correct: { n: 2, total: 3 }, useful: { n: 0, total: 1 }, noRework: { n: 0, total: 0 }, medianSec: 83,
  };
  await openHistory(page, { ...fixture.history, feedback: { requested: 5, reviewed: 3, rows: [row] } });
  const feedback = page.getByTestId('feedback-history');
  await expect(feedback.locator('summary')).toContainText('3 из 5');
  await feedback.locator('summary').click();
  await expect(feedback.locator('tbody td.num')).toHaveText(['2/3', '0/1', '—', '1:23']);
  await expect(feedback).toContainText('Sol 6.2');
  await expect(feedback).toContainText('Codex');
  expect(await feedback.locator('th').evaluateAll(cells => cells.every(c => c.scrollWidth <= c.clientWidth))).toBe(true);
});

test('the period follows the arrow keys and refreshing keeps the keyboard in place', async ({ page }) => {
  await openHistory(page, fixture.history);
  await page.getByRole('radio', { name: '7 дней' }).focus();
  await page.keyboard.press('ArrowRight');
  await expect(page.getByRole('radio', { name: '30 дней' })).toHaveAttribute('aria-checked', 'true');
  await expect(page.getByRole('radio', { name: '30 дней' })).toBeFocused();
  const refresh = page.getByRole('button', { name: 'Обновить историю' });
  await refresh.focus();
  await page.keyboard.press('Enter');
  await expect(refresh).toBeFocused();
});

test('history days are calendar days of this machine and every day of the period is there', () => {
  const tz = process.env.TZ;
  const machineZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  process.env.TZ = 'America/New_York';
  try {
    expect(formatShortDate('2026-12-13')).toBe('13 дек');
    const history = normalizeHistory({
      total: 3,
      to: '2026-12-13T17:00:00Z',
      byDay: [{ date: '2026-12-11', total: 3, byExecutor: { 'codex-main': 2, unassigned: 1 } }],
      resets: { total: 2, events: [
        { id: 'a4', at: '2026-12-13T09:00:00Z', detail: 'Second (reset)' },
        { id: 'a4', at: '2026-12-13T09:00:00Z', detail: 'Third (reset)' },
      ] },
    }, 7);
    expect(history.byDay.map((day) => day.date)).toEqual([
      '2026-12-07', '2026-12-08', '2026-12-09', '2026-12-10', '2026-12-11', '2026-12-12', '2026-12-13',
    ]);
    expect(history.byDay[4].series).toEqual({ 'codex-main': 2 });
    const resets = history.events.filter((event) => event.type === 'reset');
    expect(new Set(resets.map((event) => event.id)).size).toBe(2);
    expect(resets.map((event) => event.detail).sort()).toEqual(['Аккаунт Second', 'Аккаунт Third']);
  } finally {
    // Node resets its time zone when TZ is assigned, not when it is deleted, so later tests in
    // this worker would keep New York time.
    process.env.TZ = tz ?? machineZone;
    if (tz === undefined) delete process.env.TZ;
  }
});

test('fallback lines written by the runners read as plain reasons', () => {
  expect(fallbackText('codex-second exhausted')).toBe('Кончился лимит аккаунта');
  expect(fallbackText('codex-second: model-exhausted')).toBe('Кончился лимит этой модели');
  expect(fallbackText('model gpt-6.3-astra unavailable; substituted with codex-main')).toBe('Выбранная модель недоступна');
  expect(fallbackText('Codex is turned off in the settings')).toBe('Codex is turned off in the settings');
});

test('background comparisons: period summary and the choice in run details', async ({ page }) => {
  const recentRuns = [
    run(0, { model: 'gpt-6.2-sol', comparison: { primary: 'claude-opus-5-5', model: 'claude-opus-5-5', defaulted: false, outcome: 'match' } }),
    run(1, { comparison: { primary: 'gpt-6.2-sol', model: 'claude-sonnet-5-5', defaulted: true, outcome: 'different' } }),
    run(2, { comparison: { primary: 'gpt-6.2-sol', model: null, defaulted: false, outcome: 'abstain' } }),
    run(3),
  ];
  for (const item of recentRuns.filter(r => r.comparison)) {
    item.orchestrator = 'codex';
    item.selection = { mode: 'smart', requestedModel: item.comparison.primary };
  }
  const comparisons = { matched: 7, different: 3, abstained: 2, defaults: { matched: 4, different: 1, abstained: 0 } };
  await openHistory(page, { ...fixture.history, total: 4, recentRuns, comparisons });
  const summary = page.getByTestId('history-comparisons');
  await expect(summary).toHaveText('7 из 10 совпали с классификатором, классификатор воздержался: 2');
  await expect(summary).toHaveAttribute('title', /По умолчанию|по умолчанию: совпали 4, разошлись 1, воздержался 0/);

  const details = page.getByTestId('run-comparison');
  await expect(page.getByTestId('run-row-r1')).toContainText('Классификатор предложил');
  await page.getByTestId('run-row-r0').click();
  await expect(details.locator('p')).toHaveText([
    /^Выбор Primary Agent: .*Opus/, /^Классификатор согласен: .*Opus/, /^После замены запуск шёл на /,
  ]);
  await page.getByTestId('run-row-r1').click();
  await expect(details.locator('p')).toHaveText([/^Выбор по умолчанию: /, /^Классификатор предложил .*Sonnet/]);
  await page.getByTestId('run-row-r2').click();
  await expect(details.locator('p')).toHaveText([/^Выбор Primary Agent: /, 'Классификатор воздержался']);
  await page.getByTestId('run-row-r3').click();
  await expect(page.getByTestId('run-inspector')).toBeVisible();
  await expect(details).toHaveCount(0);
});

test('paired comparisons: one row per classifier version instead of the legacy summary', async ({ page }) => {
  const version = (matched, different, abstained, nonDefault) => ({
    matched, different, abstained, defaults: { matched: 2, different: 1, abstained: 0 }, nonDefault,
  });
  const pairedComparisons = {
    v1: version(5, 3, 2, { matched: 1, different: 2, abstained: 0 }),
    v2: version(7, 2, 1, { matched: 2, different: 0, abstained: 1 }),
  };
  const comparisons = { matched: 9, different: 1, abstained: 0, defaults: { matched: 0, different: 0, abstained: 0 } };
  const primary = 'gpt-6.2-sol';
  const recentRuns = [run(0, {
    model: primary, selection: { mode: 'smart', requestedModel: primary },
    comparison: { primary, defaulted: true, outcome: 'abstain', reason: 'tie', leaders: [primary, 'claude-opus-5-5'] },
    comparisonV2: { primary, defaulted: true, outcome: 'abstain', reason: 'unsupported', signals: ['translationEditing'] },
  })];
  await openHistory(page, { ...fixture.history, total: 10, recentRuns, comparisons, pairedComparisons });
  await expect(page.getByTestId('history-comparisons')).toHaveCount(1);
  await expect(page.getByTestId('history-comparisons')).toContainText('v1 + v2 · 10 запусков');
  const v1 = page.getByTestId('history-comparisons-v1');
  await expect(v1).toContainText('Совпадений 5 из 8 · Воздержаний 2');
  await expect(v1).toHaveAttribute('title', /совпали 2, разошлись 1, воздержался 0/);
  await expect(page.getByTestId('history-comparisons-v2')).toContainText('Совпадений 7 из 9');
  await expect(page.getByTestId('history-comparisons-v1-other')).toHaveCount(1);
  await expect(page.getByTestId('history-comparisons-v2-other')).toContainText('2 из 3 (из них без прогноза 1)');
  await expect(page.getByTestId('history-comparisons')).not.toContainText('9 из 10');
  await page.getByTestId('run-row-r0').click();
  await expect(page.getByTestId('run-comparison').locator('p')).toHaveText([
    /^Выбор по умолчанию/, /^v1 .*Равные оценки профилей.*Opus/, /^v2 .*Нет подходящего профиля.*редактура перевода/,
  ]);
});

test('no comparisons in the report adds nothing to the summary', async ({ page }) => {
  await openHistory(page, { ...fixture.history, total: 1, recentRuns: [run(0)], comparisons: { matched: 0, different: 0, abstained: 0 } });
  await expect(page.getByTestId('history-total')).toHaveText('1');
  await expect(page.getByTestId('history-comparisons')).toHaveCount(0);
  await expect(page.getByTestId('run-comparison')).toHaveCount(0);
});
