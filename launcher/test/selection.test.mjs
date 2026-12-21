import assert from 'node:assert/strict';
import { test } from 'node:test';
import { validateScheme } from '../core/scheme.mjs';
import { selectLocally } from '../core/local-selector.mjs';

const candidates = [
  { model: 'gpt-6.3-astra', tags: ['код', 'тесты'], strong: 'Отладка', avoid: 'Пересказ' },
  { model: 'claude-opus-5-6', tags: ['режиссура'] },
];
function example() {
  return {
    version: 2, subagents: { levels: [] },
    sources: [{ id: 'strata', kind: 'local', vendor: 'strata', url: 'http://127.0.0.1:8081/' }],
    rules: { selection: { mode: 'local', models: structuredClone(candidates), useNotes: false } },
  };
}

test('model preferences validate independent of active executors and reject unusable data', () => {
  const scheme = example();
  assert.deepEqual(validateScheme(scheme), []);
  scheme.rules.selection.models.push({ model: candidates[0].model });
  scheme.rules.selection.models[0].tags = ['   '];
  scheme.rules.selection.models[1].avoid = true;
  scheme.sources[0].reservePercent = 105;
  assert.equal(validateScheme(scheme).length, 4);
});

test('local selection sends only opted-in data and accepts only known IDs and tags', async () => {
  const scheme = example();
  const task = 'Найди причину сбоя';
  let request;
  const ask = (output) => selectLocally({ scheme, task, candidates, fetchImpl: async (url, opts) => {
    assert.equal(opts.redirect, 'error');
    if (url.endsWith('/health')) return Response.json({ model: 'local-qwen', loaded: true });
    assert.equal(url, 'http://127.0.0.1:8081/v1/chat/completions');
    request = JSON.parse(opts.body);
    return Response.json({ choices: [{ message: { content: output } }] });
  } });
  const result = await ask(JSON.stringify({ model: candidates[0].model, tags: ['код', 'кино'], reason: 'Исправление' }));
  assert.deepEqual(result, { model: candidates[0].model, tags: ['код'], reason: 'Исправление' });
  assert.equal(request.model, 'local-qwen');
  assert.equal(JSON.parse(request.messages[1].content).models[0].strong, undefined);
  scheme.rules.selection.useNotes = true;
  assert.equal((await ask('{"model":"not-in-list"}')).model, null);
  assert.equal(JSON.parse(request.messages[1].content).models[0].strong, 'Отладка');
  assert.equal((await ask('invalid')).model, null);
});

test('the local selector does not send tasks to external or disabled endpoints', async () => {
  const scheme = example();
  let calls = 0;
  const trySelect = () => selectLocally({ scheme, task: 'test', candidates, fetchImpl: () => { calls++; } });
  scheme.sources[0].url = 'https://strata.example';
  await trySelect();
  scheme.sources[0].url = 'http://localhost:8081';
  scheme.sources[0].off = true;
  await trySelect();
  scheme.sources[0].off = false;
  scheme.rules.selection.mode = 'lead';
  await trySelect();
  assert.equal(calls, 0);
});
