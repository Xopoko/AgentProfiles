import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { describe, it } from 'node:test';
import { createMcpServer } from '../mcp.mjs';

const SOL = 'gpt-6.2-sol';
const TERRA = 'gpt-6.1-terra';
const LONG = 'LONG-ANSWER '.repeat(400);

async function harness(t) {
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
  const input = new PassThrough();
  const output = new PassThrough();
  const turns = [];
  let threads = 0;
  const server = createMcpServer({ input, output, env: {}, managerOpts: {
    home: dir, defaultCwd: dir, env: { USERPROFILE: dir }, scheme,
    customRunner: async (_, opts) => {
      // A resumed turn keeps its thread, a fresh session always gets a new one.
      const threadId = opts.threadId ?? `thread-${++threads}`;
      turns.push({ ...opts, resumedFrom: opts.threadId, ranOn: threadId });
      return { answer: LONG + opts.prompt, profile: 'standard', threadId, isComplete: true };
    },
  } });
  t.after(async () => {
    await server.shutdown();
    await fs.rm(dir, { recursive: true, force: true });
  });

  const pending = new Map();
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
  let nextId = 0;
  const text = async (name, args) => {
    const { result, error } = await new Promise((resolve) => {
      pending.set(++nextId, resolve);
      input.write(JSON.stringify({
        jsonrpc: '2.0', id: nextId, method: 'tools/call', params: { name, arguments: args },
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
  return { dir, turns, text, call, run, batch, turnOf };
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
});
