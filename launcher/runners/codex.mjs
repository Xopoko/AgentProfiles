import fs from 'node:fs/promises';
import path from 'node:path';
import { resolveAgentBinary } from '../core/catalog.mjs';
import { createCommandChecks, reportCommandChecks } from '../core/command-checks.mjs';
import {
  codexProfileEnv,
  isFile,
  normPathKey,
  readTextFile,
  writeFileAtomic,
} from '../core/paths.mjs';
import { callStatus, codexUsage, createCodexMetrics, usageSince } from '../core/worker-metrics.mjs';
import {
  EXHAUSTION_FALLBACK_MS,
  LaunchFailed,
  STANDARD_PROFILE,
  commandActivity,
  nextOrchestrationDepth,
  normalizeProfile,
  parseResetTime,
  prepareSpawnCommand,
  stopChild,
  profileFromDirectory,
  runStreamingProcess,
  wrapPrompt,
} from './common.mjs';

const USAGE_LIMIT_RE = /usage limit|usageLimitReached|usage_limit_reached/i;

const CLEAN_FEATURES = [
  'apps',
  'plugins',
  'memories',
  'hooks',
  'image_generation',
  'browser_use',
  'browser_use_external',
  'computer_use',
  'in_app_browser',
  'goals',
  'multi_agent',
  'remote_plugin',
  'skill_mcp_dependency_install',
  'plugin_sharing',
];

const AGENTS_COPY_MARK =
  '<!-- Copied from the default Codex home by subagents-on-codex; changes here are replaced. -->';

const USAGE_POLL_MS = 300_000;
const RPC_TIMEOUT_MS = 8_000;

/** @type {Map<string, Promise<Set<string>>>} */
const featuresCache = new Map();

export function clearCodexFeatureCache() {
  featuresCache.clear();
}

/**
 * Read the running token total from the end. Missing counters stay unknown.
 */
async function threadUsage(home, threadId) {
  if (!home || !threadId) return null;
  let file;
  try {
    const dir = path.join(home, 'sessions');
    const name = (await fs.readdir(dir, { recursive: true }))
      .filter((entry) => entry.endsWith(`-${threadId}.jsonl`)).sort().at(-1);
    if (!name) return null;
    file = await fs.open(path.join(dir, name), 'r');
    const { size } = await file.stat();
    // A missing counter in a large transcript must not allocate the whole file.
    for (let length = 256 * 1024; length <= 16 * 1024 * 1024; length *= 8) {
      const buf = Buffer.alloc(Math.min(length, size));
      await file.read(buf, 0, buf.length, size - buf.length);
      for (const line of buf.toString('utf8').split('\n').reverse()) {
        if (!line.includes('"total_token_usage"')) continue;
        let payload;
        try { payload = JSON.parse(line).payload; } catch { continue; }
        const total = payload?.type === 'token_count' && payload.info?.total_token_usage;
        if (total) return codexUsage(total);
      }
      if (length >= size) return null;
    }
    return null;
  } catch {
    return null;
  } finally {
    await file?.close().catch(() => {});
  }
}

function codexEnv(ctx, source) {
  return {
    ...codexProfileEnv(ctx, source?.home),
    ORCHESTRATION_DEPTH: nextOrchestrationDepth(ctx.env),
  };
}

/**
 * Query `codex features list` once per binary to determine supported features.
 */
async function supportedCodexFeatures(ctx, codexBin, env) {
  const key = `${codexBin}\0${ctx.isCustom ? 'custom' : 'real'}`;
  if (!ctx.isCustom && featuresCache.has(key)) {
    return featuresCache.get(key);
  }
  const promise = (async () => {
    const supported = new Set();
    try {
      const res = await ctx.runCommand(codexBin, ['features', 'list'], {
        env,
        timeoutMs: 5000,
      });
      if (res.exitCode !== 0) return supported;
      for (const rawLine of res.stdout.split(/\r?\n/)) {
        const m = /^(\w+)\s+(.+?)\s+(?:true|false)\s*$/.exec(rawLine.trim());
        if (m?.[1] && m[2] !== 'removed') {
          supported.add(m[1]);
        }
      }
    } catch {
      // Ignore feature probe failures
    }
    return supported;
  })();
  if (!ctx.isCustom) featuresCache.set(key, promise);
  return promise;
}

/**
 * Build Codex feature flags (clean profile disables + Windows prefer_mxc).
 */
export async function codexFeatureArgs(ctx, codexBin, env, hasProfile, clean) {
  const isWin = ctx.platform === 'win32';
  if (!clean && !isWin) return [];
  const supported = await supportedCodexFeatures(ctx, codexBin, env);
  const args = [];
  if (clean) {
    if (!hasProfile) {
      args.push('-c', 'skills.include_instructions=false', '-c', 'mcp_servers={}');
    }
    for (const name of CLEAN_FEATURES) {
      if (supported.has(name) && !(hasProfile && name === 'plugins')) {
        args.push('--disable', name);
      }
    }
  }
  if (isWin && supported.has('prefer_mxc')) {
    args.push('--enable', 'prefer_mxc', '-c', 'suppress_unstable_features_warning=true');
  }
  return args;
}

/**
 * Sync default `~/.codex/AGENTS.md` into an alternate Codex account home
 * (only when the target doesn't exist or already carries the copy marker).
 */
async function syncAgentsFile(ctx, source) {
  const targetHome = source?.home;
  if (!targetHome || !ctx.codexHome) return;
  if (normPathKey(targetHome, ctx.platform) === normPathKey(ctx.codexHome, ctx.platform)) return;
  try {
    const stat = await fs.stat(targetHome);
    if (!stat.isDirectory()) return;
  } catch {
    return;
  }

  const target = path.join(targetHome, 'AGENTS.md');
  const [srcText, curText] = await Promise.all([
    readTextFile(path.join(ctx.codexHome, 'AGENTS.md')),
    readTextFile(target),
  ]);
  if (curText !== null && !curText.startsWith(AGENTS_COPY_MARK)) return;
  const next = srcText === null ? null : `${AGENTS_COPY_MARK}\n${srcText}`;
  if (next === curText) return;
  try {
    if (next === null) {
      await fs.unlink(target).catch(() => {});
    } else {
      await writeFileAtomic(target, next);
    }
  } catch {
    // Non-fatal
  }
}

/**
 * Read-only JSON-RPC probe of `codex app-server`:
 * initialize -> initialized -> account/rateLimits/read ONLY.
 * NEVER calls any reset-credit consumption RPC.
 *
 * @param {ReturnType<import('../core/paths.mjs').createContext>} ctx
 * @param {string} codexBin
 * @param {object} source
 * @returns {Promise<{ rateLimits?: { primary?: any, secondary?: any } } | undefined>}
 */
export async function probeCodexRateLimits(ctx, codexBin, source) {
  if (!codexBin) return undefined;
  const { command, args } = await prepareSpawnCommand(ctx, codexBin, ['app-server']);
  const env = codexEnv(ctx, source);

  let child;
  try {
    child = ctx.spawn(command, args, {
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
  } catch {
    return undefined;
  }

  return await new Promise((resolve) => {
    let settled = false;
    let buf = '';

    const finish = async (val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        child.stdin?.end?.();
      } catch {}
      await stopChild(ctx, child);
      resolve(val);
    };

    const timer = setTimeout(() => finish(undefined), RPC_TIMEOUT_MS);
    timer.unref?.();

    child.stdin?.on?.('error', () => {});
    child.on?.('error', () => finish(undefined));
    child.on?.('exit', () => finish(undefined));

    child.stdout?.on?.('data', (chunk) => {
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
            finish(undefined);
            return;
          }
          try {
            child.stdin?.write?.(JSON.stringify({ method: 'initialized' }) + '\n');
            child.stdin?.write?.(
              JSON.stringify({ method: 'account/rateLimits/read', id: 2, params: null }) + '\n',
            );
          } catch {
            finish(undefined);
          }
        } else if (msg?.id === 2) {
          finish(msg.error ? undefined : msg.result);
          return;
        }
      }
    });

    try {
      child.stdin?.write?.(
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
    } catch {
      finish(undefined);
    }
  });
}

/**
 * Inspect `account/rateLimits/read` result to check if any current window is >= 100% used
 * and compute the appropriate `exhaustedUntil` timestamp in ms. A window whose reset has
 * already passed is over and counts neither as spent nor as a reset time.
 */
export function evaluateCodexLimits(limits, now = Date.now()) {
  const windows = [limits?.rateLimits?.primary, limits?.rateLimits?.secondary].flatMap((w) => {
    if (!w) return [];
    const rawReset = typeof w.resetsAt === 'number' ? w.resetsAt : NaN;
    const ms = rawReset > 1e12 ? rawReset : rawReset * 1000;
    if (Number.isFinite(ms) && ms <= now) return [];
    const until = Number.isFinite(ms) && ms <= 8.64e15 ? ms : null;
    return [{ until, full: (w.usedPercent ?? 0) >= 100 }];
  });
  const isSpent = windows.some((w) => w.full);
  const timed = windows.filter((w) => w.until !== null);
  const full = timed.filter((w) => w.full).map((w) => w.until);
  const exhaustedUntil =
    full.length > 0
      ? Math.max(...full)
      : !isSpent && timed.length > 0
        ? Math.min(...timed.map((w) => w.until))
        : now + EXHAUSTION_FALLBACK_MS;
  return { isSpent, exhaustedUntil, ...(!full.length && (isSpent || !timed.length) ? { estimated: true } : {}) };
}

/**
 * Pre-run check: returns `{ exhausted: true, exhaustedUntil }` if the Codex account
 * already has a full rate-limit window (preventing silent fallback onto paid credits).
 */
export async function checkCodexPreRun(ctx, source) {
  const codexBin = await resolveAgentBinary(ctx, 'codex');
  if (!codexBin) return { exhausted: false };
  const limits = await probeCodexRateLimits(ctx, codexBin, source);
  if (!limits) return { exhausted: false };
  const { isSpent, exhaustedUntil, estimated } = evaluateCodexLimits(limits, ctx.now());
  return isSpent ? { exhausted: true, exhaustedUntil: estimated ? undefined : exhaustedUntil } : { exhausted: false };
}

/**
 * Run one turn on the Codex CLI (`codex exec --json` or `codex exec resume`).
 *
 * @param {ReturnType<import('../core/paths.mjs').createContext>} ctx
 * @param {{
 *   source: object,
 *   executor: object,
 *   model?: string,
 *   effort?: string,
 *   profile?: string,
 *   sandbox: 'workspace-write' | 'full-access' | 'read-only',
 *   readOnly: boolean,
 *   cwd: string,
 *   prompt: string,
 *   threadId?: string | null,
 *   isFollowUp?: boolean,
 *   role?: string,
 *   skipUsageWatch?: boolean,
 *   signal?: AbortSignal,
 *   onProgress?: (info: any) => void,
 * }} opts
 */
export async function runCodex(ctx, opts) {
  const codexBin = await resolveAgentBinary(ctx, 'codex');
  if (!codexBin) {
    throw new LaunchFailed(
      'Codex CLI not found. Install @openai/codex or set CODEX_SUBAGENTS_BIN.',
    );
  }

  const env = codexEnv(ctx, opts.source);
  const clean = opts.executor?.clean !== false;
  const isReadOnly = Boolean(opts.readOnly) || opts.sandbox === 'read-only';
  const isBypass = !isReadOnly && opts.sandbox === 'full-access';
  const sandboxMode = isReadOnly ? 'read-only' : 'workspace-write';

  // Profile resolution (.agent-profile lookup if not explicitly provided)
  const requestedProfile =
    opts.profile !== undefined
      ? normalizeProfile(opts.profile) ?? STANDARD_PROFILE
      : await profileFromDirectory(opts.cwd);

  let effectiveProfile;
  let profileMissingFor;
  if (requestedProfile && requestedProfile !== STANDARD_PROFILE) {
    const home = opts.source?.home || ctx.codexHome;
    if (home && (await isFile(path.join(home, `${requestedProfile}.config.toml`)))) {
      effectiveProfile = requestedProfile;
    } else {
      profileMissingFor = opts.source?.name || opts.source?.id || 'default';
    }
  }

  const featureArgs = await codexFeatureArgs(ctx, codexBin, env, Boolean(effectiveProfile), clean);
  const common = ['--json', '--skip-git-repo-check', ...featureArgs];

  if (isBypass) {
    common.push('--dangerously-bypass-approvals-and-sandbox');
  } else {
    common.push('-c', `sandbox_mode="${sandboxMode}"`, '-c', 'approval_policy="never"');
  }
  if (opts.model && opts.model !== 'config') {
    common.push('-m', opts.model);
  }
  if (opts.effort) {
    common.push('-c', `model_reasoning_effort="${opts.effort}"`);
  }

  const execHead = ['exec', ...(effectiveProfile ? ['-p', effectiveProfile] : [])];
  const args = opts.threadId
    ? [...execHead, 'resume', ...common, opts.threadId, '-']
    : [...execHead, ...common, ...(isBypass ? [] : ['-s', sandboxMode]), '-C', opts.cwd, '-'];

  const input =
    opts.threadId || opts.isFollowUp
      ? opts.prompt
      : wrapPrompt({ economy: opts.economy, role: opts.role, readOnly: isReadOnly, task: opts.prompt });

  if (ctx.env.CODEX_SUBAGENTS_SYNC_INSTRUCTIONS === '1') await syncAgentsFile(ctx, opts.source);

  // Watch usage periodically on real runs so a full window triggers migration instead of paid credits.
  const watchController = new AbortController();
  const onOuterAbort = () => watchController.abort();
  opts.signal?.addEventListener('abort', onOuterAbort, { once: true });
  if (opts.signal?.aborted) watchController.abort();

  let spentByWatch = false;
  let watchResetAt;
  let watchTimer = null;
  if (!opts.skipUsageWatch && !ctx.isCustom) {
    const arm = () => {
      watchTimer = setTimeout(async () => {
        if (watchController.signal.aborted) return;
        const limits = await probeCodexRateLimits(ctx, codexBin, opts.source);
        if (limits && !watchController.signal.aborted) {
          const { isSpent, exhaustedUntil, estimated } = evaluateCodexLimits(limits, ctx.now());
          if (isSpent) {
            spentByWatch = true;
            watchResetAt = estimated ? undefined : exhaustedUntil;
            watchController.abort();
            return;
          }
        }
        if (!watchController.signal.aborted) arm();
      }, USAGE_POLL_MS);
      watchTimer.unref?.();
    };
    arm();
  }

  const metrics = createCodexMetrics();
  const checks = createCommandChecks();
  const home = opts.source?.home || ctx.codexHome;
  const usageBefore = opts.threadId ? await threadUsage(home, opts.threadId) : codexUsage({});
  let usageLimitEvent = false;
  let usageLimitStderr = false;

  try {
    const run = await runStreamingProcess(
      ctx,
      { bin: codexBin, args, cwd: opts.cwd, env, input },
      {
        signal: watchController.signal,
        onProgress: opts.onProgress,
        onStderr: (_chunk, r) => {
          if (USAGE_LIMIT_RE.test(r.stderrTail)) usageLimitStderr = true;
        },
        onEvent: (ev, r) => {
          metrics.push(ev);
          checks.push(ev);
          if (ev.type === 'thread.started' && typeof ev.thread_id === 'string') {
            r.threadId = ev.thread_id;
            return { note: `Codex thread ${ev.thread_id} started` };
          }
          if (
            ev.type === 'item.started' &&
            ev.item?.type === 'command_execution' &&
            typeof ev.item.command === 'string'
          ) {
            return { activity: commandActivity(ev.item.command) };
          }
          if (ev.type === 'item.completed' && ev.item) {
            const item = ev.item;
            if (item.type === 'agent_message' && typeof item.text === 'string') {
              r.answer = item.text;
              return { activity: 'writing its answer' };
            }
            if (item.type === 'command_execution') {
              r.commands++;
              return { activity: 'thinking' };
            }
            if (item.type === 'reasoning') {
              return { activity: 'thinking' };
            }
            if (item.type === 'file_change' && Array.isArray(item.changes)) {
              for (const c of item.changes) {
                if (c && typeof c.path === 'string' && !r.files.includes(c.path)) {
                  r.files.push(c.path);
                }
              }
              return { activity: `edited ${r.files.length} files` };
            }
            if (
              item.type === 'error' &&
              typeof item.message === 'string' &&
              !/^\s*Under-development features\b/i.test(item.message)
            ) {
              r.errors.push(item.message);
            }
          } else if (ev.type === 'turn.completed') {
            r.isComplete = true;
          } else if (ev.type === 'turn.failed' || ev.type === 'error') {
            if (USAGE_LIMIT_RE.test(JSON.stringify(ev))) {
              usageLimitEvent = true;
              r.quotaError = [r.quotaError, JSON.stringify(ev)].filter(Boolean).join('\n');
            }
            if (ev.error?.message || ev.message) {
              r.errors.push(String(ev.error?.message ?? ev.message));
            }
          }
        },
      },
    );

    const abortedByUser = Boolean(opts.signal?.aborted);
    // `turn.completed` is absent after a failure and cumulative on resume. The saved
    // thread covers both cases.
    const usage = (!opts.threadId && metrics.turnUsage()) ||
      usageSince(usageBefore, await threadUsage(home, run.threadId ?? opts.threadId));
    opts.onProgress?.({ metrics: {
      usage, permissions: metrics.finish(callStatus(run, { aborted: abortedByUser })),
    } });
    reportCommandChecks(checks, opts.onProgress);
    const exhausted = !abortedByUser && !run.isComplete && (spentByWatch || usageLimitEvent || usageLimitStderr);
    let resetAt = watchResetAt;
    if (exhausted && !resetAt) {
      const limits = await probeCodexRateLimits(ctx, codexBin, opts.source);
      const limit = limits && evaluateCodexLimits(limits, ctx.now());
      const text = [run.quotaError, ...run.errors, run.stderrTail].filter(Boolean).join('\n');
      resetAt = limit && !limit.estimated ? limit.exhaustedUntil : parseResetTime(text, ctx.now());
    }

    const error =
      !run.isComplete && !abortedByUser
        ? [...run.errors, run.stderrTail.trim()].filter(Boolean).join('\n') ||
          `codex exited with code ${run.exitCode}`
        : undefined;

    return {
      answer: run.answer,
      threadId: run.threadId ?? opts.threadId ?? undefined,
      files: run.files,
      commands: run.commands,
      isComplete: run.isComplete,
      exhausted,
      resetAt,
      error,
      profile: requestedProfile,
      profileMissingFor,
    };
  } finally {
    if (watchTimer) clearTimeout(watchTimer);
    opts.signal?.removeEventListener('abort', onOuterAbort);
  }
}
