import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { it } from 'node:test';
import { createContext } from '../core/paths.mjs';
import { classifyTask } from '../core/classifier.mjs';
import { classifyTaskV2 } from '../core/classifier-v2.mjs';
import { smartProfiles, smartSnapshot, routeEvidence } from '../core/smart.mjs';
import { saveOrchestrationReport } from '../runners/common.mjs';

const agy = { agent: 'antigravity', source: 'google', model: 'gemini-4-neon-high' };
const local = { agent: 'claude-code', source: 'strata', model: 'local' };

it('matches only eligible tags, ignores repetition and abstains on conflicts and missing evidence', () => {
  const profiles = [
    { model: 'a', tags: ['debugging', 'iOS', 'C++', 'refactoring'] },
    { model: 'b', tags: ['running tests', 'независимая проверка', 'builds'] },
  ];
  assert.equal(classifyTask('Запусти тесты без рефакторинга', profiles), 'b');
  assert.equal(classifyTask('Read .build/loc/example.txt. Do not run tests. I will build later.', profiles), null);
  assert.equal(classifyTask('Рефакторинг. Не запускай сборку.', profiles), 'a');
  assert.equal(classifyTask('Run the unit tests', profiles.slice(0, 1)), null);
  assert.equal(classifyTask('Независимая проверка', profiles), 'b');
  assert.equal(classifyTask('Review C++', profiles), 'a');
  assert.equal(classifyTask('BIOS', profiles), null);
  assert.equal(classifyTask('Debug iOS, then run tests', profiles), 'a');
  assert.equal(classifyTask('Debug, debug, run tests', profiles.reverse()), null);
});

it('distinguishes an unsupported deliverable from unknown work and incidental instructions', () => {
  const profiles = [
    { model: 'writer', tags: ['complex development', 'debugging'] },
    { model: 'reader', tags: ['independent review', 'comparing options', 'documentation'] },
    { model: 'tools', tags: ['builds', 'running tests'] },
  ];
  const translate = 'Translate all messages. Run tests and fix any errors.';
  assert.deepEqual(classifyTaskV2(translate, profiles), {
    model: null, reason: 'unsupported', signals: ['translation'],
  });
  assert.equal(classifyTaskV2('Build a plan', profiles).reason, 'unknown');
  profiles.push({ model: 'translator', tags: ['перевод'] });
  assert.equal(classifyTaskV2(translate, profiles).model, 'translator');
  assert.equal(classifyTaskV2('Переведи README', profiles).model, 'translator');
  assert.equal(classifyTaskV2('Локализация приложения на немецкий', profiles).model, 'translator');
  assert.equal(classifyTaskV2('Review localization of the app', profiles).model, 'reader');
  const qa = 'Review all entries. Fix translation errors.';
  assert.equal(classifyTask(qa, profiles), null);
  assert.equal(classifyTaskV2(qa, profiles).model, 'translator');
  assert.equal(classifyTaskV2(qa, profiles, { readOnly: true }).model, 'reader');
  assert.equal(classifyTaskV2('Review the code and recommend a small fix', profiles).model, 'reader');
  assert.equal(classifyTaskV2('Без рефакторинга запусти тесты', profiles).model, 'tools');
  assert.equal(classifyTaskV2('Без запуска/CLI. Сопоставь результаты', profiles).model, 'reader');
  assert.equal(classifyTaskV2('Implement login. Do not edit tests, README or build. I will run tests.', profiles).model, 'writer');
});

it('distinguishes research from implementing code and demonstrating that it works', () => {
  const profiles = [
    { model: 'writer', tags: ['complex development'] },
    { model: 'tools', tags: ['running tests', 'builds'] },
    { model: 'analyst', tags: ['research'] },
  ];
  const predict = (task, readOnly = false) => classifyTaskV2(task, profiles, { readOnly }).model;
  const implementation = 'Выполни модуль и интеграционные тесты. Собери проект и докажи прохождение проверок.';
  assert.equal(predict(implementation), 'writer');
  assert.equal(predict(implementation, true), 'tools');
  assert.equal(predict('Create a module with unit tests to prove it works.'), 'writer');
  assert.equal(predict('Run the unit tests to prove that the patch works.'), 'tools');
  assert.equal(predict('Докажи, что парсер обрабатывает пустой ввод, и запусти pytest.'), 'tools');
  assert.equal(predict('Докажи, что сборка прошла, по логам.'), null);
  assert.equal(predict('Реши задачу из очереди.'), null);
  assert.equal(predict('Реши задачу о выборе измерений. Все исходы равновероятны.'), 'analyst');
  assert.equal(predict('Докажи, что сумма двух чётных чисел чётна.'), 'analyst');
  assert.equal(predict('Докажи неравенство Коши. Затем запусти тесты примеров.'), 'analyst');
  assert.equal(predict('Prove the theorem or give a counterexample.'), 'analyst');
  assert.equal(predict('Исследуй влияние климата на миграцию птиц.'), 'analyst');
});

it('filters unavailable profiles, gives synonyms one vote and requires checked evidence to break a tie', () => {
  const profiles = [{ model: 'a', tags: ['review', 'independent review'] }, { model: 'b', tags: ['ревью'] }];
  const predict = options => classifyTaskV2('Независимо проверь изменения', profiles, options);
  assert.equal(predict({ available: new Set() }).reason, 'unavailable');
  assert.equal(predict({ available: new Set(['b']) }).model, 'b');
  assert.equal(predict({ checks: () => ({ passed: 1, failed: 0 }) }).reason, 'tie');
  const result = predict({ checks: model => model === 'b' ? { passed: 3, failed: 0 } : { passed: 1, failed: 2 } });
  assert.equal(result.model, 'b');
  assert.equal(result.reason, 'history');
});

it('attributes only the actual CLI and effort, excludes unavailable turns and keeps private calibration scoped', async t => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'smart-'));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const ctx = createContext({ home });
  const at = new Date().toISOString();
  const report = {
    ...agy, id: 'a0000001', task: 'private task', status: 'completed', startedAt: at,
    readOnly: false, sandbox: 'workspace-write', fallbackReason: 'source-exhausted',
    routing: { selection: { mode: 'smart', requestedModel: 'other', tags: ['review'] }, events: [] },
    effortTurns: [
      { at, ...agy, status: 'unavailable' },
      { at, ...agy, model: 'gemini-4-neon-low', applied: 'low', ms: 12300, status: 'completed', checksPassed: false },
      { at, ...local, status: 'blocked', reused: true },
    ],
  };
  await saveOrchestrationReport(ctx, report);
  await saveOrchestrationReport(ctx, { ...report, id: 'a0000002', source: 'another', effortTurns: [] });
  await saveOrchestrationReport(ctx, { ...report, id: 'a0000003', effortTurns: [], startedAt: '2001-01-01T00:00:00Z' });
  await fs.writeFile(path.join(ctx.orchestrationReportsDir, 'bad00000.md'), 'bad data');
  const trial = { ...local, effort: 'default', url: 'private endpoint', testSeconds: 30, editSeconds: 300 };
  await fs.writeFile(path.join(ctx.orchestrationHome, 'benchmarks.json'), JSON.stringify([trial]));
  const scheme = { sources: [{ id: local.source, url: trial.url }] };
  const snapshot = await smartSnapshot(ctx, scheme);
  const { read, write, benchmarks } = routeEvidence(snapshot, agy, ['review']);
  assert.equal(read.n, 0);
  assert.equal(write.n, 1);
  assert.equal(write.effort.low.p50s, 12.3);
  assert.equal(write.checksFailed, 1);
  assert.deepEqual(write.tags, {});
  assert.equal(benchmarks.rewrite.passed.length, 4);
  assert.equal(routeEvidence(snapshot, { ...agy, agent: 'copilot' }).benchmarks, null);
  const qwen = routeEvidence(snapshot, local);
  assert.equal(qwen.write.session.reused.blocked, 1);
  assert.equal(qwen.benchmarks, null);
  assert.equal(qwen.calibration.editSeconds, 300);
  assert.equal(routeEvidence(await smartSnapshot(ctx, { sources: [] }), local).calibration, undefined);
  assert.doesNotMatch(JSON.stringify(snapshot), /private task/);
  const profiles = [local, agy].map(route => ({ model: route.model, routes: [route], tags: [] }));
  const brief = smartProfiles(profiles, snapshot, false);
  assert.match(brief[1].bench, /rewrite/);
  assert.doesNotMatch(JSON.stringify(brief), /private|https:|routes/);
  assert.match(smartProfiles(profiles, snapshot, true)[1].bench, /fan-out/);
});
