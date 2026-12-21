import { expect, test } from '@playwright/test';
import { normalizeCatalog } from '../src/domain/normalize.js';
import { executorStatus } from '../src/domain/executorStatus.js';
import { cardRoles } from '../src/domain/routeView.js';
import { accountStatus, formatResetLabel } from '../src/domain/format.js';
import { quotaView } from '../src/domain/limits.js';
import { setLanguage } from '../src/i18n/index.js';

test.beforeAll(() => setLanguage('ru'));
test.afterAll(() => setLanguage('en'));

const now = Date.parse('2026-12-12T12:00:00Z');
const future = '2026-12-13T14:00:00Z';
const past = '2026-12-11T14:00:00Z';
const codex = { agent: 'codex', model: 'gpt-6.2-sol' };
const openai = { vendor: 'openai', kind: 'subscription' };
const healthy = { ok: true, windows: [{ name: 'week', usedPercent: 12, resetsAt: future }] };

test('switches and missing sources take precedence over a healthy account', () => {
  expect(executorStatus({ ...codex, off: true }, openai, healthy, now).kind).toBe('disabled');
  expect(executorStatus(codex, { ...openai, off: true }, healthy, now).kind).toBe('disabled');
  expect(executorStatus(codex, openai, healthy, now, { subagentsEnabled: false }).kind).toBe('disabled');
  expect(executorStatus(codex, null, healthy, now).kind).toBe('unavailable');
});

test('an active exhaustion mark survives a failed usage probe and expires', () => {
  expect(executorStatus(codex, openai, { ok: false, exhaustedUntil: future }, now).kind).toBe('exhausted');
  expect(executorStatus(codex, openai, { ...healthy, exhaustedUntil: past }, now).kind).toBe('ready');
});

test('only an active full window signals exhaustion', () => {
  const windows = [
    { name: '5h', usedPercent: 100, resetsAt: past },
    { name: 'week', usedPercent: 99.9, resetsAt: future },
  ];
  expect(executorStatus(codex, openai, { ok: true, windows }, now).kind).toBe('ready');
  expect(executorStatus(codex, openai, { ok: true, windows: [windows[0]] }, now).kind).toBe('unknown');
  windows[1].usedPercent = 100;
  expect(executorStatus(codex, openai, { ok: true, windows }, now).kind).toBe('exhausted');
});

test('an empty cloud probe is unknown and an unlimited plan is ready', () => {
  expect(executorStatus(codex, openai, undefined, now).kind).toBe('unknown');
  expect(executorStatus(codex, openai, { ok: false, error: 'Ошибка запроса' }, now).kind).toBe('unknown');
  expect(executorStatus(codex, openai, { ok: true, windows: [] }, now).kind).toBe('unknown');
  const subscription = { vendor: 'github', kind: 'subscription' };
  const copilot = { agent: 'copilot', model: 'auto' };
  const unlimited = { ok: true, windows: [{ name: 'month', unlimited: true, remaining: 0, resetsAt: past }] };
  const rounded = { ok: true, windows: [{ name: 'month', usedPercent: 100, remaining: 1 }] };
  expect(executorStatus(copilot, subscription, unlimited, now).kind).toBe('ready');
  expect(executorStatus(copilot, subscription, rounded, now).kind).toBe('ready');
});

test('Antigravity uses the quota group for its configured model', () => {
  const google = { vendor: 'google', kind: 'subscription' };
  const quota = {
    ok: true,
    windows: [
      { name: 'week', usedPercent: 35, resetsAt: future },
      { name: 'week', group: 'Claude and GPT models', usedPercent: 100, resetsAt: future },
    ],
  };
  expect(executorStatus({ agent: 'antigravity', model: 'gemini-4-neon-high' }, google, quota, now).kind).toBe('ready');
  expect(executorStatus({ agent: 'antigravity', model: 'claude-sonnet-5-5' }, google, quota, now).kind).toBe('exhausted');
});

test('a model-specific Claude limit applies to that model even without account usage', () => {
  const anthropic = { vendor: 'anthropic', kind: 'subscription' };
  const quota = { ok: false, models: { 'claude-fable-5-2': { exhaustedUntil: future } } };
  expect(executorStatus({ agent: 'claude-code', model: 'claude-fable-5-2' }, anthropic, quota, now))
    .toMatchObject({ kind: 'exhausted', reason: 'model-exhausted' });
  expect(executorStatus({ agent: 'claude-code', model: 'claude-sonnet-5-5' }, anthropic, quota, now).kind).toBe('unknown');
});

test('local source checks distinguish unavailable models and failed probes', () => {
  const strata = { vendor: 'strata', kind: 'local' };
  const claude = { agent: 'claude-code', model: 'local' };
  const copilot = { agent: 'copilot', model: 'qwen4' };
  const local = { ok: true, loaded: true };
  expect(executorStatus(copilot, strata, null, now).kind).toBe('unknown');
  expect(executorStatus(copilot, strata, { ok: false }, now).kind).toBe('offline');
  const unloaded = executorStatus(copilot, strata, { ok: false, loaded: false }, now);
  expect(unloaded.kind).toBe('unavailable');
  const roles = cardRoles([{ executor: { ...copilot, id: 'local' }, source: strata, state: unloaded }]);
  expect(roles.get('local')).toMatchObject({ label: 'Недоступен', say: 'локальная модель не загружена' });
  expect(executorStatus(copilot, strata, local, now).kind).toBe('ready');
  expect(executorStatus(claude, strata, local, now, { gateway: { up: false } }).kind).toBe('offline');
  expect(executorStatus(claude, strata, local, now, { gateway: { up: true } }).kind).toBe('ready');
});

test('a reset in a few seconds is never shown as zero minutes', () => {
  expect(formatResetLabel(now + 10000, now)).toBe('скоро');
});

test('only the affected Antigravity pool or protected account is unavailable', () => {
  const agy = { agent: 'antigravity', model: 'gemini-4-neon-high' };
  const google = { vendor: 'google', kind: 'subscription' };
  const status = { ...healthy, quotaGroups: { gemini: { exhaustedUntil: future } } };
  expect(executorStatus(agy, google, status, now).kind).toBe('exhausted');
  const reserve = { blocked: true, percent: 20, reason: 'threshold', resetsAt: future };
  expect(executorStatus(codex, openai, { ...healthy, reserve }, now).kind).toBe('reserved');
  expect(executorStatus(codex, openai, { ...healthy, reserve: { ...reserve, resetsAt: past } }, now).kind).toBe('unknown');
});

test('agents and pairings the routers skip are never ready', () => {
  const ollama = { vendor: 'ollama', kind: 'local' };
  expect(executorStatus({ agent: 'opencode', model: 'qwen4' }, ollama, { ok: true, loaded: true }, now).kind).toBe('unavailable');
  const router = { vendor: 'openrouter', kind: 'api' };
  expect(executorStatus(codex, router, healthy, now).kind).toBe('unavailable');
});

test('an exhaustion mark on another source of the account blocks this one', () => {
  const statuses = {
    a: { ...healthy, reserve: { accountSources: ['a', 'b'] } },
    b: { ok: false, exhaustedUntil: future, reserve: { accountSources: ['a', 'b'] } },
  };
  expect(executorStatus(codex, openai, statuses.a, now).kind).toBe('ready');
  expect(executorStatus(codex, openai, statuses.a, now, { statuses }).kind).toBe('exhausted');
  expect(accountStatus({ id: 'a', ...openai }, statuses).exhaustedUntil).toBe(new Date(future).toISOString());
});

test('a missing agent, a blocking account problem and a guessed reset are told apart', () => {
  const github = { id: 'gh', vendor: 'github', kind: 'subscription' };
  const card = { agent: 'copilot', model: 'gpt-6.2-sol' };
  const catalog = { agents: [{ id: 'codex', installed: true }, { id: 'copilot', installed: false }] };
  expect(executorStatus(card, github, healthy, now, { catalog })).toMatchObject({ kind: 'missing', reason: 'agent-missing' });
  expect(executorStatus(card, github, healthy, now, { catalog: normalizeCatalog(null) }).kind).toBe('ready');
  const emptyMachine = normalizeCatalog({ agents: { copilot: { installed: false } } });
  expect(executorStatus(card, github, healthy, now, { catalog: emptyMachine }).kind).toBe('missing');
  expect(executorStatus(codex, openai, { ok: false, problem: 'not-logged-in', error: 'Войдите в Codex' }, now))
    .toMatchObject({ kind: 'blocked', label: 'Нужен вход', title: 'Войдите в Codex' });
  expect(executorStatus(codex, openai, { ok: false, problem: 'timeout' }, now)).toMatchObject({ kind: 'unknown', title: 'Не ответил вовремя' });
  const guessed = { ...healthy, exhaustedUntil: future, exhaustedEstimated: true };
  expect(executorStatus(codex, { id: 'a', ...openai }, guessed, now)).toMatchObject({ kind: 'exhausted', estimated: true });
  expect(executorStatus({ agent: 'claude-code', model: 'claude-opus-5-6' }, { vendor: 'openrouter', kind: 'api' }, healthy, now))
    .toMatchObject({ kind: 'unavailable', reason: 'unsupported-source' });
});

test('limits say what is wrong with a reading instead of a bare «unknown»', () => {
  const strata = { id: 's', vendor: 'strata', kind: 'local' };
  const qwen = { agent: 'copilot', model: 'qwen4' };
  expect(quotaView(qwen, strata, { s: { ok: true, model: 'llama5-70b', family: 'llama5' } }, now))
    .toMatchObject({ kind: 'other-model', tone: 'warn' });
  expect(quotaView(qwen, strata, { s: { ok: true, model: 'custom-model-35b', family: 'qwen4' } }, now).kind).toBe('local');
  expect(quotaView(qwen, strata, { s: { ok: false, error: 'ECONNREFUSED' } }, now).kind).toBe('offline');
  const account = { id: 'o', ...openai };
  expect(quotaView(codex, account, { o: { ok: false, problem: 'key-missing' } }, now))
    .toMatchObject({ kind: 'problem', label: 'Нет ключа', tone: 'danger' });
  expect(quotaView(codex, account, { o: { ok: false, problem: 'usage-not-reported' } }, now))
    .toMatchObject({ kind: 'problem', label: 'Остаток не сообщается', tone: 'muted' });
  expect(quotaView(codex, account, { o: { ...healthy, problem: 'stale' } }, now))
    .toMatchObject({ kind: 'windows', note: 'Данные устарели', noteTone: 'warn' });
  expect(quotaView(codex, account, { o: { ok: false, exhaustedUntil: future, exhaustedEstimated: true } }, now))
    .toMatchObject({ kind: 'exhausted', estimated: true });
});
