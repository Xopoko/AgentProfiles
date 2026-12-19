import { expect, test } from '@playwright/test';
import { executorStatus } from '../src/domain/executorStatus.js';
import { estimatedMark, quotaView } from '../src/domain/limits.js';
import { card, fixture, installFakeApi, open } from './support.js';
import { setLanguage } from '../src/i18n/index.js';

test.beforeAll(() => setLanguage('ru'));
test.afterAll(() => setLanguage('en'));

const now = Date.parse(fixture.status.at);
const after = (minutes) => new Date(now + minutes * 60_000).toISOString();

test('Claude limits follow aliases and context suffixes, preferring the active catalog key', () => {
  const source = fixture.scheme.sources.find((item) => item.id === 'anthropic');
  const models = {
    'claude-sonnet-5-5': { exhaustedUntil: after(10), estimated: true },
    Sonnet: { exhaustedUntil: after(20) },
    'sonnet[1m]': { exhaustedUntil: after(30) },
  };
  const reading = { ok: true, models };
  for (const model of ['claude-sonnet-5-5[1m]', 'sonnet[1m]', 'Sonnet']) {
    const executor = { agent: 'claude-code', model };
    expect(quotaView(executor, source, { anthropic: reading }, now)).toMatchObject({ kind: 'exhausted', estimated: true });
    expect(executorStatus(executor, source, reading, now)).toMatchObject({ reason: 'model-exhausted', estimated: true });
  }
  const later = Date.parse(after(15));
  const quota = quotaView({ model: 'Sonnet' }, source, { anthropic: reading }, later);
  expect(quota).toMatchObject({ kind: 'exhausted', estimated: false, reset: new Date(after(30)).toTimeString().slice(0, 5) });
});

test('Claude cards use the account mark on ties and only a later model mark overrides it', async ({ page }) => {
  const data = structuredClone(fixture);
  const source = data.scheme.sources.find((item) => item.id === 'anthropic');
  const cards = data.scheme.subagents.levels.find((level) => level.id === 'l3').executors;
  const statuses = data.status.sources;
  for (const [id, minutes, accountGuess, modelGuess, shared] of [
    ['tie', 30, false, true, false],
    ['shared-tie', 30, false, true, true],
    ['later-guess', 31, false, true, false],
    ['later-known', 31, true, false, false],
  ]) {
    const executor = { id, source: id, agent: 'claude-code', model: 'Sonnet' };
    const account = { exhaustedUntil: after(30), exhaustedEstimated: accountGuess };
    if (shared) statuses.peer = account;
    const reading = {
      ok: true,
      ...(shared ? { reserve: { accountSources: [id, 'peer'] } } : account),
      models: { 'claude-sonnet-5-5': { exhaustedUntil: after(minutes), estimated: modelGuess } },
    };
    statuses[id] = reading;
    data.scheme.sources.push({ ...source, id });
    cards.push(executor);
    const status = executorStatus(executor, { ...source, id }, reading, now, { statuses });
    expect(status.reason).toBe(minutes === 30 ? 'source-exhausted' : 'model-exhausted');
    expect(estimatedMark(Date.parse(after(minutes)), { ...source, id }, statuses, executor.model, now)).toBe(id === 'later-guess');
    expect(status.estimated).toBe(id === 'later-guess' ? true : undefined);
  }
  await installFakeApi(page, data);
  await open(page);
  const time = (minutes) => new Date(after(minutes)).toTimeString().slice(0, 5);
  for (const id of ['tie', 'shared-tie', 'later-known']) {
    await expect(card(page, id).locator('.lb-text')).toHaveText('Лимит исчерпан · до ' + time(id === 'later-known' ? 31 : 30));
  }
  await expect(card(page, 'later-guess').locator('.lb-text')).toHaveText('Лимит исчерпан · проверю в ' + time(31));
});

test('the queue clears a local limit between status polls', async ({ page }) => {
  const data = structuredClone(fixture);
  data.status.sources.strata.exhaustedUntil = new Date(now + 4000).toISOString();
  await page.clock.install({ time: now });
  await installFakeApi(page, data);
  await open(page);
  const label = card(page, 'qwen').locator('.lb-text');
  await expect(label).toContainText('Лимит исчерпан');
  await page.clock.setFixedTime(new Date(now + 4100));
  await page.clock.fastForward(4100);
  await expect(label).toContainText('Без лимита');
});

test('a guessed check past midnight still reads as a time, a known reset as a date', () => {
  const source = fixture.scheme.sources.find((item) => item.id === 'strata');
  const night = new Date(2026, 11, 11, 23, 50).getTime();
  const reading = { ok: true, exhaustedUntil: new Date(night + 30 * 60_000).toISOString() };
  const quota = (exhaustedEstimated) => quotaView({ model: 'qwen4' }, source, { strata: { ...reading, exhaustedEstimated } }, night);
  expect(quota(true)).toMatchObject({ kind: 'exhausted', estimated: true, reset: '00:20' });
  expect(quota(false)).toMatchObject({ kind: 'exhausted', estimated: false, reset: '12 дек' });
});

test('local cards and accounts show checks, deadlines and normal availability', async ({ page }) => {
  const data = structuredClone(fixture);
  const local = data.scheme.sources.find((source) => source.id === 'strata');
  const cards = data.scheme.subagents.levels.find((level) => level.id === 'l3').executors;
  for (const [id, exhaustedEstimated] of [['guess', true], ['known', false]]) {
    data.scheme.sources.push({ ...local, id });
    data.status.sources[id] = { ...data.status.sources.strata, exhaustedUntil: after(30), exhaustedEstimated };
    cards.push({ ...cards[0], id, source: id });
  }
  await installFakeApi(page, data);
  await open(page);
  await expect(card(page, 'guess').locator('.lb-text')).toHaveText(/^Лимит исчерпан · проверю в \d\d:\d\d$/);
  await expect(card(page, 'known').locator('.lb-text')).toHaveText(/^Лимит исчерпан · до /);
  await expect(card(page, 'qwen').locator('.lb-text')).toContainText('Без лимита');
  await page.getByRole('button', { name: 'Аккаунты', exact: true }).click();
  const state = (id) => page.getByTestId(`source-row-${id}`).locator('.accounts-state');
  await expect(state('guess')).toHaveText(/^Исчерпан · проверю в \d\d:\d\d$/);
  await expect(state('known')).toHaveText(/^Исчерпан до /);
  await expect(state('strata')).toHaveText('На связи');
});
