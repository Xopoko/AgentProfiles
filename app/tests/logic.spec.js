import { expect, test } from '@playwright/test';
import {
  checkModelCompatibility, checkSourceCompatibility, compatibleModelsFor, defaultModelFor, getMainLockState, modelEfforts,
  modelLabel,
} from '../src/domain/catalog.js';
import { normalizeCatalog, normalizeHistory, withAccountModels } from '../src/domain/normalize.js';
import {
  addBinding, availableBindings, buildProfiles, createRetargetPlanner, fitExecutor, retargetExecutor, updateModelProfile,
  updateSelection,
} from '../src/domain/selection.js';

const sources = [
  { id: 'openai-second', kind: 'subscription', vendor: 'openai', name: 'Second' },
  { id: 'anthropic', kind: 'subscription', vendor: 'anthropic', name: 'Claude' },
  { id: 'google', kind: 'subscription', vendor: 'google', name: 'Google AI' },
  { id: 'strata', kind: 'local', vendor: 'strata', name: 'Strata' },
  { id: 'router', kind: 'api', vendor: 'openrouter', name: 'Router', keyEnv: 'KEY' },
];
const catalog = {
  agents: ['codex', 'claude-code', 'antigravity', 'copilot', 'opencode'].map((id) => ({ id, name: id, installed: true })),
  models: [
    { id: 'gpt-6.3-astra', label: 'Astra 6.3', vendor: 'openai', efforts: ['low', 'medium', 'high', 'xhigh'] },
    { id: 'claude-opus-5-6', label: 'Opus 5.6', vendor: 'anthropic', efforts: ['low', 'medium', 'high', 'max'] },
    { id: 'gemini-4-neon-high', label: 'Gemini 4 Neon', vendor: 'google', efforts: ['low', 'high'] },
    { id: 'qwen4', label: 'Qwen 4', vendor: 'local', efforts: [] },
  ],
  modelsByAgentSource: { copilot: { strata: [{ id: 'qwen4' }] } },
};

function scheme(executors, selection) {
  return {
    sources: structuredClone(sources),
    subagents: { levels: [{ id: 'l1', executors }] },
    rules: selection ? { selection } : {},
  };
}

test('odd GPT ids are labelled without crashing', () => {
  expect(modelLabel('gpt-6.3-astra--high')).toBe('gpt-6.3-astra--high');
  expect(modelLabel('gpt-6.3-astra-')).toBe('gpt-6.3-astra-');
  expect(modelLabel('gpt-6.3-astra-pro')).toBe('Astra Pro 6.3');
});

test('pairings the routers skip are not compatible', () => {
  const [second, anthropic, , strata, router] = sources;
  expect(checkSourceCompatibility('codex', router, catalog).ok).toBe(false);
  expect(checkSourceCompatibility('codex', second, catalog).ok).toBe(true);
  // Claude Code elsewhere than the Claude subscription or a local server would spend the lead's plan.
  expect(checkSourceCompatibility('claude-code', router, catalog).ok).toBe(false);
  expect(checkSourceCompatibility('claude-code', { ...anthropic, kind: 'api' }, catalog).ok).toBe(false);
  expect(checkSourceCompatibility('claude-code', { ...anthropic, kind: undefined }, catalog).ok).toBe(false);
  expect(checkSourceCompatibility('claude-code', { ...strata, kind: 'api' }, catalog).ok).toBe(false);
  expect(checkSourceCompatibility('claude-code', strata, catalog).ok).toBe(true);
  expect(checkModelCompatibility('claude-code', 'local', anthropic, catalog).ok).toBe(false);
  expect(checkModelCompatibility('copilot', 'llama9', strata, catalog).ok).toBe(false);
  expect(checkModelCompatibility('copilot', 'qwen4', strata, catalog).ok).toBe(true);
  const shared = normalizeCatalog({ models: { copilot: {
    github: [{ id: 'shared', vendor: 'openai' }],
    strata: [{ id: 'shared' }, { id: 'hidden', hidden: true }],
  } } });
  expect(checkModelCompatibility('copilot', 'shared', strata, shared).ok).toBe(true);
  expect(checkModelCompatibility('copilot', 'hidden', strata, shared).ok).toBe(false);
  expect(compatibleModelsFor('claude-code', strata, catalog).map((m) => m.id)).toEqual(['local']);
  expect(compatibleModelsFor('codex', strata, catalog)).toEqual([]);
});

test('a model with an effort suffix offers no effort control', () => {
  expect(modelEfforts('gemini-4-neon-high', 'antigravity', catalog)).toEqual([]);
  expect(modelEfforts('gpt-6.3-astra', 'codex', catalog)).toContain('xhigh');
});

test('auto resets stay locked for an unknown account', () => {
  const source = { id: 'openai-second', name: 'Second', kind: 'subscription', vendor: 'openai' };
  expect(getMainLockState(source, { accountUnknown: true }).locked).toBe(true);
  expect(getMainLockState(source, { ok: true }).locked).toBe(false);
});

test('removing a tag keeps level routing, adding one turns on the automatic choice', () => {
  const draft = scheme([{ id: 'a', agent: 'codex', source: 'openai-second', model: 'gpt-6.3-astra' }]);
  draft.rules.savedSelection = { mode: 'lead', models: [{ model: 'gpt-6.3-astra', tags: ['код', 'тесты'] }] };
  expect(updateModelProfile(draft, 'gpt-6.3-astra', { tags: ['код'] })).toBe(false);
  expect(draft.rules.selection).toBeUndefined();
  expect(draft.rules.savedSelection.models[0].tags).toEqual(['код']);
  expect(updateModelProfile(draft, 'gpt-6.3-astra', { tags: ['код', 'ревью'] })).toBe(true);
  expect(draft.rules.selection.mode).toBe('lead');
});

test('a paused model keeps its fallback role and an off source is not picked as a new one', () => {
  const draft = scheme([
    { id: 'a', agent: 'codex', source: 'openai-second', model: 'gpt-6.3-astra', off: true },
    { id: 'g', agent: 'antigravity', source: 'google', model: 'gemini-4-neon-high' },
    { id: 'o', agent: 'claude-code', source: 'anthropic', model: 'claude-opus-5-6' },
  ], { mode: 'lead', fallback: 'gpt-6.3-astra', models: [] });
  expect(updateSelection(draft).fallback).toBe('gpt-6.3-astra');

  draft.sources.find((s) => s.id === 'google').off = true;
  draft.subagents.levels[0].executors.shift();
  const profiles = buildProfiles(draft);
  expect(profiles.find((p) => p.model === 'gemini-4-neon-high')).toMatchObject({ enabled: true, available: false });
  expect(updateSelection(draft).fallback).toBe('claude-opus-5-6');
});

test('an alias profile merges into its catalog model and keeps the first position', () => {
  const draft = scheme([
    { id: 'o', agent: 'claude-code', source: 'anthropic', model: 'claude-opus-5-6' },
    { id: 'a', agent: 'codex', source: 'openai-second', model: 'gpt-6.3-astra' },
  ], {
    mode: 'priority',
    models: [
      { model: 'opus', tags: ['сюжет'], strong: 'Диалоги' },
      { model: 'gpt-6.3-astra', tags: ['код'] },
      { model: 'claude-opus-5-6', tags: ['Сюжет', 'режиссура'] },
    ],
  });
  const { models } = updateSelection(draft);
  expect(models.map((m) => m.model)).toEqual(['claude-opus-5-6', 'gpt-6.3-astra']);
  expect(models[0]).toMatchObject({ tags: ['сюжет', 'режиссура'], strong: 'Диалоги' });

  const long = scheme([], {
    mode: 'priority',
    models: [{ model: 'opus', strong: 'а'.repeat(1500) }, { model: 'claude-opus-5-6', strong: 'б'.repeat(1500) }],
  });
  expect(updateSelection(long).models[0].strong).toHaveLength(2000);
});

test('profiles skip broken executor entries', () => {
  const draft = scheme([null, 'x', { id: 'a', agent: 'codex', source: 'openai-second', model: 'gpt-6.3-astra' }]);
  draft.subagents.levels.push(null);
  expect(buildProfiles(draft).map((p) => p.model)).toEqual(['gpt-6.3-astra']);
});

test('a source change drops allowed models and effort the new source cannot run', () => {
  const ex = { id: 'o', agent: 'claude-code', source: 'strata', model: 'claude-opus-5-6', effort: 'max', models: ['claude-opus-5-6'] };
  fitExecutor(ex, sources[3], catalog);
  expect(ex).toMatchObject({ model: 'local', models: ['local'] });
  expect(ex.effort).toBeUndefined();
});

test('picking a model the card cannot run moves it to a pairing that can', () => {
  const draft = scheme([
    { id: 'codex-second', agent: 'codex', source: 'openai-second', model: 'gpt-6.3-astra', effort: 'xhigh', clean: true, models: ['gpt-6.3-astra'] },
    { id: 'opus', agent: 'claude-code', source: 'anthropic', model: 'claude-opus-5-6', off: true },
  ]);
  const result = retargetExecutor(draft, 'codex-second', 'claude-opus-5-6', catalog);
  expect(result).toEqual({ agent: 'claude-code', source: 'anthropic', model: 'claude-opus-5-6', switched: true, ok: true });
  const ex = draft.subagents.levels[0].executors[0];
  expect(ex).toMatchObject({ agent: 'claude-code', source: 'anthropic', effort: 'high', models: ['claude-opus-5-6'] });
  expect(ex.clean).toBeUndefined();

  expect(retargetExecutor(draft, 'codex-second', 'gemini-4-neon-high', catalog)).toMatchObject({
    agent: 'antigravity', source: 'google', switched: true,
  });
  expect(ex.effort).toBeUndefined();
  expect(retargetExecutor(draft, 'codex-second', 'gpt-7-nova', catalog)).toMatchObject({
    agent: 'codex', source: 'openai-second', model: 'gpt-7-nova', switched: true,
  });
  expect(ex.clean).toBe(true);
  expect(retargetExecutor(draft, 'codex-second', 'gpt-7-mini', catalog).switched).toBe(false);
  expect(ex.models).toEqual(['gpt-7-mini']);
  expect(retargetExecutor(draft, 'codex-second', 'llama9', catalog).ok).toBe(false);
  expect(ex.model).toBe('gpt-7-mini');
});

test('retarget planner previews every route without mutating the scheme and agrees with retargetExecutor', () => {
  const cat = normalizeCatalog({
    agents: Object.fromEntries(['codex', 'claude-code', 'antigravity', 'copilot', 'freehand'].map((id) => [id, { id, installed: true }])),
    models: {
      codex: {
        'openai-second': [{ id: 'gpt-6.3-astra', efforts: ['high', 'xhigh'] }, { id: 'gpt-6.2-sol', hidden: true }],
        'openai-off': [{ id: 'gpt-6.2-sol', efforts: ['high'] }],
      },
      'claude-code': {
        anthropic: [{ id: 'claude-opus-5-6', efforts: ['high', 'max'] }, { id: 'claude-sonnet-5-5', efforts: ['high'] }],
        strata: [{ id: 'local' }],
      },
      antigravity: { google: [{ id: 'gemini-4-neon-high' }, { id: 'claude-opus-5-6' }] },
      copilot: { strata: [{ id: 'qwen4' }, { id: 'hidden-local', hidden: true }] },
      freehand: { strata: [{ id: 'qwen4-35b-a3b' }] },
    },
  });
  const draft = scheme([
    {
      id: 'codex-second', agent: 'codex', source: 'openai-second', model: 'gpt-6.3-astra',
      effort: 'xhigh', clean: true, bypassPermissions: true, models: ['gpt-6.3-astra'],
    },
    { id: 'opus-off', agent: 'claude-code', source: 'anthropic', model: 'claude-opus-5-6', off: true },
    { id: 'opus-active', agent: 'antigravity', source: 'google', model: 'claude-opus-5-6' },
    { id: 'sonnet-alias', agent: 'claude-code', source: 'anthropic', model: 'sonnet', off: true },
  ]);
  draft.sources.push({ id: 'openai-off', kind: 'subscription', vendor: 'openai', name: 'Off', off: true });
  const before = structuredClone(draft);

  const plan = createRetargetPlanner(draft, 'codex-second', cat);
  for (const [model, agent, source] of [
    ['gpt-6.3-astra', 'codex', 'openai-second'],
    ['gpt-7-mini', 'codex', 'openai-second'],
    ['claude-opus-5-6', 'antigravity', 'google'],
    ['claude-sonnet-5-5', 'claude-code', 'anthropic'],
    ['gpt-6.2-sol', 'codex', 'openai-off'],
    ['gemini-4-neon-high', 'antigravity', 'google'],
    ['qwen4', 'copilot', 'strata'],
    ['local', 'claude-code', 'strata'],
    ['qwen4-35b-a3b', 'freehand', 'strata'],
  ]) {
    const preview = plan(model);
    expect(preview).toEqual({ model, agent, source, switched: source !== 'openai-second', ok: true });
    expect(preview).toEqual(retargetExecutor(structuredClone(draft), 'codex-second', model, cat));
  }
  for (const invalid of ['hidden-local', 'llama9', '   ']) {
    expect(plan(invalid)).toMatchObject({ ok: false, switched: false, model: 'gpt-6.3-astra' });
  }
  expect(createRetargetPlanner(draft, 'missing', cat)('gpt-6.3-astra').ok).toBe(false);
  expect(draft).toEqual(before);

  const moved = structuredClone(draft);
  retargetExecutor(moved, 'codex-second', 'qwen4-35b-a3b', cat);
  expect(moved.subagents.levels[0].executors[0]).toEqual({
    id: 'codex-second', agent: 'freehand', source: 'strata', model: 'qwen4-35b-a3b', effort: 'low', models: ['qwen4-35b-a3b'],
  });
});

test('a new card offers the model on its own vendor agent first', () => {
  const sorted = { ...catalog, agents: [...catalog.agents].sort((a, b) => a.id.localeCompare(b.id)) };
  const pairs = (model) => availableBindings(model, scheme([]), sorted).map((p) => p.agent + ':' + p.source.id);
  expect(pairs('claude-opus-5-6')[0]).toBe('claude-code:anthropic');
  expect(pairs('claude-opus-5-6')).toContain('antigravity:google');
  expect(pairs('gpt-6.3-astra')[0]).toBe('codex:openai-second');
});

test.describe('Codex models stay with their account', () => {
  const fresh = { id: 'openai-fresh', kind: 'subscription', vendor: 'openai', name: 'Fresh', home: '/fresh' };
  const nested = (codex, rest = {}) => normalizeCatalog({
    agents: Object.fromEntries(['codex', 'claude-code', 'antigravity', 'copilot'].map((id) => [id, { id, installed: true }])),
    models: { codex, 'claude-code': { anthropic: [{ id: 'claude-opus-5-6' }] }, copilot: { github: [{ id: 'auto' }] }, ...rest },
  });
  const pairs = (model, cat, source = fresh) => availableBindings(model, { ...scheme([]), sources: [source] }, cat)
    .map((p) => p.agent + ':' + p.source.id);

  const ids = (cat, source = fresh) => compatibleModelsFor('codex', source, cat).map((m) => m.id);

  test('an empty list offers neither built-in models nor those of another account', () => {
    const lists = [
      { 'openai-fresh': [] },
      { 'openai-fresh': [], 'openai-second': [{ id: 'gpt-6.2-sol' }, { id: 'gpt-6.3-astra' }] },
      { 'openai-second': [{ id: 'gpt-6.2-sol' }] },
      // An account whose id equals the vendor name is still another account.
      { 'openai-fresh': [], openai: [{ id: 'gpt-6.2-sol' }] },
      { openai: [{ id: 'gpt-6.2-sol' }] },
    ];
    for (const codex of lists) {
      const cat = nested(codex);
      expect(ids(cat)).toEqual([]);
      expect(defaultModelFor('codex', fresh, cat)).toBe('');
      expect(pairs('gpt-6.2-sol', cat)).toEqual([]);
      expect(pairs('gpt-6.3-astra', cat)).toEqual([]);
    }
  });

  test('each account offers its own visible models', () => {
    const cat = nested({
      'openai-fresh': [{ id: 'gpt-6.2-sol', hidden: true }, { id: 'gpt-6.3-astra' }],
      'openai-second': [{ id: 'gpt-6.2-sol' }],
    });
    expect(ids(cat)).toEqual(['gpt-6.3-astra']);
    expect(ids(cat, sources[0])).toEqual(['gpt-6.2-sol']);
    expect(checkModelCompatibility('codex', 'gpt-6.2-sol', fresh, cat).ok).toBe(false);
    const updated = withAccountModels(cat, fresh.id, { agent: 'codex', models: [{ id: 'gpt-6.2-sol' }] });
    expect(checkModelCompatibility('codex', 'gpt-6.2-sol', fresh, updated).ok).toBe(true);
    expect(ids(updated, sources[0])).toEqual(['gpt-6.2-sol']);
    expect(defaultModelFor('codex', fresh, cat)).toBe('gpt-6.3-astra');
    expect(pairs('gpt-6.3-astra', cat)).toEqual(['codex:openai-fresh']);
    expect(pairs('gpt-6.2-sol', cat)).toEqual([]);

    const draft = { ...scheme([]), sources: [fresh] };
    addBinding(draft, 'gpt-6.3-astra', 'codex', fresh.id, 'all');
    expect(availableBindings('gpt-6.3-astra', draft, cat)).toEqual([]);
  });

  test('a list with only hidden models offers nothing', () => {
    const cat = nested({ 'openai-fresh': [{ id: 'gpt-6.2-sol', hidden: true }], 'openai-second': [{ id: 'gpt-6.2-sol' }] });
    expect(ids(cat)).toEqual([]);
    expect(defaultModelFor('codex', fresh, cat)).toBe('');
    expect(pairs('gpt-6.2-sol', cat)).toEqual([]);
  });

  test('a card moved to an account without models never gets an empty model', () => {
    const ex = { id: 'o', agent: 'codex', source: fresh.id, model: 'claude-opus-5-6' };
    fitExecutor(ex, fresh, nested({ 'openai-fresh': [], 'openai-second': [{ id: 'gpt-6.2-sol' }] }));
    expect(ex.model).toBe('claude-opus-5-6');
  });

  test('a missing home, a filled list and other accounts keep the strict rule', () => {
    const second = [{ id: 'gpt-6.2-sol' }];
    expect(pairs('gpt-6.2-sol', nested({ 'openai-second': second }))).toEqual([]);
    expect(pairs('gpt-6.2-sol', nested({ 'openai-fresh': [{ id: 'gpt-6.3-astra' }], 'openai-second': second }))).toEqual([]);
    expect(pairs('gpt-6.2-sol', nested({ 'openai-fresh': [{ id: 'gpt-6.2-sol', hidden: true }], 'openai-second': second }))).toEqual([]);

    const empty = nested({ 'openai-fresh': [], 'openai-second': second }, { antigravity: { google: [] } });
    expect(pairs('gpt-6.2-sol', empty, { ...fresh, kind: 'api' })).toEqual([]);
    expect(pairs('gpt-6.2-sol', empty, { ...fresh, vendor: 'openrouter' })).toEqual([]);
    expect(pairs('gpt-6.2-sol', empty, { ...fresh, off: true })).toEqual([]);
    expect(pairs('gemini-4-neon-high', empty, sources[2])).toEqual([]);
  });
});

test('monitoring events keep the time of each fallback and limit', () => {
  const recentRuns = [
    {
      id: 'r2', startedAt: '2026-12-13T11:00:00Z', fallback: 'model-exhausted',
      events: [
        { at: '2026-12-13T11:00:01Z', kind: 'skipped', source: 'openai-second', reason: 'source-exhausted', resetsAt: '2026-12-14T00:00:00Z' },
        { at: '2026-12-13T11:00:02Z', kind: 'fallback', executor: 'codex-main', reason: 'model-exhausted' },
      ],
    },
    {
      id: 'r1', startedAt: '2026-12-13T09:00:00Z',
      events: [{ at: '2026-12-13T09:00:01Z', kind: 'skipped', source: 'openai-second', reason: 'source-exhausted', resetsAt: '2026-12-14T00:00:00Z' }],
    },
    { id: 'r0', startedAt: '2026-12-13T08:00:00Z', fallback: 'execution-failed', events: [] },
  ];
  const raw = { to: '2026-12-13T16:00:00Z', fallbacks: { total: 2, byReason: { 'model-exhausted': 1, 'execution-failed': 1 } }, recentRuns };
  const events = normalizeHistory(raw).events.map(({ type, at }) => [type, at]);
  expect(events).toEqual([
    ['fallback', '2026-12-13T11:00:02Z'],
    ['limit', '2026-12-13T09:00:01Z'],
    ['fallback', '2026-12-13T08:00:00Z'],
  ]);
  const legacy = normalizeHistory({ to: raw.to, fallbacks: raw.fallbacks }).events;
  expect(legacy.every((e) => e.at === null)).toBe(true);
});
