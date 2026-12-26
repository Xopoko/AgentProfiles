import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { readJsonFile, writeFileAtomic } from './paths.mjs';
import { withLock } from './scheme.mjs';
import { localStartEnabled, MAX_PARALLEL, parallelLimit } from './parallel.mjs';

export function loopbackStrata(source) {
  return source?.vendor === 'strata' &&
    (!source.url || /^http:\/\/(127\.0\.0\.1|localhost):8081(\/v1)?\/?$/i.test(source.url.trim()));
}

export function startsLocal(scheme, source) {
  return localStartEnabled(scheme) && source?.kind === 'local' && loopbackStrata(source);
}

export async function localStartCommand(ctx) {
  const dir = ctx.orchestrationHome;
  if (!dir || !path.isAbsolute(dir)) return null;
  const windows = ctx.platform === 'win32';
  const file = path.join(dir, windows ? 'start-local.exe' : 'start-local');
  try {
    const [parent, program] = await Promise.all([fs.lstat(dir), fs.lstat(file)]);
    if (!parent.isDirectory() || !program.isFile()) return null;
    if (!windows && [parent, program].some(stat =>
      (stat.uid !== 0 && stat.uid !== process.getuid()) || (stat.mode & 0o022))) return null;
    await fs.access(file, fs.constants.X_OK);
    return file;
  } catch {
    return null;
  }
}

// Keep one queue per shared lease file. A burst of launches takes the same
// cross-process lock once and publishes one atomic write. Each job still has
// its own live settings check, model limit, token and independent outcome.
const pending = new Map();

async function flushLeases(file, batch) {
  const ctx = batch[0].ctx;
  await withLock(file + '.lock', ctx, async () => {
    const text = await fs.readFile(file, 'utf8').catch(err => {
      if (err.code === 'ENOENT') return '{}';
      throw err;
    });
    const settings = await Promise.allSettled(batch.map(async job => job.readSettings?.()));
    const now = ctx.now();
    const active = Object.fromEntries(Object.entries(JSON.parse(text)).filter(([, expiry]) => expiry > now));
    let changed = false;
    for (const [i, job] of batch.entries()) {
      if (settings[i].status === 'rejected') {
        job.error = settings[i].reason;
        continue;
      }
      const { op, key, token } = job;
      if (op === 'acquire') {
        const limit = parallelLimit(settings[i].value, key);
        const prefix = key === null ? '' : encodeURIComponent(key) + ':';
        const count = Object.keys(active).filter(id => id.startsWith(prefix)).length;
        if (count >= limit) {
          const pool = key === null ? 'локальных субагентов' : 'субагентов ' + key;
          job.error = new Error(`Достигнут лимит ${pool} в настройках AgentProfiles (${limit}). Сейчас занято ${count}. Дождитесь завершения одной задачи и повторите запрос.`);
          job.error.code = 'AGENT_LIMIT';
          job.error.pool = key;
          continue;
        }
      }
      // A suspended machine can skip the entire TTL. A still-running turn
      // must count again after wake. Its release is always last in this FIFO.
      if (op === 'release') delete active[token];
      else active[token] = now + 120_000;
      changed = true;
    }
    if (changed) await writeFileAtomic(file, JSON.stringify(active));
  });
}

async function drain(file, queue) {
  while (queue.length) {
    const batch = queue.splice(0, MAX_PARALLEL);
    try {
      await flushLeases(file, batch);
      for (const job of batch) {
        if ('error' in job) job.reject(job.error);
        else job.resolve();
      }
    } catch (error) {
      for (const job of batch) job.reject(error);
    }
  }
  pending.delete(file);
}

// A hint for callers waiting on a limit. Only reserveAgent grants a slot.
export async function freeSlots(ctx, key, subagents) {
  const file = path.join(ctx.orchestrationHome, key === null ? 'local-agents.json' : 'model-agents.json');
  const prefix = key === null ? '' : encodeURIComponent(key) + ':';
  const now = ctx.now();
  const taken = Object.entries(await readJsonFile(file) ?? {}).filter(([id, expiry]) => id.startsWith(prefix) && expiry > now);
  return parallelLimit(subagents, key) - taken.length;
}

// Shared with the Claude Code mod. Keep the existing local file for older
// clients. Cloud leases use a model prefix, independent of account and effort.
export async function reserveAgent(ctx, key, readSettings) {
  const local = key === null;
  const file = path.join(ctx.orchestrationHome, local ? 'local-agents.json' : 'model-agents.json');
  const token = (local ? '' : encodeURIComponent(key) + ':') + crypto.randomUUID();
  const update = op => new Promise((resolve, reject) => {
    let queue = pending.get(file);
    if (!queue) {
      queue = [];
      pending.set(file, queue);
      queueMicrotask(() => drain(file, queue));
    }
    queue.push({ op, ctx, key, token, readSettings: op === 'acquire' ? readSettings : null, resolve, reject });
  });
  await update('acquire');
  let renewing = false;
  const timer = setInterval(() => {
    if (renewing) return;
    renewing = true;
    update('renew').catch(() => {}).finally(() => { renewing = false; });
  }, 25_000);
  timer.unref();
  return async () => {
    clearInterval(timer);
    await update('release');
  };
}

// Hooks must tolerate concurrent callers and return once the service is ready.
export async function ensureLocal(ctx, signal) {
  const command = await localStartCommand(ctx);
  if (!command) return;
  try {
    const response = await ctx.fetch('http://127.0.0.1:8081/health', {
      signal: AbortSignal.any([signal, AbortSignal.timeout(1600)]), redirect: 'error',
    });
    const health = response.ok && await response.json();
    if (health && typeof health === 'object' && health.loaded !== false && health.status !== 'error') return;
  } catch {
    signal.throwIfAborted();
  }
  const env = { HOME: ctx.home, ORCHESTRATION_HOME: ctx.orchestrationHome };
  for (const key of ['PATH', 'SSH_AUTH_SOCK', 'USERPROFILE', 'SystemRoot', 'LOCALAPPDATA', 'TMPDIR', 'TEMP']) {
    if (ctx.env[key]) env[key] = ctx.env[key];
  }
  const result = await ctx.runCommand(command, [], {
    cwd: ctx.orchestrationHome, env, timeoutMs: 540_000, signal,
  });
  if (result.exitCode !== 0) {
    throw new Error('Could not start the local model service. ' + (result.stderr || '').trim().slice(-400));
  }
}
