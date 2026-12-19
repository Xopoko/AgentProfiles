import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { describe, it } from 'node:test';
import { createMcpServer } from '../mcp.mjs';
import { TeamStore } from '../core/team-store.mjs';

const SOL = 'gpt-6.2-sol';
const TERRA = 'gpt-6.1-terra';
const LONG = 'LONG-ANSWER '.repeat(400);

async function harness(t, chat, sandbox_mode) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'orch-continuity-'));
  for (const sub of ['app', 'other']) await fs.mkdir(path.join(dir, sub));
  const executor = (id, model) => ({ id, agent: 'codex', source: 'openai', model });
  const scheme = {
    version: 2,
    sources: [{ id: 'openai', kind: 'subscription', vendor: 'openai', name: 'Codex' }],
    subagents: {
      economy: true, sandbox: 'workspace-write',
      levels: [{ id: 'l1', executors: [executor('sol', SOL), executor('terra', TERRA)] }],
    },
  };
  const turns = [];
  let threads = 0;
  let input;
  let server;
  const pending = new Map();
  const connect = () => {
    input = new PassThrough();
    const output = new PassThrough();
    server = createMcpServer({ input, output, env: {}, managerOpts: {
      home: dir, defaultCwd: dir, env: { USERPROFILE: dir }, scheme,
      customRunner: async (_, opts) => {
        // A resumed turn keeps its thread, a fresh session always gets a new one.
        const threadId = opts.threadId ?? `thread-${++threads}`;
        turns.push({ ...opts, resumedFrom: opts.threadId, ranOn: threadId });
        if (opts.prompt.includes('HANG')) {
          await new Promise((_, reject) => opts.signal.addEventListener('abort', () => reject(new Error('stopped')), { once: true }));
        }
        const reported = opts.prompt.includes('LOST') ? undefined : opts.prompt.includes('SWAP') ? 'foreign' : threadId;
        if (reported) opts.onProgress?.({ threadId: reported });
        return { answer: LONG + opts.prompt, profile: 'standard', threadId: reported, isComplete: true };
      },
    } });
    let buffer = '';
    output.on('data', (chunk) => {
      const lines = (buffer + chunk).split('\n');
      buffer = lines.pop();
      for (const line of lines.filter(Boolean)) {
        const message = JSON.parse(line);
        pending.get(message.id)?.(message);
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
  // A new server shares only the home directory with the previous one.
  const restart = async (nextChat = chat) => {
    await server.shutdown();
    chat = nextChat;
    connect();
  };
  let nextId = 0;
  const text = async (name, args) => {
    const { result, error } = await new Promise((resolve) => {
      pending.set(++nextId, resolve);
      input.write(JSON.stringify({
        jsonrpc: '2.0', id: nextId, method: 'tools/call', params: {
          name, arguments: args,
          ...(chat && { _meta: { 'x-codex-turn-metadata': JSON.stringify({ thread_id: chat, sandbox_mode }) } }),
        },
      }) + '\n');
    });
    if (error) throw new Error(error.message);
    if (result.isError) throw new Error(result.content[0].text);
    return result.content[0].text;
  };
  const call = async (name, args) => JSON.parse(await text(name, args));
  const run = (name, args) => call(name, { effort: 'low', wait_sec: 10, ...args });
  const batch = async (name, args) => (await call(name, { wait_sec: 10, ...args })).agents;
  const turnOf = word => turns.find(turn => turn.prompt.includes(word));
  return { dir, scheme, turns, text, call, run, batch, turnOf, restart };
}

describe('session continuity over MCP', { timeout: 30_000 }, () => {
  it('continues a single writer by id without allowing access or model overrides', async t => {
    const { run, turns } = await harness(t);
    const { id } = await run('agent_start', { task: 'BUILD' });
    const next = { id, task: 'REPAIR', phase: 'fix' };
    await assert.rejects(run('agent_start', { ...next, model: TERRA }), /overrides/);
    await assert.rejects(run('agent_start', { ...next, read_only: true }), /overrides/);
    assert.equal((await run('agent_start', next)).id, id);
    assert.equal(turns.length, 2);
    assert.equal(turns[1].resumedFrom, turns[0].ranOn);
  });

  it('mixes follow-ups with new jobs and reports a short team context', async t => {
    const { turns, text, run, batch, turnOf } = await harness(t);
    const writer = await run('agent_start', { task: 'BUILD', name: 'Writer', cwd: 'app', phase: 'develop' });
    const reader = await run('agent_read', { task: 'INSPECT', name: 'Reader', cwd: 'app', phase: 'review' });

    const agents = await batch('agent_start', {
      cwd: 'app', checkpoint: '  API frozen, verify next  ',
      jobs: [
        { task: 'FRESH', effort: 'low', name: 'Fresh', phase: 'test', read_only: true },
        { id: writer.id, task: 'REPAIR', effort: 'high', phase: 'fix' },
        { id: reader.id, task: 'RECHECK', effort: 'low', phase: 'verify' },
      ],
    });
    assert.deepEqual(agents.map(a => a.status), ['completed', 'completed', 'completed']);
    assert.deepEqual(agents.slice(1).map(a => a.id), [writer.id, reader.id]);
    assert.ok(![writer.id, reader.id].includes(agents[0].id));
    assert.equal(turns.length, 5);
    assert.equal(turnOf('REPAIR').resumedFrom, turnOf('BUILD').ranOn);
    assert.equal(turnOf('RECHECK').resumedFrom, turnOf('INSPECT').ranOn);
    assert.ok(!turnOf('FRESH').resumedFrom);
    assert.equal(turnOf('REPAIR').effort, 'high');
    assert.deepEqual(['FRESH', 'REPAIR', 'RECHECK'].map(w => turnOf(w).readOnly), [true, false, true]);

    const raw = await text('agent_list', { context: true });
    const context = JSON.parse(raw);
    assert.equal(context.checkpoint, 'API frozen, verify next');
    const seen = new Map(context.agents.map(a => [a.id, [a.phase, a.turns]]));
    assert.equal(seen.size, 3);
    assert.deepEqual(agents.map(a => seen.get(a.id)), [['test', 1], ['fix', 2], ['verify', 2]]);
    assert.ok(!raw.includes(LONG));
    assert.ok(raw.length < LONG.length, `context is ${raw.length} characters`);
  });

  it('refuses a writer from agent_read and any session from another cwd', async t => {
    const { dir, turns, run, batch, turnOf } = await harness(t);
    const writer = await run('agent_start', { task: 'BUILD', cwd: 'app', phase: 'develop' });
    const reader = await run('agent_read', { task: 'INSPECT', cwd: 'app' });
    const resume = (id, task) => ({ id, task, effort: 'low', phase: 'fix' });

    const mixed = await batch('agent_read', {
      cwd: 'app', jobs: [resume(writer.id, 'ESCALATE'), { task: 'ALLOWED', effort: 'low' }],
    });
    assert.deepEqual(mixed.map(a => a.status), ['failed', 'completed']);
    assert.match(mixed[0].error, /read-only/);
    await assert.rejects(run('agent_read', { id: writer.id, task: 'ESCALATE' }), /read-only/);

    const foreign = await batch('agent_start', {
      cwd: 'other', jobs: [resume(writer.id, 'FOREIGN'), resume(reader.id, 'FOREIGN')],
    });
    assert.deepEqual(foreign.map(a => a.status), ['failed', 'failed']);
    for (const { error } of foreign) assert.match(error, /cwd|director|workspace/i);
    await assert.rejects(run('agent_read', { id: reader.id, task: 'FOREIGN', cwd: 'other' }));
    assert.equal(turns.length, 3);
    assert.ok(!turnOf('ESCALATE') && !turnOf('FOREIGN'));

    // A refusal must leave the session usable, including through an absolute path.
    const [again] = await batch('agent_start', {
      cwd: path.join(dir, 'app'), jobs: [resume(writer.id, 'REPAIR')],
    });
    assert.deepEqual([again.id, again.status], [writer.id, 'completed']);
    assert.equal(turnOf('REPAIR').resumedFrom, turnOf('BUILD').ranOn);
  });

  const owner = { name: 'API', cwd: 'app', model: SOL };

  it('keeps separate results when a batch shares an owner name or reserves an id', async t => {
    const { run, batch, turnOf } = await harness(t);
    const first = await run('agent_start', { ...owner, phase: 'develop', task: 'BUILD' });
    const task = { name: 'API', effort: 'low', phase: 'fix', task: 'EDIT' };
    const pair = await batch('agent_start', { cwd: 'app', jobs: [
      { id: first.id, effort: 'medium', task: 'CONTINUE' }, task,
    ] });
    assert.equal(pair[0].id, first.id);
    assert.notEqual(pair[1].id, first.id);
    assert.ok(!turnOf('EDIT').resumedFrom);
    const pieces = await batch('agent_start', { ...task, cwd: 'app', parts: ['alpha', 'beta'] });
    assert.notEqual(pieces[0].id, pieces[1].id);
  });

  it('reuses the developer for a fix with the same explicit name and cwd', async t => {
    const { call, run, turnOf } = await harness(t);
    const first = await run('agent_start', { ...owner, task: 'BUILD', phase: 'develop' });
    const fix = await run('agent_start', { ...owner, task: 'REPAIR', phase: 'fix' });
    assert.equal(fix.id, first.id);
    assert.equal(turnOf('REPAIR').resumedFrom, turnOf('BUILD').ranOn);
    const { agents } = await call('agent_list', { context: true });
    assert.deepEqual(agents.map(a => [a.id, a.phase, a.turns]), [[first.id, 'fix', 2]]);
  });

  it('compares normalized directories, including an omitted default', async t => {
    const { dir, run, turnOf } = await harness(t);
    const same = [
      ['ROOT', '.', [undefined, dir, 'app/..']],
      ['APP', 'app', ['./app/', path.join(dir, 'app'), 'other/../app']],
    ];
    for (const [name, cwd, spellings] of same) {
      const first = await run('agent_start', { ...owner, name, cwd, task: `BUILD-${name}`, phase: 'develop' });
      for (const [i, spelling] of spellings.entries()) {
        const task = `REPAIR-${name}-${i}`;
        const fix = await run('agent_start', { ...owner, name, cwd: spelling, task, phase: 'fix' });
        assert.equal(fix.id, first.id, `${name}: ${spelling}`);
        assert.equal(turnOf(task).resumedFrom, turnOf(`BUILD-${name}`).ranOn);
      }
    }
  });

  for (const tool of ['agent_start', 'agent_read']) {
    it(`${tool} never reuses a session automatically for review or develop`, async t => {
      const { turns, run } = await harness(t);
      const ids = new Set();
      for (const phase of ['develop', 'review', 'develop', 'review']) {
        ids.add((await run(tool, { ...owner, task: 'WORK', phase })).id);
      }
      assert.equal(ids.size, 4);
      assert.ok(turns.every(turn => !turn.resumedFrom));
    });
  }

  const separate = {
    'another name': { name: 'UI' },
    'no name': { name: undefined },
    'another cwd': { cwd: 'other' },
    'another model': { model: TERRA },
    'read-only access': { read_only: true },
  };
  for (const [label, change] of Object.entries(separate)) {
    it(`starts a new session for a fix with ${label}`, async t => {
      const { run, turnOf } = await harness(t);
      const first = await run('agent_start', { ...owner, task: 'BUILD', phase: 'develop' });
      const fix = await run('agent_start', { ...owner, ...change, task: 'REPAIR', phase: 'fix' });
      assert.notEqual(fix.id, first.id);
      assert.ok(!turnOf('REPAIR').resumedFrom);
    });
  }

  const CHAT = '11111111-2222-4333-8444-555555555555';
  const OTHER = '99999999-8888-4777-8666-555555555555';
  const team = async (call) => {
    const { checkpoint, agents } = await call('agent_list', { context: true });
    return { checkpoint, agents: agents.map(a => [a.id, a.phase, a.turns]) };
  };

  it('restores the checkpoint, sessions and turns of the same chat after a restart', async t => {
    const { turns, call, run, batch, turnOf, restart } = await harness(t, CHAT);
    const writer = await run('agent_start', { ...owner, task: 'BUILD', phase: 'develop', checkpoint: 'API frozen' });
    const reader = await run('agent_read', { task: 'INSPECT', name: 'Reader', cwd: 'app', phase: 'review' });
    await run('agent_message', { id: writer.id, message: 'REPAIR', phase: 'fix' });
    const before = await team(call);

    await restart();
    assert.deepEqual(await team(call), before);
    assert.deepEqual(before, {
      checkpoint: 'API frozen', agents: [[writer.id, 'fix', 2], [reader.id, 'review', 1]],
    });
    assert.equal(turns.length, 3);

    const agents = await batch('agent_start', { cwd: 'app', jobs: [
      { id: writer.id, task: 'AGAIN', effort: 'low', phase: 'integrate' },
      { id: reader.id, task: 'RECHECK', effort: 'low', phase: 'verify' },
    ] });
    assert.deepEqual(agents.map(a => [a.id, a.status]), [[writer.id, 'completed'], [reader.id, 'completed']]);
    assert.equal(turnOf('AGAIN').resumedFrom, turnOf('BUILD').ranOn);
    assert.equal(turnOf('RECHECK').resumedFrom, turnOf('INSPECT').ranOn);
    assert.deepEqual([turnOf('AGAIN').readOnly, turnOf('RECHECK').readOnly], [false, true]);

    // Turns made after one restoration must survive the next one too.
    await restart();
    assert.deepEqual(new Set((await team(call)).agents), new Set([[writer.id, 'integrate', 3], [reader.id, 'verify', 2]]));
    assert.equal(turns.length, 5);
  });

  it('reuses a restored owner by name on the first call after a restart', async t => {
    const { run, turnOf, restart } = await harness(t, CHAT);
    const first = await run('agent_start', { ...owner, task: 'BUILD', phase: 'develop' });
    await restart();
    const fix = await run('agent_start', { ...owner, task: 'REPAIR', phase: 'fix' });
    assert.equal(fix.id, first.id);
    assert.equal(turnOf('REPAIR').resumedFrom, turnOf('BUILD').ranOn);
  });

  it('does not relaunch interrupted or queued work on restoration', async t => {
    const { turns, call, run, restart } = await harness(t, CHAT);
    const done = await run('agent_start', { task: 'BUILD', phase: 'develop' });
    const { id } = await run('agent_start', { task: 'HANG', phase: 'test', wait_sec: 0 });
    await run('agent_message', { id, message: 'QUEUED', wait_sec: 0 });
    while (turns.length < 2) await new Promise(resolve => setImmediate(resolve));

    await restart();
    const { agents } = await call('agent_list', { context: true });
    assert.ok(agents.some(a => a.id === done.id));
    assert.ok(agents.every(a => a.status !== 'running'));
    await call('agent_wait', { timeout_sec: 1 });
    assert.equal(turns.length, 2);
  });

  it('keeps a chat invisible to another chat and to calls without a chat ID', async t => {
    const { turns, call, run, batch, turnOf, restart } = await harness(t, CHAT);
    const first = await run('agent_start', { ...owner, task: 'BUILD', phase: 'develop', checkpoint: 'PRIVATE' });
    for (const [label, chat] of [['OTHER', OTHER], ['NOCHAT', null]]) {
      await restart(chat);
      assert.deepEqual(await team(call), { checkpoint: undefined, agents: [] }, label);
      assert.deepEqual((await call('agent_list', { query: 'BUILD' })).agents, [], label);
      const launched = turns.length;
      const [denied] = await batch('agent_start', {
        cwd: 'app', jobs: [{ id: first.id, task: 'STEAL', effort: 'low', phase: 'fix' }],
      });
      assert.equal(denied.status, 'failed', label);
      await assert.rejects(run('agent_message', { id: first.id, message: 'STEAL' }), undefined, label);
      assert.equal(turns.length, launched, label);
      const own = await run('agent_start', { ...owner, task: label, phase: 'fix', checkpoint: label });
      assert.notEqual(own.id, first.id, label);
      assert.ok(!turnOf(label).resumedFrom, label);
    }
    await restart(CHAT);
    assert.deepEqual(await team(call), { checkpoint: 'PRIVATE', agents: [[first.id, 'develop', 1]] });
  });

  const reusable = async call => (await call('agent_list', { context: true })).agents.map(a => [a.id, a.reusable]);

  it('isolates broken records and prevents overlapping CLI sessions after an abrupt exit', async t => {
    const { dir, scheme, turns, run, call, restart } = await harness(t, CHAT);
    scheme.sources[0].unusedSetting = 'private-setting';
    const { id } = await run('agent_start', { task: 'BUILD', apple_build: true });
    const other = await run('agent_read', { task: 'REVIEW' });
    const root = path.join(dir, '.orchestration', 'teams', CHAT);
    const [workspace] = await fs.readdir(root);
    const file = path.join(root, workspace, `${id}.json`);
    const saved = await fs.readFile(file, 'utf8');
    assert.ok(!saved.includes('private-setting'));
    if (process.platform !== 'win32') assert.equal((await fs.stat(file)).mode & 0o777, 0o600);
    await fs.writeFile(path.join(root, workspace, `${other.id}.json`), '{');
    const interrupted = { ...JSON.parse(saved), status: 'running', delivered: false };
    await fs.writeFile(file, JSON.stringify({ ...interrupted, runnerPid: process.pid }));
    await restart();
    assert.deepEqual(await reusable(call), [[id, false]]);
    await assert.rejects(run('agent_message', { id, message: 'DUPLICATE' }), /still active/);
    const denied = t.mock.method(process, 'kill', () => {
      throw Object.assign(new Error('Cannot signal process'), { code: 'EPERM' });
    });
    try {
      await restart();
      assert.deepEqual(await reusable(call), [[id, false]]);
    } finally {
      denied.mock.restore();
    }
    await fs.writeFile(file, JSON.stringify(interrupted));
    await restart();
    const { agents } = await call('agent_wait', { timeout_sec: 0 });
    assert.equal(agents[0].status, 'cut off');
    assert.equal(turns.length, 2);
    await restart();
    assert.deepEqual((await call('agent_wait', { timeout_sec: 0 })).agents, []);
    await run('agent_message', { id, message: 'CHECK' });
    assert.equal(turns[2].resumedFrom, turns[0].ranOn);
    assert.equal(turns[2].appleBuild, false);
  });

  it('restores only the granted writer and invalidates its session on revocation', async t => {
    const { scheme, run, restart, turns } = await harness(t, CHAT, 'danger-full-access');
    const card = scheme.subagents.levels[0].executors[0];
    card.bypassPermissions = true;
    const { id } = await run('agent_start', { ...owner, task: 'BUILD' });
    await restart();
    await run('agent_message', { id, message: 'FIX' });
    assert.equal(turns[1].resumedFrom, turns[0].ranOn);
    delete card.bypassPermissions;
    await assert.rejects(run('agent_message', { id, message: 'CHECK' }), /sandbox changed/);
    await restart();
    await assert.rejects(run('agent_start', { id, task: 'CHECK' }), /sandbox changed/);
    await run('agent_start', { ...owner, task: 'NEW', phase: 'verify' });
    assert.deepEqual(turns.map(t => t.sandbox), ['full-access', 'full-access', 'workspace-write']);
    assert.equal(turns.at(-1).resumedFrom, null);
  });

  it('refuses a restored writer after its source, executor or sandbox changed', async t => {
    const { dir, scheme, turns, call, run, batch, restart } = await harness(t, CHAT);
    const { id } = await run('agent_start', { ...owner, task: 'BUILD', phase: 'develop' });
    const original = structuredClone(scheme);
    const changes = {
      'source home': () => { scheme.sources[0].home = path.join(dir, 'other'); },
      'executor off': () => { scheme.subagents.levels[0].executors[0].off = true; },
      'read-only sandbox': () => { scheme.subagents.sandbox = 'read-only'; },
    };
    for (const [label, change] of Object.entries(changes)) {
      change();
      await restart();
      assert.deepEqual(await reusable(call), [[id, false]], label);
      const [denied] = await batch('agent_start', { jobs: [{ id, task: 'FIX', effort: 'low', phase: 'fix' }] });
      assert.equal(denied.status, 'failed', label);
      await assert.rejects(run('agent_start', { id, task: 'FIX', phase: 'fix' }), undefined, label);
      await assert.rejects(run('agent_message', { id, message: 'FIX' }), undefined, label);
      assert.deepEqual(await reusable(call), [[id, false]], label);
      assert.equal(turns.length, 1, label);
      Object.assign(scheme, structuredClone(original));
    }
    // Restoring the settings makes the same session available again.
    await restart();
    assert.deepEqual(await reusable(call), [[id, true]]);
    await run('agent_start', { id, task: 'FIX', phase: 'fix' });
    assert.equal(turns[1].resumedFrom, turns[0].ranOn);
  });

  for (const mode of ['live', 'restored']) {
    it(`never replaces a lost or changed CLI session silently (${mode})`, async t => {
      const { turns, call, run, turnOf, restart } = await harness(t, CHAT);
      const kept = await run('agent_start', { task: 'BUILD', phase: 'develop' });
      const lost = await run('agent_start', { task: 'LOST', phase: 'develop' });
      if (mode === 'restored') await restart();
      const swapped = await run('agent_start', { id: kept.id, task: 'SWAP', phase: 'fix' });
      assert.equal(swapped.status, 'failed');
      assert.match(swapped.error, /session ID/);
      const next = await run('agent_start', { id: kept.id, task: 'NEXT', phase: 'fix' });
      assert.equal(next.status, 'completed');
      assert.equal(turnOf('NEXT').resumedFrom, turnOf('BUILD').ranOn);

      assert.deepEqual(await reusable(call), [[kept.id, true], [lost.id, false]]);
      await assert.rejects(run('agent_start', { id: lost.id, task: 'AFTER', phase: 'fix' }), /session ID/);
      assert.equal(turns.length, 4);
    });
  }

  it('searches and pages a restored history without returning it on a status check', async t => {
    const { call, run, restart, scheme } = await harness(t, CHAT);
    const owner = await run('agent_start', { name: 'Audio', task: 'Measure latency' });
    for (let i = 0; i < 10; i++) await run('agent_start', { name: `Audio ${i}`, task: 'Test playback' });
    await restart();
    const list = args => call('agent_list', args);
    for (const economy of [true, false]) {
      scheme.subagents.economy = economy;
      assert.deepEqual(await list({ full: true }), { history_count: 11, agents: [] });
      assert.deepEqual((await call('agent_wait', { full: true })).agents, []);
      assert.deepEqual((await call('agent_wait')).agents, []);
      const { agents: [hit], next_offset, total } = await list({ query: ' AUDIO ', limit: 1 });
      assert.deepEqual([hit.id, hit.thread_id, hit.report, next_offset, total], [owner.id, undefined, undefined, 1, 11]);
      const found = await list({ query: 'latency', full: true });
      assert.deepEqual(found.agents.map(a => [a.id, a.thread_id]), [[owner.id, 'thread-1']]);
      const detail = await list({ context: true, ids: [owner.id, 'missing'] });
      assert.deepEqual(detail.unknown_ids, ['missing']);
      assert.deepEqual(detail.agents.map(a => [a.id, a.reusable]), [[owner.id, true]]);
    }
    const first = await list({ context: true });
    assert.deepEqual([first.agents.length, first.next_offset, first.total], [5, 5, 11]);
    const last = await list({ context: true, offset: first.next_offset, limit: 6 });
    assert.equal(last.next_offset, undefined);
    assert.equal(last.agents.at(-1).id, owner.id);
    assert.equal(new Set([...first.agents, ...last.agents].map(a => a.id)).size, 11);
    for (const args of [{ limit: 0 }, { limit: 65 }, { offset: -1 }, { ids: [] }, { query: ' ' }, { status: 'bad' }]) {
      await assert.rejects(list(args));
    }
  });

  it('does not repeat delivered results after a restart but returns them in full by id', async t => {
    const { turns, call, run, restart } = await harness(t, CHAT);
    const seen = await run('agent_start', { task: 'BUILD', phase: 'develop' });
    const fresh = await run('agent_start', { task: 'PENDING', phase: 'test', wait_sec: 0 });
    // Listing the result does not mark it as delivered. Shutdown must flush it.
    while ((await call('agent_list')).agents.some(a => a.status === 'running')) {
      await new Promise(resolve => setImmediate(resolve));
    }
    const waitIds = async () => (await call('agent_wait', { timeout_sec: 5 })).agents.map(a => a.id);
    await restart();
    assert.deepEqual((await call('agent_list')).agents.map(a => a.id), [fresh.id]);
    assert.deepEqual((await call('agent_list', { context: true, limit: 1 })).agents.map(a => a.id), [fresh.id]);
    for (const ids of [seen.id, null, [' ']]) {
      await assert.rejects(call('agent_wait', { ids, timeout_sec: 0 }), /IDs/);
    }
    assert.deepEqual((await call('agent_wait', { ids: [], timeout_sec: 0 })).agents, []);
    assert.deepEqual(await waitIds(), [fresh.id]);
    await restart();
    assert.deepEqual(await waitIds(), []);
    const { agents } = await call('agent_wait', { ids: [seen.id, seen.id, fresh.id], full: true });
    assert.deepEqual(agents.map(a => a.answer), [LONG + 'BUILD', LONG + 'PENDING']);
    assert.equal(turns.length, 2);
  });

  it('restores a large team in stable order without sharing session grants or identities', async t => {
    const { dir, scheme, run, restart } = await harness(t, CHAT);
    const { id } = await run('agent_start', { task: 'BUILD' });
    await restart();
    const ctx = { home: dir, codexHome: path.join(dir, '.codex'), orchestrationHome: path.join(dir, '.orchestration'),
      orchestrationReportsDir: path.join(dir, 'reports') };
    const store = await TeamStore.open(ctx, CHAT, dir);
    const sample = JSON.parse(await fs.readFile(path.join(store.dir, id + '.json'), 'utf8'));
    await fs.unlink(path.join(store.dir, id + '.json'));
    const ids = Array.from({ length: 72 }, (_, i) => i.toString(16).padStart(8, '0'));
    await Promise.all(ids.toReversed().map((key, index) => {
      const record = { ...sample, id: key, threadId: 'session-' + key };
      if (!index) record.identity = 'changed';
      return fs.writeFile(path.join(store.dir, key + '.json'), JSON.stringify(record));
    }));
    await fs.writeFile(path.join(store.dir, 'bad00000.json'), '{');
    const { agents } = await store.restore(scheme);
    assert.deepEqual(agents.map(a => a.id), ids);
    assert.ok(agents.slice(0, -1).every(a => !a.resumeError && a.threadId === 'session-' + a.id));
    assert.match(agents.at(-1).resumeError, /changed/);
  });
});
