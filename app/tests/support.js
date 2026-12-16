// Shared pieces of the UI tests: the fixture, a fake window.api and queue helpers.
import { expect } from '@playwright/test';
import fs from 'node:fs';
import { LANGUAGE_KEY } from '../src/i18n/index.js';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
export const fixture = JSON.parse(fs.readFileSync(path.join(here, 'fixture.json'), 'utf8'));
export const STORED = fixture.scheme.subagents.levels.flatMap((level) => level.executors.map((executor) => executor.id));

// The fake bridge answers like the main process. `load` adds fields to the load
// reply; `saveReplies` are returned by the next saves instead of a plain 200.
export async function installFakeApi(page, data = fixture, { load = {}, saveReplies = [], statusPending = false, routePreview, language = 'ru' } = {}) {
  // Limits in the fixture are read at the moment of its status snapshot.
  await page.clock.setFixedTime(new Date(fixture.status.at));
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.addInitScript(([data, loadExtra, replies, pending, preview, key, language]) => {
    if (language && !localStorage.getItem(key)) localStorage.setItem(key, language);
    let currentScheme = JSON.parse(JSON.stringify(data.scheme));
    let etag = 'etag-1';
    let saveCount = 0;
    window.__savedCalls = [];
    window.__saveReplies = replies;

    window.api = {
      platform: 'win32',
      accounts: {
        models: async (id) => {
          const source = currentScheme.sources.find((s) => s.id === id);
          const programs = {
            openai: ['codex', 'gpt-'], anthropic: ['claude-code', 'claude-'],
            google: ['antigravity', 'gemini-'], github: ['copilot', 'auto'],
          };
          const [agent, prefix] = programs[source?.vendor] || [];
          if (!agent) return { programs: [] };
          return { programs: [{ agent, models: data.catalog.models.filter((m) => m.id.startsWith(prefix)) }] };
        },
      },
      scheme: {
        load: async () => ({
          scheme: JSON.parse(JSON.stringify(currentScheme)),
          source: 'file',
          problems: [],
          etag,
          ...loadExtra,
        }),
        save: async (nextScheme, prevEtag, options) => {
          window.__savedCalls.push({ scheme: JSON.parse(JSON.stringify(nextScheme)), etag: prevEtag, options });
          const reply = window.__saveReplies.shift();
          if (reply) return reply;
          saveCount += 1;
          currentScheme = JSON.parse(JSON.stringify(nextScheme));
          etag = `etag-${saveCount + 1}`;
          return { status: 200, etag, source: 'file' };
        },
      },
      catalog: async () => JSON.parse(JSON.stringify(data.catalog)),
      status: () => (pending ? new Promise(() => {}) : Promise.resolve(JSON.parse(JSON.stringify(data.status)))),
      history: async () => JSON.parse(JSON.stringify(data.history)),
      updates: async () => JSON.parse(JSON.stringify(data.updates || {})),
      updateAgent: async (agentId) => {
        window.__updatedAgents = [...(window.__updatedAgents || []), agentId];
        data.updates = { ...data.updates, [agentId]: { installed: true, available: false } };
        return { ok: true, output: 'done' };
      },
      onSchemeChanged: () => () => {},
      onStatusUpdated: () => () => {},
      ...(preview && { routePreview: async () => JSON.parse(JSON.stringify(preview)) }),
    };
  }, [data, load, saveReplies, statusPending, routePreview ?? null, LANGUAGE_KEY, language]);
}

export async function open(page) {
  await page.goto('/');
  await expect(page.getByTestId('queue')).toBeVisible();
}

export const shownOrder = (page) => page.getByTestId('queue').locator('[data-card]')
  .evaluateAll((rows) => rows.map((row) => row.dataset.card));
export const lastSaved = (page) => page.evaluate(() => window.__savedCalls.at(-1)?.scheme ?? null);
export const levelsOf = (scheme) => scheme?.subagents.levels.map((level) => level.executors.map((executor) => executor.id));
export const savedLevels = async (page) => levelsOf(await lastSaved(page));
export const oneCardPerLevel = (ids) => ids.map((id) => [id]);
export const card = (page, id) => page.getByTestId(`card-${id}`);
export const savedCard = (scheme, id) => scheme?.subagents.levels.flatMap((level) => level.executors).find((ex) => ex.id === id);

export async function openCard(page, id) {
  await card(page, id).locator('.sa-open').click();
  return page.getByTestId('inspector');
}

export async function openModelTags(page, id) {
  const inspector = await openCard(page, id);
  await inspector.getByRole('tab', { name: 'Теги модели' }).click();
  return inspector;
}

export async function dragGrip(page, id, targetId, place) {
  const grip = await card(page, id).locator('.sa-grip').boundingBox();
  const target = await card(page, targetId).boundingBox();
  const x = grip.x + grip.width / 2;
  await page.mouse.move(x, grip.y + grip.height / 2);
  await page.mouse.down();
  await page.mouse.move(x, place === 'above' ? target.y + 6 : target.y + target.height - 6, { steps: 12 });
  await page.mouse.up();
}
