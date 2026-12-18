import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { writeFileAtomic } from './paths.mjs';
import { withLock } from './scheme.mjs';
import { localStartEnabled, parallelLimit } from './parallel.mjs';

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

// Serialize a batch in-process before taking the cross-process lock. Otherwise
// 64 simultaneous starts would all retry the same file lock on each tick.
const pending = new Map();
function serialize(file, operation) {
  const next = (pending.get(file) ?? Promise.resolve()).then(operation);
  const tail = next.catch(() => {}).finally(() => {
    if (pending.get(file) === tail) pending.delete(file);
  });
  pending.set(file, tail);
  return next;
}

// Shared with the Claude Code mod. Keep the existing local file for older
// clients. Cloud leases use a model prefix, independent of account and effort.
export async function reserveAgent(ctx, key, readSettings) {
  const local = key === null;
  const file = path.join(ctx.orchestrationHome, local ? 'local-agents.json' : 'model-agents.json');
  const prefix = local ? '' : encodeURIComponent(key) + ':';
  const token = prefix + crypto.randomUUID();
  const update = (op) => serialize(file, () => withLock(file + '.lock', ctx, async () => {
    const text = await fs.readFile(file, 'utf8').catch(err => {
      if (err.code === 'ENOENT') return '{}';
      throw err;
    });
    const now = ctx.now();
    const active = Object.fromEntries(Object.entries(JSON.parse(text)).filter(([, expiry]) => expiry > now));
    if (op === 'acquire') {
      const limit = parallelLimit(await readSettings(), key);
      const count = Object.keys(active).filter(id => id.startsWith(prefix)).length;
      if (count >= limit) {
        const pool = local ? 'локальных субагентов' : 'субагентов ' + key;
        throw new Error(`Достигнут лимит ${pool} в настройках AgentProfiles (${limit}). Сейчас занято ${count}. Дождитесь завершения одной задачи и повторите запрос.`);
      }
    }
    if (op === 'release') delete active[token];
    else if (op === 'acquire' || active[token]) active[token] = now + 120_000;
    await writeFileAtomic(file, JSON.stringify(active));
  }));
  await update('acquire');
  const timer = setInterval(() => update('renew').catch(() => {}), 25_000);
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
