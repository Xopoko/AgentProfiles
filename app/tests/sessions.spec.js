import { test, expect } from '@playwright/test';
import { appendFile, mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createSessionReader } from '../../launcher/core/session-reader.mjs';
import { nearestStep, trajectory } from '../src/domain/sessions.js';
import { fixture, installFakeApi, open } from './support.js';

const threadId = '00000000-0000-7000-8000-000000000001';
const parentThreadId = 'lead';
const at = fixture.status.at;
const row = (id, command, output) => JSON.stringify({
  timestamp: at, type: 'event_msg', payload: {
    type: output == null ? 'item_started' : 'item_completed',
    item: { id, type: 'CommandExecution', command: ['sh', '-lc', command], aggregated_output: output },
  },
}) + '\n';

async function setup(page, info) {
  const home = info.outputPath('profile');
  const log = join(home, '.codex/sessions');
  const project = join(home, '.claude/projects/Example');
  await mkdir(log, { recursive: true });
  await mkdir(project, { recursive: true });
  const file = join(log, `rollout-2026-12-11T12-00-00-${threadId}.jsonl`);
  await writeFile(file, row('a', "sed -n '25,26p' client.js", 'const x = 1;\nreturn x;\n') + row('b', 'npm test'));
  await writeFile(join(project, parentThreadId + '.jsonl'), JSON.stringify({
    type: 'assistant', timestamp: at, message: { content: [{ type: 'tool_use', name: 'Bash', id: 'tool', input: { command: 'git status' } }] },
  }) + '\n');
  const reader = createSessionReader({ home, env: {} });
  await page.exposeFunction('listSessions', q => reader.list(q));
  await page.exposeFunction('readSession', (id, cursor) => reader.read(id, cursor));
  await page.exposeFunction('closeSessions', () => reader.close());
  const data = structuredClone(fixture);
  Object.assign(data.status.running[0], { threadId, parentThreadId });
  await installFakeApi(page, data);
  await page.addInitScript(() => {
    window.api.sessions = { list: window.listSessions, read: window.readSession, close: window.closeSessions };
  });
  await open(page);
  return file;
}

test('turns the route clockwise, resolving overlapping passes newest first', () => {
  const { points, counts } = trajectory(['read', 'read', 'run', 'verify', 'edit', 'search'].map(kind => ({ kind })));
  expect(points.map(({ x, y }) => [x, y])).toEqual([[0, 0], [1, 0], [2, 0], [2, 1], [1, 1], [1, 0], [2, 0]]);
  expect(counts[0]).toEqual(['read', 2]);
  expect(nearestStep(points, 1.5, 0, .1)).toBe(5);
  expect(nearestStep(points, 1.5, 0, .1, 5)).toBe(1);
  expect(nearestStep(points, 2, 3, .1)).toBeUndefined();
});

test('follows a running worker, replaces pending calls, pauses to inspect source and resumes at the tail', async ({ page }, info) => {
  const file = await setup(page, info);
  await page.getByTestId('running-list').getByRole('button', { name: /Открыть сессию/ }).click();
  const view = page.getByTestId('sessions-view');
  const details = view.locator('.sv-detail');
  await expect(details).toContainText('Нет результата');
  await appendFile(file, row('b', 'npm test', '37 passed'));
  await expect(details).toContainText('37 passed');
  await expect(view.getByRole('slider')).toHaveAttribute('aria-valuetext', 'Шаг 2 из 2');
  await view.getByRole('button', { name: 'Предыдущий шаг' }).click();
  await expect(view.locator('.sv-line b')).toHaveText(['25', '26']);
  await appendFile(file, row('c', 'node app.js', '<script>log</script>'));
  await page.locator('.topbar-refresh').click();
  await expect(view.getByRole('slider')).toHaveAttribute('aria-valuetext', 'Шаг 1 из 3');
  await expect(details).toContainText('const x = 1;');
  await view.getByRole('button', { name: 'Следить', exact: true }).click();
  await expect(details).toContainText('<script>log</script>');
  await expect(view.locator('script')).toHaveCount(0);
  await view.getByRole('button', { name: 'Воспроизвести' }).click();
  await expect(view.getByRole('slider')).toHaveValue('0');
  await expect(view.getByRole('slider')).toHaveValue('2');
  await expect(view.locator('.sv-follow')).toHaveAttribute('aria-pressed', 'false');
});

test('opens the lead from History and switches providers without mixing sessions', async ({ page }, info) => {
  await setup(page, info);
  await page.getByRole('tab', { name: 'История' }).click();
  await page.getByTestId('run-row-a1b2').getByRole('button').click();
  await page.getByRole('button', { name: 'Сессия ведущего агента' }).click();
  const view = page.getByTestId('sessions-view');
  await expect(view.locator('.sv-evidence')).toContainText('git status');
  await view.getByRole('button', { name: 'Codex', exact: true }).click();
  await view.locator('.sv-item').click();
  await expect(view.locator('.sv-evidence')).toContainText('npm test');
  await expect(view.locator('.sv-evidence')).not.toContainText('git status');
  await page.keyboard.press('Control+f');
  await page.getByRole('searchbox').fill('absent');
  await expect(view.locator('.sv-item')).toHaveCount(0);
  await page.getByRole('searchbox').fill(threadId);
  await expect(view.locator('.sv-item')).toHaveCount(1);
});

test('an absent target never falls back to another chat or opens its log', async ({ page }) => {
  const data = structuredClone(fixture);
  data.status.running[0].threadId = threadId;
  await installFakeApi(page, data);
  await page.addInitScript(() => {
    window.api.sessions = {
      list: async q => ({ sessions: q.threadId ? [] : [{ id: 'x', threadId: 'other', provider: 'claude' }] }),
      read: () => {
        window.unrelatedRead = true;
        return { cursor: 1, progress: 1, events: [{ id: 'tool', kind: 'verify', title: 'lint', output: '3 checks' }] };
      },
      close: () => {},
    };
  });
  await open(page);
  await page.getByTestId('running-list').getByRole('button', { name: /Открыть сессию/ }).click();
  await expect(page.getByText('Журнал сессии недоступен.')).toBeVisible();
  expect(await page.evaluate(() => window.unrelatedRead)).toBeUndefined();
  await page.getByRole('button', { name: 'Claude Code', exact: true }).click();
  await expect(page.locator('.sv-evidence')).toContainText('3 checks');
});
