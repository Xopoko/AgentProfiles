import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  buildOrchestratorGuidance,
  fitEffort,
  geminiEffort,
  planRoute,
  readRoutingTags,
  readSelectionCatalog,
  routeNext,
  routeTask,
} from '../core/index.mjs';
import { ORCHESTRATION_DISABLED_MESSAGE, isModelOfferedByEnabledExecutors } from '../core/route.mjs';
import { AgentManager } from '../runners/index.mjs';

function makeScheme() {
  return {
    version: 2,
    sources: [
      { id: 'openai-second', kind: 'subscription', vendor: 'openai', name: 'Second', home: '/homes/second', resets: true },
      { id: 'openai-main', kind: 'subscription', vendor: 'openai', name: 'Main', home: '/homes/main' },
      { id: 'google', kind: 'subscription', vendor: 'google', name: 'Google AI' },
      { id: 'github', kind: 'subscription', vendor: 'github', name: 'Copilot' },
      { id: 'strata', kind: 'local', vendor: 'strata', name: 'Strata', url: 'http://127.0.0.1:8081' },
      { id: 'anthropic', kind: 'subscription', vendor: 'anthropic', name: 'Claude' },
      { id: 'ollama', kind: 'local', vendor: 'ollama', name: 'Ollama', url: 'http://127.0.0.1:11434' },
    ],
    subagents: {
      enabled: true,
      sandbox: 'full-access',
      levels: [
        {
          id: 'l1',
          executors: [
            { id: 'codex-second', agent: 'codex', source: 'openai-second', model: 'gpt-6.2-sol', models: ['gpt-6.2-sol', 'gpt-6.1-terra'], effort: 'xhigh', clean: true },
            { id: 'codex-main', agent: 'codex', source: 'openai-main', model: 'gpt-6.2-sol', models: ['gpt-6.2-sol', 'gpt-6.1-terra'], effort: 'xhigh', clean: true },
          ],
        },
        {
          id: 'l2',
          executors: [
            { id: 'agy', agent: 'antigravity', source: 'google', model: 'gemini-4-neon-high' },
            { id: 'copilot', agent: 'copilot', source: 'github', model: 'auto' },
          ],
        },
        {
          id: 'l3',
          executors: [
            { id: 'qwen', agent: 'copilot', source: 'strata', model: 'qwen4' },
          ],
        },
        {
          id: 'l4',
          executors: [
            { id: 'claude-writers', agent: 'claude-code', source: 'anthropic', model: 'claude-sonnet-5-5', tasks: 'writers' },
            { id: 'claude-local', agent: 'claude-code', source: 'strata', model: 'local', tasks: 'read-only' },
            { id: 'oc-ollama', agent: 'opencode', source: 'ollama', model: 'qwen3:32b' },
          ],
        },
      ],
    },
    rules: {
      guide: 'Delegate independent work.',
      models: [
        { model: 'gpt-6.1-terra', effort: 'medium', when: 'Read-only tasks.' },
        { model: 'gpt-6.2-sol', effort: 'high', when: 'Multi-file edits.' },
        { model: 'qwen4', effort: 'low', when: 'Local quick checks.' },
        { model: 'local', when: 'Local gateway read-only.' },
        { model: 'unknown-model', when: 'Should be filtered out.' },
      ],
    },
  };
}

function makeModelData() {
  const codexModels = [
    { id: 'gpt-6.2-sol', efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'] },
    { id: 'gpt-6.1-terra', efforts: ['low', 'medium', 'high', 'xhigh'] },
    { id: 'gpt-6-luna', efforts: ['low', 'medium', 'high'] },
  ];
  return {
    codexModelsByHome: {
      '/homes/second': codexModels,
      '/homes/main': codexModels,
    },
    resolveAgentBinary: () => 'installed',
    copilotProviders: {
      strata: [{ id: 'qwen4', canonical: 'strata/qwen4', wireModel: 'custom-model-35b' }],
    },
    gatewayUp: true,
  };
}

describe('routing algorithm (core/route.mjs)', () => {
  it('picks any agent placed first on level 1 when no model is named', () => {
    const scheme = makeScheme();
    // Put antigravity first on level 1
    scheme.subagents.levels[0].executors = [
      { id: 'agy-l1', agent: 'antigravity', source: 'google', model: 'gemini-4-neon-high' },
      ...scheme.subagents.levels[0].executors,
    ];

    const route = planRoute(scheme, { readOnly: false }, { ...makeModelData(), now: 1_000_000 });
    assert.equal(route.ok, true);
    assert.equal(route.executor, 'agy-l1');
    assert.equal(route.agent, 'antigravity');
    assert.equal(route.source, 'google');
    assert.equal(route.model, 'gemini-4-neon-high');
    assert.equal(route.effort, 'high');
    assert.equal(route.level, 1);
    assert.equal(route.substituted, false);
  });

  it('routes named models to the first offering non-exhausted executor and substitutes AFTER the first offering executor', () => {
    const now = 1_000_000;
    const scheme = makeScheme();
    const envBase = { ...makeModelData(), now };

    // Named Codex model: first offering is exhausted -> second offering takes it on requested model
    const r1 = planRoute(
      scheme,
      { model: 'gpt-6.1-terra', effort: 'ultra' },
      { ...envBase, usage: { sources: { 'openai-second': { exhaustedUntil: now + 60_000 } } } },
    );
    assert.equal(r1.ok, true);
    assert.equal(r1.executor, 'codex-main');
    assert.equal(r1.model, 'gpt-6.1-terra');
    assert.equal(r1.effort, 'xhigh'); // fitted from ultra to terra's max supported (xhigh)
    assert.equal(r1.substituted, false);

    // Both Codex accounts exhausted -> substitutes with first eligible AFTER first offering (agy on l2)
    const r2 = planRoute(
      scheme,
      { model: 'gpt-6.1-terra', effort: 'medium' },
      {
        ...envBase,
        usage: {
          sources: {
            'openai-second': { exhaustedUntil: now + 60_000 },
            'openai-main': { exhaustedUntil: now + 120_000 },
          },
        },
      },
    );
    assert.equal(r2.ok, true);
    assert.equal(r2.executor, 'agy');
    assert.equal(r2.model, 'gemini-4-neon-medium');
    assert.equal(r2.effort, 'medium');
    assert.equal(r2.level, 2);
    assert.equal(r2.substituted, true);

    // Named model on level 3 (qwen4) exhausted while level 1 is NOT exhausted:
    // MUST move AFTER level 3 to level 4 (claude-local for read-only), NEVER back to level 1!
    const r3 = planRoute(
      scheme,
      { model: 'qwen4', readOnly: true },
      {
        ...envBase,
        usage: { sources: { strata: { exhaustedUntil: now + 60_000 } } },
      },
    );
    // Note: claude-local also uses source 'strata' (exhausted!), so add a separate source to verify forward-only rule
    assert.equal(r3.ok, false);
    assert.equal(r3.reason, 'exhausted');

    const scheme2 = makeScheme();
    scheme2.sources.push({ id: 'strata-gw', kind: 'local', vendor: 'strata', name: 'Strata GW' });
    scheme2.subagents.levels[3].executors[1].source = 'strata-gw';
    const r4 = planRoute(
      scheme2,
      { model: 'qwen4', readOnly: true },
      {
        ...envBase,
        usage: { sources: { strata: { exhaustedUntil: now + 60_000 } } },
      },
    );
    assert.equal(r4.ok, true);
    assert.equal(r4.executor, 'claude-local');
    assert.equal(r4.model, 'local');
    assert.equal(r4.level, 4);
    assert.equal(r4.substituted, true);
  });

  it('runs only the card model on a Codex card unless its models list allows more', () => {
    const scheme = makeScheme();
    for (const exec of scheme.subagents.levels[0].executors) delete exec.models;
    const data = { ...makeModelData(), now: 1_000_000 };

    assert.equal(planRoute(scheme, { model: 'gpt-6.2-sol' }, data).executor, 'codex-second');
    const terra = planRoute(scheme, { model: 'gpt-6.1-terra' }, data);
    assert.equal(terra.ok, false);
    assert.equal(terra.reason, 'model-not-offered');

    // Without a set model the card takes the account's catalog.
    delete scheme.subagents.levels[0].executors[0].model;
    const catalog = planRoute(scheme, { model: 'gpt-6.1-terra' }, data);
    assert.equal(catalog.executor, 'codex-second');
    assert.equal(catalog.model, 'gpt-6.1-terra');
  });

  it('handles aliases (sonnet/opus/fable/haiku/local/qwen4), tasks filter, and gateway check for local', () => {
    const now = 1_000_000;
    const scheme = makeScheme();
    const envBase = { ...makeModelData(), now };

    // sonnet alias resolves to claude-sonnet-5-5 on claude-writers (writer task)
    const rSonnet = planRoute(scheme, { model: 'sonnet', readOnly: false }, envBase);
    assert.equal(rSonnet.ok, true);
    assert.equal(rSonnet.executor, 'claude-writers');
    assert.equal(rSonnet.model, 'claude-sonnet-5-5');

    // readOnly=true filters out claude-writers (tasks: 'writers'), so sonnet cannot route there
    const rSonnetRo = planRoute(scheme, { model: 'sonnet', readOnly: true }, envBase);
    assert.equal(rSonnetRo.ok, false);
    assert.equal(rSonnetRo.reason, 'model-not-offered');

    // qwen4 routes to copilot/strata with canonical cliModel strata/qwen4
    const rQwen = planRoute(scheme, { model: 'qwen4', readOnly: true }, envBase);
    assert.equal(rQwen.ok, true);
    assert.equal(rQwen.executor, 'qwen');
    assert.equal(rQwen.agent, 'copilot');
    assert.equal(rQwen.model, 'qwen4');
    assert.equal(rQwen.cliModel, 'strata/qwen4');
    assert.equal(rQwen.level, 3);

    // local routes to claude-local when readOnly=true AND gatewayUp=true
    const rLocalUp = planRoute(scheme, { model: 'local', readOnly: true }, envBase);
    assert.equal(rLocalUp.ok, true);
    assert.equal(rLocalUp.executor, 'claude-local');
    assert.equal(rLocalUp.agent, 'claude-code');
    assert.equal(rLocalUp.model, 'local');

    // local is rejected when gatewayUp=false
    const rLocalDown = planRoute(scheme, { model: 'local', readOnly: true }, { ...envBase, gatewayUp: false });
    assert.equal(rLocalDown.ok, false);
    assert.equal(rLocalDown.reason, 'gateway-down');

    // local is rejected for writers when claude-local has tasks: 'read-only'
    const rLocalWriter = planRoute(scheme, { model: 'local', readOnly: false }, envBase);
    assert.equal(rLocalWriter.ok, false);
  });

  it('skips off executors, off sources, unsupported agents (opencode), and exhausted sources; ignores expired exhaustion', () => {
    const now = 2_000_000;
    const scheme = makeScheme();
    scheme.subagents.levels[0].executors[0].off = true; // codex-second off
    scheme.sources.find((s) => s.id === 'openai-main').off = true; // codex-main source off

    const r1 = planRoute(
      scheme,
      {},
      {
        ...makeModelData(),
        now,
        usage: {
          sources: {
            google: { exhaustedUntil: now - 1000 }, // expired -> still usable!
          },
        },
      },
    );
    assert.equal(r1.ok, true);
    assert.equal(r1.executor, 'agy');
    assert.ok(r1.skipped.some((s) => s.executor === 'codex-second' && s.reason === 'executor-off'));
    assert.ok(r1.skipped.some((s) => s.executor === 'codex-main' && s.reason === 'source-off'));
    assert.ok(r1.skipped.some((s) => s.executor === 'oc-ollama' && s.reason === 'unsupported-agent'));

    // Disabled subagents returns disabled
    const disabled = makeScheme();
    disabled.subagents.enabled = false;
    const rOff = planRoute(disabled, {}, { ...makeModelData(), now });
    assert.equal(rOff.ok, false);
    assert.equal(rOff.reason, 'disabled');
  });

  it('offers nothing and points to built-in tools when the whole orchestration is off', async () => {
    const scheme = { ...makeScheme(), disabled: true, rules: { guide: 'Delegate everything.', selection: { mode: 'priority', models: [{ model: 'gpt-6.2-sol' }] } } };
    assert.ok(ORCHESTRATION_DISABLED_MESSAGE.length <= 245);
    assert.match(ORCHESTRATION_DISABLED_MESSAGE, /built-in tools/);

    const planned = planRoute(scheme, {}, { ...makeModelData(), now: 1_000 });
    assert.deepEqual([planned.ok, planned.reason, planned.error], [false, 'disabled', ORCHESTRATION_DISABLED_MESSAGE]);
    const routed = await routeTask({ model: 'gpt-6.2-sol' }, { scheme });
    assert.deepEqual([routed.ok, routed.reason], [false, 'disabled']);

    assert.deepEqual(buildOrchestratorGuidance(scheme, makeModelData()), {
      instructions: ORCHESTRATION_DISABLED_MESSAGE,
      startToolDescription: ORCHESTRATION_DISABLED_MESSAGE,
      offeredModelRules: [],
    });
    const catalog = await readSelectionCatalog({}, { scheme });
    assert.deepEqual([catalog.enabled, catalog.disabled, catalog.models, catalog.message],
      [false, true, [], ORCHESTRATION_DISABLED_MESSAGE]);
    assert.equal(isModelOfferedByEnabledExecutors(scheme, 'gpt-6.2-sol', makeModelData()), false);
    assert.equal(isModelOfferedByEnabledExecutors({ ...scheme, disabled: false }, 'gpt-6.2-sol', makeModelData()), true);
  });

  it('respects explicit executor models list and advances cleanly via routeNext after mid-run exhaustion', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'orch-route-'));
    try {
      const now = 5_000_000;
      const scheme = makeScheme();
      scheme.subagents.levels[0].executors[0].models = ['gpt-6.2-sol'];
      scheme.subagents.levels[0].executors[1].models = ['gpt-6.1-terra'];

      const opts = {
        home: dir,
        env: { USERPROFILE: dir },
        userEnv: {},
        now: () => now,
        scheme,
        ...makeModelData(),
      };

      // Explicit models list restricts codex-second to gpt-6.2-sol only, so terra goes to codex-main
      const first = await routeTask({ model: 'gpt-6.1-terra' }, opts);
      assert.equal(first.ok, true);
      assert.equal(first.executor, 'codex-main');
      assert.equal(first.model, 'gpt-6.1-terra');

      // Now codex-main exhausts mid-run -> routeNext moves forward to agy on l2
      const next = await routeNext(
        { model: 'gpt-6.1-terra' },
        { currentExecutorId: 'codex-main', triedExecutorIds: ['codex-main'], substituted: false },
        {
          ...opts,
          usage: { sources: { 'openai-main': { exhaustedUntil: now + 1800_000 } } },
        },
      );
      assert.equal(next.ok, true);
      assert.equal(next.executor, 'agy');
      assert.equal(next.substituted, true);

      // When all remaining are exhausted, error message lists reset times
      const none = await routeNext(
        { model: 'gpt-6.1-terra' },
        { currentExecutorId: 'agy', triedExecutorIds: ['codex-main', 'agy'], substituted: true },
        {
          ...opts,
          usage: {
            sources: {
              'openai-second': { exhaustedUntil: now + 600_000 },
              'openai-main': { exhaustedUntil: now + 1_800_000 },
              google: { exhaustedUntil: now + 900_000 },
              github: { exhaustedUntil: now + 1_200_000 },
              strata: { exhaustedUntil: now + 300_000 },
              anthropic: { exhaustedUntil: now + 1_500_000 },
            },
          },
        },
      );
      assert.equal(none.ok, false);
      assert.equal(none.reason, 'exhausted');
      assert.ok(none.error.includes('2026') || none.error.includes('1970'));
      assert.ok(none.error.includes('codex-second'));
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('filters rules.models in buildOrchestratorGuidance to enabled executors only, and parses routing tags + efforts', () => {
    const scheme = makeScheme();
    scheme.subagents.levels[2].executors[0].off = true; // turn off qwen

    const guidance = buildOrchestratorGuidance(scheme, { ...makeModelData(), gatewayUp: false });
    const ruleModels = guidance.offeredModelRules.map((r) => r.model);
    assert.deepEqual(ruleModels, ['gpt-6.1-terra', 'gpt-6.2-sol']);
    assert.ok(guidance.instructions.includes('agent_start'));
    assert.ok(guidance.instructions.includes('Delegate independent work.'));
    assert.ok(guidance.instructions.includes('gpt-6.1-terra'));
    assert.ok(!guidance.instructions.includes('unknown-model'));
    assert.ok(!guidance.instructions.includes('`qwen4`'));
    assert.ok(!guidance.instructions.includes('`local`'));
    assert.ok(guidance.startToolDescription.includes('gpt-6.2-sol'));

    const tagged = readRoutingTags('[model: qwen4] [effort: low] [profile: standard] Check file X');
    assert.equal(tagged.model, 'qwen4');
    assert.equal(tagged.effort, 'low');
    assert.equal(tagged.profile, 'standard');
    assert.equal(tagged.text, 'Check file X');
    // Ollama ids and context suffixes read the same way as in the mod.
    assert.equal(readRoutingTags('[model: qwen3:32b] Sum up').model, 'qwen3:32b');
    assert.equal(readRoutingTags('[model: claude-opus-5-6[1m]] Plan').model, 'claude-opus-5-6[1m]');

    assert.equal(fitEffort('ultra', ['low', 'medium', 'high']), 'high');
    assert.equal(fitEffort('none', ['low', 'medium']), 'low');
    assert.equal(geminiEffort('ultra'), 'xhigh');
    assert.equal(geminiEffort('minimal'), 'low');
  });
});

function taggedScheme(mode = 'lead') {
  const scheme = makeScheme();
  scheme.rules.selection = {
    mode,
    useNotes: true,
    fallback: 'gpt-6.2-sol',
    models: [
      { model: 'gpt-6.2-sol', tags: ['код', 'отладка'], strong: 'Сложные правки', avoid: 'Пересказы' },
      { model: 'claude-sonnet-5-5', tags: ['сценарий'], strong: 'Диалоги' },
      { model: 'gemini-4-neon-high', tags: ['поиск'] },
      { model: 'qwen4', tags: ['логи'] },
    ],
  };
  return scheme;
}

describe('model preferences and source order', () => {
  it('lists assigned profiles in tool descriptions without limits, network, catalogs or CLIs', async () => {
    const now = 1_000_000;
    const scheme = taggedScheme();
    scheme.subagents.sandbox = 'workspace-write';
    const { selection } = scheme.rules;
    scheme.subagents.levels[2].executors[0].model = 'strata/qwen4';
    scheme.sources[0].reservePercent = 20;
    selection.models.push({ model: 'local', tags: ['шлюз'] }, { model: 'unassigned', tags: ['нет'] });
    const unexpected = () => assert.fail('tool descriptions must not probe anything');
    const exhausted = Object.fromEntries(scheme.sources.map(({ id }) => [id, { exhaustedUntil: now + 60_000 }]));
    const list = (extra) => new AgentManager({
      scheme, now: () => now, env: {}, userEnv: {}, fetch: unexpected, resolveAgentBinary: unexpected, ...extra,
    }).loadGuidance({ includeChoices: true });
    const names = ({ choices }) => Object.values(choices).map((models) => models.map(({ model }) => model));

    const baseline = await list({ ...makeModelData(), resolveAgentBinary: unexpected, usage: {} });
    assert.deepEqual(names(baseline), [
      ['gpt-6.2-sol', 'gemini-4-neon-high', 'qwen4', 'local'],
      ['gpt-6.2-sol', 'claude-sonnet-5-5', 'gemini-4-neon-high', 'qwen4'],
    ]);
    assert.deepEqual(baseline.choices.agent_read[0], selection.models[0]);
    const offline = {
      usage: { sources: exhausted }, gatewayUp: false, copilotProviders: {}, codexModelsByHome: {},
      unavailableSources: ['strata'], missingAgents: ['codex', 'antigravity', 'copilot', 'claude-code'],
    };
    for (const extra of [{}, offline]) assert.deepEqual(await list(extra), baseline);

    // The live catalog still reports what can run now.
    const live = await readSelectionCatalog({ readOnly: true }, { ...offline, scheme, now: () => now, reserveSnapshot: {} });
    assert.deepEqual(live.models, []);

    selection.useNotes = false;
    scheme.sources.find(({ id }) => id === 'google').off = true;
    scheme.subagents.levels[2].executors[0].off = true;
    scheme.subagents.sandbox = 'read-only';
    const changed = await list({});
    assert.deepEqual(names(changed), [['gpt-6.2-sol', 'local'], ['gpt-6.2-sol', 'local']]);
    assert.deepEqual(changed.choices.agent_read[0], { model: 'gpt-6.2-sol', tags: ['код', 'отладка'] });
  });

  it('advises one jobs call for different tasks in both instruction styles', () => {
    for (const economy of [true, false]) {
      const scheme = taggedScheme();
      scheme.subagents.economy = economy;
      const { instructions } = buildOrchestratorGuidance(scheme);
      assert.match(instructions, /jobs.*shared cwd/);
      assert.match(instructions, /wait_sec=300/);
      assert.match(instructions, /allow_model_fallback=false/);
    }
  });

  it('uses the profile for a provider-qualified recommendation and alternate', () => {
    const scheme = taggedScheme();
    const now = 1_000_000;
    const state = { ...makeModelData(), now };
    const route = planRoute(scheme, {
      model: 'strata/qwen4', allowModelFallback: true, matchedTags: ['логи'],
    }, state);
    assert.equal(route.executor, 'qwen');
    assert.equal(route.cliModel, 'strata/qwen4');
    assert.deepEqual(route.selectionPlan.metadata, { mode: 'lead', requestedModel: 'qwen4', tags: ['логи'] });

    const alternate = planRoute(scheme, {
      model: 'gpt-6.2-sol', allowModelFallback: true, alternativeModels: ['strata/qwen4'],
    }, {
      ...state,
      usage: { sources: { 'openai-second': { exhaustedUntil: now + 60_000 }, 'openai-main': { exhaustedUntil: now + 60_000 } } },
    });
    assert.equal(alternate.executor, 'qwen');
    assert.equal(alternate.substituted, true);
  });

  it('lets an explicit model use a compatible executor when it has no assignment', () => {
    const scheme = taggedScheme();
    const opus = 'claude-opus-5-6';
    scheme.rules.selection.models.push({ model: opus, tags: ['длинные тексты'] });
    const state = { ...makeModelData(), now: 1_000_000 };

    const catalogRoute = planRoute(scheme, { model: opus }, state);
    assert.equal(catalogRoute.executor, 'claude-writers');
    assert.equal(catalogRoute.model, opus);

    const executors = scheme.subagents.levels[3].executors;
    const sonnet = executors[0];
    executors.push({ ...sonnet, id: 'claude-opus', model: opus });
    assert.equal(planRoute(scheme, { model: opus }, state).executor, 'claude-opus');

    executors.pop();
    sonnet.models = ['claude-sonnet-5-5'];
    assert.equal(planRoute(scheme, { model: opus }, state).reason, 'model-not-offered');
  });

  it('preserves the assigned default for lead and priority even with a separate explicit allowlist', () => {
    const scheme = taggedScheme('priority');
    const sonnet = scheme.subagents.levels[3].executors[0];
    sonnet.model = 'sonnet';
    sonnet.models = ['claude-opus-5-6'];
    scheme.rules.selection.models.shift();
    const state = { ...makeModelData(), now: 1_000_000 };

    const priority = planRoute(scheme, {}, state);
    assert.equal(priority.executor, sonnet.id);
    assert.equal(priority.model, 'claude-sonnet-5-5');

    scheme.rules.selection.mode = 'lead';
    const lead = planRoute(scheme, { model: 'claude-sonnet-5-5', allowModelFallback: true }, state);
    assert.equal(lead.executor, sonnet.id);
    assert.equal(lead.model, 'claude-sonnet-5-5');
    assert.equal(planRoute(scheme, { model: 'sonnet' }, state).reason, 'model-not-offered');
    assert.equal(planRoute(scheme, { model: 'opus' }, state).model, 'claude-opus-5-6');

    const strata = scheme.subagents.levels[2].executors[0];
    strata.model = 'strata/qwen4';
    strata.models = ['another-local-model'];
    const local = planRoute(scheme, { model: 'qwen4', allowModelFallback: true }, state);
    assert.equal(local.executor, strata.id);
    assert.equal(local.cliModel, 'strata/qwen4');
  });

  it('skips an exhausted account and its aliases from fresh desktop quota without a personal reserve', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'routing-quota-'));
    const now = 1_000_000;
    const scheme = taggedScheme('priority');
    const google = scheme.sources.find((source) => source.id === 'google');
    const agy = scheme.subagents.levels[1].executors[0];
    scheme.sources.push({ ...google, id: 'google-alias' });
    scheme.subagents.levels[1].executors.push({ ...agy, id: 'agy-alias', source: 'google-alias' });
    const [gemini] = scheme.rules.selection.models.splice(2, 1);
    scheme.rules.selection.models.unshift(gemini);
    const opts = {
      ...makeModelData(), scheme, usage: {}, skipPreRunProbe: true, now: () => now,
      home, env: { ORCHESTRATION_HOME: home },
    };
    const reset = now + 60_000;
    const quota = (checkedAt) => fs.writeFile(path.join(home, 'reserve.json'), JSON.stringify({
      version: 1,
      selection: true,
      sources: { google: { identity: 'subscription:google', checkedAt, windows: [{ remaining: 0, resetsAt: reset }] } },
    }));
    try {
      await quota(now);
      const route = await routeTask({}, opts);
      assert.equal(route.executor, 'codex-second');
      assert.deepEqual(route.routingSkipped.map(({ executor, reason, resetsAt }) => [executor, reason, resetsAt]), [
        ['agy', 'model-exhausted', reset],
        ['agy-alias', 'model-exhausted', reset],
      ]);
      await quota(now - 120_000);
      assert.equal((await routeTask({}, opts)).executor, 'agy');
    } finally {
      await fs.rm(home, { recursive: true, force: true });
    }
  });

  it('tries another account on the same model before using an allowed substitute', () => {
    const now = 1_000_000;
    const scheme = taggedScheme();
    scheme.sources[0].reservePercent = 20;
    // Keep an alternate catalog entry available on another CLI. The card for
    // this model still uses only the executors expressly configured for it.
    scheme.subagents.levels[1].executors[1].models = ['auto', 'gpt-6.2-sol'];
    const selected = {
      model: 'gpt-6.2-sol', allowModelFallback: true,
      matchedTags: ['ОТЛАДКА', 'фальшивый тег'], selectionReason: 'Починить фильтр',
    };
    const state = {
      ...makeModelData(), now,
      reserveSnapshot: {
        sources: {
          'openai-second': { checkedAt: now, windows: [{ remaining: 20, resetsAt: now + 60_000 }] },
        },
      },
    };
    const route = planRoute(scheme, selected, state);
    assert.equal(route.executor, 'codex-main');
    assert.equal(route.model, 'gpt-6.2-sol');
    assert.deepEqual(route.selectionPlan.metadata, {
      mode: 'lead', requestedModel: 'gpt-6.2-sol', tags: ['отладка'], reason: 'Починить фильтр',
    });
    assert.equal(route.routingSkipped[0].reason, 'reserve-threshold');
    assert.equal(route.routingSkipped[0].resetsAt, 1_060_000);

    state.usage = { sources: { 'openai-main': { exhaustedUntil: now + 60_000 } } };
    assert.equal(planRoute(scheme, selected, state).executor, 'claude-writers');
    assert.equal(planRoute(scheme, { model: 'gpt-6.2-sol' }, state).ok, false);
    assert.equal(planRoute(scheme, {
      ...selected, alternativeModels: ['unknown', 'gemini-4-neon-high'],
    }, state).executor, 'agy');
    assert.equal(planRoute(scheme, { ...selected, readOnly: true }, state).executor, 'agy');
  });

  it('preserves the ordered selection across account changes and uses priority with no recommendation', async () => {
    const scheme = taggedScheme('priority');
    const opts = { ...makeModelData(), scheme, usage: {}, skipPreRunProbe: true };
    const primary = await routeTask({}, opts);
    assert.equal(primary.executor, 'codex-second');
    assert.equal(primary.selectionPlan.metadata.mode, 'priority');
    const next = await routeNext({}, {
      currentExecutorId: primary.executor, selectionPlan: primary.selectionPlan,
    }, opts);
    assert.equal(next.executor, 'codex-main');
    const reserve = await routeNext({}, {
      currentExecutorId: next.executor, triedExecutorIds: [primary.executor], selectionPlan: next.selectionPlan,
    }, opts);
    assert.equal(reserve.executor, 'claude-writers');
    assert.equal(reserve.model, 'claude-sonnet-5-5');
  });

  it('gives the local selector only allowed model cards and validates its response', async () => {
    const scheme = taggedScheme('local');
    scheme.rules.selection.useNotes = false;
    scheme.sources[1].off = true;
    const now = 2_000_000;
    let calls = 0;
    let proposed = 'gemini-4-neon-high';
    const opts = {
      ...makeModelData(), scheme, now: () => now, skipPreRunProbe: true,
      usage: { sources: { 'openai-second': { exhaustedUntil: now + 60_000 } } },
      unavailableSources: ['strata'],
      selectLocally: async ({ task, candidates }) => {
        calls++;
        assert.equal(task, 'Find the causes in documents');
        assert.deepEqual(candidates, [{ model: 'gemini-4-neon-high', tags: ['поиск'] }]);
        return { model: proposed, tags: ['поиск', 'сценарий'], reason: 'Поиск по документам' };
      },
    };
    const task = { text: 'Find the causes in documents', readOnly: true };
    const accepted = await routeTask(task, opts);
    assert.deepEqual(accepted.selectionPlan.metadata, {
      mode: 'local', requestedModel: 'gemini-4-neon-high', tags: ['поиск'], reason: 'Поиск по документам',
    });
    proposed = 'claude-sonnet-5-5';
    const result = await routeTask(task, opts);
    assert.equal(result.executor, 'agy');
    assert.deepEqual(result.selectionPlan.metadata, {
      mode: 'local', requestedModel: 'gpt-6.2-sol', reason: 'Локальная модель предложила недоступный вариант',
    });
    await routeTask({ text: 'Fix file', model: 'gemini-4-neon-high' }, opts);
    assert.equal(calls, 2);
  });

  it('applies the same reserve and active exhaustion to aliases of an account', () => {
    const now = 3_000_000;
    const scheme = taggedScheme();
    const env = {
      ...makeModelData(), now,
      reserveSnapshot: { sources: {
        'openai-main': { percent: 10, accountSources: ['openai-main', 'openai-second'],
          checkedAt: now, windows: [{ remaining: 66, resetsAt: now + 100_000 }] },
      } },
      usage: { sources: { 'openai-second': { exhaustedUntil: now + 40_000 } } },
    };
    const route = planRoute(scheme, { model: 'gpt-6.2-sol', allowModelFallback: true }, env);
    assert.equal(route.executor, 'claude-writers');
    assert.equal(route.routingSkipped[1].reason, 'source-exhausted');
    assert.equal(route.routingSkipped[1].source, 'openai-main');
  });
});

describe('rules shared by both routers', () => {
  const card = (id, agent, source, model, extra = {}) => ({ id, agent, source, model, ...extra });
  const scheme = (executors, rules) => ({
    version: 2,
    sources: makeScheme().sources.concat({ id: 'router', kind: 'api', vendor: 'openrouter', keyEnv: 'ROUTER_KEY' }),
    subagents: { enabled: true, sandbox: 'full-access', levels: [{ id: 'l1', executors }] },
    ...(rules ? { rules } : {}),
  });

  it('runs only the local model on a local Claude Code card and skips Codex on non-subscription sources', () => {
    const state = { ...makeModelData(), now: 1_000 };
    const pinned = card('pinned', 'claude-code', 'strata', 'local', { models: ['local', 'qwen4'] });
    for (const model of ['qwen4', 'strata/qwen4']) {
      const route = planRoute(scheme([pinned]), { model, allowModelFallback: false }, state);
      assert.equal(route.model, 'local');
    }
    const stale = card('claude-local', 'claude-code', 'strata', 'local', { models: ['claude-opus-5-6'] });
    const named = planRoute(scheme([stale]), { model: 'opus', allowModelFallback: false }, state);
    assert.equal(named.ok, false);
    assert.equal(named.reason, 'model-not-offered');
    const auto = planRoute(scheme([card('claude-local', 'claude-code', 'strata', 'claude-opus-5-6')]), {}, state);
    assert.equal(auto.model, 'local');

    const codexApi = card('codex-api', 'codex', 'router', 'gpt-6.2-sol');
    const route = planRoute(scheme([codexApi, card('agy', 'antigravity', 'google', 'gemini-4-neon-high')]), {}, state);
    assert.equal(route.executor, 'agy');
    assert.deepEqual(route.skipped.map((s) => [s.executor, s.reason]), [['codex-api', 'unsupported-source']]);
  });

  it('skips missing programs, API keys and a different Claude login before assigning work', async () => {
    const config = scheme([
      card('api', 'claude-code', 'router', 'opus'),
      card('other', 'claude-code', 'anthropic', 'opus'),
      card('first', 'codex', 'openai-main', 'gpt'),
      card('second', 'codex', 'openai-second', 'gpt'),
      card('fallback', 'antigravity', 'google', 'gemini'),
    ]);
    config.orchestrators = [{ agent: 'claude-code', source: 'lead' }];
    config.sources.push({ id: 'lead', vendor: 'anthropic', kind: 'subscription' });
    const checked = [];
    const result = await routeTask({}, {
      ...makeModelData(), scheme: config, usage: {}, skipPreRunProbe: true,
      resolveAgentBinary: async (_, id) => {
        checked.push(id);
        return id === 'codex' ? null : id;
      },
    });
    assert.equal(result.executor, 'fallback');
    assert.equal(checked.filter((id) => id === 'codex').length, 1);
    assert.deepEqual(result.skipped.map((s) => s.reason),
      ['unsupported-source', 'unsupported-source', 'agent-missing', 'agent-missing']);
  });

  it('shares Claude marks across context sizes, preferring the current key', () => {
    const base = 'claude-opus-5-6';
    for (const [model, key] of [[base, base + '[1m]'], ['opus[1m]', base]]) {
      const config = scheme([card('opus', 'claude-code', 'anthropic', model)]);
      const models = { [key]: { exhaustedUntil: 5000, estimated: true } };
      const state = { now: 1000, usage: { models } };
      const estimated = planRoute(config, {}, state);
      assert.equal(estimated.skipped[0].estimated, true);
      assert.match(estimated.error, /проверю в 00:00 UTC/);
      models[base] = 3000;
      const exact = planRoute(config, {}, state);
      assert.equal(exact.skipped[0].resetsAt, 3000);
      assert.match(exact.error, /до 1970-01-01T00:00:03\.000Z/);
    }
  });

  it('reports tried and limited cards only for the requested model', () => {
    const model = 'gpt-6.2-sol';
    const config = scheme([
      card('codex-main', 'codex', 'openai-main', model),
      card('other', 'antigravity', 'google', 'gemini-4-neon-high'),
    ]);
    const task = { model, allowModelFallback: false };
    const reset = '2026-12-13T17:00:00.000Z';
    const mark = { exhaustedUntil: Date.parse(reset) };
    const state = { now: 1000, usage: { sources: { 'openai-main': mark } }, triedExecutorIds: ['codex-main'] };
    const route = planRoute(config, task, state);
    assert.equal(route.reason, 'exhausted');
    assert.match(route.error, /codex-main .*до 2026-12-13T17:00:00.000Z/);
    assert.doesNotMatch(route.error, /не предлагает|other/);
    assert.match(planRoute(config, task, { ...state, usage: {} }).error, /codex-main .*уже попробован/);

    mark.estimated = true;
    const estimate = planRoute(config, task, state);
    assert.match(estimate.error, /codex-main .*проверю в/);
    assert.doesNotMatch(estimate.error, /до |сброс/);

    config.subagents.levels[0].executors.push(card('second', 'codex', 'openai-second', model));
    const mixed = planRoute(config, task, { ...state, usage: { sources: { 'openai-second': mark } } });
    assert.match(mixed.error, /codex-main .*уже попробован/);
    assert.match(mixed.error, /second .*проверю в 17:00 UTC/);
    assert.doesNotMatch(mixed.error, /other/);
  });

  it('reports both exhausted accounts when the lead suggests an unavailable model', () => {
    const model = 'gpt-6.2-sol';
    const config = scheme([
      card('first', 'codex', 'openai-main', model),
      card('second', 'codex', 'openai-second', model),
    ], { selection: { mode: 'lead', models: [{ model }] } });
    const sources = {
      'openai-main': { exhaustedUntil: 60_000 },
      'openai-second': { exhaustedUntil: 120_000 },
    };
    const task = { model: 'unavailable', allowModelFallback: true };
    const route = planRoute(config, task, { now: 1000, usage: { sources } });
    assert.equal(route.reason, 'exhausted');
    assert.match(route.error, /first.*00:01:00/);
    assert.match(route.error, /second.*00:02:00/);
  });

  it('keeps the ninth reset time after eight tried cards for the requested model', () => {
    const model = 'gpt-6.2-sol';
    const triedExecutorIds = Array.from({ length: 8 }, (_, i) => 'tried-' + i);
    const config = scheme([
      ...triedExecutorIds.map((id) => card(id, 'codex', 'openai-main', model)),
      card('ninth', 'codex', 'openai-second', model),
    ]);
    const usage = { sources: { 'openai-second': { exhaustedUntil: 60_000 } } };
    const route = planRoute(config, { model, allowModelFallback: false }, { now: 1000, usage, triedExecutorIds });
    assert.equal(route.error.match(/уже попробован/g)?.length, 8);
    assert.match(route.error, /ninth .*до 1970-01-01T00:01:00/);
  });

  it('limits local Copilot requests to provider models and checks the loaded family', async () => {
    const config = scheme([card('local', 'copilot', 'strata', 'qwen4', { models: ['qwen4', 'gpt'] })]);
    const opts = { ...makeModelData(), scheme: config, usage: {} };
    const named = planRoute(config, { model: 'gpt', allowModelFallback: false }, opts);
    assert.equal(named.reason, 'model-not-offered');
    assert.equal(named.error, 'Ни одна доступная карточка не предлагает модель «gpt»');
    const run = (family) => routeTask({}, {
      ...opts, fetch: async () => ({ ok: true, json: async () => ({ family, model: 'custom-model-35b' }) }),
    });
    assert.equal((await run('llama')).skipped[0].reason, 'source-unavailable');
    assert.equal((await run('qwen4')).executor, 'local');
  });

  it('skips a cooling Claude model only until the configured gateway reset', () => {
    const config = scheme([
      card('opus', 'claude-code', 'anthropic', 'opus'),
      card('agy', 'antigravity', 'google', 'gemini-4-neon-high'),
    ], { selection: { mode: 'priority', models: [{ model: 'opus' }, { model: 'gemini-4-neon-high' }] } });
    const state = { ...makeModelData(), now: 10_000, gatewayExhausted: { 'claude-opus-5-6': 15 } };
    const route = planRoute(config, {}, state);
    assert.equal(route.executor, 'agy');
    assert.equal(route.routingSkipped[0].resetsAt, 15_000);
    assert.equal(planRoute(config, {}, { ...state, now: 15_000 }).executor, 'opus');
  });

  it('treats an alias profile as its canonical model and checks the canonical limit', async () => {
    const now = 5_000;
    const executors = [
      card('opus', 'claude-code', 'anthropic', 'opus'),
      card('agy', 'antigravity', 'google', 'gemini-4-neon-high'),
    ];
    const usage = { sources: {}, models: { 'claude-opus-5-6': { exhaustedUntil: now + 60_000 } } };
    const legacy = planRoute(scheme(executors), {}, { ...makeModelData(), now, usage });
    assert.equal(legacy.executor, 'agy');
    assert.equal(legacy.skipped[0].reason, 'model-exhausted');

    const selection = {
      mode: 'priority',
      models: [
        { model: 'opus', tags: ['сюжет'] },
        { model: 'gemini-4-neon-high', tags: ['поиск'] },
        { model: 'claude-opus-5-6', tags: ['режиссура', 'Сюжет'], strong: 'Диалоги' },
      ],
    };
    const opts = { ...makeModelData(), scheme: scheme(executors, { selection }), usage: {}, skipPreRunProbe: true };
    const catalog = await routeTask({}, opts);
    assert.equal(catalog.executor, 'opus');
    const { models } = await readSelectionCatalog({}, opts);
    assert.deepEqual(models, [
      { model: 'claude-opus-5-6', tags: ['сюжет', 'режиссура'], strong: 'Диалоги' },
      { model: 'gemini-4-neon-high', tags: ['поиск'] },
    ]);
  });

  it('closes every source of an account by one mark without profiles or reserves', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'route-account-'));
    const now = 7_000;
    const homes = ['main', 'second'].map((name) => path.join(home, name));
    await Promise.all(homes.map(async (dir) => {
      await fs.mkdir(dir, { recursive: true });
      await fs.writeFile(path.join(dir, 'auth.json'), JSON.stringify({ tokens: { account_id: 'shared-account' } }));
    }));
    const sources = [
      { id: 'openai-main', kind: 'subscription', vendor: 'openai', home: homes[0] },
      { id: 'openai-second', kind: 'subscription', vendor: 'openai', home: homes[1] },
      { id: 'google', kind: 'subscription', vendor: 'google' },
    ];
    const executors = [
      card('codex-main', 'codex', 'openai-main', 'gpt-6.2-sol'),
      card('agy', 'antigravity', 'google', 'gemini-4-neon-high'),
    ];
    const opts = {
      ...makeModelData(), codexModelsByHome: { [homes[0]]: makeModelData().codexModelsByHome['/homes/main'] },
      scheme: { ...scheme(executors), sources }, now: () => now, skipPreRunProbe: true,
      home, env: { ORCHESTRATION_HOME: home },
      usage: { sources: { 'openai-second': { exhaustedUntil: now + 60_000 } } },
    };
    try {
      const route = await routeTask({}, opts);
      assert.equal(route.executor, 'agy');
      assert.deepEqual(route.skipped.map((s) => [s.executor, s.reason]), [['codex-main', 'source-exhausted']]);
    } finally {
      await fs.rm(home, { recursive: true, force: true });
    }
  });

  it('keeps the effort suffix of a Gemini model over the card effort', () => {
    const state = { ...makeModelData(), now: 1_000 };
    const agy = scheme([card('agy', 'antigravity', 'google', 'gemini-4-neon-high', { effort: 'low' })]);
    const byCard = planRoute(agy, {}, state);
    assert.deepEqual([byCard.model, byCard.effort], ['gemini-4-neon-high', 'high']);
    const byTask = planRoute(agy, { effort: 'low' }, state);
    assert.deepEqual([byTask.model, byTask.effort], ['gemini-4-neon-low', 'low']);
  });
});
