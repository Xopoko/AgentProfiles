import { prepareAppleBuild } from './apple-build.mjs';
import { createCommandChecks, reportCommandChecks } from '../core/command-checks.mjs';
import { BLOCKED_INSTRUCTION } from '../core/task-access.mjs';
import { resolveAgentBinary } from '../core/catalog.mjs';
import { GATEWAY_LOCAL_MODEL, gatewayUrl } from '../core/route.mjs';
import { callStatus, createClaudeMetrics } from '../core/worker-metrics.mjs';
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

function appleBuildSettings(sandbox, temp) {
  return {
    sandbox: { ...sandbox, filesystem: { allowWrite: [temp] } },
    permissions: { allow: [
      'Bash(xcodebuild -version)', 'Bash(xcodebuild -list *)', 'Bash(xcodebuild test *)', 'Bash(xcodebuild build *)',
      'Bash(xcodebuild build-for-testing *)', 'Bash(xcrun xctest *)',
      'Bash(xcrun actool *)', 'Bash(swiftc *)', 'Bash(swift build *)', 'Bash(swift test *)',
    ] },
  };
}

const DENIED = /outside .*--restricted|requested permissions? to|requires approval|operation not permitted|permission denied|sandbox_apply:|you don['’]t have permission|не разрешено|отказано в доступе/i;
const UNFINISHED = /\b(?:could not|couldn't|cannot|can't|unable to|not run|failed|blocked|unverified|untested)\b|не (?:смог|удалось|запущен)|заблокирован|отказано/i;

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

  const localGateway = isLocal ? await gatewayUrl(ctx) : undefined;
  const appleBuild = await prepareAppleBuild(ctx, opts);
  const args = ['-p', '--output-format', 'stream-json', '--verbose', '--model', cliModel];

  if (opts.effort && !isLocal) {
    args.push('--effort', opts.effort);
  }

  // Permission mode mirrors the mod's semantics:
  // read-only -> --permission-mode plan
  // workspace-write writers -> --permission-mode acceptEdits
  // full-access writers -> --dangerously-skip-permissions
  if (isReadOnly) {
    if (opts.readDirs?.length) args.push('--add-dir', ...opts.readDirs);
    args.push('--permission-mode', 'plan', '--restricted', '--strict-mcp-config', '--tools', 'Read,Glob,Grep');
  } else if (opts.sandbox === 'full-access') {
    args.push('--dangerously-skip-permissions');
  } else {
    args.push('--permission-mode', 'acceptEdits');
    // Headless writers cannot answer permission prompts. Let Claude approve
    // sandboxed shell commands only, with no unsandboxed retry.
    if (ctx.platform === 'darwin') {
      const sandbox = {
        enabled: true, failIfUnavailable: true,
        autoAllowBashIfSandboxed: true, allowUnsandboxedCommands: false,
      };
      args.push('--settings', JSON.stringify(appleBuild ? appleBuildSettings(sandbox, appleBuild.temp) : { sandbox }));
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
    ...appleBuild?.env,
    ORCHESTRATION_DEPTH: nextOrchestrationDepth(ctx.env),
  };

  if (isLocal) env.ANTHROPIC_BASE_URL = localGateway;

  let input =
    opts.threadId || opts.isFollowUp
      ? opts.prompt
      : wrapPrompt({ economy: opts.economy, role: opts.role, readOnly: isReadOnly, task: opts.prompt });

  if (opts.threadId || opts.isFollowUp) input = `${BLOCKED_INSTRUCTION}\n${input}`;
  if (!isReadOnly && opts.sandbox === 'workspace-write' && ctx.platform === 'darwin') {
    if (appleBuild) input = `${appleBuild.guide}\n${input}`;
    input = `Use separate simple sandboxed commands in cwd, no pipelines or shell variables. Keep scratch files under .build in cwd.\n${input}`;
  }
  if (!isReadOnly && opts.sandbox !== 'full-access') input = `Edit files with Edit/Write, not sed or scripts.\n${input}`;
  const metrics = createClaudeMetrics();
  const checks = createCommandChecks();
  let denial;
  let hadSuccess = false;
  const testCommands = new Map();
  const run = await runStreamingProcess(
    ctx,
    { bin: claudeBin, args, cwd: opts.cwd, env, input },
    {
      signal: opts.signal,
      onProgress: opts.onProgress,
      onEvent: (ev, r) => {
        metrics.push(ev);
        checks.push(ev);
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
                if (opts.onSimulatorAttempt && name === 'Bash' && block.id && /^\.\/dev (test|ui) -d /.test(cmd)) {
                  testCommands.set(block.id, cmd);
                }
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

        if (ev.type === 'user' && Array.isArray(ev.message?.content)) {
          for (const block of ev.message.content) {
            if (block?.type !== 'tool_result') continue;
            const test = testCommands.get(block.tool_use_id);
            if (test) {
              testCommands.delete(block.tool_use_id);
              opts.onSimulatorAttempt(test, block.is_error ? block.content : null);
            }
            if (!block.is_error) hadSuccess = true;
            else if (typeof block.content === 'string') {
              const line = block.content.split('\n').find(line => DENIED.test(line));
              // Avoid persisting shell arguments or arbitrary command output in the report header.
              if (line) denial = line.includes('--restricted')
                ? 'Каталог за пределами рабочей области Claude (--restricted). Укажите read_dirs.'
                : 'Операция потребовала подтверждения или была отклонена песочницей.';
            }
          }
        }
        if (ev.type === 'result') {
          const denied = ev.permission_denials?.find?.(item => typeof item?.tool_name === 'string');
          if (denied) denial ??= `Claude Code не разрешил вызов ${denied.tool_name}.`;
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
  ).finally(appleBuild?.cleanup);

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

  // The CLI can exit successfully after denied calls. An earlier denial that
  // the agent worked around must not invalidate an otherwise verified answer.
  const blocked = denial && (!run.isComplete || !run.answer || (!hadSuccess && UNFINISHED.test(run.answer))
    || (DENIED.test(run.answer) && UNFINISHED.test(run.answer)));
  opts.onProgress?.({ metrics: metrics.finish(callStatus(run, { aborted, blocked: blocked && !exhausted })) });
  reportCommandChecks(checks, opts.onProgress);
  return {
    ...(blocked && !aborted && !exhausted && { blocked: denial }),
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
