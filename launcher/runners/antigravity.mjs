import { resolveAgentBinary } from '../core/catalog.mjs';
import { HIDDEN_ENV } from '../core/paths.mjs';
import { antigravityQuotaGroup } from '../core/reserve.mjs';
import { geminiEffort } from '../core/route.mjs';
import {
  EXHAUSTION_FALLBACK_MS,
  LaunchFailed,
  READ_ONLY_INSTRUCTION,
  commandActivity,
  nextOrchestrationDepth,
  parseResetTime,
  runStreamingProcess,
  wrapPrompt,
} from './common.mjs';

const GEMINI_LIMIT_RE = /quota|rate limit|usage limit|exhausted|RESOURCE_EXHAUSTED|\b429\b/i;

function agyEnv(ctx) {
  return {
    ...ctx.env,
    ...HIDDEN_ENV,
    ORCHESTRATION_DEPTH: nextOrchestrationDepth(ctx.env),
  };
}

/**
 * Probe the selected model's quota pool in `agy usage`.
 */
export async function probeAntigravityExhaustion(ctx, agyBin, model) {
  const bin = agyBin || (await resolveAgentBinary(ctx, 'antigravity'));
  if (!bin) return undefined;
  const groupName = antigravityQuotaGroup(model) === 'claude-gpt' ? 'claude and gpt models' : 'gemini models';
  try {
    const res = await ctx.runCommand(bin, ['usage'], {
      env: agyEnv(ctx),
      timeoutMs: 10_000,
    });
    if (res.exitCode !== 0) return undefined;
    const now = ctx.now();
    const resets = [];
    for (const line of res.stdout.split(/\r?\n/)) {
      const [group, windowLabel, remaining, reset] = line.split('\t').map((p) => p.trim());
      if (
        group.toLowerCase() !== groupName ||
        !windowLabel?.endsWith('Limit Remaining') ||
        !/^0(?:\.0+)?%$/.test(remaining ?? '')
      ) {
        continue;
      }
      const until = Date.parse(reset ?? '');
      if (Number.isNaN(until)) {
        resets.push(now + EXHAUSTION_FALLBACK_MS);
      } else if (until > now) {
        resets.push(until);
      }
    }
    return resets.length > 0 ? Math.max(...resets) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Run one turn on Antigravity CLI (`agy`).
 */
export async function runAntigravity(ctx, opts) {
  const agyBin = await resolveAgentBinary(ctx, 'antigravity');
  if (!agyBin) {
    throw new LaunchFailed('Antigravity CLI (agy) not found.');
  }

  const isReadOnly = Boolean(opts.readOnly) || opts.sandbox === 'read-only';
  const effort = geminiEffort(opts.effort);
  const model = opts.model || `gemini-4-neon-${effort}`;

  const args = [
    '--input-format',
    'stream-json',
    '--output-format',
    'stream-json',
    '--disable-slash-commands',
    '--model',
    model,
    '--effort',
    effort,
  ];

  if (isReadOnly) {
    args.push(
      '--sandbox',
      '--mode', 'plan',
      '--settings',
      JSON.stringify({
        toolPermission: 'request-review',
        permissions: {
          deny: ['write_file(*)', 'command(*)', 'unsandboxed(*)', 'mcp(*)', 'execute_url(*)'],
        },
      }),
    );
  } else if (opts.sandbox === 'full-access') {
    args.push(
      '--dangerously-skip-permissions',
      '--settings',
      JSON.stringify({ enableTerminalSandbox: false }),
    );
  } else {
    args.push(
      '--sandbox',
      '--mode', 'accept-edits',
      '--settings',
      JSON.stringify({
        toolPermission: 'request-review',
        enableTerminalSandbox: true,
        permissions: { deny: ['unsandboxed(*)'] },
      }),
    );
  }

  if (opts.threadId) {
    args.push('--conversation', opts.threadId);
  }

  const text =
    opts.threadId || opts.isFollowUp
      ? isReadOnly
        ? `${READ_ONLY_INSTRUCTION}\n\n${opts.prompt}`
        : opts.prompt
      : wrapPrompt({ role: opts.role, readOnly: isReadOnly, task: opts.prompt });

  const input = JSON.stringify({ event: 'user', message: { content: text } }) + '\n';

  const run = await runStreamingProcess(
    ctx,
    { bin: agyBin, args, cwd: opts.cwd, env: agyEnv(ctx), input },
    {
      signal: opts.signal,
      onProgress: opts.onProgress,
      onEvent: (ev, r) => {
        const conversation =
          ev.event === 'init'
            ? ev.conversation_id
            : ev.event === 'result'
              ? ev.result?.conversation_id
              : undefined;
        let note;
        if (typeof conversation === 'string' && conversation) {
          if (r.threadId !== conversation) {
            r.threadId = conversation;
            note = `Gemini conversation ${conversation} started`;
          }
        }
        if (ev.event === 'result') {
          r.isComplete = ev.result?.status === 'SUCCESS';
          if (typeof ev.result?.response === 'string' && (r.isComplete || ev.result.response)) {
            r.answer = ev.result.response;
          }
          if (!r.isComplete) {
            r.errors.push(
              String(ev.result?.error ?? ev.result?.status ?? 'Missing Antigravity result'),
            );
            const fields = JSON.stringify({
              status: ev.result?.status,
              error: ev.result?.error,
              code: ev.result?.code,
            });
            if (GEMINI_LIMIT_RE.test(fields)) {
              r.quotaError = [r.quotaError, JSON.stringify(ev)].filter(Boolean).join('\n');
            }
          }
        } else if (ev.event === 'error') {
          const msg = String(ev.error?.message ?? ev.error ?? ev.message ?? JSON.stringify(ev));
          r.errors.push(msg);
          if (GEMINI_LIMIT_RE.test(JSON.stringify(ev))) {
            r.quotaError = [r.quotaError, JSON.stringify(ev)].filter(Boolean).join('\n');
          }
        } else if (ev.event === 'step_update') {
          const step = ev.step_update;
          if (step?.step_type === 'tool' && step.tool_name === 'run_command') {
            if (step.state === 'DONE') r.commands++;
            const cmd = step.tool_info?.parameters?.CommandLine;
            return { activity: typeof cmd === 'string' ? commandActivity(cmd) : 'running a command' };
          }
          if (step?.step_type === 'agent_response' && typeof step.text_delta === 'string') {
            r.answer += step.text_delta;
            return { activity: 'writing its answer' };
          }
        }
        return note ? { note } : undefined;
      },
    },
  );

  const aborted = Boolean(opts.signal?.aborted);
  const quotaText =
    run.quotaError || (!run.isComplete && GEMINI_LIMIT_RE.test(run.stderrTail) ? run.stderrTail : undefined);
  const exhausted = !aborted && !run.isComplete && Boolean(quotaText);

  let resetAt;
  if (exhausted) {
    resetAt =
      (await probeAntigravityExhaustion(ctx, agyBin, model)) ??
      parseResetTime(quotaText, ctx.now()) ??
      ctx.now() + EXHAUSTION_FALLBACK_MS;
  }

  const error =
    !run.isComplete && !exhausted && !aborted
      ? [...run.errors, run.stderrTail.trim()].filter(Boolean).join('\n') ||
        `agy exited with code ${run.exitCode}`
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
  };
}
