import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { createContext } from '../core/paths.mjs';
import {
  assembleReserveSnapshot,
  publishReserveSnapshot,
  readReserveFile,
  readReserveSnapshot,
  reserveObservation,
  resolveReserveAccounts,
  sourceReserve,
} from '../core/reserve.mjs';
import { refreshReserveSnapshot, status } from '../core/status.mjs';

const now = Date.parse('2026-12-12T12:00:00Z');
const future = now + 60_000;
const google = { id: 'google', vendor: 'google', kind: 'subscription', reservePercent: 20 };

function measured(windows, time = now) {
  return reserveObservation({
    ok: true,
    observedAt: time,
    windows: windows.map(([usedPercent, resetsAt]) => ({ usedPercent, resetsAt })),
  });
}

function observationFor(source, observation) {
  return { sources: { [source.id]: observation } };
}

async function tempContext(run, overrides = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'orch-reserve-'));
  try {
    const ctx = createContext({
      home: dir,
      env: { HOME: dir, USERPROFILE: dir },
      userEnv: {},
      platform: 'win32',
      now: () => now,
      ...overrides,
    });
    await run(ctx);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

async function codexAuth(home, accountId) {
  await fs.mkdir(home, { recursive: true });
  await fs.writeFile(path.join(home, 'auth.json'), JSON.stringify({
    tokens: { account_id: accountId, access_token: 'fake-token-never-copy' },
  }));
}

describe('personal reserve', () => {
  it('uses the tightest active window at the inclusive boundary', () => {
    const status = observationFor(google, measured([[79, future], [80, future + 500]]));
    assert.deepEqual(sourceReserve(google, status, now), {
      percent: 20, remaining: 20, blocked: true, reason: 'threshold',
      resetsAt: future + 500, accountSources: ['google'],
    });
    const above = observationFor(google, measured([[79.9, future]]));
    assert.equal(sourceReserve(google, above, now).blocked, false);
  });

  it('requests a fresh reading after rollover and leaves unguarded accounts available', () => {
    const expired = observationFor(google, measured([[70, future], [80, now]]));
    assert.equal(sourceReserve(google, expired, now).reason, 'unknown');
    assert.equal(sourceReserve(google, expired, now + 120_000).remaining, null);
    const missing = observationFor(google, measured([[undefined, future], [30, future]]));
    assert.equal(sourceReserve(google, missing, now).reason, 'unknown');
    assert.equal(sourceReserve({ ...google, reservePercent: 0 }, missing, now).blocked, false);
    assert.equal(sourceReserve({ ...google, kind: 'local' }, missing, now).blocked, false);
  });

  it('shares the highest configured reserve and rejects readings after a sign-in change', () =>
    tempContext(async (ctx) => {
      const main = { id: 'main', vendor: 'openai', kind: 'subscription', name: 'Main', reservePercent: 25, off: true };
      const alias = { ...main, id: 'alias', name: 'Codex', home: path.join(ctx.home, 'alias'), reservePercent: 0, off: false };
      const scheme = { sources: [main, alias, google] };
      await codexAuth(ctx.codexHome, 'fake-account-A');
      await codexAuth(alias.home, 'FAKE-ACCOUNT-A');
      const accounts = await resolveReserveAccounts(ctx, scheme.sources);
      const observations = new Map([
        [alias.id, measured([[78, future]])],
        [google.id, measured([[40, future]])],
      ]);
      await publishReserveSnapshot(ctx, accounts, observations);

      const readback = await readReserveSnapshot(ctx, scheme);
      assert.equal(sourceReserve(alias, readback, now).reason, 'threshold');
      assert.deepEqual(sourceReserve(alias, readback, now).accountSources, ['main', 'alias']);
      assert.equal(sourceReserve(main, readback, now).remaining, 22);
      const disk = JSON.stringify(await readReserveFile(ctx));
      for (const secret of ['fake-account-a', 'fake-token-never-copy', 'auth.json']) {
        assert.ok(!disk.toLowerCase().includes(secret));
      }

      await codexAuth(alias.home, 'fake-account-B');
      const rebound = await readReserveSnapshot(ctx, scheme);
      assert.equal(sourceReserve(alias, rebound, now).remaining, null);
      assert.equal(sourceReserve(alias, rebound, now).blocked, false);
      assert.equal(sourceReserve(main, rebound, now).remaining, 22);

      await fs.unlink(path.join(ctx.codexHome, 'auth.json'));
      const unverified = await readReserveSnapshot(ctx, scheme);
      assert.equal(sourceReserve(alias, unverified, now).blocked, false);
      main.off = false;
      assert.equal(sourceReserve(alias, await readReserveSnapshot(ctx, scheme), now).blocked, false);
      assert.equal(sourceReserve(google, unverified, now).blocked, false);
    }));

  it('leaves a slow publisher alone and recovers a stale abandoned lock', () =>
    tempContext(async (ctx) => {
      const accounts = await resolveReserveAccounts(ctx, [google]);
      const lock = path.join(ctx.orchestrationHome, 'reserve.json.lock');
      await fs.mkdir(ctx.orchestrationHome);
      await fs.writeFile(lock, process.ppid + '-active');
      await fs.utimes(lock, 1, new Date(Date.now() - 15_000));
      await publishReserveSnapshot(ctx, accounts, new Map());
      assert.equal(await fs.readFile(lock, 'utf8'), process.ppid + '-active');
      assert.equal(await readReserveFile(ctx), null);
      await fs.writeFile(lock, '');
      await fs.utimes(lock, 1, 1);
      await Promise.all([10, 20].map((used) => publishReserveSnapshot(ctx, accounts,
        new Map([[google.id, measured([[used, future]], now + used)]]))));
      assert.equal((await readReserveFile(ctx)).sources.google.checkedAt, now + 20);
      assert.deepEqual(await fs.readdir(ctx.orchestrationHome), ['reserve.json']);
    }));

  for (const [description, pid, age] of [
    ['a minute-old lock with a live foreign PID', process.ppid, 65_000],
    ['a fresh abandoned lock from this process', process.pid, 0],
  ]) {
    it('recovers ' + description, () =>
      tempContext(async (ctx) => {
        const accounts = await resolveReserveAccounts(ctx, [google]);
        const lock = path.join(ctx.orchestrationHome, 'reserve.json.lock');
        await fs.mkdir(ctx.orchestrationHome);
        await fs.writeFile(lock, pid + '-abandoned');
        if (age) await fs.utimes(lock, 1, new Date(Date.now() - age));
        const snapshot = await publishReserveSnapshot(ctx, accounts, new Map());
        assert.deepEqual(await readReserveFile(ctx), snapshot);
        assert.deepEqual(await fs.readdir(ctx.orchestrationHome), ['reserve.json']);
      }));
  }

  it('keeps the newest observation across concurrent publishers', () =>
    tempContext(async (ctx) => {
      const group = await resolveReserveAccounts(ctx, [google]);
      await Promise.all([
        publishReserveSnapshot(ctx, group, new Map([[google.id, measured([[80, future]])]])),
        publishReserveSnapshot(ctx, group, new Map([[google.id, measured([[10, future]], now - 1)]])),
      ]);
      const snapshot = await readReserveSnapshot(ctx, { sources: [google] });
      assert.equal(sourceReserve(google, snapshot, now).reason, 'threshold');
      assert.deepEqual(
        assembleReserveSnapshot(group, snapshot).sources[google.id].windows,
        [{ remaining: 20, resetsAt: future }],
      );
    }));

  it('refreshes only the requested protected account and keeps a fresh reading', () => {
    const seen = [];
    return tempContext(async (ctx) => {
      const github = { id: 'copilot', kind: 'subscription', vendor: 'github', reservePercent: 20 };
      const claude = { id: 'claude', kind: 'subscription', vendor: 'anthropic', reservePercent: 20 };
      const scheme = { sources: [github, google, claude] };
      const select = { sourceIds: [github.id] };
      const snapshot = await refreshReserveSnapshot(ctx, scheme, select);
      assert.equal(sourceReserve(github, snapshot, now).remaining, 18);
      assert.equal(sourceReserve(github, snapshot, now).reason, 'threshold');
      assert.equal(sourceReserve(google, snapshot, now).reason, 'unknown');
      await refreshReserveSnapshot(ctx, scheme, select);
      assert.deepEqual(seen, ['gh']);
      const refreshed = await refreshReserveSnapshot(ctx, scheme, { ...select, force: true });
      assert.equal(sourceReserve(github, refreshed, now).remaining, 12);
      assert.deepEqual(seen, ['gh', 'gh']);
      assert.equal(await fs.stat(ctx.usagePath).catch(() => null), null);
    }, {
      runCommand: async (cmd) => {
        seen.push(cmd);
        assert.equal(cmd, 'gh');
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            quota_snapshots: { premium_interactions: { percent_remaining: seen.length === 1 ? 18 : 12 } },
          }),
          stderr: '',
        };
      },
    });
  });

  it('reads Claude telemetry directly and reports the same reserve to the UI', () =>
    tempContext(async (ctx) => {
      const source = { id: 'claude', kind: 'subscription', vendor: 'anthropic', reservePercent: 15 };
      const scheme = { sources: [source] };
      await fs.mkdir(ctx.orchestrationHome, { recursive: true });
      await fs.writeFile(ctx.claudeUsagePath, JSON.stringify({
        at: new Date(now).toISOString(),
        windows: [{ name: 'week', usedPercent: 87, resetsAt: new Date(future).toISOString() }],
      }));
      const direct = sourceReserve(source, await readReserveSnapshot(ctx, scheme), now);
      assert.equal(direct.reason, 'threshold');
      const ui = await status({ ...ctx, scheme });
      assert.deepEqual(ui.sources[source.id].reserve, direct);
    }, { fetch: async () => ({ ok: false, status: 404 }) }));

  it('uses the desktop reading of Copilot exhaustion in selection without an active reserve', () => {
    let queries = 0;
    const remaining = { percent_remaining: 0, remaining: 0, entitlement: 100 };
    return tempContext(async (ctx) => {
      const source = { id: 'copilot', kind: 'subscription', vendor: 'github', reservePercent: 0 };
      const scheme = { sources: [source], rules: { selection: { mode: 'lead' } } };
      const select = { sourceIds: [source.id], force: true };
      assert.equal(sourceReserve(source, await refreshReserveSnapshot(ctx, scheme, select), now).blocked, false);
      assert.equal(queries, 0);

      const live = await status({ ...ctx, scheme });
      assert.equal(live.sources[source.id].reserve.reason, 'exhausted');
      const snapshot = await refreshReserveSnapshot(ctx, scheme, select);
      assert.equal(snapshot.selection, true);
      assert.equal(queries, 1);
      assert.deepEqual(sourceReserve(source, snapshot, now), {
        percent: 0, remaining: 0, blocked: true, reason: 'exhausted',
        resetsAt: future, accountSources: [source.id],
      });
      assert.equal(sourceReserve(source, snapshot, future).blocked, false);
      assert.equal(sourceReserve(source, snapshot, now + 120_000).blocked, false);
      assert.equal(await readReserveSnapshot(ctx, { sources: [source] }), null);
      assert.equal(await fs.stat(ctx.usagePath).catch(() => null), null);
    }, {
      fetch: async () => ({ ok: false, status: 404 }),
      runCommand: async (cmd) => {
        if (cmd === 'where.exe') return { exitCode: 1 };
        queries++;
        assert.equal(cmd, 'gh');
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            quota_snapshots: { premium_interactions: remaining },
            quota_reset_date_utc: new Date(future).toISOString(),
          }),
          stderr: '',
        };
      },
    });
  });

  it('uses exact Copilot counts when a rounded percent disagrees or is unavailable', () => {
    let quota = { percent_remaining: 0, remaining: 1, entitlement: 100_000 };
    return tempContext(async (ctx) => {
      const source = { id: 'copilot', kind: 'subscription', vendor: 'github' };
      const scheme = { sources: [source], rules: { selection: { mode: 'lead' } } };
      const available = await status({ ...ctx, scheme });
      assert.equal(available.sources.copilot.reserve.blocked, false);
      assert.ok(available.sources.copilot.reserve.remaining > 0);

      quota = { percent_remaining: 0, quota_remaining: 1 };
      const missingCapacity = await status({ ...ctx, scheme });
      assert.equal(missingCapacity.sources.copilot.reserve.blocked, false);
      assert.equal(missingCapacity.sources.copilot.reserve.remaining, null);

      quota = { percent_remaining: 0, has_quota: false };
      const empty = await status({ ...ctx, scheme });
      assert.equal(empty.sources.copilot.reserve.reason, 'exhausted');

      quota = { remaining: 0, entitlement: 100_000 };
      const spent = await status({ ...ctx, scheme });
      assert.equal(spent.sources.copilot.reserve.reason, 'exhausted');
      assert.equal(spent.sources.copilot.reserve.resetsAt, future);
    }, {
      fetch: async () => ({ ok: false, status: 404 }),
      runCommand: async () => ({
        exitCode: 0,
        stdout: JSON.stringify({
          quota_snapshots: { premium_interactions: quota },
          quota_reset_date_utc: new Date(future).toISOString(),
        }),
        stderr: '',
      }),
    });
  });

  it('keeps Antigravity quota groups separate in the desktop snapshot and refresh', () => {
    let queries = 0;
    return tempContext(async (ctx) => {
      const source = { ...google, reservePercent: 20 };
      const claude = { id: 'claude', kind: 'subscription', vendor: 'anthropic' };
      const scheme = {
        sources: [source, claude],
        subagents: { levels: [{ executors: [{ source: source.id, model: 'gemini-4-neon-high' }] }] },
        rules: { selection: { mode: 'lead' } },
      };
      const accounts = await resolveReserveAccounts(ctx, scheme.sources);
      const old = reserveObservation({
        ok: true, observedAt: now - 1, windows: [
          { usedPercent: 90, resetsAt: now },
          { usedPercent: 100, resetsAt: future, group: 'Claude and GPT models' },
        ],
      });
      await publishReserveSnapshot(ctx, accounts, new Map([[source.id, old]]), { selection: true });

      const updated = await refreshReserveSnapshot(ctx, scheme);
      assert.equal(queries, 1, 'a stale Gemini window needs a refresh even when the Claude/GPT pool is spent');
      assert.equal(sourceReserve(source, updated, now, 'gemini-4-neon-high').remaining, 44);
      assert.equal(sourceReserve(source, updated, now, 'gpt-test').reason, 'exhausted');

      await fs.writeFile(ctx.usagePath, JSON.stringify({
        sources: {}, models: { 'antigravity:claude-gpt': { exhaustedUntil: future } },
      }));
      await fs.mkdir(path.dirname(ctx.legacyClaudeLimitsPath), { recursive: true });
      await fs.writeFile(ctx.legacyClaudeLimitsPath, JSON.stringify({ 'claude-opus-5-5': future }));
      const live = await status({ ...ctx, scheme });
      assert.equal(live.sources.google.quotaGroups.gemini.reserve.blocked, false);
      assert.equal(live.sources.google.quotaGroups['claude-gpt'].exhaustedUntil, new Date(future).toISOString());
      assert.equal(live.sources.claude.models, undefined);
    }, {
      fetch: async () => ({ ok: false, status: 404 }),
      runCommand: async (cmd) => {
        if (cmd === 'where.exe') return { exitCode: 0, stdout: 'C:\\tools\\agy.exe', stderr: '' };
        assert.match(cmd, /agy\.exe$/i);
        queries++;
        const reset = new Date(future).toISOString();
        return {
          exitCode: 0, stderr: '', stdout: [
            `Gemini Models\tWeekly Limit Remaining\t44%\t${reset}`,
            `Claude and GPT models\tWeekly Limit Remaining\t0%\t${reset}`,
          ].join('\n'),
        };
      },
    });
  });

  it('treats a zero Copilot count as spent when the quota size is unknown', () => {
    const source = { id: 'copilot', kind: 'subscription', vendor: 'github' };
    const observation = reserveObservation({
      ok: true, observedAt: now,
      windows: [{ name: 'month', usedPercent: null, resetsAt: future, remaining: 0, hasQuota: false }],
    });
    const snapshot = { selection: true, sources: { copilot: { ...observation, accountSources: ['copilot'] } } };
    assert.deepEqual(sourceReserve(source, snapshot, now), {
      percent: 0, remaining: 0, blocked: true, reason: 'exhausted', resetsAt: future, accountSources: ['copilot'],
    });
  });
});
