import { test, expect } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const fixture = JSON.parse(fs.readFileSync(path.join(here, 'fixture.json'), 'utf8'));

async function installFakeApi(page, initialFixture = fixture) {
  await page.addInitScript((data) => {
    let currentScheme = JSON.parse(JSON.stringify(data.scheme));
    let etag = 'etag-1';
    let saveCount = 0;
    window.__savedCalls = [];

    window.api = {
      platform: 'win32',
      scheme: {
        load: async () => ({
          scheme: JSON.parse(JSON.stringify(currentScheme)),
          source: 'file',
          problems: [],
          etag,
        }),
        save: async (nextScheme, prevEtag) => {
          saveCount += 1;
          window.__savedCalls.push({
            scheme: JSON.parse(JSON.stringify(nextScheme)),
            etag: prevEtag,
          });
          currentScheme = JSON.parse(JSON.stringify(nextScheme));
          etag = `etag-${saveCount + 1}`;
          return { status: 200, etag, source: 'file' };
        },
      },
      catalog: async () => JSON.parse(JSON.stringify(data.catalog)),
      status: async () => JSON.parse(JSON.stringify(data.status)),
      history: async () => JSON.parse(JSON.stringify(data.history)),
      updates: async () => JSON.parse(JSON.stringify(data.updates || {})),
      updateAgent: async (agentId) => {
        window.__updatedAgents = [...(window.__updatedAgents || []), agentId];
        data.updates = { ...data.updates, [agentId]: { installed: true, available: false } };
        return { ok: true, output: 'done' };
      },
      onSchemeChanged: () => () => {},
      onStatusUpdated: () => () => {},
    };
  }, initialFixture);
}

test('renders levels and executors in order', async ({ page }) => {
  await installFakeApi(page);
  await page.goto('/');

  await expect(page.getByTestId('scheme-canvas')).toHaveAttribute('data-ready', 'true');
  await expect(page.getByTestId('level-l1')).toBeVisible();
  await expect(page.getByTestId('level-l2')).toBeVisible();
  await expect(page.getByTestId('level-l3')).toBeVisible();
  await expect(page.getByTestId('level-l4')).toBeVisible();

  // Verify vertical order of levels l1 < l2 < l3 < l4
  const l1Box = await page.getByTestId('level-l1').boundingBox();
  const l2Box = await page.getByTestId('level-l2').boundingBox();
  const l3Box = await page.getByTestId('level-l3').boundingBox();
  const l4Box = await page.getByTestId('level-l4').boundingBox();
  expect(l1Box.y).toBeLessThan(l2Box.y);
  expect(l2Box.y).toBeLessThan(l3Box.y);
  expect(l3Box.y).toBeLessThan(l4Box.y);

  // Verify horizontal order of executors inside l1 (codex-second before codex-main)
  const ex1Box = await page.getByTestId('executor-codex-second').boundingBox();
  const ex2Box = await page.getByTestId('executor-codex-main').boundingBox();
  expect(ex1Box.x).toBeLessThan(ex2Box.x);
  expect(Math.abs(ex1Box.y - ex2Box.y)).toBeLessThan(8);

  // Running badge visible on codex-second
  await expect(page.getByTestId('executor-codex-second')).toContainText('1 работает');

  // Deduplicated title: Copilot · Copilot -> Copilot
  await expect(page.getByTestId('executor-copilot').locator('.exec-title')).toHaveText('Copilot');

  // Source edges hidden by default, shown when hovering an executor
  await expect(page.locator('[data-testid^="rf__edge-edge:exec-src:"]')).toHaveCount(0);
  await page.getByTestId('executor-codex-second').hover();
  await expect(page.locator('[data-testid="rf__edge-edge:exec-src:codex-second"]')).toHaveCount(1);
});

test('dragging an executor to another level calls save with the new order', async ({ page }) => {
  await installFakeApi(page);
  await page.goto('/');

  await expect(page.getByTestId('scheme-canvas')).toHaveAttribute('data-ready', 'true');
  const sourceCard = page.getByTestId('executor-codex-main');
  const targetLevel = page.getByTestId('level-l2');
  await expect(sourceCard).toBeVisible();
  await expect(targetLevel).toBeVisible();

  const srcBox = await sourceCard.boundingBox();
  const dstBox = await targetLevel.boundingBox();

  // Drag codex-main from l1 into the right side of l2
  await page.mouse.move(srcBox.x + srcBox.width / 2, srcBox.y + srcBox.height / 2);
  await page.mouse.down();
  await page.mouse.move(srcBox.x + srcBox.width / 2, srcBox.y + srcBox.height / 2 + 14, { steps: 4 });
  await page.mouse.move(dstBox.x + dstBox.width - 40, dstBox.y + dstBox.height / 2, { steps: 12 });
  await page.mouse.up();

  // Wait for debounced autosave (400ms)
  await expect
    .poll(async () => page.evaluate(() => window.__savedCalls.length), { timeout: 5000 })
    .toBeGreaterThan(0);

  const saved = await page.evaluate(() => window.__savedCalls[window.__savedCalls.length - 1].scheme);
  const l1Ids = saved.subagents.levels.find((l) => l.id === 'l1').executors.map((e) => e.id);
  const l2Ids = saved.subagents.levels.find((l) => l.id === 'l2').executors.map((e) => e.id);

  expect(l1Ids).toEqual(['codex-second']);
  expect(l2Ids).toContain('codex-main');
  expect(l2Ids).toHaveLength(3);
});

test('toggling an executor off keeps the card in place and saves off: true', async ({ page }) => {
  await installFakeApi(page);
  await page.goto('/');

  const card = page.getByTestId('executor-codex-second');
  await expect(card).toBeVisible();
  const beforeBox = await card.boundingBox();

  const toggle = card.getByRole('switch');
  await expect(toggle).toHaveAttribute('aria-checked', 'true');
  await toggle.click();

  await expect(toggle).toHaveAttribute('aria-checked', 'false');
  await expect(card).toHaveAttribute('data-off', 'true');

  // Card stays in the same position
  const afterBox = await card.boundingBox();
  expect(Math.abs(afterBox.x - beforeBox.x)).toBeLessThan(2);
  expect(Math.abs(afterBox.y - beforeBox.y)).toBeLessThan(2);

  await expect
    .poll(async () => page.evaluate(() => window.__savedCalls.length), { timeout: 5000 })
    .toBeGreaterThan(0);

  const saved = await page.evaluate(() => window.__savedCalls[window.__savedCalls.length - 1].scheme);
  const ex = saved.subagents.levels[0].executors.find((e) => e.id === 'codex-second');
  expect(ex.off).toBe(true);
});

test('Main source resets switch is locked', async ({ page }) => {
  await installFakeApi(page);
  await page.goto('/');

  // Source node shows locked label
  const mainNode = page.getByTestId('source-openai-main');
  await expect(mainNode).toBeVisible();
  await expect(mainNode).toContainText('ресеты: нельзя');

  // Click Main source to open Inspector
  await mainNode.click();
  const resetsSwitch = page.getByTestId('source-resets-switch');
  await expect(resetsSwitch).toBeVisible();
  await expect(resetsSwitch).toBeDisabled();
  await expect(resetsSwitch).toHaveAttribute('aria-checked', 'false');

  // Another source signed into Main's account (mainAccount: true) is also locked with hint
  const codexOwnNode = page.getByTestId('source-openai-own');
  await expect(codexOwnNode).toContainText('ресеты: нельзя');
  await codexOwnNode.click();
  await expect(resetsSwitch).toBeDisabled();
  await expect(resetsSwitch).toHaveAttribute('aria-checked', 'false');
  await expect(page.getByTestId('source-resets-hint')).toContainText(
    'тот же аккаунт, что Main — ресеты нельзя'
  );

  // Non-main subscription source (Second) has unlocked switch
  await page.getByTestId('source-openai-second').click();
  await expect(resetsSwitch).toBeEnabled();
  await expect(resetsSwitch).toHaveAttribute('aria-checked', 'true');
});

test('monitoring shows running agents and stats renders chart', async ({ page }) => {
  await installFakeApi(page);
  await page.goto('/');

  await page.getByRole('tab', { name: 'Мониторинг' }).click();
  await expect(page.getByTestId('monitoring-view')).toBeVisible();

  const table = page.getByTestId('running-table');
  await expect(table).toBeVisible();
  await expect(page.getByTestId('running-row-a1b2')).toContainText('Починить ретраи при 429');
  await expect(page.getByTestId('running-row-a1b2')).toContainText('AgentProfiles');
  await expect(page.getByTestId('running-row-c3d4')).toContainText('ExampleStore');

  // Also verify Stats view opens cleanly with SVG bars
  await page.getByRole('tab', { name: 'Статистика' }).click();
  await expect(page.getByTestId('stats-view')).toBeVisible();
  await expect(page.locator('.stacked-svg rect')).not.toHaveCount(0);
});

test('an agent behind its latest release gets an update button that updates it', async ({ page }) => {
  await installFakeApi(page, {
    ...fixture,
    updates: {
      codex: { installed: true, via: 'npm', current: '0.174.0', latest: '0.177.3', available: true },
      copilot: { installed: true, via: 'self', current: '1.0.125', latest: '1.0.125', available: false },
    },
  });
  await page.goto('/');
  const button = page.getByTestId('lib-update-codex');
  await expect(button).toBeVisible();
  await expect(button).toHaveAttribute('title', /→ 0\.177\.3/);
  await expect(page.getByTestId('lib-update-copilot')).toHaveCount(0);

  await button.click();
  await expect.poll(() => page.evaluate(() => window.__updatedAgents)).toEqual(['codex']);
  await expect(button).toHaveCount(0);
});
