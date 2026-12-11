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
  routeNext,
  routeTask,
} from '../core/index.mjs';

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
            { id: 'codex-second', agent: 'codex', source: 'openai-second', model: 'gpt-6.2-sol', effort: 'xhigh', clean: true },
            { id: 'codex-main', agent: 'codex', source: 'openai-main', model: 'gpt-6.2-sol', effort: 'xhigh', clean: true },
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
    copilotProviders: {
      strata: [{ id: 'qwen4', canonical: 'strata/qwen4', wireModel: 'local-model-35b' }],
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

    assert.equal(fitEffort('ultra', ['low', 'medium', 'high']), 'high');
    assert.equal(fitEffort('none', ['low', 'medium']), 'low');
    assert.equal(geminiEffort('ultra'), 'xhigh');
    assert.equal(geminiEffort('minimal'), 'low');
  });
});
