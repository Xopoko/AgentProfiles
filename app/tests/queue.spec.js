import { expect, test } from '@playwright/test';
import {
  applyQueueOrder, deleteCard, duplicateCard, moveCardTo, queueOrder, routeMode, setCardOff, setRouteMode, stepCard,
} from '../src/domain/queue.js';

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

test('accounts of one model move inside their group, the whole group moves outside it', () => {
  const list = [card('opus', 'opus'), card('second', 'astra'), card('main', 'astra'), card('agy', 'gemini')];
  expect(ids(moveCardTo(list, 'main', 1))).toEqual(['opus', 'main', 'second', 'agy']);
  expect(ids(moveCardTo(list, 'second', 0))).toEqual(['second', 'main', 'opus', 'agy']);
  expect(ids(moveCardTo(list, 'agy', 2))).toEqual(['opus', 'agy', 'second', 'main']);
  expect(ids(moveCardTo(list, 'opus', 4))).toEqual(['second', 'main', 'agy', 'opus']);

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
  expect(levelsOnly.rules.selection.mode).toBe('priority');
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
