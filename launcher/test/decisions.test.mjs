import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { ACCESS_WINDOW, accessEvent, decide, filterProfiles, summarize } from '../core/decisions.mjs';
import { createContext } from '../core/paths.mjs';
import { observer } from '../decisions.mjs';

const profile = { model: 'reviewer', tags: ['review'], strong: 'Checks', avoid: 'Editing' };
const response = (choice = 'p1') => Response.json({
  answers: [{ type: 'choice', choice, confidence: 0.63 }],
  usage: { input_tokens: 90, input_tokens_details: { cached_tokens: 8 } },
});

test('filter respects shared local capacity, own lease, alternate routes and prior access failures', () => {
  const scheme = {
    sources: [{ id: 'local', kind: 'local' }, { id: 'cloud' }, { id: 'backup' }],
    subagents: { localLimit: 1, modelLimits: { 'gemini-example': 1 } },
  };
  const remote = { model: 'gemini-example-high', source: 'cloud' };
  const local = { model: 'small', source: 'local' };
  const assigned = [{ model: remote.model }, { model: local.model }, profile];
  const active = [{ ...assigned[0], routes: [remote] }, { ...assigned[1], routes: [local] }];
  const now = 2 * ACCESS_WINDOW;
  const rec = { ...remote, model: 'gemini-example-low', startedMs: now, status: 'running' };
  const slots = new Map([[null, 1], ['gemini-example', 1]]);
  const select = (...events) => filterProfiles(rec, scheme, assigned, active, slots, events);
  assert.deepEqual(select().profiles, [assigned[0]]);
  assert.deepEqual(select().excluded.map(e => e.reason), ['busy', 'unavailable']);
  const denied = accessEvent({ ...rec, status: 'failed', finishedMs: now - 2, failure: 'request failed (code 403)' });
  assert.equal(select(denied).excluded[0].reason, 'access');
  assert.equal(select(denied, { ...denied, at: now + 1, denied: false }).profiles.length, 0);
  assert.equal(select(denied, accessEvent({ ...rec, status: 'completed', finishedMs: now - 1 })).profiles.length, 1);
  assert.equal(select({ ...denied, at: now - ACCESS_WINDOW - 1 }).profiles.length, 1);
  active[0].routes.push({ ...remote, source: 'backup' });
  assert.equal(select(denied).profiles.length, 1);
  Object.assign(rec, local);
  assert.deepEqual(select().profiles, [assigned[1]]);
});

test('only choices from the offered set count, failures and sensitive input stay out of agreement', async () => {
  let requests = 0;
  const call = (reply, task = 'task', cards = [profile]) => decide({
    fetch: async () => { requests++; return reply; },
  }, 'key', task, false, cards);
  assert.deepEqual(await call(null, 'task', []), { status: 'unavailable' });
  assert.deepEqual(await call(null, 'TOKEN=123456789'), { status: 'sensitive' });
  assert.deepEqual(await call(null, 'test', [{ ...profile, strong: 'Bearer 123456789' }]), { status: 'sensitive' });
  assert.equal(requests, 0);
  assert.equal((await call(response('p2'))).status, 'invalid');
  assert.equal((await call(Response.json({ answers: [{ type: 'refusal' }] }))).status, 'refusal');
  assert.equal((await call(new Response('private failure', { status: 429 }))).status, 'http-429');
  assert.equal((await call(response('abstain'))).model, null);
  let sent;
  const failure = await decide({ fetch: async (_url, opts) => {
    sent = JSON.parse(JSON.parse(opts.body).input);
    throw new Error('private network details');
  } }, 'key', 'a'.repeat(6100), false, [profile]);
  assert.equal(failure.status, 'request-error');
  assert.doesNotMatch(JSON.stringify(failure), /private/);
  assert.deepEqual(sent, { assignment: 'a'.repeat(6000), access: 'workspace write' });
  const a = { primary: 'gemini-example-low', available: ['gemini-example-high'], nonDefault: true,
    v1: null, v2: 'other', decision: { status: 'ok', model: 'gemini-example-high', confidence: .7, ms: 12 } };
  const b = { ...a, primary: 'other', nonDefault: false, v1: 'gemini-example-low', v2: null };
  const stats = summarize([a, b, { ...a, decision: { status: 'http-429' } }]);
  assert.equal(stats.compared, 2);
  assert.equal(stats.primaryUnavailable, 1);
  assert.deepEqual(stats.decisions, { calls: 2, matches: 1, abstained: 0, nonDefaultMatches: 1, switches: 1 });
  assert.equal(stats.confident.calls, 0);
  assert.deepEqual(stats.decisionsVsV1, { bothChose: 1, matches: 1 });
  assert.deepEqual(stats.decisionsVsV2, { bothChose: 1, matches: 0 });
});

test('observe new Smart pairs once, freeze first availability and send only the original assignment', async t => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'decisions-'));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const requests = [];
  const now = Date.now() - 1000;
  const ctx = createContext({ home, env: {}, now: () => now, fetch: async (url, opts) => {
    requests.push({ url, opts });
    return response();
  } });
  const dir = ctx.orchestrationReportsDir;
  await fs.mkdir(dir, { recursive: true });
  const target = path.join(ctx.orchestrationHome, 'decisions');
  let snapshots = 0;
  const observe = () => observer(ctx, 'secret', async () => {
    snapshots++;
    return { profiles: [profile], excluded: [{ model: 'unavailable', reason: 'busy' }] };
  });
  const monitor = await observe();
  const task = '確認してください\n## Task\nxxx';
  const report = async (id, { started = now, mode = 'smart', paired = true } = {}) => {
    const selection = { mode, requestedModel: 'leader', reason: 'private explanation' };
    const prediction = { model: null, defaulted: false, reason: 'unknown' };
    await fs.writeFile(path.join(dir, id + '.md'), [
      '# Example subagent ' + id, '- Orchestrator: codex', '- Status: running', '- Model: replacement',
      '- Started: ' + new Date(started).toISOString(), '- Read only: true', '- Routing: ' + JSON.stringify({ selection }),
      ...(paired ? ['- Comparison: ' + JSON.stringify({ ...prediction, version: 1 }),
        '- Comparison v2: ' + JSON.stringify({ ...prediction, version: 2, fallback: 'other' })] : []),
      '', '## Task', '', task, '', '## Answer', '', 'private answer',
    ].join('\r\n'));
    await fs.utimes(path.join(dir, id + '.md'), new Date(now), new Date(now));
  };
  await report('11111111', { started: now - 1 });
  await report('22222222', { mode: 'explicit' });
  await report('33333333', { paired: false });
  await monitor.scan();
  assert.equal(snapshots, 1);
  assert.equal(requests.length, 0);
  await report('33333333');
  await monitor.scan();
  await monitor.drain();
  await report('44444444');
  await fs.writeFile(path.join(target, '44444444-' + now + '.json'), '{');
  const again = await observe();
  await again.scan();
  await again.drain();
  assert.equal(snapshots, 1);
  assert.equal(requests.length, 1);
  const [{ url, opts }] = requests;
  assert.equal(url, 'https://api.openai.com/v1/decisions');
  assert.equal(opts.redirect, 'error');
  const body = JSON.parse(opts.body);
  assert.deepEqual(JSON.parse(body.input), { access: 'read only', assignment: task });
  assert.doesNotMatch(opts.body, /leader|replacement|unavailable|private|secret/);
  const raw = await fs.readFile(path.join(target, '33333333-' + now + '.json'), 'utf8');
  assert.doesNotMatch(raw, /xxx|private|secret|Checks/);
  const row = JSON.parse(raw);
  assert.equal(row.primary, 'leader');
  assert.equal(row.decision.model, 'reviewer');
  assert.equal(row.nonDefault, true);
  const summary = JSON.parse(await fs.readFile(path.join(target, 'summary.json'), 'utf8'));
  assert.equal(summary.compared, 1);
  assert.equal(summary.counts.interrupted, 1);
  assert.equal(summary.tokens.cached, 8);
});
