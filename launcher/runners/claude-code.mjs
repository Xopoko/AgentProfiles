import { resolveAgentBinary } from '../core/catalog.mjs';
import { GATEWAY_LOCAL_MODEL, gatewayUrl } from '../core/route.mjs';
import {
  CLAUDE_CHILD_HIDDEN_ENV,
  EXHAUSTION_FALLBACK_MS,
  LaunchFailed,
  commandActivity,
  nextOrchestrationDepth,
  parseResetTime,
  runStreamingProcess,
  wrapPrompt,
} from './common.mjs';

const CLAUDE_LIMIT_RE =
  /rate[\s_-]*limit|usage[\s_-]*limit|overloaded_error|\b429\b|quota|hit your limit|out of extra usage/i;

/**
 * Run one headless turn on Claude Code (`claude -p --output-format stream-json --verbose`).
 */
export async function runClaudeCode(ctx, opts) {
  const claudeBin = await resolveAgentBinary(ctx, 'claude-code');
  if (!claudeBin) {
    throw new LaunchFailed('Claude Code CLI (claude) not found.');
  }

  const isReadOnly = Boolean(opts.readOnly) || opts.sandbox === 'read-only';
  const isLocal =
    opts.model?.toLowerCase() === GATEWAY_LOCAL_MODEL ||
    opts.source?.vendor === 'strata' ||
    opts.source?.kind === 'local';
  const cliModel = isLocal ? GATEWAY_LOCAL_MODEL : opts.model || 'claude-sonnet-5-5';

  const args = ['-p', '--output-format', 'stream-json', '--verbose', '--model', cliModel];

  if (opts.effort && !isLocal) {
    args.push('--effort', opts.effort);
  }

  // Permission mode mirrors the mod's semantics:
  // read-only -> --permission-mode plan
  // workspace-write writers -> --permission-mode acceptEdits
  // full-access writers -> --dangerously-skip-permissions
  if (isReadOnly) {
    args.push('--permission-mode', 'plan');
  } else if (opts.sandbox === 'full-access') {
    args.push('--dangerously-skip-permissions');
  } else {
    args.push('--permission-mode', 'acceptEdits');
  }

  if (opts.threadId) {
    args.push('--resume', opts.threadId);
  }

  const env = {
    ...ctx.env,
    ...CLAUDE_CHILD_HIDDEN_ENV,
    ORCHESTRATION_DEPTH: nextOrchestrationDepth(ctx.env),
  };

  if (isLocal) {
    // Route local model requests through the same gateway address the route checked.
    env.ANTHROPIC_BASE_URL = await gatewayUrl(ctx);
  }

  const input =
    opts.threadId || opts.isFollowUp
      ? opts.prompt
      : wrapPrompt({ role: opts.role, readOnly: isReadOnly, task: opts.prompt });

  const run = await runStreamingProcess(
    ctx,
    { bin: claudeBin, args, cwd: opts.cwd, env, input },
    {
      signal: opts.signal,
      onProgress: opts.onProgress,
      onEvent: (ev, r) => {
        if (typeof ev.session_id === 'string' && ev.session_id) {
          const isNew = !r.threadId;
          r.threadId = ev.session_id;
          if (isNew && ev.type === 'system') {
            return { note: `Claude session ${ev.session_id} started` };
          }
        }

        if (ev.type === 'assistant' && Array.isArray(ev.message?.content)) {
          let activity;
          const texts = [];
          for (const block of ev.message.content) {
            if (!block || typeof block !== 'object') continue;
            if (block.type === 'text' && typeof block.text === 'string' && block.text.trim()) {
              texts.push(block.text);
            } else if (block.type === 'tool_use') {
              const name = String(block.name || '');
              if (/^(Bash|PowerShell)$/i.test(name)) {
                r.commands++;
                const cmd = block.input?.command;
                activity = typeof cmd === 'string' ? commandActivity(cmd) : 'running a command';
              } else if (/^(Edit|Write|MultiEdit|NotebookEdit)$/i.test(name)) {
                const fp = block.input?.file_path || block.input?.notebook_path;
                if (typeof fp === 'string' && !r.files.includes(fp)) {
                  r.files.push(fp);
                }
                activity = `edited ${r.files.length} files`;
              }
            }
          }
          if (texts.length > 0) {
            r.answer = texts.join('\n');
            activity = activity || 'writing its answer';
          }
          return activity ? { activity } : undefined;
        }

        if (ev.type === 'result') {
          const isError = ev.is_error === true || (ev.subtype && ev.subtype !== 'success');
          r.isComplete = !isError;
          if (typeof ev.result === 'string' && (r.isComplete || ev.result)) {
            if (r.isComplete) r.answer = ev.result;
          }
          if (isError) {
            const msgs = [];
            if (typeof ev.result === 'string' && ev.result.trim()) msgs.push(ev.result.trim());
            if (Array.isArray(ev.errors)) {
              for (const err of ev.errors) {
                if (typeof err === 'string' && err.trim()) msgs.push(err.trim());
              }
            }
            if (typeof ev.error === 'string' && ev.error.trim()) msgs.push(ev.error.trim());
            const combined = msgs.join('\n') || `Claude result error (${ev.subtype || 'unknown'})`;
            r.errors.push(combined);
            if (CLAUDE_LIMIT_RE.test(combined) || CLAUDE_LIMIT_RE.test(JSON.stringify(ev))) {
              r.quotaError = [r.quotaError, combined].filter(Boolean).join('\n');
            }
          }
        } else if (ev.type === 'error') {
          const msg = String(ev.error?.message ?? ev.message ?? JSON.stringify(ev));
          r.errors.push(msg);
          if (CLAUDE_LIMIT_RE.test(msg) || CLAUDE_LIMIT_RE.test(JSON.stringify(ev))) {
            r.quotaError = [r.quotaError, msg].filter(Boolean).join('\n');
          }
        }
      },
    },
  );

  const aborted = Boolean(opts.signal?.aborted);
  const quotaText =
    run.quotaError ||
    (!run.isComplete && CLAUDE_LIMIT_RE.test(run.stderrTail) ? run.stderrTail : undefined);
  // A limit error followed by a finished turn is not exhaustion: the answer is ready.
  const exhausted = !aborted && !run.isComplete && Boolean(quotaText);

  const resetAt = exhausted
    ? parseResetTime(quotaText, ctx.now()) ?? ctx.now() + EXHAUSTION_FALLBACK_MS
    : undefined;

  const error =
    !run.isComplete && !exhausted && !aborted
      ? [...run.errors, run.stderrTail.trim()].filter(Boolean).join('\n') ||
        `claude exited with code ${run.exitCode}`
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
