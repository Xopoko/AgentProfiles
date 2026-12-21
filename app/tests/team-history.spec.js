import { test, expect } from '@playwright/test';
import { normalizeHistory } from '../src/domain/normalize.js';
import { denialsOf } from '../src/components/usageText.js';
import { fixture, installFakeApi, open } from './support.js';
import { setLanguage } from '../src/i18n/index.js';

test.beforeAll(() => setLanguage('ru'));
test.afterAll(() => setLanguage('en'));

const AT = Date.parse(fixture.status.at);
const iso = (ms) => new Date(ms).toISOString();

function run(i, extra = {}) {
  const start = AT - (i + 1) * 20 * 60_000;
  return {
    id: `r${i}`, status: 'completed', orchestrator: 'claude', executor: 'codex-main', agent: 'codex',
    source: 'openai-main', model: 'gpt-6.2-sol', task: `Поручение ${i}`, cwd: 'D:\\Examples\\AgentProfiles',
    startedAt: iso(start), finishedAt: iso(start + 90_000), durationMs: 90_000, ...extra,
  };
}

const team = (extra = {}) => ({
  id: 'chat', model: 'claude-opus-5-6', startedAt: iso(AT - 3600_000), project: 'AgentProfiles', cwd: 'D:\\Examples\\AgentProfiles',
  usage: { fresh: 100_000, cached: 2_000_000, output: 20_000 }, compactions: 2,
  compactionUsage: { fresh: 30_000, cached: 0, output: 5_000 },
  workers: [
    { model: 'gpt-6.2-sol', count: 3, measured: 3, usage: { fresh: 200_000, cached: 500_000, output: 40_000 } },
    { model: 'gemini-4-neon-high', count: 2, measured: 2, usage: { fresh: 30_000, cached: 0, output: 10_000 } },
  ],
  total: 5, reused: 2, followUps: 3, permissions: { denied: 3, recovered: 2, unresolved: 1, unknown: 0 },
  phases: [{ phase: 'develop', count: 3 }, { phase: 'review', count: 2 }], ...extra,
});

async function openHistory(page, history) {
  const data = structuredClone(fixture);
  data.history = { ...data.history, ...history };
  await installFakeApi(page, data);
  await open(page);
  await page.getByRole('tab', { name: 'История' }).click();
  await expect(page.getByTestId('history-total')).toBeVisible();
}

const card = (page, id = 'chat') => page.getByTestId(`team-${id}`);
const fits = (el) => el.scrollWidth <= el.clientWidth;

test('a chat shows its spend by performer, reuse, phases and denials', async ({ page }) => {
  await openHistory(page, { teams: [team()] });
  const chat = card(page);
  await expect(chat.locator('.tu-total')).toHaveText(/^400\sтыс\. новых токенов2,5\sмлн из кэша$/);
  const legend = chat.getByRole('list', { name: 'Расход по исполнителям' }).getByRole('listitem');
  await expect(legend).toHaveText([/Opus 5\.6Primary Agent120\sтыс\.$/, /Sol 6\.2×3240\sтыс\.$/, /Gemini 4 Neon×240\sтыс\.$/]);
  await expect(chat.locator('.tu-bar .is-unknown')).toHaveCount(0);
  await expect(chat.locator('.tu-facts > span')).toHaveText([
    '5 субагентов', 'повторно 2 из 5 сессий, 3 продолжения', 'этапы: разработка 3, ревью 2',
    '3 отказа в доступе: не решено 1, решено 2',
  ]);

  await expect(chat.getByRole('table')).toHaveCount(0);
  await chat.getByRole('button', { name: /^Подробнее/ }).click();
  const rows = chat.locator('tbody tr');
  await expect(rows).toHaveCount(4);
  await expect(rows.nth(1)).toHaveText(/в том числе сжатие контекста ×230\sтыс\.05\sтыс\.$/);
  await expect(rows.nth(3).locator('.num')).toHaveText([/^30\sтыс\.$/, '0', /^10\sтыс\.$/]);
});

test('unknown and partly measured spend never reads as zero or as a full sum', async ({ page }) => {
  await openHistory(page, { teams: [
    team({ id: 'partial', workers: [
      { model: 'gpt-6.2-sol', count: 3, measured: 2, usage: { fresh: 80_000, cached: null, output: 20_000 } },
      { model: 'qwen4', count: 1, measured: 0, usage: { fresh: 0, cached: 0, output: 0 } },
      { model: null, count: 1, usage: { fresh: 5_000, cached: 0, output: 0 } },
    ], total: 7 }),
    team({ id: 'unknown', startedAt: iso(AT - 2 * 3600_000), usage: null, compactionUsage: null, compactions: null,
      workers: [{ model: 'gpt-6.2-sol', count: 1, measured: 0, usage: null }], total: 1, reused: 0, followUps: 0,
      phases: [], permissions: { denied: 0, recovered: 0, unresolved: 0, unknown: 0 } }),
    { id: 'old', model: 'claude-opus-5-6', startedAt: iso(AT - 3 * 3600_000), workers: [{ model: 'gpt-6.2-sol', count: 2 }], total: 2 },
  ] });

  const partial = card(page, 'partial');
  await expect(partial.locator('.tu-total')).toHaveText(/^не менее 225\sтыс\. новых токеновне менее 2\sмлн из кэша$/);
  await expect(partial.locator('.tu-bar .is-unknown')).toHaveCount(1);
  await expect(partial.locator('.tu-legend li')).toHaveText([
    /120\sтыс\.$/, /×3100\sтыс\., по 2 из 3$/, /Qwen 4×1нет данных$/, /^Модель не указана×15\sтыс\., охват неизвестен$/,
    'ещё 2 субагента без данных',
  ]);
  await partial.getByRole('button', { name: /^Подробнее/ }).click();
  await expect(partial.locator('tbody tr').nth(2).locator('.num').nth(1)).toHaveText('—');
  await expect(partial.locator('tbody tr').nth(3).locator('.num')).toHaveText(['—', '—', '—']);

  const unknown = card(page, 'unknown');
  await expect(unknown.locator('.tu-total')).toHaveText('расход неизвестен');
  await expect(unknown.locator('.tu-bar')).toHaveCount(0);
  await expect(unknown.locator('.tu-facts')).toContainText('без повторных обращений');
  await expect(unknown.locator('.tu-facts')).toContainText('этапы не записаны');
  await expect(unknown.locator('.tu-facts')).toContainText('без отказов в доступе');

  const old = card(page, 'old');
  await expect(old).toContainText('Проект не указан');
  await expect(old.locator('.tu-facts')).toContainText('вероятно, отчёты старые');
  await expect(old.locator('.tu-legend')).not.toContainText('0');
});

test('denials, phases and reuse of finished runs are visible in the list and the details', async ({ page }) => {
  const turn = (i, phase) => ({ at: iso(AT + i * 60_000), requested: 'high', applied: 'high', model: 'gpt-6.2-sol', phase });
  await openHistory(page, { teams: [team()], recentRuns: [
    run(0, { parentThreadId: 'chat', usage: { fresh: 12_000, cached: null, output: 0 },
      permissions: { denied: 2, recovered: 1, unresolved: 1, unknown: 0 },
      effortTurns: [turn(0, 'develop'), turn(1, 'develop'), turn(2, 'review')] }),
    run(1, { usage: null, permissions: { denied: 1, recovered: 1, unresolved: 0, unknown: 0 } }),
    run(2, { usage: null, permissions: null }),
    run(3),
    run(4, { permissions: { denied: 0, recovered: 0, unresolved: 0, unknown: 0 } }),
  ] });
  const row = (i) => page.getByTestId(`run-row-r${i}`);
  const usage = page.getByTestId('run-usage');

  await expect(row(0).getByRole('img', { name: 'Завершено' })).toBeVisible();
  await expect(row(0).locator('.ap-run-denials')).toHaveText('2 отказа в доступе: не решено 1, решено 1');
  await expect(row(0).locator('.ap-run-denials')).toHaveAttribute('data-tone', 'warn');
  await expect(row(0).locator('.ap-run-facts')).toHaveText('3 обращения · разработка → ревью');
  await expect(row(1).locator('.ap-run-denials')).toHaveText('1 отказ в доступе: решено 1');
  await expect(row(1).locator('.ap-run-denials')).not.toHaveAttribute('data-tone');
  for (const i of [2, 3, 4]) await expect(row(i).locator('.ap-run-denials, .ap-run-facts')).toHaveCount(0);

  await row(0).click();
  await expect(usage).toContainText('Исполнитель — Codex · Main');
  await expect(usage).toContainText('Чат — AgentProfiles');
  await expect(usage.locator('dd')).toHaveText([/^12\sтыс\.$/, 'нет данных', '0']);
  await expect(usage).toContainText('2 отказа в доступе: не решено 1');
  await expect(page.getByTestId('run-effort-turns').getByRole('listitem').nth(2)).toContainText('Этап — ревью');
  await row(2).click();
  await expect(usage).toContainText('Расход не измерен');
  await expect(usage).toContainText('Данных об отказах нет');
  await row(3).click();
  await expect(usage).toContainText('вероятно, он старый');
  await expect(usage.locator('dd')).toHaveCount(0);
  await row(4).click();
  await expect(usage).toContainText('Без отказов в доступе');
});

test('a long list of chats starts short and the section fits a narrow window', async ({ page }) => {
  const long = 'оченьдлинноеимяпроекта'.repeat(5);
  await openHistory(page, { teams: Array.from({ length: 5 }, (_, i) =>
    team({ id: `t${i}`, project: i === 4 ? long : 'AgentProfiles', startedAt: iso(AT - (5 - i) * 3600_000) })) });
  const section = page.getByTestId('team-usage');
  const cards = section.locator('.tu-team');
  await expect(cards).toHaveCount(3);
  await expect(cards.first()).toHaveAttribute('data-testid', 'team-t4');
  await section.getByRole('button', { name: 'Показать ещё 2 команды' }).click();
  await expect(cards).toHaveCount(5);
  await page.setViewportSize({ width: 900, height: 760 });
  await cards.nth(1).getByRole('button', { name: /^Подробнее/ }).click();
  expect(await section.evaluate(fits)).toBe(true);
  for (const item of await cards.all()) expect(await item.evaluate(fits)).toBe(true);
});

test('the scope of the figures is named and a session group never poses as a chat', async ({ page }) => {
  const id = 'session-42';
  await openHistory(page, {
    teams: [team(), team({ id, model: null, usage: null, compactions: null, compactionUsage: null })],
    recentRuns: [run(0, { usage: null }), run(1, { parentThreadId: id, usage: null })],
  });
  await expect(page.getByTestId('team-usage')).toContainText(
    'Primary Agent — за весь чат, включая сжатие контекста. Субагенты — за выбранный период.');
  await expect(card(page, id)).toContainText('без привязки к чату');
  await expect(card(page)).not.toContainText('без привязки к чату');
  for (const i of [0, 1]) {
    await page.getByTestId(`run-row-r${i}`).click();
    await expect(page.getByTestId('run-usage')).toContainText('Расход не измерен');
    await expect(page.getByTestId('run-usage')).not.toContainText('Чат —');
  }
});

test('a resumed estimate is labelled and zero compactions do not add a row', async ({ page }) => {
  const sample = team({ compactions: 0, compactionUsage: { fresh: 0, cached: 0, output: 0 } });
  sample.workers[1].usageEstimated = true;
  await openHistory(page, { teams: [sample] });
  const chat = card(page, 'chat');
  await expect(chat.locator('.tu-total')).toContainText('≈');
  await expect(chat.locator('.tu-legend')).toContainText('оценка');
  await chat.getByRole('button', { name: /^Подробнее/ }).click();
  await expect(chat.locator('.tu-compaction')).toHaveCount(0);
});

test('a history without teams keeps its old look', async ({ page }) => {
  await openHistory(page, {});
  await expect(page.getByTestId('team-usage')).toHaveCount(0);
});

test('missing metrics stay null and denials without an outcome stay unknown', () => {
  expect(normalizeHistory(null).teams).toEqual([]);
  expect(normalizeHistory({ teams: 'x' }).teams).toEqual([]);
  const [only] = normalizeHistory({ teams: [null, { id: 'a', cwd: '/x/Demo', usage: { fresh: -1, output: 'x' }, workers: [null, { model: 'm' }] }] }).teams;
  expect(only).toMatchObject({ project: 'Demo', usage: null, total: null, reused: null, permissions: null, phases: [] });
  expect(only.workers).toEqual([{ model: 'm', count: null, measured: null, usage: null }]);
  const denials = (permissions) => denialsOf({ denied: null, recovered: null, unresolved: null, unknown: null, ...permissions });
  expect(denialsOf(null)).toBe(null);
  expect(denials({ denied: 3 })).toMatchObject({ text: '3 отказа в доступе: исход неизвестен 3', tone: 'warn' });
  expect(denials({ unresolved: 1 })).toMatchObject({ text: 'отказы в доступе: не решено 1', tone: 'warn' });
  expect(denials({ recovered: 0 })).toBe(null);
});
