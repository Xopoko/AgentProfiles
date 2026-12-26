import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { describe, it } from 'node:test';
import { createMcpServer } from '../mcp.mjs';

const SOL = 'gpt-6.2-sol';
const CHAT = 'aaaaaaaa-bbbb-cccc-dddd-000000000001';
const OTHER = 'aaaaaaaa-bbbb-cccc-dddd-000000000002';

// Jobs named hold* run until release(). Everything else finishes at once.
async function harness(t, { limit = 1, chat = CHAT } = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'orch-batches-'));
  await fs.mkdir(path.join(dir, 'app'));
  const scheme = {
    version: 2,
    sources: [{ id: 'openai', kind: 'subscription', vendor: 'openai', name: 'Codex' }],
    subagents: {
      economy: true, sandbox: 'workspace-write', modelLimits: { [SOL]: limit },
      levels: [{ id: 'l1', executors: [{ id: 'sol', agent: 'codex', source: 'openai', model: SOL }] }],
    },
  };
  const turns = [];
  let gate = Promise.withResolvers();
  let input;
  let server;
  let nextId = 0;
  const pending = new Map();
  const connect = () => {
    input = new PassThrough();
    const output = new PassThrough();
    server = createMcpServer({ input, output, env: {}, managerOpts: {
      home: dir, defaultCwd: dir, env: { USERPROFILE: dir }, scheme,
      customRunner: async (_, opts) => {
        turns.push(opts);
        const threadId = opts.threadId ?? `thread-${turns.length}`;
        opts.onProgress({ threadId });
        if (opts.prompt.startsWith('hold')) {
          const stopped = Promise.withResolvers();
          opts.signal.addEventListener('abort', () => stopped.reject(new Error('stopped')), { once: true });
          await Promise.race([gate.promise, stopped.promise]);
        }
        return { answer: `done ${opts.prompt}`, threadId, isComplete: true };
      },
    } });
    let buffer = '';
    output.on('data', chunk => {
      const lines = (buffer + chunk).split('\n');
      buffer = lines.pop();
      for (const line of lines.filter(Boolean)) {
        const message = JSON.parse(line);
        pending.get(message.id)?.(message.result);
        pending.delete(message.id);
      }
    });
    server.start();
  };
  connect();
  t.after(async () => {
    await server.shutdown();
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  });
  const send = (name, args, thread_id = chat) => {
    const id = ++nextId;
    const result = new Promise(resolve => pending.set(id, resolve));
    input.write(JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args,
      _meta: { 'x-codex-turn-metadata': { thread_id, sandbox_mode: 'danger-full-access' } } } }) + '\n');
    return { id, result };
  };
  const call = async (name, args, thread) => {
    const result = await send(name, args, thread).result;
    if (result.isError) throw new Error(result.content[0].text);
    return JSON.parse(result.content[0].text);
  };
  return {
    dir, scheme, turns, send, call,
    cancel: requestId => input.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId } }) + '\n'),
    prompts: () => turns.map(turn => turn.prompt),
    rows: async id => (await call('agent_list', { batch: id })).batch.jobs,
    release: (forever = false) => { gate.resolve(); if (!forever) gate = Promise.withResolvers(); },
    restart: async () => { await server.shutdown(); connect(); },
    ledger: async id => {
      const files = await fs.readdir(dir, { recursive: true });
      return path.join(dir, files.find(f => f.endsWith(`batch-${id}.json`)));
    },
  };
}

const jobs = (...tasks) => tasks.map(task => ({ task, effort: 'low' }));
async function until(check) {
  for (let i = 0; i < 500; i++) {
    if (await check()) return;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.fail('condition was not reached');
}

describe('batch tracking', { timeout: 60_000 }, () => {
  for (const chat of [CHAT, null]) it(`retries only the jobs a limit kept from starting (${chat ? 'saved' : 'in memory'})`, async t => {
    const h = await harness(t, { chat });
    const first = await h.call('agent_start', { cwd: 'app', wait_sec: 0, jobs: jobs('hold a', 'hold b', 'hold c') });
    const { id, cwd, not_started, next } = first.batch;
    const started = first.agents.findIndex(a => a.id);
    const refused = [0, 1, 2].filter(i => i !== started);
    assert.equal(cwd, path.join(h.dir, 'app'));
    assert.deepEqual(not_started, { limit: refused });
    assert.ok(next.includes(id));
    const held = first.agents[started].id;
    const rows = await h.rows(id);
    assert.deepEqual(rows.map(r => r.job), [0, 1, 2]);
    assert.equal(rows[started].id, held);
    for (const i of refused) assert.deepEqual([rows[i].status, rows[i].reason], ['not_started', 'limit']);
    h.release(true);
    await h.call('agent_wait', { ids: [held] });

    const retried = await h.call('agent_start', { retry_batch: id, slot_wait_sec: 20 });
    assert.deepEqual(retried.batch, { id, cwd, jobs: refused });
    assert.deepEqual(retried.agents.map(a => a.status), ['completed', 'completed']);
    assert.deepEqual(h.prompts().sort(), ['hold a', 'hold b', 'hold c']);
    assert.ok(h.turns.every(turn => turn.cwd === cwd));

    const again = await h.call('agent_start', { retry_batch: id });
    assert.deepEqual([again.agents, again.batch.jobs], [[], []]);
    assert.equal(h.turns.length, 3);
    const done = await h.rows(id);
    assert.ok(done.every(r => r.status === 'completed' && r.id && r.thread_id && !r.unread));
  });

  it('starts waiting jobs within one call as slots free up', async t => {
    const h = await harness(t);
    const { agents, batch } = await h.call('agent_read', { task: 'check', effort: 'low', parts: ['a', 'b', 'c', 'd'], wait_sec: 20, slot_wait_sec: 20 });
    assert.deepEqual(agents.map(a => a.answer), ['a', 'b', 'c', 'd'].map(p => `done check\n${p}`));
    assert.equal(batch.not_started, undefined);
    assert.equal(h.turns.length, 4);
    assert.ok(h.turns.every(turn => turn.readOnly));
  });

  it('launches nothing after the slot wait is cancelled or expires', async t => {
    const h = await harness(t);
    const blocker = await h.call('agent_start', { task: 'hold', effort: 'low' });
    const wait = h.send('agent_start', { jobs: jobs('a', 'b'), slot_wait_sec: 60 });
    let open;
    await until(async () => {
      open = (await h.call('agent_list', { context: true })).batches?.[0];
      return open && (await h.rows(open.id)).every(r => r.status === 'waiting');
    });
    // Another retry must not take over jobs that are still waiting.
    assert.deepEqual((await h.call('agent_start', { retry_batch: open.id })).agents, []);
    h.cancel(wait.id);
    await wait.result;
    const refused = await h.call('agent_start', { retry_batch: open.id, slot_wait_sec: 0.05 });
    assert.deepEqual(refused.batch.not_started, { limit: [0, 1] });
    h.release();
    await h.call('agent_wait', { ids: [blocker.id] });
    await new Promise(resolve => setTimeout(resolve, 1200));
    assert.deepEqual(h.prompts(), ['hold']);
  });

  it('finds the batch after a restart and never repeats an interrupted job', async t => {
    const h = await harness(t);
    const { batch, agents } = await h.call('agent_start', { cwd: 'app', wait_sec: 0,
      jobs: jobs('hold private-text\nsecond line', 'hold private-text\nsecond line') });
    const started = agents.findIndex(a => a.id);
    const file = await h.ledger(batch.id);
    const saved = JSON.parse(await fs.readFile(file, 'utf8'));
    // Only the unstarted job keeps its full text here.
    assert.deepEqual(saved.jobs.map(p => Boolean(p.job)), [0, 1].map(i => i !== started));
    if (process.platform !== 'win32') assert.equal((await fs.stat(file)).mode & 0o077, 0);
    await h.restart();
    assert.equal(h.turns.length, 1);

    const { batches } = await h.call('agent_list', { checkpoint_only: true });
    assert.deepEqual(batches, [{ id: batch.id, cwd: batch.cwd, not_started: { limit: [1 - started] }, total: 2 }]);
    const rows = await h.rows(batch.id);
    assert.deepEqual([rows[started].status, rows[started].id], ['cut off', agents[started].id]);
    assert.equal(rows[started].thread_id, 'thread-1');

    const retry = { retry_batch: batch.id, wait_sec: 0 };
    const both = await Promise.all([h.call('agent_start', retry), h.call('agent_start', retry)]);
    assert.equal(both.flatMap(r => r.agents).length, 1);
    assert.equal(h.turns.length, 2);
    assert.equal(h.turns[1].cwd, batch.cwd);
    await assert.rejects(h.call('agent_list', { batch: batch.id }, OTHER), /Unknown/);
    await assert.rejects(h.call('agent_start', { retry_batch: batch.id }, OTHER), /Unknown/);
  });

  it('trusts agent records over a ledger left by a crash and respects a live owner', async t => {
    const h = await harness(t, { limit: 4 });
    const { batch } = await h.call('agent_start', { jobs: jobs('a', 'b') });
    const file = await h.ledger(batch.id);
    const child = spawn(process.execPath, ['-e', 'process.stdin.resume()'], { stdio: ['pipe', 'ignore', 'ignore'] });
    t.after(() => child.kill());
    // The process died after launching a and b but before recording it. It never reached c.
    const crash = async pid => {
      const data = JSON.parse(await fs.readFile(file, 'utf8'));
      const claim = { pid, token: 'gone', at: Date.now() };
      data.jobs = ['a', 'b', 'c'].map(task => ({ state: 'starting', name: task, claim, job: { task, effort: 'low' } }));
      await fs.writeFile(file, JSON.stringify(data));
    };
    await crash(child.pid);
    assert.deepEqual((await h.rows(batch.id)).map(r => r.status), ['completed', 'completed', 'starting']);
    assert.deepEqual((await h.call('agent_start', { retry_batch: batch.id })).agents, []);
    const exited = new Promise(resolve => child.once('exit', resolve));
    child.kill();
    await exited;
    await h.restart();
    assert.equal((await h.rows(batch.id))[2].reason, 'interrupted');
    const { agents } = await h.call('agent_start', { retry_batch: batch.id });
    assert.deepEqual(agents.map(a => a.answer), ['done c']);
    assert.deepEqual(h.prompts().sort(), ['a', 'b', 'c']);
  });

  it('retries a refused follow-up in its own session and marks a discarded one', async t => {
    const h = await harness(t);
    const owner = await h.call('agent_start', { task: 'build', effort: 'low', cwd: 'app', wait_sec: 10 });
    const blocker = await h.call('agent_start', { task: 'hold', effort: 'low' });
    const follow = [{ id: owner.id, task: 'fix', effort: 'low' }];
    const { batch } = await h.call('agent_start', { jobs: follow });
    assert.deepEqual(batch.not_started, { limit: [0] });
    h.release();
    await h.call('agent_wait', { ids: [blocker.id] });
    const { agents } = await h.call('agent_start', { retry_batch: batch.id });
    assert.deepEqual([agents[0].id, h.turns.at(-1).threadId], [owner.id, 'thread-1']);
    assert.equal((await h.rows(batch.id))[0].cwd, path.join(h.dir, 'app'));

    const busy = await h.call('agent_start', { task: 'hold', effort: 'low' });
    const queued = await h.call('agent_start', { jobs: [{ id: busy.id, task: 'later', effort: 'low' }], wait_sec: 0 });
    assert.equal((await h.rows(queued.batch.id))[0].status, 'queued');
    await h.call('agent_stop', { id: busy.id });
    assert.equal((await h.rows(queued.batch.id))[0].status, 'dropped');
    assert.deepEqual((await h.call('agent_start', { retry_batch: queued.batch.id })).agents, []);
    assert.ok(!h.prompts().includes('later'));
  });

  it('keeps access, cwd and settings checks on a retry', async t => {
    const h = await harness(t);
    const blocker = await h.call('agent_start', { task: 'hold', effort: 'low' });
    const { batch } = await h.call('agent_start', { cwd: 'app',
      jobs: [...jobs('write'), { task: 'bad', effort: 'low', model: 'no-such-model', allow_model_fallback: false }] });
    assert.deepEqual(batch.not_started, { limit: [0], error: [1] });
    const retry = { retry_batch: batch.id };
    await assert.rejects(h.call('agent_read', retry), /agent_start/);
    await assert.rejects(h.call('agent_start', { ...retry, cwd: '.' }), /different cwd/);
    await assert.rejects(h.call('agent_start', { ...retry, task: 'x', effort: 'low' }), /only with/);
    await assert.rejects(h.call('agent_start', { retry_batch: '../../x' }), /Unknown/);
    await assert.rejects(h.call('agent_start', { task: 'x', effort: 'low', slot_wait_sec: 5 }), /slot_wait_sec/);
    h.release();
    await h.call('agent_wait', { ids: [blocker.id] });
    h.scheme.disabled = true;
    assert.deepEqual((await h.call('agent_start', retry)).batch.not_started, { disabled: [0], error: [1] });
    h.scheme.disabled = false;
    h.scheme.subagents.sandbox = 'read-only';
    const { agents } = await h.call('agent_start', { ...retry, cwd: 'app' });
    assert.equal(agents.length, 1);
    assert.equal(h.turns.at(-1).readOnly, true);
    assert.deepEqual(h.prompts(), ['hold', 'write']);
  });
});
