import { mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { createCommandChecks, reportCommandChecks } from '../core/command-checks.mjs';
import { resolveAgentBinary } from '../core/catalog.mjs';
import { loopbackStrata } from '../core/local-agents.mjs';
import { readJsonFile } from '../core/paths.mjs';
import { DEFAULT_STRATA_URL } from '../core/seed.mjs';
import { callStatus, freeHandPermissions, freeHandUsage, usageSince } from '../core/worker-metrics.mjs';
import { prepareAppleBuild } from './apple-build.mjs';
import { LaunchFailed, READ_ONLY_INSTRUCTION, commandActivity, nextOrchestrationDepth,
  runStreamingProcess, wrapPrompt } from './common.mjs';

const SESSION = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,99}$/;
const endpoint = DEFAULT_STRATA_URL + '/v1';

// Keep the CLI's model configuration, credentials and session directory
// isolated in every mode. Only an explicitly unrestricted writer runs directly.
async function launchSpec(ctx, opts, build, state) {
  const found = await resolveAgentBinary(ctx, 'freehand');
  if (!found) throw new LaunchFailed('FreeHand CLI not found.');
  const bin = await realpath(found);
  const root = await realpath(opts.cwd);
  const args = ['--json', '-p', '-', '--model', opts.model];
  if (opts.effort) args.push('--effort', opts.effort);
  if (opts.threadId) args.push('--resume', opts.threadId);
  else args.push('--provider', 'openai-chat', '--api-base', endpoint);
  const spec = {
    bin, args, cwd: root,
    env: {
      HOME: state, FREEHAND_HOME: state, TMPDIR: state, LANG: 'en_US.UTF-8',
      PATH: '/usr/bin:/bin:/usr/sbin:/sbin:/opt/homebrew/bin',
      PYTHONDONTWRITEBYTECODE: '1', PYTHONNOUSERSITE: '1',
      ORCHESTRATION_DEPTH: nextOrchestrationDepth(ctx.env),
      // A pooled asset compiler would retain another turn's sandbox and DerivedData path.
      ...(build && { ...build.env, IBToolNeverDeque: 'YES' }),
    },
  };
  if (!opts.readOnly && opts.sandbox === 'full-access') return spec;
  if (root === '/' || root === ctx.home) throw new LaunchFailed('Choose a project directory for FreeHand.');
  const venv = path.dirname(path.dirname(bin));
  const python = await realpath(path.join(path.dirname(bin), 'python')).catch(() => null);
  let developer = state;
  if (build) {
    const tools = await ctx.runCommand('/usr/bin/xcode-select', ['-p'], { signal: opts.signal });
    if (tools.exitCode !== 0) throw new LaunchFailed('Developer tools unavailable.');
    developer = await realpath(tools.stdout.trim());
    if (developer.endsWith('.app/Contents/Developer')) developer = path.dirname(developer);
  }
  const params = {
    HOME: ctx.home, DEVELOPER: developer, TEMP: build?.temp || state,
    ROOT: root, STATE: state, WRITER: !opts.readOnly && opts.sandbox === 'workspace-write' ? '1' : '0',
    CLI: python && venv !== '/' ? venv : bin,
    PYTHON: python ? path.dirname(path.dirname(python)) : bin,
    APPLE: build ? '1' : '0', BUILD: build?.derivedData || state, CONFIG: build?.env.XCODE_XCCONFIG_FILE || state,
  };
  let profile = await readFile(new URL('./freehand.sb', import.meta.url), 'utf8');
  for (const [i, dir] of (opts.readDirs ?? []).entries()) {
    params['READ' + i] = dir;
    profile += `\n(allow file-read* (subpath (param "READ${i}")))`;
  }
  const flags = Object.entries(params).flatMap(([k, v]) => ['-D', k + '=' + v]);
  return { ...spec, bin: '/usr/bin/sandbox-exec', args: [...flags, '-p', profile, bin, ...args] };
}

async function sessionState(ctx, opts) {
  const { agentId, threadId, model } = opts;
  if (!/^[a-f0-9]{8}$/.test(agentId) || (threadId && !SESSION.test(threadId))) {
    throw new LaunchFailed('Invalid FreeHand agent or session ID.');
  }
  // The PC can switch models between routing and startup, including on resume.
  const signal = AbortSignal.timeout(3000);
  const response = await ctx.fetch(DEFAULT_STRATA_URL + '/health', {
    signal: opts.signal ? AbortSignal.any([opts.signal, signal]) : signal, redirect: 'error',
  });
  const health = response.ok && await response.json();
  if (health?.model !== model || health.loaded === false || health.status === 'error') {
    throw new LaunchFailed(`Strata did not confirm the requested model ${model}.`);
  }
  const base = path.join(ctx.orchestrationHome, 'freehand');
  await mkdir(base, { recursive: true, mode: 0o700 });
  const state = path.join(await realpath(base), agentId);
  if (threadId) {
    const session = path.join(state, 'sessions', threadId);
    const config = await readJsonFile(path.join(session, 'config.json'));
    if (config?.api_base !== endpoint || config.provider !== 'openai-chat' || config.model !== model ||
        config.workdir !== await realpath(opts.cwd) || await realpath(session) !== session) {
      throw new LaunchFailed('FreeHand session missing or its model, endpoint or workspace changed.');
    }
    return { state, before: freeHandUsage(await readJsonFile(path.join(session, '.state', 'meta.json'))) };
  }
  await mkdir(state, { mode: 0o700 });
  const config = { provider: 'openai-chat', model, api_base: endpoint, auth: 'none', retry_budget_s: 30 };
  if (Number.isSafeInteger(health.max_context) && health.max_context > 0) config.context_window = health.max_context;
  await writeFile(path.join(state, 'config.json'), JSON.stringify(config), { mode: 0o600, flag: 'wx' });
  return { state };
}

export async function runFreeHand(ctx, opts) {
  if (ctx.platform !== 'darwin' || opts.source?.kind !== 'local' || !loopbackStrata(opts.source) || !opts.model) {
    throw new LaunchFailed('FreeHand requires macOS and a local Strata model on localhost:8081.');
  }
  const { state, before } = await sessionState(ctx, opts);
  const permissions = freeHandPermissions();
  const checks = createCommandChecks();
  const readOnly = opts.readOnly || opts.sandbox === 'read-only';
  const prompt = opts.threadId
    ? (readOnly ? READ_ONLY_INSTRUCTION + '\n' : '') + opts.prompt
    : wrapPrompt({ role: opts.role, readOnly, economy: opts.economy, task: opts.prompt });
  const build = await prepareAppleBuild(ctx, opts);
  let result, invalid;
  let run;
  try {
    const spec = await launchSpec(ctx, opts, build, state);
    spec.input = (build ? build.guide + '\n' : '') + prompt + '\n';
    run = await runStreamingProcess(ctx, spec, {
      signal: opts.signal, onProgress: opts.onProgress,
      onEvent(ev, r) {
        permissions.push(ev);
        checks.push(ev);
        if (ev.type === 'session') {
          if (!SESSION.test(ev.id || '') || (opts.threadId && ev.id !== opts.threadId) ||
              ev.resumed !== Boolean(opts.threadId)) {
            invalid = true;
            return;
          }
          r.threadId = ev.id;
          return { activity: 'thinking' };
        }
        if (ev.type === 'tool_start') {
          if (ev.name === 'bash') r.commands++;
          return { activity: ev.args?.command ? commandActivity(ev.args.command) : ev.name };
        }
        if (ev.type === 'model_call') return { activity: 'thinking' };
        if (ev.type === 'result') result = ev;
      },
    });
  } finally {
    await build?.cleanup();
  }
  const valid = !invalid && run.threadId && result?.model === opts.model &&
    result.session === path.join(state, 'sessions', run.threadId);
  const summary = typeof result?.summary === 'string' ? result.summary.trim() : '';
  run.isComplete = Boolean(valid && summary && run.exitCode === 0 && ['done', 'replied'].includes(result.status));
  run.answer = run.isComplete ? summary : '';
  const total = valid ? freeHandUsage(result.usage) : null;
  opts.onProgress?.({ metrics: {
    usage: opts.threadId ? usageSince(before, total) : total,
    permissions: permissions.finish(callStatus(run, { aborted: opts.signal?.aborted })),
  } });
  reportCommandChecks(checks, opts.onProgress);
  const error = run.isComplete ? undefined : (result?.status === 'error' && summary) ||
    run.stderrTail.trim() || (valid ? 'FreeHand did not return a final answer.' : 'FreeHand session or model not confirmed.');
  return { answer: run.answer, threadId: run.threadId ?? opts.threadId, commands: run.commands,
    files: run.files, isComplete: run.isComplete, exhausted: false, error };
}
