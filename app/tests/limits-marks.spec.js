import { expect, test } from '@playwright/test';
import { executorStatus } from '../src/domain/executorStatus.js';
import { quotaView } from '../src/domain/limits.js';
import { card, fixture, installFakeApi, open } from './support.js';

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
  await page.getByRole('tab', { name: 'Аккаунты' }).click();
  const state = (id) => page.getByTestId(`source-row-${id}`).locator('.accounts-state');
  await expect(state('guess')).toHaveText(/^Исчерпан · проверю в \d\d:\d\d$/);
  await expect(state('known')).toHaveText(/^Исчерпан до /);
  await expect(state('strata')).toHaveText('На связи');
});
