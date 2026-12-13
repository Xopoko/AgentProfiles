import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { normPathKey, readJsonFile, writeFileAtomic } from './paths.mjs';
import { accountIdFromCodexAuth } from './seed.mjs';

export const RESERVE_FRESH_MS = 120_000;

const knownSubscriptionVendors = new Set(['openai', 'anthropic', 'google', 'github']);
const isCodexAccount = (source) => source.kind === 'subscription' && source.vendor === 'openai';

export const ANTIGRAVITY_QUOTA_GROUPS = { gemini: 'gemini models', 'claude-gpt': 'claude and gpt models' };

export function antigravityQuotaGroup(modelId) {
  return /^(?:claude|gpt)/i.test(modelId) ? 'claude-gpt' : 'gemini';
}

export function antigravityQuotaWindows(windows, group) {
  return windows.filter((window) => {
    const name = typeof window?.group === 'string' ? window.group.trim().toLowerCase() : 'gemini models';
    return name === ANTIGRAVITY_QUOTA_GROUPS[group];
  });
}

export function reservePercent(source) {
  const percent = source?.reservePercent;
  return source?.kind !== 'local' && Number.isInteger(percent) && percent > 0 && percent <= 100
    ? percent
    : 0;
}

function epoch(value) {
  const number = typeof value === 'string' ? Date.parse(value) : value;
  return Number.isFinite(number) ? number : null;
}

function codexHome(ctx, source) {
  return source.home?.trim() || ctx.codexHome;
}

export async function codexQuotaIdentity(home) {
  const accountId = await accountIdFromCodexAuth(home);
  return accountId
    ? createHash('sha256').update('openai:' + accountId.toLowerCase()).digest('hex')
    : null;
}

/**
 * Collect sources that consume a single provider account. Only stable hashed
 * identities are persisted. The auth files remain local to the account reader.
 */
export async function resolveReserveAccounts(ctx, sources) {
  const homes = new Map();
  const codexIdentities = await Promise.all(sources.map(async (source) => {
    if (!isCodexAccount(source)) return null;
    const home = codexHome(ctx, source);
    const key = normPathKey(home, ctx.platform);
    if (!homes.has(key)) homes.set(key, codexQuotaIdentity(home));
    return homes.get(key);
  }));
  const groups = new Map();
  const unknownProtected = (await Promise.all(sources.map(async (source, i) => {
    if (!isCodexAccount(source) || source.off || codexIdentities[i] || !reservePercent(source)) return null;
    const auth = await readJsonFile(path.join(codexHome(ctx, source), 'auth.json'));
    return Object.values(auth?.tokens ?? {}).some(Boolean) ? source : null;
  }))).filter(Boolean);
  const protectedCodex = sources.filter((source) => isCodexAccount(source) && reservePercent(source) > 0);

  const definitions = sources.map((source, i) => {
    const isSharedVendor = source.kind === 'subscription' && knownSubscriptionVendors.has(source.vendor);
    const identity = isCodexAccount(source) ? codexIdentities[i] : `${source.kind}:${source.vendor}`;
    const key = isSharedVendor && identity ? identity : source;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(source);
    return { source, isSharedVendor, identity, key };
  });

  return definitions.map(({ source, identity, key, isSharedVendor }) => {
    const group = groups.get(key);
    const uncertain = isCodexAccount(source) ? identity ? unknownProtected : protectedCodex : [];
    return {
      source,
      isSharedVendor,
      identity,
      identityKnown: Boolean(identity) && !uncertain.length,
      accountSources: group.map((alias) => alias.id),
      percent: Math.max(...group.map(reservePercent), ...uncertain.map(reservePercent)),
    };
  });
}

export function reserveObservation(result) {
  const checkedAt = epoch(result?.observedAt ?? result?.at);
  if (checkedAt === null) return null;
  const reported = result.ok && Array.isArray(result.windows) ? result.windows : [];
  const windows = reported.map((window) => {
    if (!window || typeof window !== 'object') return { remaining: null, resetsAt: null };
    const resetsAt = epoch(window.resetsAt);
    const group = typeof window.group === 'string' && window.group.trim();
    const scope = group ? { group } : {};
    if (window.unlimited === true) return { remaining: 100, resetsAt: null, ...scope };
    // A confirmed zero count means a spent quota even when its size is unknown.
    if (window.remaining === 0 || (Number.isFinite(window.usedPercent) && window.usedPercent >= 100 && !(window.remaining > 0))) return { remaining: 0, resetsAt, ...scope };
    if (window.hasQuota === false || !Number.isFinite(window.usedPercent)) return { remaining: null, resetsAt, ...scope };
    return { remaining: Math.min(100, Math.max(0, 100 - window.usedPercent)), resetsAt, ...scope };
  });
  return { checkedAt, windows };
}

function fresh(observation, now) {
  const at = observation?.checkedAt;
  return Number.isFinite(at) && at <= now && now - at < RESERVE_FRESH_MS;
}

/**
 * A fresh reading in every measured window is required to spend a protected
 * account. A window that has elapsed needs confirmation of the new quota.
 */
export function sourceReserve(source, snapshot, now = Date.now(), modelId) {
  const rows = snapshot?.sources;
  const entry = rows && Object.hasOwn(rows, source.id) ? rows[source.id] : null;
  const percent = source.kind === 'local' ? 0
    : Math.max(reservePercent(source), reservePercent({ reservePercent: entry?.percent }));
  const accountSources = entry?.accountSources ?? [source.id];
  let windows = fresh(entry, now) && Array.isArray(entry.windows) && entry.identityKnown !== false ? entry.windows : [];
  if (source.vendor === 'google' && modelId) {
    windows = antigravityQuotaWindows(windows, antigravityQuotaGroup(modelId));
  }
  const current = windows.filter((window) =>
    Number.isFinite(window?.remaining) && window.remaining >= 0 && window.remaining <= 100
    && (window.resetsAt === null || window.resetsAt > now),
  );
  const exhausted = snapshot?.selection === true && source.kind !== 'local'
    ? current.filter(({ remaining }) => remaining === 0)
    : [];
  const limited = exhausted.length ? exhausted
    : percent > 0 ? current.filter(({ remaining }) => remaining <= percent) : [];
  const remaining = current.length ? Math.min(...current.map((window) => window.remaining)) : null;
  const resetsAt = limited.length && limited.every((window) => Number.isFinite(window.resetsAt))
    ? Math.max(...limited.map((window) => window.resetsAt))
    : null;
  const reason = exhausted.length ? 'exhausted'
    : limited.length ? 'threshold'
    : percent > 0 && (current.length === 0 || current.length !== windows.length) ? 'unknown'
      : null;
  return { percent, remaining, blocked: Boolean(reason), reason, resetsAt, accountSources };
}

/** Rebind saved observations to the current source IDs and logins. */
export function assembleReserveSnapshot(accounts, cached, observations = new Map(), { fallback, selection = false } = {}) {
  const stored = [cached, fallback].flatMap((snapshot) =>
    snapshot?.version === 1 ? Object.values(snapshot.sources || {}) : [],
  );
  const pairs = [];
  for (const { source, isSharedVendor, identity, identityKnown, accountSources, percent } of accounts) {
    if (source.kind === 'local') continue;
    const candidates = identityKnown && isSharedVendor
      ? [...accountSources.map((id) => observations.get(id)), ...stored.filter((entry) => entry?.identity === identity)]
      : [];
    const best = candidates.reduce((chosen, reading) =>
      Number.isFinite(reading?.checkedAt) && (!chosen || reading.checkedAt > chosen.checkedAt) ? reading : chosen,
    null);
    pairs.push([source.id, {
        identity,
        identityKnown,
        accountSources,
        percent,
        checkedAt: best?.checkedAt ?? null,
        windows: Array.isArray(best?.windows) ? best.windows : [],
    }]);
  }
  return { version: 1, ...(selection && { selection: true }), sources: Object.fromEntries(pairs) };
}

const reservePath = (ctx) => path.join(ctx.orchestrationHome, 'reserve.json');

export async function readReserveFile(ctx) {
  return readJsonFile(reservePath(ctx));
}

const busy = new Set(['EEXIST', 'EPERM', 'EACCES', 'EBUSY']);

const heldTokens = new Set();

async function keepLock(lockPath, age) {
  if (age >= 60_000) return false;
  const token = await fs.readFile(lockPath, 'utf8');
  if (token.startsWith(process.pid + '-')) return heldTokens.has(token);
  if (age <= 10_000) return true;
  const pid = Number(token.split('-')[0]);
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code !== 'ESRCH';
  }
}

// Only one waiter may retire a given lock. Recheck after claiming it, since
// another waiter might already have replaced the file we saw on the first stat.
async function retireStaleLock(lockPath, token) {
  const stat = await fs.stat(lockPath).catch(() => null);
  if (!stat || await keepLock(lockPath, Date.now() - stat.mtimeMs)) return;
  const claimPath = lockPath + '.reap-' + stat.ctimeMs;
  const claim = await fs.open(claimPath, 'wx').catch(() => null);
  if (!claim) {
    const pending = await fs.stat(claimPath).catch(() => null);
    if (pending && Date.now() - pending.mtimeMs > 10_000) await fs.unlink(claimPath);
    return;
  }
  try {
    const current = await fs.stat(lockPath);
    if (current.ctimeMs !== stat.ctimeMs || current.ino !== stat.ino || current.mtimeMs !== stat.mtimeMs) return;
    const stale = lockPath + '.' + token;
    await fs.rename(lockPath, stale);
    await fs.unlink(stale);
  } finally {
    await claim.close().catch(() => {});
    await fs.unlink(claimPath).catch(() => {});
  }
}

/**
 * Merge quota observations while holding a short file lock. All probing happens
 * before the lock, so the UI and launcher never overwrite a newer observation.
 */
export async function publishReserveSnapshot(ctx, accounts, observations, options) {
  const file = reservePath(ctx);
  const lockPath = file + '.lock';
  const token = process.pid + '-' + randomUUID();
  let lock;
  try {
    await fs.mkdir(ctx.orchestrationHome, { recursive: true });
    for (let attempt = 0; attempt < 10; attempt++) {
      try {
        lock = await fs.open(lockPath, 'wx');
        heldTokens.add(token);
        await lock.writeFile(token);
        break;
      } catch (error) {
        if (lock || !busy.has(error.code)) throw error;
        await retireStaleLock(lockPath, token).catch(() => {});
        await delay(25);
      }
    }
    const snapshot = assembleReserveSnapshot(accounts, await readReserveFile(ctx), observations, options);
    if (lock && await fs.readFile(lockPath, 'utf8') === token) {
      await writeFileAtomic(file, JSON.stringify(snapshot) + '\n').catch(() => {});
    }
    return snapshot;
  } catch {
    return assembleReserveSnapshot(accounts, await readReserveFile(ctx), observations, options);
  } finally {
    if (lock) {
      await lock.close().catch(() => {});
      for (let attempt = 0; attempt < 10; attempt++) {
        try {
          if (await fs.readFile(lockPath, 'utf8') === token) await fs.unlink(lockPath);
          break;
        } catch (error) {
          if (!busy.has(error.code)) break;
          await delay(25);
        }
      }
      heldTokens.delete(token);
    }
  }
}

/**
 * Claude usage can be updated by its own session while the desktop window is
 * closed. Prefer that telemetry to the desktop's cached copy.
 */
export async function readReserveSnapshot(ctx, scheme, resolvedAccounts) {
  const sources = scheme?.sources ?? [];
  const selection = Boolean(scheme?.rules?.selection);
  if (!selection && !sources.some(reservePercent)) return null;
  const needsClaude = sources.some((source) =>
    source.kind === 'subscription' && source.vendor === 'anthropic' && (selection || reservePercent(source) > 0),
  );
  const [accounts, cached, claude] = await Promise.all([
    resolvedAccounts ?? resolveReserveAccounts(ctx, sources),
    readReserveFile(ctx),
    needsClaude ? readJsonFile(ctx.claudeUsagePath) : null,
  ]);
  const observations = new Map();
  if (claude && claude.ok !== false) {
    const reading = reserveObservation({ ...claude, ok: true });
    for (const source of sources) {
      if (source.kind === 'subscription' && source.vendor === 'anthropic') observations.set(source.id, reading);
    }
  }
  return assembleReserveSnapshot(accounts, cached, observations, { selection });
}
