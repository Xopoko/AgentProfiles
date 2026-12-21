import { test, expect } from '@playwright/test';
import fs from 'node:fs/promises';
import path from 'node:path';
import helpers from '../electron/helpers.cjs';
import { appendRuns, joinHistory, readHistoryRange } from '../src/hooks/useHistoryPages.js';
import { fixture, installFakeApi, open, card, lastSaved } from './support.js';

const FILE = 'C:\\Users\\user\\.orchestration\\scheme.json';
const savedCalls = (page) => page.evaluate(() => window.__savedCalls);

test('the first external save is noticed even if the settings directory did not exist', async ({}, info) => {
  const file = info.outputPath('settings', 'scheme.json');
  let changes = 0;
  const stop = helpers.watchSchemeFile(file, () => { changes++; });
  try {
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, '{}');
    await expect.poll(() => changes).toBeGreaterThan(0);
    const before = changes;
    await fs.writeFile(file + '.new', '{ "version": 2 }');
    await fs.rename(file + '.new', file);
    await expect.poll(() => changes).toBeGreaterThan(before);
  } finally {
    stop();
  }
});

test('Ctrl+Z undoes a change while the checkbox that made it keeps focus', async ({ page }) => {
  await installFakeApi(page);
  await open(page);
  await page.getByRole('radio', { name: 'По тегам' }).click();
  const notes = page.getByRole('checkbox', { name: 'Учитывать сильные стороны и ограничения' });
  await notes.click();
  await expect(notes).not.toBeChecked();
  await expect(notes).toBeFocused();
  await page.keyboard.press('Control+z');
  await expect(notes).toBeChecked();
  await expect(page.getByTestId('toast')).toHaveText(/Отменено/);
});

test('the queue loads local models and activity while the remote update check is pending', async ({ page }) => {
  const data = structuredClone(fixture);
  data.catalog.models.find(m => m.id === 'gpt-6.2-sol').label = 'Sol Studio';
  await installFakeApi(page, data);
  await page.addInitScript(() => {
    window.api.updates = () => new Promise(resolve => { window.finishUpdates = resolve; });
    window.api.activity = async () => ({ recentRuns: [], resets: { events: [{ detail: 'Main (reset)', at: new Date().toISOString() }] } });
    window.api.history = async () => { window.fullHistoryRead = true; return {}; };
  });
  await open(page);
  await expect(card(page, 'codex-main').locator('.sa-model')).toContainText('Sol Studio');
  await expect(page.getByTestId('events-list')).toContainText('Main');
  expect(await page.evaluate(() => window.fullHistoryRead)).toBeUndefined();
  await page.evaluate(() => window.finishUpdates({}));
});

test('a native hide pauses renderer polling even when the document stays visible', async ({ page }) => {
  const now = Date.parse(fixture.status.at);
  await page.clock.install({ time: now });
  await installFakeApi(page);
  await page.addInitScript(() => {
    const listeners = new Set();
    window.api.onVisibilityChanged = fn => { listeners.add(fn); return () => listeners.delete(fn); };
    window.setShown = shown => listeners.forEach(fn => fn(shown));
    window.polls = 0;
    window.api.activity = async () => { window.polls++; return {}; };
  });
  await open(page);
  const polls = () => page.evaluate(() => window.polls);
  await expect.poll(polls).toBe(1);
  await page.evaluate(() => window.setShown(false));
  await page.clock.fastForward(65_000);
  expect(await polls()).toBe(1);
  await page.evaluate(() => window.setShown(true));
  await expect.poll(polls).toBe(2);
});

test('a background status read leaves the focused refresh button enabled', async ({ page }) => {
  await installFakeApi(page);
  await open(page);
  await page.getByRole('button', { name: 'Аккаунты', exact: true }).click();
  const refresh = page.getByTestId('status-refresh');
  await expect(refresh).toBeEnabled();
  // The panel takes focus once as it opens.
  await expect(page.getByTestId('sources-view').getByRole('heading', { name: 'Аккаунты', exact: true })).toBeFocused();
  await page.evaluate(() => {
    const status = window.api.status;
    window.api.status = (...args) => new Promise((resolve) => { window.releaseStatus = () => resolve(status(...args)); });
  });
  await refresh.focus();
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await page.waitForFunction(() => Boolean(window.releaseStatus));
  await expect(refresh).toBeEnabled();
  await expect(refresh).toBeFocused();
  await page.evaluate(() => window.releaseStatus());
});

test('open settings make the section inert, keep focus in the panel and close on a click outside', async ({ page }) => {
  await installFakeApi(page);
  await open(page);
  await page.getByTestId('open-settings').click();
  const drawer = page.getByTestId('settings-drawer');
  const main = page.locator('main');
  await expect(main).toHaveAttribute('inert', '');

  await drawer.getByTestId('rules-card').click();
  await expect(drawer.getByRole('heading', { name: 'Указания для Primary Agent' })).toBeFocused();
  await drawer.getByRole('button', { name: 'Закрыть инспектор' }).click();
  await expect(drawer.getByTestId('rules-card')).toBeFocused();

  await page.mouse.click(200, 600);
  await expect(drawer).toHaveCount(0);
  await expect(main).not.toHaveAttribute('inert');
});

test('a failed save is announced and retried from the top bar, and so is a lead that missed the settings', async ({ page }) => {
  await installFakeApi(page, fixture, {
    saveReplies: [
      { status: 400, problems: ['Поле model пустое'] },
      { status: 200, etag: 'etag-2', source: 'file', applyError: 'Схема сохранена, но настройки агентов не применены: Claude Code не отвечает' },
    ],
  });
  await open(page);
  await card(page, 'agy').getByRole('switch').click();
  const state = page.getByTestId('save-state');
  await expect(state).toHaveText('Не сохранено');
  await expect(page.getByTestId('announcer').getByRole('alert')).toHaveText('Не сохранено: Поле model пустое');

  await state.click();
  await expect(state).toHaveText('Не применено');
  await expect(page.getByTestId('toast')).toContainText('Сохранено, но Primary Agent не получил настройки: Claude Code не отвечает');
  await expect(page.getByTestId('toast')).not.toContainText('Схема сохранена');

  await state.click();
  await expect(state).toHaveText('Сохранено');
  expect(await savedCalls(page)).toHaveLength(3);
  expect((await lastSaved(page)).subagents.levels.flatMap((level) => level.executors).find((ex) => ex.id === 'agy').off).toBe(true);
});

test('settings that are not on disk yet say so until they are written', async ({ page }) => {
  await installFakeApi(page, fixture, { load: { source: 'seed', etag: 'none' } });
  await open(page);
  const banner = page.getByTestId('seed-banner');
  await expect(page.getByTestId('save-state')).toHaveText('Не записано');
  await banner.getByRole('button', { name: 'Записать и применить' }).click();
  await expect(banner).toHaveCount(0);
  await expect(page.getByTestId('save-state')).toHaveText('Сохранено');
  const [call] = await savedCalls(page);
  expect(call.etag).toBe('none');
  expect(call.scheme.subagents.levels).toHaveLength(fixture.scheme.subagents.levels.length);
});

test('a file of a newer version is only viewed', async ({ page }) => {
  await installFakeApi(page, fixture, { load: { source: 'seed', readOnlyReason: 'newer-version', path: FILE } });
  await open(page);
  const banner = page.getByTestId('read-only-banner');
  await expect(banner).toContainText('более новой версией');
  await expect(banner).toContainText(FILE);
  await expect(banner.getByRole('button', { name: 'Перечитать' })).toBeVisible();
  await expect(banner.getByRole('button', { name: 'Заменить файл' })).toHaveCount(0);
  await expect(page.getByTestId('save-state')).toHaveText('Только просмотр');
});

test('an unreadable file names its line and folder, and replacing it names the copy of the old one', async ({ page }) => {
  await installFakeApi(page, fixture, {
    load: { source: 'seed', readOnlyReason: 'unreadable', problems: [{ message: 'Ожидалась запятая', line: 12 }], path: FILE },
    saveReplies: [{ status: 200, etag: 'etag-2', source: 'file', backup: 'C:\\Users\\user\\.orchestration\\scheme.broken-20261213-1432.json' }],
  });
  await page.addInitScript(() => {
    window.api.scheme.reveal = async () => { window.revealed = (window.revealed || 0) + 1; return true; };
  });
  await open(page);
  const banner = page.getByTestId('read-only-banner');
  await expect(banner).toContainText(`Ожидалась запятая (строка 12) · ${FILE}`);
  await banner.getByRole('button', { name: 'Открыть папку' }).click();
  await expect.poll(() => page.evaluate(() => window.revealed)).toBe(1);

  page.once('dialog', (dialog) => dialog.accept());
  await banner.getByRole('button', { name: 'Заменить файл' }).click();
  await expect(page.getByTestId('toast')).toContainText('Старый сохранён рядом: scheme.broken-20261213-1432.json');
  await expect(banner).toHaveCount(0);
  expect((await savedCalls(page))[0].options).toEqual({ force: true });
});

test('a file that breaks while the window is open keeps the working settings and can be replaced with them', async ({ page }) => {
  await installFakeApi(page);
  await page.addInitScript(() => {
    window.api.onSchemeChanged = (callback) => { window.schemeChanged = callback; return () => {}; };
  });
  await open(page);
  await card(page, 'agy').getByRole('switch').click();
  await expect.poll(() => savedCalls(page).then((calls) => calls.length)).toBe(1);

  await page.evaluate(() => {
    window.api.scheme.load = async () => ({ scheme: { version: 2 }, source: 'seed', problems: ['Файл схемы не читается как JSON.'], etag: 'etag-broken', readOnlyReason: 'unreadable' });
    return window.schemeChanged();
  });
  const banner = page.getByTestId('read-only-banner');
  await expect(banner).toContainText('последние рабочие настройки');
  await expect(card(page, 'qwen')).toBeVisible();
  await expect(page.getByRole('banner').getByRole('button', { name: 'Отменить' })).toBeEnabled();

  page.once('dialog', (dialog) => dialog.accept());
  await banner.getByRole('button', { name: 'Заменить файл' }).click();
  await expect.poll(() => savedCalls(page).then((calls) => calls.length)).toBe(2);
  const call = (await savedCalls(page))[1];
  expect(call).toMatchObject({ etag: 'etag-broken', options: { force: true } });
  expect(call.scheme.subagents.levels.flatMap((level) => level.executors).find((ex) => ex.id === 'agy').off).toBe(true);
});

test('closing after a conflict asks first, until the newer settings are kept on purpose', async ({ page }) => {
  await installFakeApi(page, fixture, { saveReplies: [{ status: 409, scheme: structuredClone(fixture.scheme), etag: 'etag-9' }] });
  await open(page);
  await card(page, 'agy').getByRole('switch').click();
  const banner = page.getByTestId('conflict-banner');
  await expect(banner).toBeVisible();
  const asked = [];
  page.on('dialog', (dialog) => { asked.push(dialog.message()); dialog.dismiss(); });
  const close = () => page.evaluate(() => !window.dispatchEvent(new Event('beforeunload', { cancelable: true })));
  expect(await close()).toBe(true);
  await expect.poll(() => asked).toEqual([expect.stringContaining('ваши правки не записались')]);
  await banner.getByRole('button', { name: 'Оставить новые' }).click();
  expect(await close()).toBe(false);
});

test('a section that fails to render shows why and opens again after a re-read', async ({ page }) => {
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  const data = structuredClone(fixture);
  // A hand-edited file may hold one object where a list belongs.
  data.scheme.orchestrators[0].models = { model: 'claude-opus-5-6' };
  await installFakeApi(page, data);
  await page.addInitScript(() => {
    const load = window.api.scheme.load;
    let calls = 0;
    window.api.scheme.load = async () => {
      const loaded = await load();
      calls += 1;
      if (calls === 1) {
        Object.defineProperty(loaded.scheme.subagents.levels[2].executors[0], 'model', { get() { throw new Error('model не читается'); } });
      }
      return loaded;
    };
  });
  await page.goto('/');
  const fallback = page.getByTestId('view-error');
  await expect(fallback).toContainText('Раздел не открылся');
  await expect(fallback).toContainText('model не читается');
  await expect(page.getByTestId('open-settings')).toBeEnabled();

  await fallback.getByRole('button', { name: 'Перечитать файл' }).click();
  await expect(page.getByTestId('queue')).toBeVisible();
  await expect(fallback).toHaveCount(0);
  expect(errors).toEqual([]);
});

test('a new account brings its models without waiting for the next catalog read', async ({ page }) => {
  await installFakeApi(page);
  await page.addInitScript(() => {
    window.calls = [];
    const { catalog, scheme } = window.api;
    window.api.catalog = (...args) => { window.calls.push('catalog'); return catalog(...args); };
    const save = scheme.save;
    scheme.save = async (...args) => {
      const reply = await save(...args);
      window.calls.push('save');
      return reply;
    };
  });
  await open(page);
  await page.getByRole('button', { name: 'Аккаунты', exact: true }).click();
  await page.getByRole('button', { name: 'Добавить аккаунт' }).click();
  const dialog = page.getByRole('dialog', { name: 'Добавить аккаунт' });
  await dialog.getByText('Дополнительно').click();
  await dialog.getByRole('button', { name: 'Импорт профиля Codex' }).click();
  await dialog.getByRole('textbox', { name: 'Папка CODEX_HOME' }).fill('C:\\Users\\user\\.codex-work');
  await dialog.getByRole('textbox', { name: 'Название' }).fill('Work');
  await dialog.getByRole('button', { name: 'Добавить' }).click();
  await expect.poll(() => page.evaluate(() => window.calls.slice(window.calls.indexOf('save')))).toEqual(['save', 'catalog']);
});

test('a toast waits while the pointer is on it', async ({ page }) => {
  await installFakeApi(page);
  await open(page);
  await card(page, 'agy').getByRole('switch').click();
  const toast = page.getByTestId('toast');
  await toast.hover();
  await page.waitForTimeout(4600);
  await expect(toast).toBeVisible();
  await page.mouse.move(10, 600);
  await expect(toast).toHaveCount(0, { timeout: 7000 });
});

test('the main process clamps history requests and steps the zoom through fixed sizes', () => {
  const { historyQuery, zoomStep, savedZoom } = helpers;
  expect(historyQuery(30)).toEqual({ days: 30, offset: 0, limit: 100 });
  expect(historyQuery({ days: 900, offset: -5, limit: 0 })).toEqual({ days: 365, offset: 0, limit: 1 });
  expect(historyQuery({ days: 'x', offset: 200.4, limit: 9999 })).toEqual({ days: 7, offset: 200, limit: 500 });
  expect(historyQuery(null)).toEqual({ days: 7, offset: 0, limit: 100 });
  expect(historyQuery({ snapshot: 5, filter: {
    query: 'A'.repeat(500), liveIds: ['a', null], issues: 'yes', sources: { me: 'Primary', ignored: 1 },
  } })).toEqual({ days: 7, offset: 0, limit: 100, snapshot: 5, filter: {
    query: 'A'.repeat(256), liveIds: ['a'], issues: false, models: {}, sources: { me: 'Primary' },
  } });
  expect([zoomStep(1, 1), zoomStep(1, -1), zoomStep(1.3, -1), zoomStep(2, 1)]).toEqual([1.1, 0.9, 1.25, null]);
  expect([savedZoom(1.25), savedZoom(3), savedZoom('junk')]).toEqual([1.25, 1, 1]);
});

test('later history pages join the first one without gaps or repeats', () => {
  const run = (id) => ({ id });
  const ids = (list) => list.map((item) => item.id);
  expect(ids(appendRuns([run('a'), run('b')], [run('b'), run('c'), null, run('c')]))).toEqual(['a', 'b', 'c']);

  const before = { days: 7, recentRuns: Array.from({ length: 130 }, (_, i) => run(i)) };
  const after = { days: 7, total: 132, recentRuns: [run('x'), run('y'), ...before.recentRuns.slice(0, 98)] };
  expect(ids(joinHistory(before, after).recentRuns)).toEqual(['x', 'y', ...ids(before.recentRuns)]);
  expect(joinHistory({ ...before, days: 30 }, after)).toBe(after);
});

test('history refresh reads capped batches and polls only through the last running run', async () => {
  const previous = Array.from({ length: 620 }, (_, i) => ({ id: String(i), status: i === 120 ? 'running' : 'completed' }));
  const rows = [{ id: 'new' }, ...previous.map((run) => ({ ...run, status: 'completed' }))];
  const calls = [];
  const api = { history: async ({ offset = 0, limit = 100 }) => {
    calls.push([offset, limit]);
    return { total: rows.length, recentRuns: rows.slice(offset, offset + limit) };
  } };
  const fresh = await readHistoryRange(api, 30, previous, false);
  expect(fresh.recentRuns).toEqual(rows);
  expect(calls[0]).toEqual([0, 500]);
  expect(calls[1][0]).toBe(500);
  for (const index of [120, 99]) {
    const cached = previous.map((run, i) => ({ ...run, status: i === index ? 'running' : 'completed' }));
    const poll = await readHistoryRange(api, 30, cached, true);
    expect(poll.recentRuns.length).toBeLessThan(500);
    expect(joinHistory({ days: 30, recentRuns: cached }, poll).recentRuns).toEqual(rows);
  }
});

for (const background of [false, true]) {
  test(`${background ? 'background' : 'manual'} refresh follows a run shifted between batches`, async () => {
    const rows = Array.from({ length: 650 }, (_, i) => ({ id: i, status: 'completed' }));
    const previous = rows.slice(0, 600);
    previous[599] = { id: 599, status: 'running' };
    rows[599].summary = 'Done';
    let inserted = false;
    const api = { history: async ({ offset, limit }) => {
      if (offset && !inserted) {
        rows.unshift({ id: 'new', status: 'running' });
        inserted = true;
      }
      return { total: rows.length, recentRuns: rows.slice(offset, offset + limit) };
    } };
    const fresh = await readHistoryRange(api, 7, previous, background);
    expect(fresh.recentRuns.at(-1)).toEqual(rows[600]);
    expect(fresh.total).toBe(651);
    expect(fresh.recentRuns).toEqual(rows.slice(0, 601));
  });
}

// Only the first page is loaded and a new run pushes its last run onto the next page.
for (const [name, background, running] of [
  ['a manual refresh rereads', false, true], ['a poll rereads', true, true], ['a poll keeps', true, false],
]) {
  test(`${name} the run a new one pushes off a full first page`, async () => {
    const rows = Array.from({ length: 130 }, (_, id) => ({ id, status: 'completed' }));
    const previous = rows.slice(0, 100).map((run) => ({ ...run }));
    if (running) {
      previous[99].status = 'running';
      rows[99].summary = 'Done';
    }
    rows.unshift({ id: 'new', status: 'running' });
    const calls = [];
    const api = { history: async (request) => {
      const { offset = 0, limit = 100 } = typeof request === 'object' ? request : {};
      calls.push([offset, limit]);
      return { total: rows.length, recentRuns: rows.slice(offset, offset + limit) };
    } };
    const fresh = await readHistoryRange(api, 7, previous, background);
    expect(joinHistory({ days: 7, recentRuns: previous }, fresh).recentRuns).toEqual(rows.slice(0, 101));
    expect(calls).toEqual(running ? [[0, 100], [100, 1]] : [[0, 100]]);
  });
}

test('history refresh stops retrying when pages keep overlapping at the same total', async () => {
  const rows = Array.from({ length: 600 }, (_, id) => ({ id }));
  let calls = 0;
  const api = { history: async ({ offset, limit }) => {
    if (++calls > 6) throw new Error('Too many requests');
    const start = offset ? offset - 1 : 0;
    return { total: rows.length, recentRuns: rows.slice(start, start + limit) };
  } };
  await expect(readHistoryRange(api, 7, rows, false)).rejects.toThrow('History is changing too quickly');
});

test('global refresh bypasses caches, waits for every read and keeps the selected period', async ({ page }) => {
  await installFakeApi(page);
  await open(page);
  await page.getByRole('tab', { name: 'История' }).click();
  await page.getByRole('radio', { name: '30 дней' }).click();
  await expect(page.getByRole('button', { name: 'Обновить историю' })).toBeEnabled();
  await page.evaluate(() => {
    window.reads = [];
    for (const key of ['load', 'status', 'catalog', 'updates', 'history']) {
      const owner = key === 'load' ? window.api.scheme : window.api;
      const read = owner[key];
      owner[key] = async (arg) => {
        window.reads.push([key, arg?.force ?? arg ?? null]);
        if (key === 'updates') await new Promise(resolve => { window.finishUpdates = resolve; });
        return read(arg);
      };
    }
  });
  const button = page.getByRole('banner').getByRole('button', { name: 'Обновить', exact: true });
  await button.click();
  await expect(page.getByRole('button', { name: 'Обновляю…' })).toBeDisabled();
  await page.evaluate(() => {
    window.dispatchEvent(new Event('focus'));
    window.finishUpdates();
  });
  await expect(page.getByTestId('toast')).toContainText('Данные обновлены в');
  await expect(button).toBeEnabled();
  expect(await page.evaluate(() => window.reads.sort())).toEqual([
    ['catalog', true], ['history', 1], ['history', 30], ['load', null], ['status', true], ['updates', true],
  ]);
  await expect(page.getByRole('radio', { name: '30 дней' })).toBeChecked();
  expect(await savedCalls(page)).toEqual([]);
});

test('a partial refresh reports failed reads and allows retry', async ({ page }) => {
  await installFakeApi(page);
  await open(page);
  await page.evaluate(() => {
    const original = window.api.status;
    window.api.status = async () => {
      window.api.status = original;
      throw new Error('offline');
    };
  });
  const refresh = page.getByRole('button', { name: 'Обновить', exact: true });
  await refresh.click();
  await expect(page.getByTestId('toast')).toContainText('Не удалось обновить: состояние и лимиты');
  await refresh.click();
  await expect(page.getByTestId('toast')).toContainText('Данные обновлены в');
});

test('global refresh flags stale readings even when the status request succeeded', async ({ page }) => {
  const data = structuredClone(fixture);
  data.status.sources['openai-main'].problem = 'stale';
  await installFakeApi(page, data);
  await open(page);
  await page.getByRole('button', { name: 'Обновить', exact: true }).click();
  const main = data.scheme.sources.find(source => source.id === 'openai-main');
  await expect(page.getByTestId('toast')).toContainText('Не удалось обновить: ' + main.name);
});
