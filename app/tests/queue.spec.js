import { expect, test } from '@playwright/test';
import {
  applyQueueOrder, deleteCard, duplicateCard, moveCardTo, queueOrder, routeMode, setCardOff, setRouteMode, stepCard,
} from '../src/domain/queue.js';
import { cardRoles, routeSummary } from '../src/domain/routeView.js';
import { choiceTags, updateModelProfile, updateSelection } from '../src/domain/selection.js';
import { setLanguage } from '../src/i18n/index.js';

test.beforeAll(() => setLanguage('ru'));
test.afterAll(() => setLanguage('en'));

const card = (id, model, extra = {}) => ({ id, agent: 'codex', source: 'openai-' + id, model, ...extra });

function scheme(selection) {
  return {
    version: 2,
    sources: ['second', 'main', 'opus', 'agy'].map((id) => ({ id: 'openai-' + id, kind: 'subscription', vendor: 'openai' })),
    subagents: {
      levels: [
        { id: 'l1', executors: [card('second', 'astra'), card('main', 'astra')] },
        { id: 'l2', executors: [card('agy', 'gemini')] },
        { id: 'l3', executors: [card('opus', 'opus')] },
      ],
    },
    rules: selection ? { selection } : {},
  };
}

const ids = (list) => list.map((executor) => executor.id);

test('the list shows what the routers try first and keeps a switched-off card in place', () => {
  const lead = scheme({ mode: 'lead', fallback: 'opus', models: [{ model: 'opus' }, { model: 'astra' }, { model: 'gemini' }] });
  expect(ids(queueOrder(lead))).toEqual(['opus', 'second', 'main', 'agy']);
  expect(ids(queueOrder(scheme()))).toEqual(['second', 'main', 'agy', 'opus']);
  const canonical = scheme({ mode: 'lead', fallback: 'claude-opus-5-5', models: [{ model: 'claude-opus-5-5' }, { model: 'astra' }] });
  expect(ids(queueOrder(canonical))).toEqual(['opus', 'second', 'main', 'agy']);

  applyQueueOrder(lead, ids(queueOrder(lead)));
  setCardOff(lead, 'opus', true);
  expect(ids(queueOrder(lead))).toEqual(['opus', 'second', 'main', 'agy']);
  expect(lead.rules.selection.fallback).toBe('astra');
  setCardOff(lead, 'opus', false);
  expect(lead.rules.selection.fallback).toBe('opus');
});

test('writing an order puts one card per level and repeats it in the model priority', () => {
  const lead = scheme({ mode: 'lead', fallback: 'astra', models: [{ model: 'astra', tags: ['код'] }, { model: 'gemini' }, { model: 'qwen4', tags: ['логи'] }] });
  applyQueueOrder(lead, ['opus', 'agy', 'main', 'second']);
  expect(lead.subagents.levels.map((level) => level.id)).toEqual(['l1', 'l2', 'l3', 'l4']);
  expect(lead.subagents.levels.map((level) => ids(level.executors))).toEqual([['opus'], ['agy'], ['main'], ['second']]);
  expect(lead.rules.selection.models.map((profile) => profile.model)).toEqual(['opus', 'gemini', 'astra', 'qwen4']);
  expect(lead.rules.selection.models[2].tags).toEqual(['код']);
  expect(lead.rules.selection.fallback).toBe('opus');

  const once = JSON.stringify(lead);
  applyQueueOrder(lead, ids(queueOrder(lead)));
  expect(JSON.stringify(lead)).toBe(once);
});

test('editing the queue merges alias preferences even while profiles are inactive', () => {
  const file = scheme({ mode: 'smart', models: [
    { model: 'opus', tags: ['Review'], strong: 'API' },
    { model: 'CLAUDE-OPUS-5-5', tags: ['review', 'Tests'], avoid: 'UI' },
  ] });
  setRouteMode(file, 'priority');
  setCardOff(file, 'agy', true);
  setRouteMode(file, 'smart');
  const { models } = updateSelection(file);
  expect(models).toHaveLength(3);
  expect(models[0]).toMatchObject({ model: 'claude-opus-5-5', tags: ['Review', 'Tests'], strong: 'API', avoid: 'UI' });
});

test('accounts of one model move inside their group, the whole group moves outside it', () => {
  const list = [card('opus', 'opus'), card('second', 'astra'), card('main', 'astra'), card('agy', 'gemini')];
  expect(ids(moveCardTo(list, 'main', 1))).toEqual(['opus', 'main', 'second', 'agy']);
  expect(ids(moveCardTo(list, 'second', 0))).toEqual(['second', 'main', 'opus', 'agy']);
  expect(ids(moveCardTo(list, 'agy', 2))).toEqual(['opus', 'agy', 'second', 'main']);
  expect(ids(moveCardTo(list, 'opus', 4))).toEqual(['second', 'main', 'agy', 'opus']);
  const singles = [list[0], list[1], list[3]];
  expect(moveCardTo(singles, 'second', 1)).toBe(singles);

  expect(ids(stepCard(list, 'second', 1))).toEqual(['opus', 'main', 'second', 'agy']);
  expect(ids(stepCard(list, 'main', 1))).toEqual(['opus', 'agy', 'second', 'main']);
  expect(ids(stepCard(list, 'second', -1))).toEqual(['second', 'main', 'opus', 'agy']);
  expect(stepCard(list, 'opus', -1)).toBe(list);
});

test('choosing a mode keeps tags and restores a saved auto-selection', () => {
  const levelsOnly = scheme();
  levelsOnly.rules.savedSelection = { mode: 'lead', models: [{ model: 'gemini', tags: ['поиск'] }] };
  expect(routeMode(levelsOnly)).toBe('priority');
  setRouteMode(levelsOnly, 'lead');
  expect(routeMode(levelsOnly)).toBe('lead');
  expect(levelsOnly.rules.savedSelection).toBeUndefined();
  expect(levelsOnly.rules.selection.models.find((profile) => profile.model === 'gemini').tags).toEqual(['поиск']);
  expect(levelsOnly.rules.selection.fallback).toBe('astra');
  setRouteMode(levelsOnly, 'priority');
  expect(routeMode(levelsOnly)).toBe('priority');
  // Order mode leaves no selection behind, so the lead gets its rules by model again.
  expect(levelsOnly.rules.selection).toBeUndefined();
  setRouteMode(levelsOnly, 'local');
  expect(levelsOnly.rules.selection.mode).toBe('local');
  expect(levelsOnly.rules.selection.models.find((profile) => profile.model === 'gemini').tags).toEqual(['поиск']);
});

test('smart mode shares the tag profiles and the fallback and stays on after edits', () => {
  const file = scheme({ mode: 'lead', fallback: 'astra', models: [{ model: 'astra', tags: ['код'] }] });
  setRouteMode(file, 'smart');
  updateModelProfile(file, 'gemini', { tags: ['поиск'] });
  setCardOff(file, 'agy', true);
  applyQueueOrder(file, ['opus', 'second', 'main', 'agy']);
  updateSelection(file);
  expect(routeMode(file)).toBe('smart');
  expect(file.rules.selection.fallback).toBe('claude-opus-5-5');
  const tags = Object.fromEntries(file.rules.selection.models.map((profile) => [profile.model, profile.tags]));
  expect(tags).toMatchObject({ astra: ['код'], gemini: ['поиск'] });
  setRouteMode(file, 'lead');
  expect(file.rules.selection.models.find((profile) => profile.model === 'astra').tags).toEqual(['код']);

  expect(choiceTags({ mode: 'smart', matchedTags: ['код'] })).toEqual(['код']);
  expect(choiceTags({ mode: 'smart', tags: ['поиск'] })).toEqual(['поиск']);
  expect(choiceTags(null)).toEqual([]);
});

test('an edit keeps unknown level keys and cards without an id', () => {
  const file = scheme();
  file.subagents.levels[0].name = 'Основные';
  file.subagents.levels.push({ id: 'l4', note: 'запас', executors: [{ agent: 'codex', source: 'openai-main', model: 'spare' }] });
  setCardOff(file, 'agy', true);
  expect(file.subagents.levels[0]).toMatchObject({ id: 'l1', name: 'Основные' });
  const spare = file.subagents.levels.find((level) => level.executors[0].model === 'spare');
  expect(spare.note).toBe('запас');
  expect(spare.executors[0].id).toBe('codex-openai-main-spare');
});

test('two cards sharing an id keep their places, and deleting removes only the first', () => {
  const twins = scheme();
  twins.subagents.levels[2].executors[0].id = 'second';
  const models = () => twins.subagents.levels.map((level) => level.executors[0].model);
  // What the window does on every edit: the order before the edit is written back.
  const before = ids(queueOrder(twins));
  setCardOff(twins, 'agy', true);
  applyQueueOrder(twins, before);
  expect(models()).toEqual(['astra', 'astra', 'gemini', 'opus']);
  const rows = queueOrder(twins);
  const moved = moveCardTo(rows, rows[3], 0);
  applyQueueOrder(twins, moved);
  expect(models()).toEqual(['opus', 'astra', 'astra', 'gemini']);
  applyQueueOrder(twins, rows);
  expect(moveCardTo(rows, rows[0], 2)).toEqual([rows[1], rows[0], rows[2], rows[3]]);
  applyQueueOrder(twins, ids(deleteCard(twins, 'second')));
  expect(models()).toEqual(['astra', 'gemini', 'opus']);
  expect(ids(queueOrder(twins))).toEqual(['main', 'agy', 'second']);
});

test('a duplicate lands right after its card and a deleted card leaves no empty level', () => {
  const lead = scheme({ mode: 'lead', fallback: 'astra', models: [{ model: 'astra' }, { model: 'gemini' }, { model: 'opus' }] });
  const copy = duplicateCard(lead, 'second');
  expect(ids(queueOrder(lead))).toEqual(['second', copy, 'main', 'agy', 'opus']);
  deleteCard(lead, 'agy');
  expect(lead.subagents.levels.every((level) => level.executors.length === 1)).toBe(true);
  expect(ids(queueOrder(lead))).toEqual(['second', copy, 'main', 'opus']);
  expect(lead.rules.selection.models.map((profile) => profile.model)).toEqual(['astra', 'opus', 'gemini']);
});

const rows = (...executors) => executors.map((executor) => ({
  executor, source: { id: executor.source, name: executor.id[0].toUpperCase() + executor.id.slice(1) }, state: { kind: 'ready' },
}));

test('the headline names who takes over, a lead cut off from the queue and old data', () => {
  const cards = rows(card('second', 'gpt-6.2-sol'), card('main', 'gpt-6.2-sol'));
  const plan = {
    ok: true, executor: 'second', source: 'openai-second', model: 'gpt-6.2-sol', skipped: [],
    next: { ok: true, executor: 'main', source: 'openai-main', model: 'gpt-6.2-sol' },
  };
  const preview = { writers: plan, readOnly: plan };
  const roles = cardRoles(cards, { preview });
  expect(roles.get('main')).toMatchObject({ kind: 'next', label: 'Следующий' });
  const leads = [{ agent: 'claude-code' }, { agent: 'codex' }];
  const summary = routeSummary(cards, roles, {
    preview, leads, services: { claudeMod: { installed: true, enabled: false } }, statusStale: { at: Date.parse('2026-12-12T09:05:00Z') },
  });
  expect(summary.next).toEqual(['Когда у Second кончится лимит, задачи возьмёт Sol 6.2 · Main.']);
  expect(summary.warnings[0]).toBe('Мод субагентов в Claude Code выключен: Claude Code выполняет поручения сам.');
  expect(summary.warnings[1]).toMatch(/^Данные на \d\d:\d\d: обновить не удалось\.$/);
  expect(summary.tone).toBe('warn');

  const last = { ...plan, next: { ok: false, reason: 'exhausted', takerResetsAt: '2026-12-17T10:00:00Z' } };
  const alone = routeSummary(cards, roles, { preview: { writers: last, readOnly: last }, leads, resetOf: (iso) => (iso === '2026-12-17T10:00:00Z' ? '17 дек' : '') });
  expect(alone.next).toEqual(['Дальше брать некому до 17 дек.']);
  expect(alone.tone).toBe('default');
  const unplugged = routeSummary(cards, roles, { preview, leads: [{ agent: 'claude-code' }], services: { claudeMod: { installed: false } } });
  expect(unplugged.text).toBe('В Claude Code не установлен мод субагентов: Claude Code выполняет поручения сам.');
});

test('a guessed reset is a check, not the end of a limit, and read-only access idles writer cards', () => {
  const cards = rows(card('second', 'gpt-6.2-sol'), card('main', 'gpt-6.2-sol', { tasks: 'writers' }), card('agy', 'gemini'));
  const guess = { executor: 'second', reason: 'source-exhausted', resetsAt: '2026-12-12T12:30:00Z', estimated: true };
  const plan = { ok: true, executor: 'agy', source: 'openai-agy', model: 'gemini', skipped: [guess, { executor: 'main', reason: 'tasks-mismatch' }] };
  const preview = { writers: plan, readOnly: plan };
  const roles = cardRoles(cards, { preview, readOnlyAccess: true, resetOf: () => '12:30' });
  expect(roles.get('second')).toMatchObject({ label: 'Лимит исчерпан', note: 'проверю в 12:30' });
  expect(roles.get('main')).toMatchObject({ label: 'Не берёт задачи', reason: 'tasks-mismatch' });
  const summary = routeSummary(cards, roles, { preview, leads: [{ agent: 'codex' }], resetOf: () => '12:30' });
  expect(summary.skipped).toEqual(['Sol 6.2 · Second — лимит исчерпан, проверю в 12:30', 'Sol 6.2 · Main — не берёт задачи']);
});
