import fs from 'node:fs/promises';
import path from 'node:path';
import { readJsonFile } from './paths.mjs';

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const ROLLOUT = /^rollout-.{19}-([0-9a-f-]{36})(?:_([0-9a-f-]{36}))?\.jsonl$/i;
// Record types sit in the first bytes of a line. Quotes inside messages are escaped, so text cannot match.
const WANTED = /"type":"(?:session_meta|turn_context|token_usage_record|compacted|token_count)"|"server":"orchestration"/;
const HEAD = 512;
const CHUNK = 1024 * 1024;
const MAX_LINE = 32 * CHUNK;
// The first pass over large chats continues in the background after this delay.
const WAIT_MS = 1500;
// A launch may wait up to 50 minutes before its result, with the agent id, reaches the rollout.
const LINK_MS = 60 * 60_000;

// Only numbers, model names and ids are kept, never messages.
const files = new Map();
const links = new Map();

const UNKNOWN = { fresh: null, cached: null, output: null };
const number = (value) => Number.isFinite(value) ? value : null;
const size = (usage) => usage?.input_tokens + usage?.output_tokens;

function tokens(usage) {
  const input = number(usage?.input_tokens);
  const cached = number(usage?.cached_input_tokens);
  return {
    fresh: input === null || cached === null ? null : Math.max(0, input - cached),
    cached,
    output: number(usage?.output_tokens),
  };
}

function sum(usages) {
  const total = { fresh: 0, cached: 0, output: 0 };
  for (const usage of usages.map(tokens)) {
    for (const key in total) total[key] = total[key] === null || usage[key] === null ? null : total[key] + usage[key];
  }
  return total;
}

function launchedIds(item) {
  if (!['agent_start', 'agent_read'].includes(item.tool)) return [];
  let result;
  try { result = JSON.parse(item.result?.content?.[0]?.text); } catch { return []; }
  const args = item.arguments ?? {};
  // Follow-ups return the id of an agent that another chat may have launched.
  const resumed = new Set([args.id, ...(Array.isArray(args.jobs) ? args.jobs.map((job) => job?.id) : [])]);
  return (Array.isArray(result?.agents) ? result.agents : [result])
    .map((agent) => agent?.id).filter((id) => typeof id === 'string' && !resumed.has(id));
}

function absorb(state, record) {
  const p = record?.payload;
  if (!p) return;
  const addUsage = (entry) => {
    if (entry?.thread_id !== state.id || !entry.response_id || !entry.usage) return;
    state.records.set(entry.response_id, entry.usage);
    // Compaction records can carry a response without a cumulative total.
    const total = entry.thread_token_usage;
    if (Number.isFinite(size(total)) && (!state.thread || size(total) >= size(state.thread))) state.thread = total;
  };
  if (record.type === 'session_meta') {
    if (p.id !== state.id) return;
    state.startedAt = p.timestamp ?? record.timestamp ?? null;
    state.forked = Boolean(p.forked_from_id);
  } else if (record.type === 'turn_context') {
    if (p.model) Object.assign(state, { model: p.model, modelAt: record.timestamp ?? '' });
  } else if (record.type === 'token_usage_record') {
    addUsage(p);
  } else if (record.type === 'compacted') {
    addUsage(p.latest_token_usage_record);
    const id = p.compaction_response_id ?? p.latest_token_usage_record?.response_id;
    state.compactions.add(id ?? `${state.name}:${state.offset}`);
  } else if (p.type === 'token_count') {
    state.total = p.info?.total_token_usage ?? state.total;
  } else if (p.item?.type === 'McpToolCall' && p.item.server === 'orchestration' &&
      (p.thread_id ?? state.id) === state.id && !(p.completed_at_ms < state.createdMs)) {
    for (const id of launchedIds(p.item)) state.launched.add(id);
  }
}

async function readNew(state, file, end) {
  const fh = await fs.open(file, 'r');
  try {
    const buf = Buffer.allocUnsafe(CHUNK);
    let parts = [];
    let length = 0;
    let keep;
    for (let pos = state.offset; pos < end;) {
      const { bytesRead } = await fh.read(buf, 0, Math.min(CHUNK, end - pos), pos);
      if (!bytesRead) break;
      for (let at = 0; at < bytesRead;) {
        const nl = buf.subarray(0, bytesRead).indexOf(10, at);
        const piece = buf.subarray(at, nl < 0 ? bytesRead : nl);
        if (keep === undefined && (nl >= 0 || length + piece.length >= HEAD)) {
          keep = WANTED.test(Buffer.concat([...parts, piece.subarray(0, HEAD)]).toString('latin1', 0, HEAD));
        }
        if (keep !== false) {
          parts.push(Buffer.from(piece));
          length += piece.length;
          if (length > MAX_LINE) {
            if (parts[0].includes('"type":"compacted"')) absorb(state, { type: 'compacted', payload: {} });
            keep = false;
            parts = [];
          }
        }
        if (nl < 0) break;
        if (keep) {
          let record;
          try { record = JSON.parse(Buffer.concat(parts).toString('utf8')); } catch { /* damaged line */ }
          absorb(state, record);
        }
        parts = [];
        length = 0;
        keep = undefined;
        at = nl + 1;
        state.offset = pos + at;
      }
      pos += bytesRead;
    }
  } finally {
    await fh.close();
  }
}

// Rollouts only grow, so each poll reads just the lines added since the last one.
function scan(entry) {
  const previous = files.get(entry.file)?.job;
  const job = (async () => {
    await previous?.catch(() => {});
    const stat = await fs.stat(entry.file);
    let state = files.get(entry.file).state;
    if (!state || state.ino !== stat.ino || stat.size < state.offset) {
      state = {
        name: entry.name, id: entry.id, createdMs: entry.threadMs, ino: stat.ino, offset: 0,
        startedAt: null, forked: false, model: null, modelAt: '', total: null, thread: null,
        records: new Map(), compactions: new Set(), launched: new Set(),
      };
      files.get(entry.file).state = state;
    }
    if (stat.size > state.offset) await readNew(state, entry.file, stat.size);
    return state;
  })();
  files.set(entry.file, { state: files.get(entry.file)?.state, job });
  return job;
}

// Codex ids are UUIDv7: the first 48 bits are the creation time.
const createdMs = (uuid) => Number.parseInt(uuid.replaceAll('-', '').slice(0, 12), 16);

async function listRollouts(ctx) {
  const scheme = await readJsonFile(ctx.schemePath);
  const homes = new Set([ctx.codexHome]);
  for (const lead of scheme?.orchestrators ?? []) {
    const home = lead?.agent === 'codex' && scheme.sources?.find((source) => source?.id === lead.source)?.home;
    if (typeof home === 'string' && home.trim()) homes.add(home.trim());
  }
  const dirs = [...homes].flatMap((home) => [path.join(home, 'sessions'), path.join(home, 'archived_sessions')]);
  const names = await Promise.all(dirs.map(async (dir) =>
    (await fs.readdir(dir, { recursive: true }).catch(() => [])).map((name) => path.join(dir, name))));
  return names.flat().flatMap((file) => {
    const name = path.basename(file);
    const match = ROLLOUT.exec(name);
    if (!match) return [];
    const id = match[1].toLowerCase();
    return [{ file, name, id, threadMs: createdMs(id), createdMs: createdMs(match[2] ?? id) }];
  });
}

async function findParent(ctx, run, rollouts) {
  const key = `${ctx.codexHome}\n${run.id}`;
  if (links.has(key)) return links.get(key);
  const started = Date.parse(run.startedAt);
  if (!Number.isFinite(started)) return null;
  let complete = true;
  const candidates = rollouts.filter((entry) => entry.createdMs <= started).sort((a, b) => b.createdMs - a.createdMs);
  for (const entry of candidates) {
    try {
      entry.mtimeMs ??= (await fs.stat(entry.file)).mtimeMs;
      if (entry.mtimeMs < started) continue;
      entry.state ??= await scan(entry);
      if (!entry.state.launched.has(run.id)) continue;
      links.set(key, entry.id);
      return entry.id;
    } catch {
      complete = false;
    }
  }
  if (complete && ctx.now() - started > LINK_MS) links.set(key, null);
  return null;
}

function summarize(states) {
  const forked = states.some((state) => state.forked);
  const records = new Map(states.flatMap((state) => [...state.records]));
  const largest = (key) => states.map((state) => state[key]).filter(Boolean).sort((a, b) => size(b) - size(a))[0];
  // A fork inherits its parent's compactions and running totals, but not the usage records.
  const compactions = [...new Set(states.flatMap((state) => [...state.compactions]))]
    .filter((id) => !forked || records.has(id));
  let usage = UNKNOWN;
  if (records.size) {
    const thread = largest('thread');
    const known = [...records.values()].reduce((total, item) => total + size(item), 0);
    // The running total also covers earlier files that are gone.
    usage = !forked && size(thread) > known ? tokens(thread) : sum([...records.values()]);
  } else if (!forked && largest('total')) {
    usage = tokens(largest('total'));
  }
  return {
    model: states.filter((state) => state.model).sort((a, b) => a.modelAt < b.modelAt ? 1 : -1)[0]?.model ?? null,
    startedAt: states.map((state) => state.startedAt).filter(Boolean).sort()[0] ?? null,
    usage: { ...usage },
    compactions: compactions.length,
    compactionUsage: sum(compactions.map((id) => records.get(id))),
  };
}

async function collect(ctx, runs, teams, parents) {
  const link = (run, id) => {
    if (!teams.has(id)) {
      teams.set(id, {
        id, model: null, startedAt: null, usage: { ...UNKNOWN },
        compactions: null, compactionUsage: { ...UNKNOWN }, runIds: [],
      });
    }
    const { runIds } = teams.get(id);
    if (!runIds.includes(run.id)) runIds.push(run.id);
    parents[run.id] = id;
  };
  const codexRuns = runs.filter((run) => run?.id && run.orchestrator === 'codex');
  const legacy = [];
  for (const run of codexRuns) {
    if (UUID.test(run.parentThreadId ?? '')) link(run, run.parentThreadId.toLowerCase());
    else legacy.push(run);
  }
  if (!codexRuns.length) return;
  const rollouts = await listRollouts(ctx);
  const done = new Set();
  const measure = async () => {
    for (const [id, team] of teams) {
      if (done.has(id)) continue;
      done.add(id);
      const entries = rollouts.filter((entry) => entry.id === id);
      if (!entries.length) continue;
      try {
        for (const entry of entries) entry.state ??= await scan(entry);
        Object.assign(team, summarize(entries.map((entry) => entry.state)));
      } catch { /* an unreadable part leaves the whole chat unknown */ }
    }
  };
  await measure();
  for (const run of legacy) {
    const id = await findParent(ctx, run, rollouts);
    if (id) link(run, id);
  }
  await measure();
}

/**
 * Token usage of the Codex chats that launched the given runs. Unknown values are null.
 * @param {ReturnType<typeof import('./paths.mjs').createContext>} ctx
 * @param {{ id: string, startedAt: string, orchestrator: string, parentThreadId?: string }[]} runs
 */
export async function codexMetrics(ctx, runs) {
  const teams = new Map();
  const parents = {};
  let timer;
  await Promise.race([
    collect(ctx, runs, teams, parents),
    new Promise((resolve) => { timer = setTimeout(resolve, ctx.metricsWaitMs ?? WAIT_MS); }),
  ]).finally(() => clearTimeout(timer));
  return structuredClone({ teams: [...teams.values()], parents });
}
