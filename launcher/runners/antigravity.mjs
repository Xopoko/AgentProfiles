import { prepareAppleBuild } from './apple-build.mjs';
import { resolveAgentBinary } from '../core/catalog.mjs';
import { createCommandChecks, reportCommandChecks } from '../core/command-checks.mjs';
import { HIDDEN_ENV } from '../core/paths.mjs';
import { antigravityQuotaGroup } from '../core/reserve.mjs';
import { geminiEffort } from '../core/route.mjs';
import { callStatus, createAgyMetrics, usageSince } from '../core/worker-metrics.mjs';
import {
  EXHAUSTION_FALLBACK_MS,
  isLimitError,
  recordError,
  LaunchFailed,
  READ_ONLY_INSTRUCTION,
  commandActivity,
  nextOrchestrationDepth,
  parseResetTime,
  runStreamingProcess,
  wrapPrompt,
} from './common.mjs';

// AGY does not document whether a resumed conversation reports its whole total.
// Remember the last counters so that a running total is never counted twice.
const conversationTotals = new Map();

function callUsage(totals, threadId, resumed, previous) {
  const before = conversationTotals.get(threadId) ?? previous;
  if (totals && threadId) {
    if (!before && conversationTotals.size >= 1000) conversationTotals.delete(conversationTotals.keys().next().value);
    conversationTotals.set(threadId, totals);
  } else if (threadId) conversationTotals.delete(threadId);
  if (!resumed || !totals) return totals;
  if (!before) return null;
  // A running total cannot shrink, so a smaller counter covers this call alone.
  const shrank = ['fresh', 'cached', 'output'].some((name) => totals[name] < before[name]);
  return shrank ? totals : usageSince(before, totals);
}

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
  return (await antigravityLimit(ctx, agyBin, model))?.until;
}

export async function antigravityLimit(ctx, agyBin, model) {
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
    let latest;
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
        latest ??= { until: now + EXHAUSTION_FALLBACK_MS, estimated: true };
      } else if (until > now) {
        if (!latest || latest.estimated || latest.until < until) latest = { until };
      }
    }
    return latest;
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
    for (const dir of opts.readDirs ?? []) args.push('--add-dir', dir);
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
        toolPermission: 'proceed-in-sandbox',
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
      : wrapPrompt({ economy: opts.economy, role: opts.role, readOnly: isReadOnly, task: opts.prompt });

  const appleBuild = await prepareAppleBuild(ctx, opts);
  const content = appleBuild ? `${appleBuild.guide}\n${text}` : text;
  const input = JSON.stringify({ event: 'user', message: { content } }) + '\n';

  const metrics = createAgyMetrics();
  const checks = createCommandChecks();
  let denied = false;
  let toolAfterText = false;
  let missingReply = false;
  const run = await runStreamingProcess(
    ctx,
    { bin: agyBin, args, cwd: opts.cwd, env: { ...agyEnv(ctx), ...appleBuild?.env }, input },
    {
      signal: opts.signal,
      onProgress: opts.onProgress,
      onEvent: (ev, r) => {
        metrics.push(ev);
        checks.push(ev);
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
          // In headless mode AGY can return SUCCESS and an empty response
          // when a tool needed review. Do not lose deltas or replay an edit.
          const response = ev.result?.response;
          if (typeof response === 'string' && response.trim()) {
            r.answer = response;
          } else if (r.isComplete) {
            denied ||= Array.isArray(ev.result.denied_actions) && ev.result.denied_actions.length > 0;
            missingReply = denied || toolAfterText || !r.answer.trim();
          }
          if (!r.isComplete) {
            recordError(r, ev.result ?? {}, ev.result?.status || 'Missing Antigravity result');
          }
        } else if (ev.event === 'error') {
          recordError(r, ev, 'Antigravity error');
        } else if (ev.event === 'step_update') {
          const step = ev.step_update;
          if (step?.step_type === 'tool') {
            toolAfterText = true;
            if (step.state === 'ERROR' && /permission check failed|user denied permission/i.test(step.tool_info?.error?.message)) {
              denied = true;
            }
          }
          if (step?.step_type === 'tool' && step.tool_name === 'run_command') {
            if (step.state === 'DONE') r.commands++;
            const cmd = step.tool_info?.parameters?.CommandLine;
            if (typeof cmd === 'string' && (step.state === 'ERROR' || step.state === 'DONE')) {
              opts.onSimulatorAttempt?.(cmd, step.state === 'ERROR' ? step.tool_info?.error?.message : null);
            }
            return { activity: typeof cmd === 'string' ? commandActivity(cmd) : 'running a command' };
          }
          if (step?.step_type === 'agent_response' && typeof step.text_delta === 'string') {
            if (toolAfterText && step.text_delta.trim()) {
              r.answer = '';
              toolAfterText = false;
            }
            r.answer += step.text_delta;
            return { activity: 'writing its answer' };
          }
        }
        return note ? { note } : undefined;
      },
    },
  ).finally(appleBuild?.cleanup);

  const aborted = Boolean(opts.signal?.aborted);
  if (missingReply) run.isComplete = false;
  const refused = missingReply && (denied || /headless mode cannot prompt|auto-denied/i.test(run.stderrTail));
  const agyTotals = metrics.totals();
  opts.onProgress?.({ agyTotals, metrics: {
    usage: callUsage(agyTotals, run.threadId ?? opts.threadId, Boolean(opts.threadId), opts.agyTotals),
    ...(opts.threadId && { usageEstimated: true }),
    permissions: metrics.finish(callStatus(run, { aborted, blocked: refused && !run.quotaError }), run.stderrTail),
  } });
  reportCommandChecks(checks, opts.onProgress);
  if (missingReply && !aborted && !run.quotaError && !isLimitError(run.stderrTail)) {
    const reason = refused
      ? 'AGY не получил разрешение на вызов инструмента в фоновом режиме. Проверьте уже внесённые изменения.'
      : 'AGY завершился без итогового ответа. Проверьте изменения и запросите итог в той же сессии.';
    return {
      threadId: run.threadId ?? opts.threadId, files: run.files, commands: run.commands,
      answer: refused ? run.answer.trim() : '', isComplete: false, exhausted: false,
      error: reason, ...(refused && { blocked: reason }),
    };
  }
  const quotaText =
    run.quotaError || (!run.isComplete && isLimitError(run.stderrTail) ? run.stderrTail : undefined);
  const exhausted = !aborted && !run.isComplete && Boolean(quotaText);

  let resetAt;
  if (exhausted) {
    const limit = await antigravityLimit(ctx, agyBin, model);
    resetAt = limit && !limit.estimated ? limit.until : parseResetTime(quotaText, ctx.now());
  }

  const error =
    !run.isComplete && !aborted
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
