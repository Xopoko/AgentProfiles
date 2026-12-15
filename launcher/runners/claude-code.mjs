import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { BLOCKED_INSTRUCTION } from '../core/task-access.mjs';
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

// Xcode uses the Darwin user temp directory even when TMPDIR points elsewhere.
// Only grant it on explicit build turns and never trust an arbitrary TMPDIR.
async function appleBuildSettings(sandbox) {
  const temp = await realpath(os.tmpdir());
  if (!/^\/private\/var\/folders\/[a-zA-Z0-9_-]+\/[a-zA-Z0-9_-]+\/T$/.test(temp)) {
    throw new LaunchFailed('Cannot identify the macOS user temporary directory for apple_build.');
  }
  return {
    sandbox: { ...sandbox, filesystem: { allowWrite: [temp] } },
    permissions: { allow: [
      'Bash(xcodebuild -version)', 'Bash(xcodebuild -list *)', 'Bash(xcodebuild test *)', 'Bash(xcodebuild build *)',
      'Bash(xcodebuild build-for-testing *)', 'Bash(xcrun xctest *)',
      'Bash(xcrun actool *)', 'Bash(swiftc *)', 'Bash(swift build *)', 'Bash(swift test *)',
    ] },
  };
}

// xcodebuild test needs a PTY even for standalone bundles. In the sandbox,
// run those bundles through Xcode's command-line runner instead.
function appleBuildGuide(derivedData) {
  return [
    'For standalone macOS unit tests run two separate Bash steps (xcodebuild test needs a denied PTY).',
    `1. xcodebuild build-for-testing -scheme <scheme> -destination platform=macOS -derivedDataPath ${derivedData} -quiet`,
    '2. Only after a successful build, run xcrun xctest <absolute .xctest path> for each built bundle under that directory in Build/Products/Debug/.',
    'Check XCTest and Swift Testing totals. Zero tests is not a pass. Never drop sources or assets. Do not substitute direct bundles for hosted, UI, simulator or test-plan-specific runs.',
    'Use that temporary DerivedData path only for builds, never for -list. It is removed after this turn. For swiftc use -module-cache-path .build/modules.',
  ].join('\n');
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
  const appleBuild = opts.appleBuild === true && !isReadOnly && opts.sandbox === 'workspace-write' && ctx.platform === 'darwin';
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
      args.push('--settings', JSON.stringify(appleBuild ? await appleBuildSettings(sandbox) : { sandbox }));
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

  if (appleBuild && !env.XCODE_XCCONFIG_FILE) {
    env.XCODE_XCCONFIG_FILE = fileURLToPath(new URL('./sandboxed-swift.xcconfig', import.meta.url));
  }

  if (isLocal) {
    // Route local model requests through the same gateway address the route checked.
    env.ANTHROPIC_BASE_URL = await gatewayUrl(ctx);
  }

  let derivedData;
  let input =
    opts.threadId || opts.isFollowUp
      ? opts.prompt
      : wrapPrompt({ economy: opts.economy, role: opts.role, readOnly: isReadOnly, task: opts.prompt });

  if (opts.threadId || opts.isFollowUp) input = `${BLOCKED_INSTRUCTION}\n${input}`;
  if (!isReadOnly && opts.sandbox === 'workspace-write' && ctx.platform === 'darwin') {
    if (appleBuild) {
      // A shared ibtoold can retain the sandbox of a previous workspace.
      // Give each build fresh output under the Darwin temp root it can write.
      derivedData = await mkdtemp(`${os.tmpdir()}/agentprofiles-dd-`);
      input = `${appleBuildGuide(derivedData)}\n${input}`;
    }
    input = `Use separate simple sandboxed commands in cwd, no pipelines or shell variables. Keep scratch files under .build in cwd.\n${input}`;
  }
  let denial;
  let hadSuccess = false;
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

        if (ev.type === 'user' && Array.isArray(ev.message?.content)) {
          for (const block of ev.message.content) {
            if (block?.type !== 'tool_result') continue;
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
  ).finally(async () => {
    if (derivedData) await rm(derivedData, { recursive: true, force: true, maxRetries: 2 }).catch(() => {});
  });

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
