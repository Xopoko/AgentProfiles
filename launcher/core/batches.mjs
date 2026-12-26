import { randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { freeSlots } from './local-agents.mjs';
import { MAX_PARALLEL } from './parallel.mjs';
import { mapLimit, readJsonFile, writeFileAtomic } from './paths.mjs';
import { orchestrationDisabled, ORCHESTRATION_DISABLED_MESSAGE } from './route.mjs';
import { withLock } from './scheme.mjs';
import { alive } from './team-store.mjs';

export const MAX_SLOT_WAIT = 3000;
const RETENTION_MS = 7 * 24 * 3600_000;
// No call can hold a claim longer. Guards against a reused process ID.
const CLAIM_TTL_MS = 2 * 3600_000;
const POLL_MS = 1000;
const SHOWN = 5;

// Nothing was launched, for a reason that has nothing to do with the job itself.
const RETRYABLE = ['limit', 'cancelled', 'disabled', 'interrupted'];
const CLAIMED = ['starting', 'waiting'];
const STATES = [...CLAIMED, 'started', 'skipped', 'limit', 'cancelled', 'disabled', 'error'];
const BATCH_ID = /^b-[\da-f]{8}$/;

// Shared by all managers in this process, so that a stale claim with our own
// process ID (a failed write or a reused ID) is never mistaken for a live one.
const active = new Set();

const label = job => (job.name?.trim() || job.task.trim().split(/\r?\n/)[0]).slice(0, 80);
const refKey = (batch, job) => `${batch}:${job}`;

function valid(data, id, parent) {
  return data?.version === 1 && data.id === id && data.parent === parent
    && typeof data.cwd === 'string' && path.isAbsolute(data.cwd)
    && ['agent_start', 'agent_read'].includes(data.tool) && Number.isFinite(data.updatedAt)
    && Array.isArray(data.jobs) && data.jobs.length > 0 && data.jobs.length <= MAX_PARALLEL
    && data.jobs.every(p => p && STATES.includes(p.state)
      && (['started', 'skipped'].includes(p.state) || typeof p.job?.task === 'string'));
}

function claimed(position, now) {
  const { claim } = position;
  if (!CLAIMED.includes(position.state) || !claim) return false;
  return claim.pid === process.pid ? active.has(claim.token)
    : alive(claim.pid) && now - claim.at < CLAIM_TTL_MS;
}

function refusal(error, signal) {
  if (error.code === 'AGENT_LIMIT') return 'limit';
  if (signal?.aborted) return 'cancelled';
  return error.message === ORCHESTRATION_DISABLED_MESSAGE ? 'disabled' : 'error';
}

/**
 * Tracks every position of a batch by the ID of the agent that took it.
 *
 * An agent record names its batch position and is saved before the CLI starts,
 * so it is the only proof of a launch. The ledger keeps the text of jobs that
 * have not started and drops it once they do. Reading it never starts anything.
 */
export class BatchLedger {
  constructor(manager) {
    this.manager = manager;
    this.memory = new Map();
    this.unsaved = new Map();
  }

  #file(id) {
    return path.join(this.manager.store.dir, `batch-${id}.json`);
  }

  #now() {
    return this.manager.ctx.now();
  }

  async #read(id) {
    const { store } = this.manager;
    const data = store ? await readJsonFile(this.#file(id)) : this.memory.get(id);
    if (!valid(data, id, store?.parent) || this.#now() - data.updatedAt > RETENTION_MS) return;
    for (const [i, position] of this.unsaved.get(id) ?? []) data.jobs[i] = position;
    return data;
  }

  async #load(id) {
    const batch = typeof id === 'string' && BATCH_ID.test(id) ? await this.#read(id) : undefined;
    if (!batch) throw new Error('Unknown or expired batch. Check agent_list(context=true).');
    return batch;
  }

  async #update(id, change) {
    const { store, ctx } = this.manager;
    const run = async () => {
      const batch = await this.#load(id);
      await change(batch);
      batch.updatedAt = this.#now();
      if (store) await writeFileAtomic(this.#file(id), JSON.stringify(batch));
      this.unsaved.delete(id);
      return batch;
    };
    return store ? withLock(this.#file(id) + '.lock', ctx, run) : run();
  }

  async #prune() {
    const cutoff = this.#now() - RETENTION_MS;
    for (const [id, batch] of this.memory) if (batch.updatedAt < cutoff) this.memory.delete(id);
    if (!this.manager.store) return;
    const { dir } = this.manager.store;
    for (const id of await this.#ids()) {
      const file = path.join(dir, `batch-${id}.json`);
      const data = await readJsonFile(file);
      if (data?.updatedAt < cutoff) await fs.rm(file, { force: true });
    }
  }

  async #ids() {
    const { store } = this.manager;
    if (!store) return [...this.memory.keys()];
    const files = await fs.readdir(store.dir).catch(() => []);
    return files.map(f => /^batch-(b-[\da-f]{8})\.json$/.exec(f)?.[1]).filter(Boolean);
  }

  // Which agent took each position. Includes agents of a process that
  // exited after this one connected, but only when `disk` is requested.
  async #owners(disk) {
    const owners = new Map();
    if (disk && this.manager.store) {
      for (const record of await this.manager.store.records()) {
        for (const ref of record.batchRefs ?? []) {
          const status = record.status === 'running' && !alive(record.pid) ? 'cut off' : record.status;
          owners.set(refKey(ref.batch, ref.job), { agent: { ...record, status }, turn: ref.turn });
        }
      }
    }
    for (const agent of this.manager.agents.values()) {
      for (const ref of agent.batchRefs ?? []) owners.set(refKey(ref.batch, ref.job), { agent, turn: ref.turn });
      for (const { batchRef: ref } of agent.queue) {
        if (ref) owners.set(refKey(ref.batch, ref.job), { agent, queued: true });
      }
    }
    return owners;
  }

  async #ownersOf(batch) {
    const owners = await this.#owners(false);
    const now = this.#now();
    const unclear = batch.jobs.some((p, i) => !owners.has(refKey(batch.id, i)) &&
      (p.state === 'started' ? !this.manager.agents.has(p.agent) : CLAIMED.includes(p.state) && !claimed(p, now)));
    return unclear ? this.#owners(true) : owners;
  }

  async create({ tool, cwd, sharedCwd, jobs }) {
    await this.#prune().catch(() => {});
    const { store } = this.manager;
    const id = 'b-' + randomBytes(4).toString('hex');
    const token = randomUUID();
    const now = this.#now();
    const claim = { pid: process.pid, token, at: now };
    const batch = {
      version: 1, id, parent: store?.parent, tool, cwd, sharedCwd, createdAt: now, updatedAt: now,
      jobs: jobs.map(({ job, autoReuse }) => ({ state: 'starting', name: label(job), claim, autoReuse, job })),
    };
    if (store) {
      await fs.mkdir(store.dir, { recursive: true, mode: 0o700 });
      await writeFileAtomic(this.#file(id), JSON.stringify(batch));
    } else {
      this.memory.set(id, batch);
    }
    active.add(token);
    return this.#run(batch, token, batch.jobs.keys());
  }

  // Claim under the shared lock, so two retries cannot launch the same job.
  async claim(id, { tool, cwd }) {
    const token = randomUUID();
    const taken = [];
    active.add(token);
    try {
      const batch = await this.#update(id, async batch => {
        if (tool === 'agent_read' && batch.tool !== tool) throw new Error('Retry this batch with agent_start.');
        if (cwd !== undefined && cwd !== batch.cwd) throw new Error('Cannot retry a batch from a different cwd.');
        const now = this.#now();
        const owners = await this.#owners(true);
        for (const [i, p] of batch.jobs.entries()) {
          if (owners.has(refKey(id, i)) || claimed(p, now)) continue;
          if (!RETRYABLE.includes(p.state) && !CLAIMED.includes(p.state)) continue;
          batch.jobs[i] = { ...p, state: 'starting', error: undefined, claim: { pid: process.pid, token, at: now } };
          taken.push(i);
        }
      });
      return this.#run(batch, token, taken);
    } catch (error) {
      active.delete(token);
      throw error;
    }
  }

  #run(batch, token, indices) {
    const { id, tool, cwd, sharedCwd } = batch;
    return { id, tool, cwd, sharedCwd, token,
      positions: [...indices].map(index => ({ index, job: batch.jobs[index].job, autoReuse: batch.jobs[index].autoReuse })) };
  }

  /**
   * Start every claimed position. With slotWaitMs, positions refused by a
   * model limit are tried again as slots free up. That only happens inside
   * this call. Once it ends or is cancelled, nothing else is launched.
   */
  async launch(run, start, { slotWaitMs = 0, signal, planning = {} } = {}) {
    const deadline = Date.now() + slotWaitMs;
    const attempt = async (position, shared) => {
      const ref = { batch: run.id, job: position.index };
      try {
        const result = await start(position, shared, ref);
        position.result = result;
        position.outcome = result.status === 'skipped'
          ? { state: 'skipped', duplicateOf: result.duplicate_of } : { state: 'started', agent: result.id };
      } catch (error) {
        position.result = { status: 'failed', error: error.message };
        position.pool = error.pool;
        // A failure after dispatch still leaves an agent that must not be repeated.
        const owner = (await this.#owners(false)).get(refKey(run.id, position.index));
        position.outcome = owner ? { state: 'started', agent: owner.agent.id }
          : { state: refusal(error, signal), error: String(error.message).slice(0, 400) };
      }
    };
    try {
      await Promise.all(run.positions.map(p => attempt(p, planning)));
      const refused = () => run.positions.filter(p => p.outcome.state === 'limit');
      while (refused().length && !signal?.aborted && Date.now() < deadline) {
        await this.#save(run, true);
        const ready = await this.#nextReady(refused(), deadline, signal);
        // Settings are read again for each round. Quota probes are shared.
        const shared = { probe: planning.probe };
        await Promise.all(ready.map(p => attempt(p, shared)));
      }
    } finally {
      await this.#save(run, false);
      active.delete(run.token);
    }
    return run.positions.map(p => p.result);
  }

  // Check capacity without routing, probes or a local selector. Waiting
  // positions get free slots in batch order.
  async #nextReady(waiting, deadline, signal) {
    while (!signal?.aborted && Date.now() < deadline) {
      await this.#slotChange(Math.min(POLL_MS, deadline - Date.now()), signal);
      if (signal?.aborted) break;
      const scheme = await this.manager._currentScheme().catch(() => null);
      if (!scheme) continue;
      if (orchestrationDisabled(scheme)) return waiting;
      const free = new Map();
      const ready = [];
      for (const position of waiting) {
        const { pool } = position;
        if (!free.has(pool)) free.set(pool, await freeSlots(this.manager.ctx, pool, scheme.subagents));
        const left = free.get(pool);
        if (left > 0) ready.push(position);
        free.set(pool, left - 1);
      }
      if (ready.length) return ready;
    }
    return [];
  }

  #slotChange(ms, signal) {
    const { waiters } = this.manager;
    return new Promise(resolve => {
      const done = () => {
        clearTimeout(timer);
        waiters.delete(done);
        signal?.removeEventListener('abort', done);
        resolve();
      };
      const timer = setTimeout(done, ms);
      waiters.add(done);
      signal?.addEventListener('abort', done, { once: true });
    });
  }

  async #save(run, waiting) {
    const changes = new Map();
    try {
      await this.#update(run.id, batch => {
        for (const { index, outcome } of run.positions) {
          const old = batch.jobs[index];
          if (!outcome || old.claim?.token !== run.token) continue;
          const { claim, job, ...rest } = old;
          const next = waiting && outcome.state === 'limit' ? { ...old, state: 'waiting' } : { ...rest, ...outcome,
            // An unstarted job exists nowhere else. A started one lives in its agent record.
            ...(!['started', 'skipped'].includes(outcome.state) && { job }) };
          batch.jobs[index] = next;
          changes.set(index, next);
        }
      });
    } catch {
      // A disk failure must not hide the IDs of agents that are already running.
      if (!waiting) this.unsaved.set(run.id, changes);
    }
  }

  async #describe(batch, full = false) {
    const owners = await this.#ownersOf(batch);
    const now = this.#now();
    return batch.jobs.map((p, i) => {
      const row = { job: i, name: p.name };
      const owner = owners.get(refKey(batch.id, i));
      if (owner) {
        const { agent, turn, queued } = owner;
        const turns = agent.effortTurns.length;
        return { ...row, status: queued ? 'queued' : agent.status, id: agent.id,
          ...(agent.threadId && { thread_id: agent.threadId }),
          // The status belongs to the latest turn of a session that has moved on.
          ...(!queued && turns > turn && { turn, turns }),
          ...(agent.cwd !== batch.cwd && { cwd: agent.cwd }),
          ...(!queued && agent.status !== 'running' && !agent.delivered && { unread: true }),
          ...(!queued && agent.error && { error: agent.error.slice(0, 240) }),
          ...(full && { model: agent.route.model, started_at: agent.effortTurns[(turn ?? turns) - 1]?.at,
            finished_at: agent.finishedAt ?? undefined, report: agent.reportPath }) };
      }
      if (p.state === 'skipped') return { ...row, status: 'skipped', duplicate_of: p.duplicateOf };
      // A queued follow-up discarded by a stop, failure or restart.
      if (p.state === 'started') return { ...row, status: 'dropped', id: p.agent };
      if (claimed(p, now)) return { ...row, status: p.state };
      return { ...row, status: 'not_started', reason: CLAIMED.includes(p.state) ? 'interrupted' : p.state,
        ...(p.state === 'error' && { error: p.error }), ...(full && { task: p.job.task }) };
    });
  }

  #summary(batch, rows) {
    const missing = {};
    for (const { job, status, reason } of rows) if (status === 'not_started') (missing[reason] ??= []).push(job);
    return { id: batch.id, cwd: batch.cwd,
      ...(Object.keys(missing).length && { not_started: missing }),
      ...(RETRYABLE.some(reason => missing[reason]) && {
        next: `Pass retry_batch:"${batch.id}" to ${batch.tool} for the unstarted jobs only. Never resend the batch.` }) };
  }

  // A short receipt for the launch reply. `jobs` maps its rows back to the batch.
  async receipt(run, retry) {
    try {
      const batch = await this.#load(run.id);
      return { ...this.#summary(batch, await this.#describe(batch)), ...(retry && { jobs: run.positions.map(p => p.index) }) };
    } catch {
      return { id: run.id, cwd: run.cwd, ...(retry && { jobs: run.positions.map(p => p.index) }) };
    }
  }

  async status(id, { full } = {}) {
    const batch = await this.#load(id);
    const rows = await this.#describe(batch, full === true);
    return { batch: { ...this.#summary(batch, rows), created_at: new Date(batch.createdAt).toISOString(), jobs: rows } };
  }

  // Batches the primary may still need after losing its context.
  async open() {
    const batches = (await mapLimit(await this.#ids(), 32, id => this.#read(id))).filter(Boolean)
      .sort((a, b) => b.createdAt - a.createdAt);
    const found = [];
    for (const batch of batches) {
      const rows = await this.#describe(batch);
      if (!rows.some(r => r.unread || [...CLAIMED, 'running', 'queued'].includes(r.status) || RETRYABLE.includes(r.reason))) continue;
      const { next, ...summary } = this.#summary(batch, rows);
      found.push({ ...summary, total: rows.length });
    }
    if (!found.length) return {};
    return { batches: found.slice(0, SHOWN), ...(found.length > SHOWN && { more_batches: found.length - SHOWN }) };
  }
}
