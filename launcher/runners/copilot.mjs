import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { readCopilotProviders, resolveAgentBinary } from '../core/catalog.mjs';
import { createCommandChecks, reportCommandChecks } from '../core/command-checks.mjs';
import { isFile, writeFileAtomic } from '../core/paths.mjs';
import { callStatus, createCopilotMetrics } from '../core/worker-metrics.mjs';
import {
  COPILOT_HIDDEN_ENV,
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

export const COPILOT_PROMPT_LIMIT = 24_000;

/** In-process FIFO serialization for local GPU (Strata) requests. */
let strataQueue = Promise.resolve();

async function withStrataLock(signal, fn) {
  let release;
  const next = new Promise((resolve) => {
    release = resolve;
  });
  const previous = strataQueue;
  strataQueue = previous.then(() => next);
  try {
    if (signal) {
      await Promise.race([
        previous,
        new Promise((_, reject) => {
          if (signal.aborted) {
            reject(new Error('Aborted'));
            return;
          }
          signal.addEventListener('abort', () => reject(new Error('Aborted')), { once: true });
        }),
      ]);
    } else {
      await previous;
    }
    return await fn();
  } finally {
    release();
  }
}

async function writeTaskFile(ctx, agentId, prompt) {
  const safeId = String(agentId || 'agent').replace(/[^a-zA-Z0-9_-]/g, '_');
  const dir = ctx.orchestrationTasksDir;
  await fs.mkdir(dir, { recursive: true });
  let n = 1;
  let filePath = path.join(dir, `${safeId}-${n}.md`);
  while (await isFile(filePath)) {
    filePath = path.join(dir, `${safeId}-${++n}.md`);
  }
  await writeFileAtomic(filePath, prompt);
  return { filePath, dir };
}

async function resolveCopilotModelArg(ctx, source, model, cliModel) {
  if (cliModel && (source?.vendor === 'github' || cliModel.includes('/'))) {
    return cliModel;
  }
  const raw = (cliModel || model || '').trim();
  if (!raw) throw new Error('No Copilot model was selected.');
  if (!source || source.vendor === 'github' || raw.includes('/')) return raw;

  const byok = await readCopilotProviders(ctx);
  const entries = byok[source.vendor] ?? byok[source.id] ?? [];
  const lower = raw.toLowerCase();
  for (const entry of entries) {
    if (entry.id?.toLowerCase() === lower || entry.canonical?.toLowerCase() === lower) {
      return entry.canonical;
    }
  }
  return `${source.vendor}/${raw}`;
}

/**
 * Run one turn on GitHub Copilot CLI (both GitHub Copilot cloud and BYOK providers like Strata/qwen4).
 */
export async function runCopilot(ctx, opts) {
  const copilotBin = await resolveAgentBinary(ctx, 'copilot');
  if (!copilotBin) {
    throw new LaunchFailed(
      'GitHub Copilot CLI not found. Install Copilot CLI or set CODEX_SUBAGENTS_COPILOT_BIN.',
    );
  }

  const cliModel = await resolveCopilotModelArg(ctx, opts.source, opts.model, opts.cliModel);
  const isLocalStrata =
    opts.source?.vendor === 'strata' ||
    opts.source?.kind === 'local' ||
    cliModel.toLowerCase().startsWith('strata/');

  const execTurn = async () => {
    const isReadOnly = Boolean(opts.readOnly) || opts.sandbox === 'read-only';
    const sessionId = opts.threadId || crypto.randomUUID();
    const effort =
      opts.effort === 'ultra' ? 'max' : typeof opts.effort === 'string' ? opts.effort : '';

    const args = [
      '--output-format',
      'json',
      '--no-ask-user',
      '--disable-builtin-mcps',
      '--no-custom-instructions',
      '--model',
      cliModel,
      '-C',
      opts.cwd,
      opts.threadId ? '--resume' : '--session-id',
      sessionId,
    ];

    if (effort) {
      args.push('--reasoning-effort', effort);
    }

    if (isReadOnly) {
      args.push('--deny-tool', 'write');
    } else if (opts.sandbox === 'full-access') {
      args.push('--allow-all');
    } else {
      args.push('--allow-all-tools', '--sandbox');
    }

    const input =
      opts.threadId || opts.isFollowUp
        ? isReadOnly
          ? `${READ_ONLY_INSTRUCTION}\n\n${opts.prompt}`
          : opts.prompt
        : wrapPrompt({ economy: opts.economy, role: opts.role, readOnly: isReadOnly, task: opts.prompt });

    if (input.length > COPILOT_PROMPT_LIMIT) {
      const { filePath, dir } = await writeTaskFile(ctx, opts.agentId || sessionId, input);
      args.push(
        '--add-dir',
        dir,
        '-p',
        `Your full task is in the file ${filePath}. Read the whole file before doing anything else, then do the task exactly as written there.`,
      );
    } else {
      args.push('-p', input);
    }

    const env = {
      ...ctx.env,
      ...COPILOT_HIDDEN_ENV,
      ORCHESTRATION_DEPTH: nextOrchestrationDepth(ctx.env),
    };

    let committedThread = opts.threadId || undefined;
    const metrics = createCopilotMetrics({ resumed: Boolean(opts.threadId) });
    const checks = createCommandChecks();

    const run = await runStreamingProcess(
      ctx,
      { bin: copilotBin, args, cwd: opts.cwd, env },
      {
        signal: opts.signal,
        onProgress: opts.onProgress,
        onEvent: (ev, r) => {
          metrics.push(ev);
          checks.push(ev);
          let note;
          if (ev.type === 'session.start') {
            const reported = ev.data?.sessionId ?? ev.sessionId;
            if (typeof reported === 'string' && reported) {
              committedThread = reported;
              note = `Copilot session ${reported} started`;
            }
          }
          if (
            !committedThread &&
            (ev.type === 'session.start' ||
              ev.type === 'assistant.turn_start' ||
              ev.type === 'assistant.message' ||
              ev.type === 'tool.execution_start' ||
              (ev.type === 'result' && ev.exitCode === 0))
          ) {
            committedThread = sessionId;
            r.threadId = sessionId;
            note = `Copilot session ${sessionId} started`;
          }
          if (committedThread) r.threadId = committedThread;

          let activity;
          if (
            ev.type === 'assistant.message' &&
            typeof ev.data?.content === 'string' &&
            ev.data.content.trim()
          ) {
            r.answer = ev.data.content;
            activity = 'writing its answer';
          } else if (
            ev.type === 'tool.execution_start' &&
            /^(powershell|bash|shell)$/i.test(ev.data?.toolName ?? '')
          ) {
            r.commands++;
            const cmd = ev.data?.arguments?.command;
            if (typeof cmd === 'string') activity = commandActivity(cmd);
          } else if (
            ev.type === 'tool.execution_complete' ||
            ev.type === 'assistant.turn_end'
          ) {
            activity = 'thinking';
          } else if (ev.type === 'session.error' || ev.type === 'error') {
            recordError(r, ev, 'Copilot error');
          } else if (ev.type === 'result') {
            r.isComplete = ev.exitCode === 0;
            if (!r.isComplete) recordError(r, ev, 'copilot exited with code ' + ev.exitCode);
            if (typeof ev.exitCode === 'number') r.exitCode = ev.exitCode;
            const files = ev.usage?.codeChanges?.filesModified;
            if (Array.isArray(files)) {
              r.files = files.filter((p) => typeof p === 'string');
            }
          }
          return activity || note ? { activity, note } : undefined;
        },
      },
    );

    const aborted = Boolean(opts.signal?.aborted);
    opts.onProgress?.({ metrics: metrics.finish(callStatus(run, { aborted })) });
    reportCommandChecks(checks, opts.onProgress);
    const quotaText =
      run.quotaError ||
      (!run.isComplete && isLimitError(run.stderrTail) ? run.stderrTail : undefined);
    const exhausted = !aborted && !run.isComplete && Boolean(quotaText);

    const resetAt = exhausted
      ? parseResetTime(quotaText, ctx.now())
      : undefined;

    const error =
      !run.isComplete && !aborted
        ? [...run.errors, run.stderrTail.trim()].filter(Boolean).join('\n') ||
          `copilot exited with code ${run.exitCode}`
        : undefined;

    return {
      answer: run.answer,
      threadId: run.threadId ?? committedThread,
      files: run.files,
      commands: run.commands,
      isComplete: run.isComplete,
      exhausted,
      resetAt,
      error,
    };
  };

  if (isLocalStrata) {
    return await withStrataLock(opts.signal, execTurn);
  }
  return await execTurn();
}
