import { BLOCKED_INSTRUCTION } from '../core/task-access.mjs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  HIDDEN_ENV,
  isFile,
  readTextFile,
  writeFileAtomic,
} from '../core/paths.mjs';

export const EXHAUSTION_FALLBACK_MS = 30 * 60_000;
export const STANDARD_PROFILE = 'standard';
export const PROFILE_NAME_RE = /^[a-z0-9][a-z0-9-]{0,40}$/;

export const READ_ONLY_INSTRUCTION =
  'This is a read-only task: investigate and report, do not modify any files.';

export const COPILOT_HIDDEN_ENV = Object.freeze({
  ...HIDDEN_ENV,
  ...Object.fromEntries(
    [
      'COPILOT_PROVIDER_BASE_URL',
      'COPILOT_PROVIDER_TYPE',
      'COPILOT_PROVIDER_API_KEY',
      'COPILOT_PROVIDER_BEARER_TOKEN',
      'COPILOT_PROVIDER_WIRE_API',
      'COPILOT_PROVIDER_MODEL_ID',
      'COPILOT_PROVIDER_WIRE_MODEL',
      'COPILOT_PROVIDER_API_KEY_COMMAND',
      'COPILOT_PROVIDER_HEADERS',
      'COPILOT_MODEL',
      'COPILOT_ALLOW_ALL',
      'COPILOT_ASSISTED_APPROVAL',
    ].map((name) => [name, '']),
  ),
});

/**
 * Env vars cleared when spawning headless Claude Code so it does not detect
 * or attach to a parent Claude session, nor re-enter subagents-on-codex.
 */
export const CLAUDE_CHILD_HIDDEN_ENV = Object.freeze({
  ...Object.fromEntries(
    [
      'CLAUDECODE',
      'CLAUDE_PID',
      'CLAUDE_CODE_ENTRYPOINT',
      'CLAUDE_CODE_CHILD_SESSION',
      'CLAUDE_CODE_SESSION_ID',
      'CLAUDE_CODE_HOST_SESSION_ID',
      'CLAUDE_CODE_SSE_PORT',
      'CLAUDE_CODE_MESSAGING_SOCKET',
      'CLAUDE_CODE_MESSAGING_TOKEN',
    ].map((name) => [name, '']),
  ),
  CODEX_SUBAGENTS: 'off',
});

const limitPatterns = [
  /All configured Claude models have reached their usage limits/i,
  /\b(?:resource_exhausted|rate_limit_error|usage_limit_reached|usageLimitReached|too many requests)\b/i,
  /\b(?:http(?:\/[\d.]+)?|status(?: code)?|api error)[:\s]+429\b/i,
  /\b(?:hit your (?:usage )?limit|out of extra usage|out of premium requests)\b/i,
  /\b(?:rate[ _-]?limit|usage[ _-]?limit|quota|premium requests?)(?: has been| is)?[ _-]+(?:exceeded|reached|exhausted|limit)\b/i,
  /\b(?:exceeded|reached|exhausted|hit) (?:your |the )?(?:current )?(?:quota|usage limit|rate limit|premium requests?)\b/i,
];

export function isLimitError(text) {
  return typeof text === 'string' && limitPatterns.some((pattern) => pattern.test(text));
}

export function recordError(run, event, fallback) {
  const fields = [event, event.error, event.data, event.data?.error].filter(Boolean);
  const codes = fields.flatMap((f) => [f.status, f.statusCode, f.code, f.type, f.errorType]);
  const messages = [event.result, event.data?.message, event.data?.error?.message, event.error?.message, event.error,
    event.message, ...(Array.isArray(event.errors) ? event.errors : [])]
    .filter((v) => typeof v === 'string' && v.trim());
  const message = messages.join('\n') || String(fallback);
  run.errors.push(message);
  if (isLimitError(message) || codes.some((v) => /^(429|rate_limit|quota_exceeded)$/i.test(v) || isLimitError(v))) {
    const times = fields.flatMap((f) => [
      f.resets_at ?? f.resetsAt ?? f.reset_at ?? f.resetAt, f.retry_after ?? f.retryAfter,
    ]).filter((value) => typeof value === 'string' || typeof value === 'number').map((v) => 'reset: ' + v);
    run.quotaError = [run.quotaError, message, ...times].filter(Boolean).join('\n');
  }
}

export class LaunchFailed extends Error {
  constructor(message) {
    super(message);
    this.name = 'LaunchFailed';
  }
}

export function nextOrchestrationDepth(env) {
  const cur = Number.parseInt(String(env?.ORCHESTRATION_DEPTH ?? '0'), 10);
  const base = Number.isFinite(cur) && cur >= 0 ? cur : 0;
  return String(base + 1);
}

export function clip(value, maxLen = 400) {
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  if (text === undefined) return '';
  return text.length > maxLen ? `${text.slice(0, maxLen)}…` : text;
}

export function commandActivity(command) {
  return `running: ${clip(String(command).replace(/\s+/g, ' '), 120)}`;
}

export function agentDisplayName(agent) {
  switch (agent) {
    case 'codex':
      return 'Codex';
    case 'antigravity':
      return 'Gemini';
    case 'freehand':
      return 'FreeHand';
    case 'copilot':
      return 'Copilot';
    case 'claude-code':
      return 'Claude';
    default:
      return String(agent || 'Agent');
  }
}

export function sessionFieldName(agent) {
  switch (agent) {
    case 'codex':
      return 'Codex thread';
    case 'antigravity':
      return 'Gemini conversation';
    case 'copilot':
      return 'Copilot session';
    case 'claude-code':
      return 'Claude session';
    default:
      return 'Session';
  }
}

export function sandboxLabel(readOnly, sandbox) {
  if (readOnly || sandbox === 'read-only') return 'read-only';
  if (sandbox === 'full-access') return 'full access';
  return 'workspace-write';
}

/**
 * Wrap a delegated subagent task prompt (matches register.tsx's wrapPrompt).
 *
 * @param {{ role?: string, readOnly?: boolean, economy?: boolean, task: string }} opts
 */
export function wrapPrompt({ role = 'general-purpose', readOnly = false, economy = false, task }) {
  const waits = !readOnly && 'Avoid fixed sleeps. Wait for child exit or use node "$AGENTPROFILES_WAIT" --pid PID or --file LOG --contains TEXT (optional --timeout-ms 60000). Check the actual result.';
  if (economy) {
    return [
      `Delegated ${role}. Work autonomously. Unless explicitly asked for more, return <=60 words: result, decisive evidence, checks and blockers. Cite only essential file:line references. Skip recaps, logs and reading lists. Follow requested format.`,
      BLOCKED_INSTRUCTION,
      readOnly && READ_ONLY_INSTRUCTION,
      waits,
      'TASK:', task,
    ].filter(Boolean).join('\n');
  }
  const lines = [
    `You are running as a delegated subagent (role: ${role}) for an orchestrating agent.`,
    'Work autonomously in the current working directory. Do not ask questions; if you are blocked, say why in your final message.',
  ];
  lines.push(BLOCKED_INSTRUCTION);
  if (readOnly) lines.push(READ_ONLY_INSTRUCTION);
  if (waits) lines.push(waits);
  lines.push(
    'Your final message is returned verbatim to the orchestrator as your result: make it a complete, self-contained report (what you found or did, files changed, checks run and their results, anything unresolved).',
  );
  return `${lines.join('\n')}\n\nTASK:\n${task}`;
}

/**
 * Continuation prompt when an agent migrates to another executor after exhaustion.
 *
 * @param {{ originalTask: string, previousAnswer?: string, message: string, previousAgent: string }} opts
 */
export function continuationPrompt({ originalTask, previousAnswer, message, previousAgent }) {
  return [
    `This continues earlier work from another ${agentDisplayName(previousAgent)} session.`,
    `Original task:\n${originalTask}`,
    `Last answer so far:\n${previousAnswer || '(No answer yet.)'}`,
    ...(message === originalTask ? [] : [`New message:\n${message}`]),
  ].join('\n\n');
}

function nextClockTime(match, now) {
  const [, hour, minutes, period, timeZone] = match;
  if (+hour > 23 || (period && (+hour < 1 || +hour > 12))) return undefined;
  const h = period ? +hour % 12 + (/pm/i.test(period) ? 12 : 0) : +hour;
  let format;
  try {
    format = new Intl.DateTimeFormat('en-GB', {
      timeZone, year: 'numeric', month: 'numeric', day: 'numeric',
      hour: 'numeric', minute: 'numeric', second: 'numeric', hourCycle: 'h23',
    });
  } catch {
    return undefined;
  }
  const wallTime = (ms) => {
    const p = Object.fromEntries(format.formatToParts(ms).map(({ type, value }) => [type, +value]));
    return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  };
  const local = wallTime(now);
  const day = 86_400_000;
  let target = Math.floor(local / day) * day + (h * 60 + Number(minutes || 0)) * 60_000;
  if (target <= local) target += day;
  // Recheck the offset at the target in case daylight saving time changed.
  const guess = Math.floor(now / 1000) * 1000 + target - local;
  return guess + target - wallTime(guess);
}

/**
 * Parse reset timestamp from a quota/rate-limit error message (matches register.tsx's resetTime).
 *
 * @param {string} text
 * @param {number} [now]
 * @returns {number | undefined}
 */
export function parseResetTime(text, now = Date.now()) {
  if (typeof text !== 'string' || !text) return undefined;
  const labelRe =
    /(?:resets?(?:[_\s-]*(?:at|in|time|timestamp))?|available[_\s-]*at|retry[_\s-]*(?:after|in)|try again in)["\s:=]+/gi;
  const times = [];
  for (const match of text.matchAll(labelRe)) {
    const value = text.slice(match.index + match[0].length);
    const iso =
      /^\d{4}-\d\d-\d\d[T ]\d\d:\d\d(?::\d\d(?:\.\d+)?)?(?:Z|[+-]\d\d:?\d\d)/i.exec(value)?.[0];
    if (iso) {
      const parsed = Date.parse(iso);
      if (Number.isFinite(parsed)) times.push(parsed);
      continue;
    }
    const clock = /^(\d{1,2})(?::([0-5]\d)|(?=\s*[ap]m\b))\s*([ap]m)?\b(?:\s*\(([^)]+)\))?/i.exec(value);
    if (clock) {
      const at = nextClockTime(clock, now);
      if (at) times.push(at);
      continue;
    }
    const duration = /(\d+)\s*(milliseconds?|ms|seconds?|s|minutes?|m|hours?|h|days?|d|weeks?|w)(?![a-z])(?:,?\s*)/iy;
    let delta = 0;
    let part;
    while ((part = duration.exec(value))) {
      const unit = part[2].toLowerCase();
      const scale = unit === 'ms' || unit.startsWith('milli') ? 1 :
        { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000, w: 604_800_000 }[unit[0]];
      delta += +part[1] * scale;
    }
    if (delta) {
      times.push(now + delta);
      continue;
    }
    const number = /^(\d+)(?=[ \t]*(?:$|[\r\n"',.}]))/.exec(value);
    if (!number) continue;
    const amount = +number[1];
    times.push(amount >= 1e12 ? amount : amount >= 1e9 ? amount * 1000 : now + amount * 1000);
  }
  const future = times.filter((at) => at > now && at <= 8.64e15);
  return future.length > 0 ? Math.max(...future) : undefined;
}

/**
 * Walk up from `cwd` looking for `.agent-profile` (matches register.tsx's profileFromDirectory).
 *
 * @param {string} cwd
 * @returns {Promise<string>}
 */
export async function profileFromDirectory(cwd) {
  if (!cwd) return STANDARD_PROFILE;
  let dir = path.resolve(cwd);
  while (true) {
    const marker = path.join(dir, '.agent-profile');
    if (await isFile(marker)) {
      const text = (await readTextFile(marker)) || '';
      const value = text
        .split(/\r?\n/)
        .map((line) => line.trim())
        .find((line) => line && !line.startsWith('#'));
      if (value === undefined) return STANDARD_PROFILE;
      return PROFILE_NAME_RE.test(value) ? value : STANDARD_PROFILE;
    }
    const parent = path.dirname(dir);
    if (parent === dir) return STANDARD_PROFILE;
    dir = parent;
  }
}

export function normalizeProfile(value) {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  return PROFILE_NAME_RE.test(trimmed) ? trimmed : STANDARD_PROFILE;
}

/**
 * Resolve Windows .cmd/.bat shims to their underlying native .exe or Node script
 * when possible, avoiding cmd.exe argument quoting/newline mangling.
 *
 * @param {ReturnType<import('../core/paths.mjs').createContext>} ctx
 * @param {string} bin
 * @param {string[]} args
 * @returns {Promise<{ command: string, args: string[] }>}
 */
export async function prepareSpawnCommand(ctx, bin, args) {
  if (ctx.platform !== 'win32' || !/\.(?:cmd|bat)$/i.test(bin)) {
    return { command: bin, args };
  }

  try {
    const content = await readTextFile(bin);
    if (content) {
      const dir = path.dirname(bin);
      // 1. npm native exe shim: "%dp0%\node_modules\...\foo.exe" %*
      const exeMatch = /"%(?:~)?dp0%?[\\/]([^"\r\n]+\.exe)"\s+%\*/i.exec(content);
      if (exeMatch?.[1]) {
        const resolved = path.resolve(dir, exeMatch[1]);
        if (await isFile(resolved)) {
          return { command: resolved, args };
        }
      }
      // 2. simple node script shim: @node "%~dp0\script.mjs" %*
      const nodeMatch =
        /(?:"%_prog%"|"[^"\r\n]*node(?:\.exe)?"|node(?:\.exe)?)\s+"%(?:~)?dp0%?[\\/]([^"\r\n]+\.(?:m?js|cjs))"\s+%\*/i.exec(
          content,
        );
      if (nodeMatch?.[1]) {
        const resolved = path.resolve(dir, nodeMatch[1]);
        if (await isFile(resolved)) {
          const command = process.versions.electron && ctx.nodePath === process.execPath ? 'node.exe' : ctx.nodePath;
          return { command, args: [resolved, ...args] };
        }
      }
    }
  } catch {}
  throw new LaunchFailed('Cannot safely run Windows wrapper: ' + bin);
}

export async function stopChild(ctx, child) {
  if (ctx.platform === 'win32' && child.pid && child.exitCode == null && !child.signalCode) {
    try {
      await ctx.runCommand(path.join(ctx.env?.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe'),
        ['/PID', String(child.pid), '/T', '/F'], { timeoutMs: 2000, windowsHide: true });
    } catch {}
  }
  try {
    child.kill?.();
  } catch {}
  child.stdout?.destroy?.();
  child.stderr?.destroy?.();
}

/**
 * Spawn a hidden child process, write optional UTF-8 stdin (then close stdin),
 * parse newline-delimited JSON events from stdout, track progress, and handle abort.
 *
 * @param {ReturnType<import('../core/paths.mjs').createContext>} ctx
 * @param {{
 *   bin: string,
 *   args: string[],
 *   cwd?: string,
 *   env: Record<string, string | undefined>,
 *   input?: string,
 * }} spec
 * @param {{
 *   onEvent: (ev: any, run: any) => { activity?: string, note?: string } | void,
 *   onStderr?: (chunk: string, run: any) => void,
 *   onProgress?: (info: { activity?: string, note?: string, commands?: number, files?: string[], threadId?: string, runnerPid?: number }) => void,
 *   signal?: AbortSignal,
 * }} callbacks
 */
export async function runStreamingProcess(ctx, spec, callbacks) {
  const run = {
    answer: '',
    threadId: undefined,
    files: [],
    commands: 0,
    errors: [],
    exitCode: null,
    stderrTail: '',
    isComplete: false,
    exhausted: false,
    quotaError: undefined,
    resetAt: undefined,
  };

  if (callbacks.signal?.aborted) {
    return run;
  }

  const { command, args } = await prepareSpawnCommand(ctx, spec.bin, spec.args);

  if (callbacks.signal?.aborted) return run;
  let child;
  try {
    child = ctx.spawn(command, args, {
      cwd: spec.cwd,
      env: { ...spec.env, AGENTPROFILES_WAIT: fileURLToPath(new URL('./wait-for.mjs', import.meta.url)) },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
  } catch (err) {
    throw new LaunchFailed(err instanceof Error ? err.message : String(err));
  }

  if (child.pid) callbacks.onProgress?.({ runnerPid: child.pid });
  let activity = 'starting';
  let stdoutBuf = '';

  const handleLine = (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let ev;
    try {
      ev = JSON.parse(trimmed);
    } catch {
      return;
    }
    if (!ev || typeof ev !== 'object') return;
    const progress = callbacks.onEvent(ev, run);
    if (progress?.activity) activity = progress.activity;
    if (progress?.activity || progress?.note) {
      callbacks.onProgress?.({
        activity,
        note: progress?.note,
        commands: run.commands,
        files: [...run.files],
        threadId: run.threadId,
      });
    }
  };

  return await new Promise((resolve, reject) => {
    let settled = false;
    let launchError = null;

    const cleanup = () => {
      callbacks.signal?.removeEventListener('abort', onAbort);
    };

    const onAbort = async () => {
      if (settled) return;
      settled = true;
      cleanup();
      await stopChild(ctx, child);
      resolve(run);
    };

    if (callbacks.signal) {
      if (callbacks.signal.aborted) {
        onAbort();
        return;
      }
      callbacks.signal.addEventListener('abort', onAbort, { once: true });
    }

    child.stdin?.on?.('error', () => {});
    try {
      if (spec.input !== undefined) {
        child.stdin?.write?.(spec.input, 'utf8');
      }
      child.stdin?.end?.();
    } catch {
      // Ignore immediate stdin write failures; child exit/error will report.
    }

    child.stdout?.setEncoding?.('utf8');
    child.stderr?.setEncoding?.('utf8');
    child.stdout?.on?.('data', (chunk) => {
      stdoutBuf += chunk.toString('utf8');
      let nl;
      while ((nl = stdoutBuf.indexOf('\n')) >= 0) {
        const line = stdoutBuf.slice(0, nl);
        stdoutBuf = stdoutBuf.slice(nl + 1);
        handleLine(line);
      }
    });

    child.stderr?.on?.('data', (chunk) => {
      const text = chunk.toString('utf8');
      run.stderrTail = (run.stderrTail + text).slice(-2000);
      callbacks.onStderr?.(text, run);
    });

    child.on?.('error', (err) => {
      launchError = err;
      if (!settled) {
        settled = true;
        cleanup();
        reject(new LaunchFailed(err instanceof Error ? err.message : String(err)));
      }
    });

    const onFinish = (code) => {
      if (settled) return;
      settled = true;
      cleanup();
      handleLine(stdoutBuf);
      stdoutBuf = '';
      if (run.exitCode === null && typeof code === 'number') {
        run.exitCode = code;
      }
      if (launchError) {
        reject(new LaunchFailed(launchError.message));
        return;
      }
      resolve(run);
    };

    // Wait for 'close' when available so buffered stdout/stderr finish draining;
    // fall back to 'exit' for minimal EventEmitter mocks in unit tests.
    let closeReceived = false;
    child.on?.('close', (code) => {
      closeReceived = true;
      onFinish(code);
    });
    child.on?.('exit', (code) => {
      if (run.exitCode === null && typeof code === 'number') {
        run.exitCode = code;
      }
      // If stdout/stderr are already ended or mock doesn't emit 'close', finish on next tick.
      const stdoutEnded = !child.stdout || child.stdout.readableEnded;
      const stderrEnded = !child.stderr || child.stderr.readableEnded;
      if (stdoutEnded && stderrEnded) {
        queueMicrotask(() => {
          if (!closeReceived) onFinish(code);
        });
      }
    });
  });
}

function oneLine(value) {
  return String(value ?? '').replace(/[\r\n\u2028\u2029]+/g, ' ').trim();
}

/**
 * Write a subagent report to `~/.orchestration/reports/<id>.md` in the shared
 * format documented in docs/orchestration.md (readable by core/status.mjs and core/history.mjs).
 *
 * @param {ReturnType<import('../core/paths.mjs').createContext>} ctx
 * @param {{
 *   id: string,
 *   orchestrator?: string,
 *   name?: string,
 *   task: string,
 *   cwd: string,
 *   executor: string,
 *   source: string,
 *   sourceName?: string,
 *   level: number,
 *   agent: string,
 *   model: string,
 *   effort?: string,
 *   profile?: string,
 *   profileMissingFor?: string,
 *   sandbox: string,
 *   readOnly: boolean,
 *   status: 'running' | 'completed' | 'failed' | 'cut off',
 *   startedAt: string,
 *   updatedAt?: string,
 *   finishedAt?: string | null,
 *   routing?: { selection?: object, events: object[] },
 *   threadId?: string | null,
 *   fallbackReason?: string | null,
 *   files?: string[],
 *   error?: string | null,
 *   answer?: string,
 * }} rec
 */
export async function saveOrchestrationReport(ctx, rec) {
  const dir = ctx.orchestrationReportsDir;
  await fs.mkdir(dir, { recursive: true });
  const filePath = path.join(dir, `${rec.id}.md`);

  const displayName = agentDisplayName(rec.agent);
  const sessField = sessionFieldName(rec.agent);
  const updatedAt = rec.updatedAt || new Date(ctx.now()).toISOString();
  const taskSummary = oneLine(rec.name || rec.task.split(/\r?\n/)[0] || rec.id).slice(0, 160);

  const lines = [
    `# ${displayName} subagent ${oneLine(rec.id)}`,
    '',
    `- Task: ${taskSummary}`,
    `- Orchestrator: ${oneLine(rec.orchestrator || 'codex')}`,
    `- Executor: ${oneLine(rec.executor)}`,
    `- Source: ${oneLine(rec.source)}`,
    `- Level: ${rec.level}`,
    `- Started: ${oneLine(rec.startedAt)}`,
    `- Updated: ${oneLine(updatedAt)}`,
    `- Status: ${oneLine(rec.status)}`,
    `- Working directory: ${oneLine(rec.cwd)}`,
    `- Harness: ${oneLine(rec.agent)}`,
    `- ${sessField}: ${oneLine(rec.threadId || 'not started yet')}`,
    `- Model: ${oneLine(rec.model || 'default')}`,
    `- Effort: ${oneLine(rec.effort || 'default')}`,
    `- Sandbox: ${sandboxLabel(rec.readOnly, rec.sandbox)}`,
    `- Read only: ${Boolean(rec.readOnly || rec.sandbox === 'read-only')}`,
  ];

  if (rec.effortTurns?.length) lines.push(`- Effort turns: ${JSON.stringify(rec.effortTurns)}`);
  if (rec.parentThreadId) lines.push(`- Orchestrator thread: ${oneLine(rec.parentThreadId)}`);
  if (rec.teamId) lines.push(`- Team: ${oneLine(rec.teamId)}`);
  if (rec.metrics?.length) lines.push(`- Metrics: ${JSON.stringify(rec.metrics)}`);
  if (rec.checks?.length) lines.push(`- Checks: ${JSON.stringify(rec.checks)}`);
  if (rec.finishedAt) lines.push(`- Finished: ${oneLine(rec.finishedAt)}`);
  if (rec.comparison) lines.push(`- Comparison: ${JSON.stringify(rec.comparison)}`);
  if (rec.comparisonV2) lines.push(`- Comparison v2: ${JSON.stringify(rec.comparisonV2)}`);
  if (rec.routing) {
    const events = rec.routing.events.slice(-8);
    let json = JSON.stringify({ selection: rec.routing.selection, events });
    while (Buffer.byteLength(json) > 3000 && events.length > 0) {
      events.shift();
      json = JSON.stringify({ selection: rec.routing.selection, events });
    }
    if (Buffer.byteLength(json) <= 3000) lines.push(`- Routing: ${json}`);
  }
  if (rec.agent === 'codex' && rec.sourceName) {
    lines.push(`- Account: ${oneLine(rec.sourceName)}`);
  }
  if (rec.agent === 'codex' && rec.profile) {
    const note = rec.profileMissingFor
      ? ` (not installed for ${oneLine(rec.profileMissingFor)}; ran standard)`
      : '';
    lines.push(`- Profile: ${oneLine(rec.profile)}${note}`);
  }
  if (rec.fallbackReason) {
    lines.push(`- Fallback: ${oneLine(rec.fallbackReason)}`);
  }
  if (['failed', 'blocked'].includes(rec.status) && rec.error) {
    lines.push(`- Failure: ${oneLine(rec.error)}`);
  }
  if (Array.isArray(rec.files) && rec.files.length > 0) {
    lines.push(`- Files changed: ${oneLine(rec.files.join(', '))}`);
  }

  if (rec.status === 'running' || rec.status === 'cut off') {
    const resumeCmd =
      rec.agent === 'codex'
        ? `codex exec resume ${rec.threadId || '<thread>'}`
        : rec.agent === 'antigravity'
          ? `agy --conversation ${rec.threadId || '<conversation>'}`
          : rec.agent === 'claude-code'
            ? `claude --resume ${rec.threadId || '<session>'}`
            : `copilot --resume ${rec.threadId || '<session>'}`;
    lines.push(
      '',
      rec.status === 'running'
        ? 'Still running when this file was written.'
        : `The run stopped before ${displayName} finished its turn.`,
      rec.agent === 'freehand' ? 'Resume this agent through AgentProfiles.' : `Continue with \`${resumeCmd}\`.`,
    );
  }

  lines.push('', '## Task', '', rec.task);
  if (rec.answer) {
    lines.push('', '## Answer', '', rec.answer);
  }

  await writeFileAtomic(filePath, lines.join('\n') + '\n');
  return filePath;
}
