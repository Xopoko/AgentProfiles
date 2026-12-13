import { expect, test } from '@playwright/test';
import { executorStatus } from '../src/domain/executorStatus.js';
import { accountStatus } from '../src/domain/format.js';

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
  expect(executorStatus({ agent: 'claude-code', model: 'claude-fable-5-2' }, anthropic, quota, now).kind).toBe('exhausted');
  expect(executorStatus({ agent: 'claude-code', model: 'claude-sonnet-5-5' }, anthropic, quota, now).kind).toBe('unknown');
});

test('local source checks distinguish unavailable models and failed probes', () => {
  const strata = { vendor: 'strata', kind: 'local' };
  const claude = { agent: 'claude-code', model: 'local' };
  const copilot = { agent: 'copilot', model: 'qwen4' };
  const local = { ok: true, loaded: true };
  expect(executorStatus(copilot, strata, null, now).kind).toBe('unknown');
  expect(executorStatus(copilot, strata, { ok: false }, now).kind).toBe('offline');
  expect(executorStatus(copilot, strata, { ok: false, loaded: false }, now).kind).toBe('unavailable');
  expect(executorStatus(copilot, strata, local, now).kind).toBe('ready');
  expect(executorStatus(claude, strata, local, now, { gateway: { up: false } }).kind).toBe('offline');
  expect(executorStatus(claude, strata, local, now, { gateway: { up: true } }).kind).toBe('ready');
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
