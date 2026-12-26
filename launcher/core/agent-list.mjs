import { createHash, randomBytes } from 'node:crypto';
import { MAX_PARALLEL, validLimit } from './parallel.mjs';

const STATUSES = ['all', 'running', 'completed', 'blocked', 'failed', 'cut off'];
const PAGE_SIZE = 5;

export const listProperties = () => ({
  ids: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: MAX_PARALLEL },
  query: { type: 'string', minLength: 1, description: 'Case-insensitive substring of ID, name, task or file.' },
  status: { type: 'string', enum: STATUSES },
  limit: { type: 'integer', minimum: 1, maximum: MAX_PARALLEL, description: `Defaults to ${PAGE_SIZE} or the number of requested IDs.` },
  offset: { type: 'integer', minimum: 0 },
  context: { type: 'boolean', description: 'Restore the checkpoint and team map after compaction or restart.' },
  full: { type: 'boolean', description: 'Include executor, thread ID, timing and report path for the selected page.' },
  revision: { type: 'boolean', description: 'Return a revision for later since_revision calls.' },
  since_revision: { type: 'string', minLength: 1, maxLength: 80, description: 'Return only rows changed since this revision of the same query, plus removed_ids.' },
  batch: { type: 'string', minLength: 1, description: 'Status of each job in this batch: agent ID, CLI session, or why it did not start. Combine only with full.' },
  checkpoint_only: { type: 'boolean', description: 'Return the team checkpoint and current guidance without rows.' },
});

export const pendingResult = a => a.status === 'running' || !a.delivered;

export function validateWaitIds(ids) {
  if (ids !== undefined && (!Array.isArray(ids) || ids.some(id => typeof id !== 'string' || !id.trim()))) {
    throw new Error('Supply an array of nonempty agent IDs.');
  }
}

function matchPriority(agent, needle) {
  const name = agent.name.toLowerCase();
  if (agent.id === needle || name === needle) return 0;
  if (agent.id.includes(needle) || name.includes(needle)) return 1;
  if (agent.task.toLowerCase().includes(needle) || agent.files.some(f => f.toLowerCase().includes(needle))) return 2;
  return -1;
}

// Select before formatting progress, paths or summaries. Reading a page never
// acknowledges results, including when restoring the team after a restart.
export function selectAgents(team, { ids, query, status, limit, offset = 0, context } = {}) {
  if (ids !== undefined && (!Array.isArray(ids) || !validLimit(ids.length) ||
      ids.some(id => typeof id !== 'string' || !id.trim()))) {
    throw new Error(`Supply 1–${MAX_PARALLEL} agent IDs.`);
  }
  if (query !== undefined && (typeof query !== 'string' || !query.trim())) throw new Error('Supply a nonempty query.');
  if (status !== undefined && !STATUSES.includes(status)) throw new Error('Unknown agent status.');
  if (limit === undefined) limit = ids?.length ?? PAGE_SIZE;
  if (!validLimit(limit) || !Number.isSafeInteger(offset) || offset < 0) {
    throw new Error(`Use an integer limit of 1–${MAX_PARALLEL} and a nonnegative integer offset.`);
  }

  const meta = {};
  const matches = [];
  const needle = query?.trim().toLowerCase();
  const overview = !ids && !needle && !status;
  const pendingOnly = overview && context !== true;
  for (const id of ids ? new Set(ids) : team.keys()) {
    const agent = team.get(id);
    if (!agent) {
      (meta.unknown_ids ??= []).push(id);
      continue;
    }
    if (pendingOnly && !pendingResult(agent)) continue;
    if (status && status !== 'all' && agent.status !== status) continue;
    let priority = 0;
    if (needle) {
      priority = matchPriority(agent, needle);
      if (priority < 0) continue;
    } else if (overview) {
      priority = agent.status === 'running' ? 0 : pendingResult(agent) ? 1 : 2;
    }
    // A heartbeat must not reorder running agents between pages.
    const time = String(agent.finishedAt ?? agent.effortTurns.at(-1)?.at ?? agent.startedAt);
    matches.push({ agent, priority, time });
  }
  if (!ids) {
    matches.sort((a, b) => a.priority - b.priority ||
      b.time.localeCompare(a.time) || b.agent.ordinal - a.agent.ordinal);
  }
  if (pendingOnly && team.size > matches.length) meta.history_count = team.size - matches.length;
  if (offset || matches.length > limit) meta.total = matches.length;
  if (offset + limit < matches.length) meta.next_offset = offset + limit;
  return { ...meta, agents: matches.slice(offset, offset + limit).map(m => m.agent) };
}

// Revisions are opaque, per-manager and in-memory only. Snapshots keep row
// digests, never row content, so cached state holds no answers or progress.
const MAX_SNAPSHOTS = 32;
const revisionState = new WeakMap();

function stable(value) {
  if (Array.isArray(value)) return `[${value.map(v => v === undefined ? 'null' : stable(v)).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().filter(k => value[k] !== undefined)
      .map(k => `${JSON.stringify(k)}:${stable(value[k])}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

const digest = value => createHash('sha256').update(stable(value)).digest('base64url').slice(0, 22);

function rowDigest(row) {
  // Ignore both clocks in formatProgressNote and the detailed list.
  const { elapsed_sec, ...rest } = row;
  if (typeof rest.progress === 'string') {
    rest.progress = rest.progress.replace(/^(.*? working · )\d+ min · /u, '$1');
  }
  return digest(rest);
}

function queryKey(args) {
  const { ids, query, status, limit, offset, context, full } = args;
  return digest({ ids, query, status, limit, offset, context: context === true, full: full === true });
}

function stateFor(manager) {
  let state = revisionState.get(manager);
  if (!state) {
    state = { epoch: randomBytes(6).toString('base64url'), seq: 0, snapshots: new Map() };
    revisionState.set(manager, state);
  }
  return state;
}

function remember(state, snapshot) {
  const revision = `${state.epoch}.${(++state.seq).toString(36)}`;
  state.snapshots.set(revision, snapshot);
  while (state.snapshots.size > MAX_SNAPSHOTS) state.snapshots.delete(state.snapshots.keys().next().value);
  return revision;
}

/**
 * Adds an opaque revision to an already formatted list page. With
 * args.since_revision it returns only changed or new rows, removed_ids for
 * rows that left the page, the checkpoint only when it changed (null when
 * cleared), order when the page order changed, and pagination meta. An
 * expired, foreign or mismatched revision yields the full page with
 * revision_reset: true. Without revision or since_revision the page is returned
 * unchanged so the existing list output keeps its shape.
 */
export function listDelta(manager, args = {}, page) {
  if (!manager || (typeof manager !== 'object' && typeof manager !== 'function')) {
    throw new TypeError('listDelta needs the team manager.');
  }
  const since = args.since_revision;
  if (since !== undefined && (typeof since !== 'string' || !since || since.length > 80)) {
    throw new Error('since_revision must be a revision returned by agent_list.');
  }
  if (since === undefined && args.revision !== true) return page;

  const { agents = [], checkpoint, ...meta } = page;
  const hasCheckpoint = checkpoint !== undefined && checkpoint !== null;
  const snapshot = {
    key: queryKey(args),
    order: agents.map(a => a.id),
    rows: new Map(agents.map(a => [a.id, rowDigest(a)])),
    checkpoint: hasCheckpoint ? digest(checkpoint) : null,
  };
  const state = stateFor(manager);
  const previous = since === undefined ? undefined : state.snapshots.get(since);
  if (!previous || previous.key !== snapshot.key) {
    return { ...page, revision: remember(state, snapshot), ...(since !== undefined && { revision_reset: true }) };
  }

  const changed = agents.filter(a => previous.rows.get(a.id) !== snapshot.rows.get(a.id));
  const removed = previous.order.filter(id => !snapshot.rows.has(id));
  // Order is needed only when it cannot be inferred from the previous page minus removed rows.
  const kept = previous.order.filter(id => snapshot.rows.has(id));
  const reordered = kept.length !== snapshot.order.length || kept.some((id, i) => snapshot.order[i] !== id);
  const checkpointChanged = previous.checkpoint !== snapshot.checkpoint;
  const unchanged = !changed.length && !removed.length && !reordered && !checkpointChanged;
  // Reuse the caller's revision when nothing changed, so polling adds no snapshots.
  const revision = unchanged ? since : remember(state, snapshot);
  if (unchanged) { // refresh recency so an active poller's revision expires last
    state.snapshots.delete(since);
    state.snapshots.set(since, previous);
  }
  return {
    ...meta,
    revision,
    agents: changed,
    ...(removed.length && { removed_ids: removed }),
    ...(reordered && { order: snapshot.order }),
    ...(checkpointChanged && { checkpoint: hasCheckpoint ? checkpoint : null }),
  };
}
