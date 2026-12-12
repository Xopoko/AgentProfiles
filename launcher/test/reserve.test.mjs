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
      assert.equal(sourceReserve(alias, unverified, now).reason, 'unknown');
      assert.equal(sourceReserve(google, unverified, now).blocked, false);
    }));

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
});
