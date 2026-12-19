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
});

export const pendingResult = a => a.status === 'running' || !a.delivered;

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
