import { resolveAgentBinary } from '../core/catalog.mjs';
import { GATEWAY_LOCAL_MODEL, gatewayUrl } from '../core/route.mjs';
import {
  CLAUDE_CHILD_HIDDEN_ENV,
  isLimitError,
  recordError,
  LaunchFailed,
  commandActivity,
  nextOrchestrationDepth,
  parseResetTime,
  runStreamingProcess,
  wrapPrompt,
} from './common.mjs';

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
    args.push('--permission-mode', 'plan', '--restricted', '--strict-mcp-config', '--tools', 'Read,Glob,Grep');
  } else if (opts.sandbox === 'full-access') {
    args.push('--dangerously-skip-permissions');
  } else {
    args.push('--permission-mode', 'acceptEdits');
    // Headless writers cannot answer permission prompts. Let Claude approve
    // sandboxed shell commands only, with no unsandboxed retry.
    if (ctx.platform === 'darwin') {
      args.push('--settings', JSON.stringify({ sandbox: {
        enabled: true, failIfUnavailable: true,
        autoAllowBashIfSandboxed: true, allowUnsandboxedCommands: false,
      } }));
    }
  }

  if (opts.economy && !opts.extended) {
    args.push('--disable-slash-commands');
    if (!isReadOnly) {
      args.push('--strict-mcp-config', '--tools', 'Read,Edit,Write,Glob,Grep,Bash');
    }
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
      : wrapPrompt({ economy: opts.economy, role: opts.role, readOnly: isReadOnly, task: opts.prompt });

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
            recordError(r, ev, 'Claude result error (' + (ev.subtype || 'unknown') + ')');
          }
        } else if (ev.type === 'error') {
          recordError(r, ev, 'Claude error');
        }
      },
    },
  );

  const aborted = Boolean(opts.signal?.aborted);
  const quotaText =
    run.quotaError ||
    (!run.isComplete && isLimitError(run.stderrTail) ? run.stderrTail : undefined);
  // A limit error followed by a finished turn is not exhaustion: the answer is ready.
  const exhausted = !aborted && !run.isComplete && Boolean(quotaText);

  const resetAt = exhausted
    ? parseResetTime(quotaText, ctx.now())
    : undefined;

  const error =
    !run.isComplete && !aborted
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
