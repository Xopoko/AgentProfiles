import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { mapLimit, readJsonFile, writeFileAtomic } from './paths.mjs';
import { effectiveSandbox } from './task-access.mjs';
import { resumeCandidate } from './route.mjs';
import { withLock } from './scheme.mjs';

export const parentId = value => typeof value === 'string' && /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(value)
  ? value.toLowerCase() : undefined;

const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const pick = (obj, keys) => Object.fromEntries(keys.map(k => [k, obj[k]]));
const fields = [
  'id', 'name', 'owner', 'parentThreadId', 'threadId', 'cwd', 'task', 'readOnly', 'sandbox',
  'requestedProfile', 'profile', 'profileMissingFor', 'extended', 'status', 'startedAt', 'updatedAt',
  'finishedAt', 'lastAnswer', 'error', 'files', 'commands', 'checks', 'metrics', 'fallbackReason',
  'routingSelection', 'routingEvents', 'comparison', 'comparisonV2', 'effortTurns', 'delivered', 'notice', 'ordinal', 'agyTotals', 'batchRefs',
];
const routeFields = [
  'agent', 'executor', 'source', 'model', 'cliModel', 'effort', 'supportedEfforts',
  'substituted', 'requestedModel', 'selectionPlan', 'level', 'levelId',
];
const taskFields = ['model', 'effort', 'allowModelFallback', 'matchedTags', 'selectionReason', 'alternativeModels', 'excludeFullAccess'];

export function sessionIdentity(ctx, executor, source) {
  const home = { codex: ctx.codexHome, 'claude-code': ctx.claudeConfigDir, copilot: ctx.copilotHome };
  return digest([executor.id, executor.agent, executor.model, executor.models, source.id, source.vendor,
    source.kind, source.home || home[executor.agent] || ctx.home, source.url, source.keyEnv]);
}

// Never serialize the scheme, credentials, executable options, pending messages
// or temporary permissions. Only the provider owns the conversation transcript.
export function snapshot(agent) {
  const revision = randomUUID();
  const serialized = JSON.stringify({
    ...pick(agent, fields),
    route: pick(agent.route, routeFields),
    routingTask: pick(agent.routingTask, taskFields),
    identity: agent.identity,
    hadReadDirs: Boolean(agent.readDirs?.length),
    pid: agent.status === 'running' ? process.pid : undefined,
    runnerPid: agent.runnerPid,
    version: 1, revision,
  });
  return { revision, serialized };
}

// `shared` is an optional Map owned by one restore call. Every lookup is a pure
// function of the same scheme, so agents on one card reuse a single route scan.
function resumeCard(ctx, scheme, executorId, readOnly, shared) {
  const compute = () => {
    const candidate = resumeCandidate(scheme, executorId, readOnly);
    return candidate && { candidate, identity: sessionIdentity(ctx, candidate.executor, candidate.source) };
  };
  if (!shared || typeof executorId !== 'string') return compute();
  const key = (readOnly ? 'r:' : 'w:') + executorId;
  if (!shared.has(key)) shared.set(key, compute());
  return shared.get(key);
}

export function bindSession(ctx, agent, scheme, shared) {
  agent.schemeSnapshot = scheme;
  if (agent.previousPids?.some(alive)) return 'Previous MCP or CLI is still active. Check progress before reconnecting.';
  if (!agent.threadId) return 'No saved CLI session ID. Check the previous work before starting a new agent.';
  const card = resumeCard(ctx, scheme, agent.route.executor, agent.readOnly, shared);
  const candidate = card?.candidate;
  if (!candidate || candidate.executor.agent !== agent.route.agent || candidate.source.id !== agent.route.source
    || card.identity !== agent.identity) {
    return 'Original executor, source or model is unavailable or changed. Check AgentProfiles settings.';
  }
  // The next call may have a lower ceiling. Never restore a wider session
  // when its grant is gone, even before the new caller's mode is known.
  const maximum = effectiveSandbox(scheme, candidate.executor, agent.readOnly);
  if (!agent.readOnly && (maximum === 'read-only' || (agent.sandbox === 'full-access' && maximum !== agent.sandbox))) {
    return 'Writer sandbox changed. Start a new agent.';
  }
  Object.assign(agent.route, { ok: true, executorConfig: candidate.executor, sourceConfig: candidate.source,
    level: candidate.level, levelId: candidate.levelId });
}

function valid(data, id, parent) {
  return data?.version === 1 && data.id === id && data.parentThreadId === parent && parentId(data.revision)
    && typeof data.cwd === 'string' && path.isAbsolute(data.cwd) && typeof data.readOnly === 'boolean'
    && ['running', 'completed', 'blocked', 'cut off', 'failed'].includes(data.status)
    && [data.name, data.task, data.lastAnswer, data.startedAt, data.route?.model, data.route?.cliModel, data.identity]
      .every(s => typeof s === 'string')
    && (data.threadId == null || (typeof data.threadId === 'string' && /^[\w][\w.:-]*$/.test(data.threadId)))
    && Array.isArray(data.files) && data.files.every(f => typeof f === 'string')
    && Array.isArray(data.effortTurns) && data.effortTurns.every(t => t?.at)
    && Array.isArray(data.routingEvents) && data.routingTask && typeof data.routingTask === 'object'
    && (!data.checks || (Array.isArray(data.checks) && data.checks.every(c => typeof c?.command === 'string')))
    && (!data.error || typeof data.error === 'string')
    && (!data.batchRefs || (Array.isArray(data.batchRefs) && data.batchRefs.every(r => typeof r?.batch === 'string')));
}

// Bounded so a large team does not exhaust file descriptors on reconnect.
const RESTORE_READS = 32;

export function alive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // Lack of permission to signal a process does not free its session.
    return err.code === 'EPERM';
  }
}

// Each agent is an independent atomic record. Parallel completions cannot
// overwrite a peer. A stale MCP instance cannot claim an already resumed ID.
export class TeamStore {
  static async open(ctx, parent, workspace) {
    if (!parentId(parent)) throw new Error('Invalid Codex thread ID.');
    const root = await fs.realpath(workspace);
    const dir = path.join(ctx.orchestrationHome, 'teams', parent, digest(root));
    return new TeamStore(ctx, parent, dir);
  }

  constructor(ctx, parent, dir) {
    this.ctx = ctx;
    this.parent = parent;
    this.dir = dir;
    this.revisions = new Map();
  }

  // Read records concurrently but return them in name order: the result,
  // including ties of a later stable sort, never depends on I/O timing.
  async records() {
    const files = await fs.readdir(this.dir).catch(err => {
      if (err.code === 'ENOENT') return [];
      throw err;
    });
    const names = files.filter(f => /^[\da-f]{8}\.json$/.test(f)).sort();
    const records = await mapLimit(names, RESTORE_READS, file => readJsonFile(path.join(this.dir, file)));
    return records.filter((data, i) => valid(data, names[i].slice(0, 8), this.parent));
  }

  async restore(scheme) {
    const [note, records] = await Promise.all([readJsonFile(path.join(this.dir, 'checkpoint.json')), this.records()]);
    const checkpoint = note?.version === 1 && note.parent === this.parent && typeof note.text === 'string'
      ? note.text.slice(0, 480) : undefined;
    const agents = [];
    const shared = new Map();
    for (const data of records) {
      this.revisions.set(data.id, data.revision);
      const agent = {
        ...pick(data, fields), route: pick(data.route, routeFields),
        previousPids: [data.pid, data.runnerPid].filter(Boolean),
        routingTask: { ...pick(data.routingTask, taskFields), text: data.task, readOnly: data.readOnly },
        identity: data.identity, hadReadDirs: data.hadReadDirs,
        queue: [], appleBuild: false, reportPath: path.join(this.ctx.orchestrationReportsDir, `${data.id}.md`),
      };
      if (data.status === 'running') {
        agent.status = 'cut off';
        agent.finishedAt = data.updatedAt;
        agent.lastAnswer = '';
        agent.error = 'MCP disconnected during this turn. Check partial work before continuing. Queued messages were not replayed.';
      }
      agent.resumeError = bindSession(this.ctx, agent, scheme, shared);
      agents.push(agent);
    }
    agents.sort((a, b) => a.startedAt.localeCompare(b.startedAt) || a.ordinal - b.ordinal);
    return { checkpoint, agents };
  }

  async saveCheckpoint(text) {
    await fs.mkdir(this.dir, { recursive: true, mode: 0o700 });
    await writeFileAtomic(path.join(this.dir, 'checkpoint.json'), JSON.stringify({ version: 1, parent: this.parent, text }));
  }

  async markDelivered(id) {
    const file = path.join(this.dir, `${id}.json`);
    await withLock(file + '.lock', this.ctx, async () => {
      const data = await readJsonFile(file);
      if (data && data.revision === this.revisions.get(id) && !alive(data.pid) && !alive(data.runnerPid)) {
        await writeFileAtomic(file, JSON.stringify({ ...data, delivered: true }));
      }
    });
  }

  async save(id, { revision, serialized }) {
    await fs.mkdir(this.dir, { recursive: true, mode: 0o700 });
    const file = path.join(this.dir, `${id}.json`);
    await withLock(file + '.lock', this.ctx, async () => {
      const old = await readJsonFile(file);
      if (old?.revision !== this.revisions.get(id) ||
          (old?.status === 'running' && old.pid !== process.pid && alive(old.pid))) {
        throw new Error('Session changed in another MCP process. Reconnect and check the team map.');
      }
      await writeFileAtomic(file, serialized);
      this.revisions.set(id, revision);
    });
  }
}
