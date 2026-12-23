import fs from 'node:fs/promises';
import path from 'node:path';
import { localStartCommand } from './local-agents.mjs';
import { reportHeaders, reportRun } from './history.mjs';
import { binaryLookup, claudeLimitKey, missingAgentIds, SUPPORTED_AGENTS } from './route.mjs';
import { resolveAgentBinary } from './catalog.mjs';
import { queryClaudeRateLimits } from './account-models.mjs';
import {
  HIDDEN_ENV,
  codexProfileEnv,
  createContext,
  isDir,
  readJsonFile,
} from './paths.mjs';
import { clearExhaustion, loadScheme, mainAccountSources, readUsage } from './scheme.mjs';
import {
  antigravityQuotaWindows,
  assembleReserveSnapshot,
  codexQuotaIdentity,
  publishReserveSnapshot,
  readReserveSnapshot,
  reserveObservation,
  reservePercent,
  resolveReserveAccounts,
  sourceReserve,
} from './reserve.mjs';
import { DEFAULT_STRATA_URL, planFromCodexAuth } from './seed.mjs';
import { message } from './messages.mjs';

const PROBE_TIMEOUT_MS = 15_000;
const PROBE_CACHE_MS = 60_000;
const RUNNING_STALE_MS = 120 * 60_000;

/** @type {Map<string, { at: number, value: any }>} */
const probeCache = new Map();
/** @type {Map<string, Promise<any>>} Probes still running, shared by callers of the same key. */
const probeInFlight = new Map();

export function clearStatusCache() {
  probeCache.clear();
  probeInFlight.clear();
}

function clampPct(val) {
  return Math.max(0, Math.min(100, val));
}

function capitalize(str) {
  if (typeof str !== 'string' || !str.trim()) return null;
  const s = str.trim();
  return s.charAt(0).toUpperCase() + s.slice(1).toLowerCase();
}

function toIsoFromEpoch(ts) {
  if (typeof ts !== 'number' || !Number.isFinite(ts) || ts <= 0) return null;
  const ms = ts > 1e12 ? ts : ts * 1000;
  if (ms > 8.64e15) return null;
  return new Date(ms).toISOString();
}

/**
 * Map a Codex rate limit window's duration (in minutes) to `5h`, `week`, or `month`.
 * @param {object} win
 * @param {'primary' | 'secondary'} slot
 * @param {number} nowMs
 */
export function codexWindowName(win, slot, nowMs) {
  const mins =
    win.windowDurationMins ?? win.window_duration_mins ?? win.windowMinutes ?? win.durationMins;
  if (typeof mins === 'number' && Number.isFinite(mins) && mins > 0) {
    if (mins <= 600) return '5h';
    if (mins <= 15_000) return 'week';
    return 'month';
  }
  if (typeof win.resetsAt === 'number' && Number.isFinite(win.resetsAt)) {
    const ms = win.resetsAt > 1e12 ? win.resetsAt : win.resetsAt * 1000;
    const diffHours = (ms - nowMs) / 3_600_000;
    if (diffHours <= 8) return '5h';
    if (diffHours <= 200) return 'week';
    return 'month';
  }
  return slot === 'primary' ? '5h' : 'week';
}

/**
 * Map the raw `account/rateLimits/read` JSON-RPC result into status source format.
 * @param {any} result
 * @param {{ plan?: string | null, now?: number }} [opts]
 */
export function mapCodexRateLimits(result, opts = {}) {
  const now = opts.now ?? Date.now();
  const rl = result?.rateLimits;
  const windows = [];
  for (const [slot, win] of [
    ['primary', rl?.primary],
    ['secondary', rl?.secondary],
  ]) {
    if (!win || typeof win !== 'object') continue;
    windows.push({
      name: codexWindowName(win, slot, now),
      usedPercent: typeof win.usedPercent === 'number' && Number.isFinite(win.usedPercent)
        ? clampPct(win.usedPercent)
        : null,
      resetsAt: toIsoFromEpoch(win.resetsAt),
    });
  }

  const order = { '5h': 0, week: 1, month: 2 };
  windows.sort((a, b) => (order[a.name] ?? 9) - (order[b.name] ?? 9));

  const plan = opts.plan ?? capitalize(rl?.planType) ?? null;
  const resetCredits =
    typeof result?.rateLimitResetCredits?.availableCount === 'number'
      ? result.rateLimitResetCredits.availableCount
      : 0;

  return {
    ok: true,
    ...(plan ? { plan } : {}),
    windows,
    resetCredits,
  };
}

/**
 * Read-only JSON-RPC probe of `codex app-server`:
 * initialize -> initialized -> account/rateLimits/read ONLY.
 * NEVER calls `account/rateLimitResetCredit/consume` or any mutating RPC.
 *
 * @param {ReturnType<typeof createContext>} ctx
 * @param {string} codexBin
 * @param {string} codexHome
 */
async function probeCodexRateLimitsRpc(ctx, codexBin, codexHome) {
  const isWin = ctx.platform === 'win32';
  const needsShell = isWin && /\.(?:cmd|bat)$/i.test(codexBin);
  const spawnCmd = needsShell ? (ctx.env.ComSpec || 'cmd.exe') : codexBin;
  const spawnArgs = needsShell ? ['/d', '/s', '/c', codexBin, 'app-server'] : ['app-server'];

  const env = codexProfileEnv(ctx, codexHome);
  const child = ctx.spawn(spawnCmd, spawnArgs, {
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });

  return new Promise((resolve, reject) => {
    let settled = false;
    let buf = '';
    let stderr = '';

    const finish = (fn, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        child.stdin?.end();
      } catch {}
      try {
        child.kill();
      } catch {}
      fn(val);
    };

    const timer = setTimeout(() => {
      const error = new Error(message('core.statusCodexTimeout', 'Таймаут опроса codex app-server (15 с).'));
      finish(reject, Object.assign(error, { problem: 'timeout' }));
    }, PROBE_TIMEOUT_MS);

    child.on?.('error', (err) => {
      finish(reject, err);
    });

    // A pipe closed early (EPIPE) fails this probe instead of escaping as an uncaught error.
    child.stdin?.on?.('error', (err) => {
      finish(reject, err);
    });

    child.on?.('exit', (code) => {
      if (!settled) {
        const msg = stderr.trim() || message('core.statusCodexExit', 'codex app-server завершился с кодом {code}', { code });
        finish(reject, new Error(msg));
      }
    });

    child.stderr?.on('data', (chunk) => {
      stderr = (stderr + chunk.toString('utf8')).slice(-1000);
    });

    child.stdout?.on('data', (chunk) => {
      if (settled) return;
      buf += chunk.toString('utf8');
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        let msg;
        try {
          msg = JSON.parse(line);
        } catch {
          continue;
        }
        if (msg?.id === 1) {
          if (msg.error) {
            finish(reject, new Error(msg.error.message || message('core.statusCodexInitialize', 'Ошибка initialize')));
            return;
          }
          try {
            child.stdin.write(JSON.stringify({ method: 'initialized' }) + '\n');
            child.stdin.write(
              JSON.stringify({ method: 'account/rateLimits/read', id: 2, params: null }) + '\n',
            );
          } catch (err) {
            finish(reject, err);
            return;
          }
        } else if (msg?.id === 2) {
          if (msg.error) {
            finish(reject, new Error(msg.error.message || message('core.statusCodexLimits', 'Ошибка чтения лимитов')));
            return;
          }
          finish(resolve, msg.result);
          return;
        }
      }
    });

    try {
      child.stdin.write(
        JSON.stringify({
          method: 'initialize',
          id: 1,
          params: {
            clientInfo: {
              name: 'orchestration',
              title: 'Orchestration',
              version: '0.1.0',
            },
          },
        }) + '\n',
      );
    } catch (err) {
      finish(reject, err);
    }
  });
}

const LIFTED_BELOW_PERCENT = 90;

/**
 * A saved exhaustion mark is lifted when live limits no longer show it: every window has
 * room and none ends at the marked time. Marks are written at the end of a full window, or
 * of the nearest window when Codex refused without a full one, so a mark that matches no
 * live window means the limits were reset early.
 *
 * @param {number} untilMs
 * @param {Array<{ usedPercent?: number, resetsAt?: string | null }>} windows
 */
export function exhaustionLifted(untilMs, windows) {
  if (!Array.isArray(windows) || windows.length === 0) return false;
  if (windows.some((w) => !Number.isFinite(w?.usedPercent) || w.usedPercent >= LIFTED_BELOW_PERCENT)) return false;
  return !windows.some((w) => {
    const at = w?.resetsAt ? Date.parse(w.resetsAt) : NaN;
    return Number.isFinite(at) && Math.abs(at - untilMs) <= 60_000;
  });
}

/**
 * Parse `agy usage` tab-separated output into `{ ok: true, windows }`.
 * Lines like:
 *   Gemini Models\tWeekly Limit Remaining\t77%\t2026-12-14T22:37:51Z
 *   Claude and GPT models\tFive Hour Limit Remaining\t100%\t
 *
 * @param {string} stdout
 */
export function parseAgyUsage(stdout) {
  const primary = [];
  const extra = [];

  for (const rawLine of (stdout || '').split(/\r?\n/)) {
    if (!rawLine.includes('\t')) continue;
    const parts = rawLine.split('\t').map((p) => p.trim());
    const [group, label, pctStr, resetStr] = parts;
    if (!group || !label || !pctStr) continue;
    const pctMatch = /^(\d+(?:\.\d+)?)%$/.exec(pctStr);
    if (!pctMatch) continue;

    const remaining = parseFloat(pctMatch[1]);
    const usedPercent = clampPct(100 - remaining);
    let name;
    if (/five\s*hour|5\s*h/i.test(label)) name = '5h';
    else if (/week/i.test(label)) name = 'week';
    else if (/month/i.test(label)) name = 'month';
    else name = label.toLowerCase();

    const resetsAt = resetStr ? resetStr : null;
    if (group.toLowerCase() === 'gemini models') {
      primary.push({ name, usedPercent, resetsAt });
    } else {
      extra.push({ name, group, usedPercent, resetsAt });
    }
  }

  const order = { '5h': 0, week: 1, month: 2 };
  primary.sort((a, b) => (order[a.name] ?? 9) - (order[b.name] ?? 9));
  extra.sort((a, b) => a.group.localeCompare(b.group) || (order[a.name] ?? 9) - (order[b.name] ?? 9));

  const windows = [...primary, ...extra];
  if (windows.length === 0) {
    return { ok: false, error: message('core.statusAgyParse', 'Не удалось разобрать вывод agy usage.') };
  }
  return { ok: true, windows };
}

/**
 * Parse `gh api copilot_internal/user` JSON response, tolerating missing fields.
 * @param {any} data
 */
export function parseCopilotUserQuota(data) {
  if (!data || typeof data !== 'object') {
    return { ok: false, error: message('core.statusCopilotEmpty', 'Пустой ответ copilot_internal/user.') };
  }

  const plan = capitalize(data.copilot_plan);
  const resetsAt =
    typeof data.quota_reset_date_utc === 'string' && data.quota_reset_date_utc.trim()
      ? data.quota_reset_date_utc.trim()
      : typeof data.quota_reset_date === 'string' && data.quota_reset_date.trim()
        ? `${data.quota_reset_date.trim()}T00:00:00Z`
        : null;

  const windows = [];
  const pi = data.quota_snapshots?.premium_interactions;
  if (pi && typeof pi === 'object') {
    if (pi.unlimited === true) {
      windows.push({ name: 'month', usedPercent: 0, resetsAt, unlimited: true });
    } else {
      const entitlement = pi.entitlement;
      const remaining = Number.isFinite(pi.remaining) ? pi.remaining : pi.quota_remaining;
      const exact = Number.isFinite(entitlement) && entitlement > 0 && Number.isFinite(remaining) && remaining >= 0;
      let percent = pi.percent_remaining;
      // Some responses round a nearly empty quota to 0%. The counts distinguish
      // that case from a spent quota, and still work when the percent is absent.
      if (exact && (remaining === 0 || !Number.isFinite(percent) || percent <= 0)) {
        percent = 100 * remaining / entitlement;
      } else if (remaining > 0 && percent <= 0) {
        percent = null;
      }
      if (Number.isFinite(percent) || Number.isFinite(remaining)) {
        windows.push({
          name: 'month',
          usedPercent: Number.isFinite(percent) ? clampPct(100 - percent) : null,
          resetsAt,
          ...(Number.isFinite(entitlement) && { entitlement }),
          ...(Number.isFinite(remaining) && { remaining }),
          ...(pi.has_quota === false && { hasQuota: false }),
        });
      }
    }
  }

  return {
    ok: true,
    ...(plan ? { plan } : {}),
    windows,
  };
}

/**
 * Resolve active `exhaustedUntil` (ISO string or null) for each source from
 * usage.json or legacy ~/.claude/codex-subagents/accounts.json.
 */
async function readExhaustionMap(ctx, sources, now) {
  const usage = await readUsage(ctx);
  const legacy = await fs.stat(ctx.usagePath).then(() => false, (err) => err.code === 'ENOENT');
  const legacyAccounts = legacy && await readJsonFile(ctx.legacyAccountsPath);
  const legacyByLower = new Map();
  if (legacyAccounts && typeof legacyAccounts === 'object') {
    for (const [key, val] of Object.entries(legacyAccounts)) {
      if (val && typeof val === 'object') {
        legacyByLower.set(key.toLowerCase(), val);
      }
    }
  }

  const bySourceId = new Map();
  for (const src of sources) {
    let entry = usage.sources?.[src.id];
    if (!entry) {
      if (src.vendor === 'openai' && typeof src.name === 'string') {
        entry = legacyByLower.get(src.name.toLowerCase());
      } else if (src.vendor === 'google') {
        entry = legacyByLower.get('fallback=antigravity');
      } else if (src.vendor === 'github') {
        entry = legacyByLower.get('fallback=copilot');
      } else if (src.vendor === 'strata') {
        entry = legacyByLower.get('fallback=local');
      }
    }
    const untilMs = typeof entry === 'number' ? entry : entry?.exhaustedUntil;
    const exhaustedUntil = untilMs > now && untilMs <= 8.64e15 ? new Date(untilMs).toISOString() : null;
    bySourceId.set(src.id, {
      exhaustedUntil,
      estimated: exhaustedUntil && entry?.estimated === true,
      legacy,
    });
  }

  // Per-model Claude limits: prefer usage.json `models`, fallback to legacy claude-limits.json
  const claudeLimits = {};
  const claudePriority = new Map();
  const agyLimits = {};
  const usageModels = Object.entries(usage.models || {});
  const legacyModels = legacy ? Object.entries(await readJsonFile(ctx.legacyClaudeLimitsPath) || {}) : [];
  for (const [modelId, val] of [...usageModels, ...legacyModels]) {
    const untilMs =
      typeof val === 'number'
        ? val
        : typeof val?.exhaustedUntil === 'number'
          ? val.exhaustedUntil
          : 0;
    if (untilMs > now && untilMs <= 8.64e15) {
      const exhaustedUntil = new Date(untilMs).toISOString();
      if (modelId.startsWith('antigravity:')) agyLimits[modelId.slice('antigravity:'.length)] = { exhaustedUntil, estimated: val?.estimated };
      else {
        const key = claudeLimitKey(modelId);
        // An active normalized key outranks every alias, then the latest reset wins.
        const priority = key === modelId ? Infinity : untilMs;
        if (priority > (claudePriority.get(key) ?? -Infinity)) {
          claudePriority.set(key, priority);
          claudeLimits[key] = { exhaustedUntil, ...(val?.estimated === true && { estimated: true }) };
        }
      }
    }
  }

  return { bySourceId, claudeLimits, agyLimits };
}

async function fetchJson(ctx, url, timeoutMs = PROBE_TIMEOUT_MS) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await ctx.fetch(url, { signal: controller.signal });
    if (!res.ok) return { ok: false, status: res.status };
    const data = await res.json();
    return { ok: true, data };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  } finally {
    clearTimeout(timer);
  }
}

export async function cachedProbe(ctx, key, fn, valid = () => true) {
  const useCache = !ctx.isCustom && !ctx.bypassCache;
  if (!useCache) return fn();
  const now = ctx.now();
  const hit = probeCache.get(key);
  if (hit && now - hit.at < PROBE_CACHE_MS && valid(hit.value, now)) {
    return hit.value;
  }
  const pending = probeInFlight.get(key);
  if (pending) return pending;

  const promise = Promise.resolve(fn());
  probeInFlight.set(key, promise);
  try {
    const value = await promise;
    // A forced refresh can invalidate this request before it completes.
    if (probeInFlight.get(key) === promise) probeCache.set(key, { at: now, value });
    return value;
  } finally {
    if (probeInFlight.get(key) === promise) probeInFlight.delete(key);
  }
}

async function quotaProbe(ctx, key, fn) {
  return cachedProbe(ctx, key, async () => ({ ...await fn(), observedAt: ctx.now() }), (value, now) => {
    const observedAt = value.observedAt;
    return !value.windows?.some(({ resetsAt }) => {
      const end = Date.parse(resetsAt);
      return end > observedAt && end <= now;
    });
  });
}

// Only account-wide limits apply to every Claude model. The same /usage
// response can include a separate weekly allowance for e.g. Fable.
async function probeClaudeQuota(ctx, bin) {
  if (!bin) return null;
  const result = await quotaProbe(ctx, `anthropic:${ctx.claudeConfigDir}`, async () => {
    const limits = await queryClaudeRateLimits(ctx, bin).catch(() => null);
    const windows = [];
    for (const [name, window] of [['5h', limits?.five_hour], ['week', limits?.seven_day]]) {
      if (window == null) continue;
      const { utilization, resets_at: reset } = window;
      const validReset = reset == null || (typeof reset === 'string' && Number.isFinite(Date.parse(reset)));
      const usedPercent = validReset && Number.isFinite(utilization) && utilization >= 0 ? clampPct(utilization) : null;
      windows.push({ name, usedPercent, resetsAt: validReset ? reset ?? null : null });
    }
    const ok = windows.some((w) => w.usedPercent != null && (!w.resetsAt || Date.parse(w.resetsAt) > ctx.now()));
    return { ok, windows };
  });
  // A failed probe must never give an old plugin reading a new timestamp.
  return result.ok ? result : null;
}

async function claudeStatus(ctx, bin) {
  const live = await probeClaudeQuota(ctx, bin);
  const saved = await readJsonFile(ctx.claudeUsagePath);
  if (!saved || typeof saved !== 'object') {
    return live ?? { ok: false, problem: 'no-usage-yet', error: message('core.statusNoData', 'нет данных') };
  }
  // The plugin can observe a change between polls. Its heartbeat alone
  // updates "at", so prefer the time of the actual measurement.
  const observedAt = saved.checkedAt ?? saved.observedAt ?? saved.at;
  const at = typeof observedAt === 'string' ? Date.parse(observedAt) : observedAt;
  const now = ctx.now();
  const windows = Array.isArray(saved.windows) ? saved.windows : [];
  const current = windows.some((w) => Number.isFinite(w?.usedPercent) && (!w.resetsAt || Date.parse(w.resetsAt) > now));
  if (live && !(saved.ok !== false && current && at > live.observedAt && at <= now)) return live;
  const stale = !Number.isFinite(at) || at > now || now - at > 15 * 60_000 || (windows.length && !current);
  return { ok: saved.ok !== false, ...saved, windows, observedAt, ...(stale && { problem: 'stale' }) };
}

async function probeGoogleQuota(ctx, agyBin) {
  return quotaProbe(ctx, 'google:agy', async () => {
    if (!agyBin) return { ok: false, problem: 'not-installed', error: message('core.statusAgyMissing', 'agy CLI не найден.') };
    try {
      const res = await ctx.runCommand(agyBin, ['usage'], {
        env: { ...ctx.env, ...HIDDEN_ENV },
        timeoutMs: PROBE_TIMEOUT_MS,
      });
      if (res.exitCode === null) return { ok: false, problem: 'timeout', error: message('core.statusTimeout', 'Не ответил вовремя') };
      if (res.exitCode !== 0) {
        return { ok: false, error: res.stderr.trim() || message('core.statusAgyExit', 'agy usage вернул код {code}', { code: res.exitCode }) };
      }
      return parseAgyUsage(res.stdout);
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  });
}

function copilotQuotaError(error, code) {
  if (code === 'ENOENT' || /spawn gh(?:\.exe)? ENOENT/i.test(error)) {
    return { ok: false, problem: 'usage-not-reported', error: message('core.statusGhMissing', 'Остаток Copilot читается через GitHub CLI (gh), а он не установлен') };
  }
  if (/\b(?:gh auth login|HTTP 401|not logged in|authentication required|bad credentials)\b/i.test(error)) {
    return { ok: false, problem: 'usage-not-reported', error: message('core.statusGhSignIn', 'Остаток Copilot читается через GitHub CLI (gh): войдите командой gh auth login') };
  }
  return { ok: false, error };
}

async function probeCopilotQuota(ctx) {
  return quotaProbe(ctx, 'github:copilot', async () => {
    let res;
    try {
      res = await ctx.runCommand('gh', ['api', 'copilot_internal/user'], {
        env: { ...ctx.env, ...HIDDEN_ENV },
        timeoutMs: PROBE_TIMEOUT_MS,
      });
    } catch (err) {
      return copilotQuotaError(err?.message ?? String(err), err?.code);
    }
    if (res.exitCode === null) return { ok: false, problem: 'timeout', error: message('core.statusTimeout', 'Не ответил вовремя') };
    if (res.exitCode !== 0) {
      return copilotQuotaError(res.stderr.trim() || message('core.statusGhExit', 'gh api вернул код {code}', { code: res.exitCode }));
    }
    try {
      return parseCopilotUserQuota(JSON.parse(res.stdout));
    } catch (err) {
      return { ok: false, error: err?.message ?? String(err) };
    }
  });
}

/**
 * Scan both report directories for agents with `Status: running` whose `Updated`
 * timestamp is within the last two hours.
 *
 * @param {ReturnType<typeof createContext>} ctx
 * @param {number} now
 */
async function findRunningAgents(ctx, now) {
  const reports = await reportHeaders(ctx, now - RUNNING_STALE_MS - 5 * 60_000);
  const running = [];
  for (const { rec } of reports) {
    if (rec.status !== 'running' || !Number.isFinite(rec.reportedUpdatedMs)) continue;
    if (now - rec.reportedUpdatedMs > RUNNING_STALE_MS) continue;
    running.push({ ...reportRun(rec), quietMs: Math.max(0, now - rec.reportedUpdatedMs), cwd: rec.cwd || '' });
  }
  running.sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt));
  return structuredClone(running);
}

async function probeOpenAiSource(ctx, codexBin, home, now, identity) {
  return quotaProbe(ctx, `openai:${home}:${identity ?? ''}`, async () => {
    const plan = await planFromCodexAuth(home);
    if (!(await isDir(home))) {
      return { ok: false, ...(plan ? { plan } : {}), problem: 'home-missing', error: message('core.statusHomeMissing', 'Папка аккаунта не найдена.') };
    }
    if (!codexBin) {
      return { ok: false, ...(plan ? { plan } : {}), problem: 'not-installed', error: message('core.statusCodexMissing', 'Codex CLI не найден.') };
    }
    try {
      const rpcRes = await probeCodexRateLimitsRpc(ctx, codexBin, home);
      if (identity && identity !== await codexQuotaIdentity(home)) {
        return { ok: false, error: message('core.statusCodexChanged', 'Аккаунт Codex сменился во время проверки лимита.') };
      }
      return mapCodexRateLimits(rpcRes, { plan, now });
    } catch (err) {
      return {
        ok: false,
        ...(plan ? { plan } : {}),
        ...(!identity && !await readJsonFile(path.join(home, 'auth.json')) && { problem: 'not-logged-in' }),
        // Set by our own timeout, whose text depends on the language.
        ...(err?.problem && { problem: err.problem }),
        error: err instanceof Error ? err.message : String(err),
      };
    }
  });
}

const sourceHome = (ctx, src) => (typeof src.home === 'string' && src.home.trim() ? src.home.trim() : ctx.codexHome);

/**
 * Remove the exhaustion mark of a Codex source whose live limits show it lifted.
 * Returns the mark that is still in force, as an ISO string, or null.
 */
async function settleCodexMark(ctx, src, exhaustedUntil, live, legacy = false) {
  if (!exhaustedUntil || !live?.ok) return exhaustedUntil;
  const untilMs = Date.parse(exhaustedUntil);
  if (!exhaustionLifted(untilMs, live.windows)) return exhaustedUntil;
  if (!legacy) await clearExhaustion(src.id, untilMs, ctx).catch(() => {});
  return null;
}

/**
 * Check every Codex source marked as exhausted against its live limits and drop the
 * marks that a reset has lifted, so routing uses the account again. Probes only marked sources.
 *
 * @param {import('./paths.mjs').CoreContextOptions & { scheme?: object }} [envOpts]
 */
export async function liftStaleCodexMarks(envOpts = {}) {
  const ctx = createContext(envOpts);
  const now = ctx.now();
  const scheme = envOpts?.scheme ?? (await loadScheme(ctx)).scheme;
  const sources = (Array.isArray(scheme?.sources) ? scheme.sources : []).filter(
    (s) => s?.vendor === 'openai' && s?.kind === 'subscription' && !s.off,
  );
  const usage = await readUsage(ctx);
  const marked = sources.filter((s) => {
    const until = usage.sources?.[s.id]?.exhaustedUntil;
    return typeof until === 'number' && until > now && until <= 8.64e15;
  });
  if (marked.length === 0) return;
  const codexBin = await resolveAgentBinary(ctx, 'codex');
  await Promise.all(
    marked.map(async (src) => {
      const live = await probeOpenAiSource(ctx, codexBin, sourceHome(ctx, src), now);
      await settleCodexMark(ctx, src, new Date(usage.sources[src.id].exhaustedUntil).toISOString(), live);
    }),
  );
}

/**
 * Refresh only protected subscription accounts required by the pending route.
 * The existing probe cache prevents repeated network reads within the cache TTL.
 */
export async function refreshReserveSnapshot(ctx, scheme, { sourceIds, force = false } = {}) {
  const sources = scheme?.sources ?? [];
  const selection = Boolean(scheme?.rules?.selection);
  if (!selection && !sources.some(reservePercent)) return null;
  const accounts = await resolveReserveAccounts(ctx, sources);
  const cached = await readReserveSnapshot(ctx, scheme, accounts);
  const now = ctx.now();
  const candidates = new Map();
  const ids = sourceIds ? new Set(sourceIds) : null;
  const activeExecutors = (scheme.subagents?.levels || []).flatMap((level) =>
    (level.executors || []).filter((executor) => !executor.off),
  );
  for (const account of accounts) {
    const { source, isSharedVendor, identity, identityKnown } = account;
    if (!account.percent || !isSharedVendor || !identityKnown || source.off || (ids && !ids.has(source.id))) continue;
    if (!force) {
      const models = source.vendor === 'google'
        ? activeExecutors.filter((executor) => account.accountSources.includes(executor.source)).map((executor) => executor.model)
        : [];
      const missing = (models.length ? models : [undefined]).some((modelId) =>
        sourceReserve(source, cached, now, modelId).reason === 'unknown',
      );
      if (!missing) continue;
    }
    if (!candidates.has(identity)) candidates.set(identity, account);
  }
  if (!candidates.size) return cached;

  const selected = [...candidates.values()];
  const probeContext = force ? { ...ctx, bypassCache: true } : ctx;
  const [codexBin, agyBin, claudeBin] = await Promise.all([
    selected.some(({ source }) => source.vendor === 'openai') ? resolveAgentBinary(ctx, 'codex') : null,
    selected.some(({ source }) => source.vendor === 'google') ? resolveAgentBinary(ctx, 'antigravity') : null,
    selected.some(({ source }) => source.vendor === 'anthropic') ? resolveAgentBinary(ctx, 'claude-code') : null,
  ]);
  const observations = new Map(await Promise.all(
    selected.map(async ({ source, identity }) => {
      const result = source.vendor === 'openai'
        ? await probeOpenAiSource(probeContext, codexBin, sourceHome(ctx, source), now, identity)
        : source.vendor === 'google' ? await probeGoogleQuota(probeContext, agyBin)
          : source.vendor === 'anthropic' ? await probeClaudeQuota(probeContext, claudeBin)
            : await probeCopilotQuota(probeContext);
      return [source.id, reserveObservation(result)];
    }),
  ));
  return publishReserveSnapshot(ctx, accounts, observations, { fallback: cached, selection });
}

async function leadServices(ctx, scheme) {
  const leads = (scheme.orchestrators ?? []).filter((o) => o?.agent === 'codex');
  const lead = leads.find((o) => !o.off) ?? leads[0];
  const home = scheme.sources?.find((s) => s.id === lead?.source)?.home?.trim() || ctx.codexHome;
  const [installed, settings, config] = await Promise.all([
    readJsonFile(path.join(ctx.claudeConfigDir, 'plugins', 'installed_plugins.json')),
    readJsonFile(ctx.claudeSettingsPath),
    fs.readFile(path.join(home, 'config.toml'), 'utf8').catch(() => ''),
  ]);
  const plugins = Object.entries(installed?.plugins ?? {}).filter(([key, entries]) =>
    key.split('@')[0] === 'subagents-on-codex' && (Array.isArray(entries) ? entries.length : entries));
  const active = plugins.find(([key]) => settings?.enabledPlugins?.[key] === true);
  const entry = (active ?? plugins[0])?.[1];
  const version = (Array.isArray(entry) ? entry[0] : entry)?.version;
  const block = config.split(/^\s*\[\s*mcp_servers\s*\.\s*(?:orchestration|"orchestration"|'orchestration')\s*\]\s*(?:#.*)?$/m)[1]?.split(/^\s*\[/m)[0];
  return {
    claudeMod: { installed: !!entry, enabled: !!active, ...(typeof version === 'string' && { version }) },
    codexBridge: { configured: block !== undefined && !/^\s*enabled\s*=\s*false\b/m.test(block) },
  };
}

function sourceProblem(src, reading) {
  const error = reading.error || '';
  if (/timeout|timed out|таймаут|aborted|ETIMEDOUT/i.test(error)) return 'timeout';
  if (reading.problem) return reading.problem;
  // The Copilot probe already classified gh errors. JSON offsets can look like HTTP codes.
  if (src.vendor === 'github' && !reading.ok) return;
  if (/ENOENT|CLI не найден/i.test(error)) return 'not-installed';
  if (/log.?in|logged out|not logged|sign.?in|authenticat|unauthorized|401|авториз|войдите/i.test(error)) return 'not-logged-in';
  if (src.kind !== 'local' && reading.ok && !reading.windows?.some((w) =>
    w?.unlimited || Number.isFinite(w?.usedPercent) || Number.isFinite(w?.remaining))) return 'usage-not-reported';
}

/**
 * Probe live usage, resets, services, and running agents.
 * Read-only, parallel probes, 15s timeout per probe, 60s probe cache.
 *
 * @param {import('./paths.mjs').CoreContextOptions & { scheme?: object }} [envOpts]
 */
export async function status(envOpts = {}) {
  const ctx = createContext(envOpts);
  const now = ctx.now();
  const scheme = envOpts?.scheme ?? (await loadScheme(ctx)).scheme;
  const schemeSources = Array.isArray(scheme?.sources) ? scheme.sources : [];

  const lookup = binaryLookup(ctx, envOpts);
  const [{ bySourceId, claudeLimits, agyLimits }, running, services, missingAgents] = await Promise.all([
    readExhaustionMap(ctx, schemeSources, now),
    findRunningAgents(ctx, now),
    leadServices(ctx, scheme),
    missingAgentIds(scheme, ctx, envOpts, lookup, SUPPORTED_AGENTS),
  ]);

  // Resolve binaries needed for probes once
  const needCodex = schemeSources.some((s) => !s.off && s.vendor === 'openai' && s.kind === 'subscription');
  const needAgy = schemeSources.some((s) => !s.off && s.vendor === 'google' && s.kind !== 'api');
  const needClaude = schemeSources.some((s) => !s.off && s.vendor === 'anthropic' && s.kind === 'subscription');
  const [codexBin, agyBin, claudeBin] = await Promise.all([
    needCodex ? lookup('codex') : Promise.resolve(null),
    needAgy ? lookup('antigravity') : Promise.resolve(null),
    needClaude ? lookup('claude-code') : null,
  ]);

  const [mainAccounts, accounts] = await Promise.all([
    mainAccountSources(scheme, ctx).catch(() => ({ main: new Set(), unknown: new Set() })),
    resolveReserveAccounts(ctx, schemeSources),
  ]);
  const accountInfo = new Map(accounts.map((account) => [account.source.id, account]));
  const claudeProbe = needClaude ? claudeStatus(ctx, claudeBin) : null;
  // Probe each source in parallel
  const sourceEntries = await Promise.all(
    schemeSources.map(async (src) => {
      const exh = bySourceId.get(src.id) ?? { exhaustedUntil: null, lastResetAttempt: null };
      const { identity, accountSources } = accountInfo.get(src.id);
      const mainFlag = {
        ...(accountSources.some((id) => mainAccounts.main.has(id)) ? { mainAccount: true } : {}),
        // An account whose login is unknown cannot be checked against Main, so the window locks its auto reset.
        ...(src.vendor === 'openai' && src.kind === 'subscription' && mainAccounts.unknown.has(src.id) ? { accountUnknown: true } : {}),
      };

      if (src.off) return [src.id, { ok: false, exhaustedUntil: exh.exhaustedUntil, ...mainFlag }];

      if (src.vendor === 'openai' && src.kind === 'subscription') {
        const result = await probeOpenAiSource(ctx, codexBin, sourceHome(ctx, src), now, identity);
        const exhaustedUntil = await settleCodexMark(ctx, src, exh.exhaustedUntil, result, exh.legacy);
        return [src.id, { ...result, exhaustedUntil, ...mainFlag }];
      }

      if (src.kind === 'api') {
        const key = src.keyEnv && await ctx.setting(src.keyEnv);
        return [src.id, {
          ok: false, problem: key ? 'usage-not-reported' : 'key-missing',
          error: key ? message('core.statusNoData', 'нет данных') : src.keyEnv ? message('core.statusKeyEnvMissing', 'не задана переменная {name}', { name: src.keyEnv }) : message('core.statusKeyMissing', 'Нет ключа'),
        }];
      }

      if (src.vendor === 'google') {
        const result = await probeGoogleQuota(ctx, agyBin);
        return [src.id, { ...result, exhaustedUntil: exh.exhaustedUntil }];
      }

      if (src.vendor === 'github') {
        const result = await probeCopilotQuota(ctx);
        return [src.id, { ...result, exhaustedUntil: exh.exhaustedUntil }];
      }

      if (src.vendor === 'anthropic' && src.kind === 'subscription') {
        const usage = await claudeProbe;
        return [src.id, {
          ...usage,
          exhaustedUntil: exh.exhaustedUntil ?? usage.exhaustedUntil ?? null,
          ...(Object.keys(claudeLimits).length && { models: claudeLimits }),
        }];
      }

      if (src.vendor === 'strata') {
        const url = (typeof src.url === 'string' && src.url.trim() ? src.url.trim() : DEFAULT_STRATA_URL)
          .replace(/\/+$/, '').replace(/\/v1$/i, '');
        const result = await cachedProbe(ctx, `strata:${url}`, async () => {
          const resp = await fetchJson(ctx, `${url}/health`, 5000);
          if (!resp.ok || !resp.data || typeof resp.data !== 'object') {
            return { ok: false, error: resp.error || `HTTP ${resp.status ?? 'error'}` };
          }
          const d = resp.data;
          return {
            ok: d.loaded !== false && d.status !== 'error',
            ...(typeof d.model === 'string' ? { model: d.model } : {}),
            ...(typeof d.family === 'string' ? { family: d.family } : {}),
            ...(typeof d.loaded === 'boolean' ? { loaded: d.loaded } : {}),
          };
        });
        return [src.id, { ...result, exhaustedUntil: exh.exhaustedUntil }];
      }

      if (src.vendor === 'ollama') {
        const url = (typeof src.url === 'string' && src.url.trim() ? src.url.trim() : 'http://127.0.0.1:11434').replace(/\/+$/, '');
        const result = await cachedProbe(ctx, `ollama:${url}`, async () => {
          const resp = await fetchJson(ctx, `${url}/api/tags`, 3000);
          if (!resp.ok || !resp.data || !Array.isArray(resp.data.models)) {
            return { ok: false, error: resp.error || message('core.statusNoResponse', 'не отвечает') };
          }
          return {
            ok: true,
            models: resp.data.models.map((m) => m.name).filter(Boolean),
          };
        });
        return [src.id, { ...result, exhaustedUntil: exh.exhaustedUntil }];
      }

      return [src.id, { ok: false, error: message('core.statusNoData', 'нет данных') }];
    }),
  );

  const sourcesStatus = Object.fromEntries(sourceEntries);
  const observations = new Map(sourceEntries.map(([id, value]) => [id, reserveObservation(value)]));
  const selection = Boolean(scheme?.rules?.selection);
  const reserveSnapshot = selection || schemeSources.some(reservePercent)
    ? await publishReserveSnapshot(ctx, accounts, observations, { selection })
    : assembleReserveSnapshot(accounts, null, observations);
  const quotaNow = ctx.now();
  for (const source of schemeSources) {
    const state = sourcesStatus[source.id];
    if (!source.off) {
      const problem = sourceProblem(source, state);
      if (problem) state.problem = problem;
    }
    if (state.exhaustedUntil && bySourceId.get(source.id)?.estimated) state.exhaustedEstimated = true;
    state.reserve = sourceReserve(source, reserveSnapshot, quotaNow);
    if (source.vendor === 'google' && !source.off) {
      state.quotaGroups = Object.fromEntries([['gemini', 'gemini'], ['claude-gpt', 'claude']].map(([group, modelId]) => [
        group, {
          windows: antigravityQuotaWindows(state.windows || [], group),
          reserve: sourceReserve(source, reserveSnapshot, quotaNow, modelId),
          exhaustedUntil: [state.exhaustedUntil, agyLimits[group]?.exhaustedUntil].filter(Boolean).sort().at(-1) || null,
          ...((agyLimits[group]?.exhaustedUntil > (state.exhaustedUntil || '')
            ? agyLimits[group].estimated : state.exhaustedEstimated) && { exhaustedEstimated: true }),
        },
      ]));
    }
  }

  // Services: gateway & strata
  const gatewayBaseRaw = (await ctx.setting('ANTHROPIC_BASE_URL'))?.trim().replace(/\/+$/, '');
  const gatewayBase =
    gatewayBaseRaw && /^http:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?$/i.test(gatewayBaseRaw)
      ? gatewayBaseRaw
      : 'http://127.0.0.1:8796';

  const gatewayStatus = await cachedProbe(ctx, `service:gateway:${gatewayBase}`, async () => {
    const resp = await fetchJson(ctx, `${gatewayBase}/gateway/health`, 4000);
    if (!resp.ok || !resp.data || resp.data.ok !== true) {
      return { up: false };
    }
    const { ok: _ok, ...rest } = resp.data;
    return { up: true, ...rest };
  });

  // Reuse strata source probe if present, otherwise probe default URL directly.
  const strataSource = schemeSources.find((s) => !s.off && s.vendor === 'strata');
  let strataService;
  if (strataSource && sourcesStatus[strataSource.id]) {
    const st = sourcesStatus[strataSource.id];
    strataService = st.ok
      ? {
          up: true,
          ...(st.model ? { model: st.model } : {}),
          ...(st.family ? { family: st.family } : {}),
        }
      : { up: false };
  } else {
    strataService = await cachedProbe(ctx, `service:strata:${DEFAULT_STRATA_URL}`, async () => {
      const resp = await fetchJson(ctx, `${DEFAULT_STRATA_URL}/health`, 4000);
      if (!resp.ok || !resp.data || resp.data.status === 'error') {
        return { up: false };
      }
      return {
        up: resp.data.loaded !== false,
        ...(typeof resp.data.model === 'string' ? { model: resp.data.model } : {}),
        ...(typeof resp.data.family === 'string' ? { family: resp.data.family } : {}),
      };
    });
  }

  return {
    at: new Date(now).toISOString(),
    sources: sourcesStatus,
    missingAgents: [...missingAgents],
    services: {
      ...services,
      gateway: gatewayStatus,
      localStart: Boolean(await localStartCommand(ctx)),
      strata: strataService,
    },
    running,
  };
}
