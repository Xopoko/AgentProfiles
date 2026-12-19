// Passive detection of build and test commands from structured tool events.
// Only the command line and its exit status are read; observations keep the kind
// and result alone, never the command, its output or any identifier.

const MAX_CALLS = 500;
const SHELLS = /^(?:ba|z|da|k)?sh$/;
const ASSIGN = /^[A-Za-z_][A-Za-z0-9_]*=/;
// Arguments that list, plan, watch or explain instead of running the step.
const NOT_A_RUN = new Set([
  '--help', '-h', '-help', '--version', '-version', '--dry-run', '--dryrun', '-dry-run', '--plan',
  '--collect-only', '--co', '--list', '-list', '--list-tests', '--listTests', '--watch', '--watchAll',
  '--no-run', '--showConfig', '--show-config', '--init', '-showBuildSettings', '-showdestinations',
  '-showsdks', '-showTestPlans', '-enumerate-tests', '-usage', '--just-print', '--recon', '--show-bin-path',
]);
const RUNNERS = {
  jest: 'test', vitest: 'test', mocha: 'test', ava: 'test', pytest: 'test', 'py.test': 'test',
  rspec: 'test', phpunit: 'test', ctest: 'test', xctest: 'test',
};
const SUBCOMMANDS = {
  go: { test: 'test', build: 'build' },
  cargo: { test: 'test', build: 'build' },
  swift: { test: 'test', build: 'build' },
  dotnet: { test: 'test', build: 'build' },
  deno: { test: 'test' },
  mix: { test: 'test', compile: 'build' },
  bazel: { test: 'test', build: 'build' },
  bazelisk: { test: 'test', build: 'build' },
  rails: { test: 'test' },
  playwright: { test: 'test' },
  cypress: { run: 'test' },
  vite: { build: 'build' },
  next: { build: 'build' },
  dev: { test: 'test', ui: 'test', build: 'build' },
};
const XCODE_ACTIONS = { test: 'test', 'test-without-building': 'test', build: 'build', 'build-for-testing': 'build' };
const XCODE_FLAGS = new Set([
  '-quiet', '-verbose', '-json', '-allowProvisioningUpdates', '-allowProvisioningDeviceRegistration',
  '-parallelizeTargets', '-showBuildTimingSummary', '-skipMacroValidation', '-skipPackagePluginValidation',
  '-hideShellScriptEnvironment', '-disableAutomaticPackageResolution', '-skipPackageUpdates',
  '-onlyUsePackageVersionsFromResolvedFile', '-alltargets', '-UseModernBuildSystem',
]);

/** Shell words and operators. Null when quoting is unbalanced or the line uses expansion. */
function lex(line) {
  const out = [];
  let word = null;
  const end = () => { if (word !== null) out.push(word); word = null; };
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (c === "'") {
      const j = line.indexOf("'", i + 1);
      if (j < 0) return null;
      word = (word ?? '') + line.slice(i + 1, j);
      i = j;
    } else if (c === '"') {
      let s = '';
      for (i++; i < line.length && line[i] !== '"'; i++) {
        if (line[i] === '$' || line[i] === '`') return null;
        if (line[i] === '\\' && i + 1 < line.length) i++;
        s += line[i];
      }
      if (i >= line.length) return null;
      word = (word ?? '') + s;
    } else if (c === '\\') {
      if (line[i + 1] === '\n') { i++; continue; }
      word = (word ?? '') + (line[++i] ?? '');
    } else if (c === ' ' || c === '\t') {
      end();
    } else if (c === '$' || c === '`' || c === '(' || c === ')' || c === '\n' || c === ';') {
      return null;
    } else if (c === '&' || c === '|') {
      end();
      const op = line[i + 1] === c ? c + c : c;
      i += op.length - 1;
      out.push({ op });
    } else if (c === '<' || c === '>') {
      // A redirection keeps the exit status: drop it with its target and fd.
      if (word !== null && /^\d+$/.test(word)) word = null;
      end();
      if (c === '<' && line[i + 1] === '<') return null;
      if (line[i + 1] === '(') return null;
      if (line[i + 1] === c) i++;
      if (line[i + 1] === '&') {
        const m = /^&(\d+|-)/.exec(line.slice(i + 1));
        if (!m) return null;
        i += m[0].length;
        continue;
      }
      out.push({ op: 'redirect' });
    } else {
      word = (word ?? '') + c;
    }
  }
  end();
  // The word after a redirection is its target.
  const words = [];
  for (let i = 0; i < out.length; i++) {
    if (out[i]?.op === 'redirect') {
      if (typeof out[i + 1] !== 'string') return null;
      i++;
    } else words.push(out[i]);
  }
  return words;
}

function base(word) {
  return word.split('/').at(-1);
}

const notRun = (args) => args.some((a) => NOT_A_RUN.has(a) || /^--(?:watch|list|dry-?run)(?:=|$)/.test(a));

function scriptKind(name) {
  if (typeof name !== 'string' || /watch|serve|start|lint|format|clean/i.test(name)) return undefined;
  if (/^test(?:s|[:._-].*)?$/.test(name) || name === 't' || name === 'tst') return 'test';
  if (/^build(?:[:._-].*)?$/.test(name)) return 'build';
  return undefined;
}

function packageManager(pm, args) {
  const [sub, script] = args.filter((a, i) => !a.startsWith('-') &&
    !['--prefix', '--cwd', '--dir', '-C', '--workspace', '-w'].includes(args[i - 1]));
  if (pm === 'bun' && (sub === 'test' || sub === 'build')) return sub;
  if (sub === 'run' || sub === 'run-script') return scriptKind(script);
  if (pm === 'npm' && !['test', 't', 'tst'].includes(sub)) return undefined;
  return scriptKind(sub);
}

function goals(args, map) {
  const kinds = new Set();
  for (const a of args) {
    if (a.startsWith('-')) continue;
    const kind = map(a.split(':').at(-1));
    if (!kind) return undefined;
    kinds.add(kind);
  }
  return kinds.has('test') ? 'test' : kinds.has('build') ? 'build' : undefined;
}

function program(words) {
  let i = 0;
  while (i < words.length && ASSIGN.test(words[i])) i++;
  for (;;) {
    const w = words[i];
    if (w === 'env' || w === 'time') {
      i++;
      while (i < words.length && ASSIGN.test(words[i])) i++;
    } else if (w === 'timeout' && /^\d+[smh]?$/.test(words[i + 1] ?? '')) {
      i += 2;
    } else break;
  }
  const cmd = words[i];
  const args = words.slice(i + 1);
  if (!cmd || notRun(args)) return undefined;
  const name = base(cmd);
  if (cmd === './dev' || (name !== 'dev' && Object.hasOwn(SUBCOMMANDS, name))) {
    const table = SUBCOMMANDS[name];
    let sub = args.find((a) => !a.startsWith('-') && !a.startsWith('+'));
    if (name === 'cargo' && sub === 'nextest') sub = args[args.indexOf('nextest') + 1] === 'run' ? 'test' : undefined;
    if (name === 'swift' && args.includes('list')) return undefined;
    return Object.hasOwn(table, sub) ? table[sub] : undefined;
  }
  if (Object.hasOwn(RUNNERS, name)) {
    if (name === 'vitest' && args[0] && !args[0].startsWith('-') && args[0] !== 'run') return undefined;
    if (name === 'ctest' && args.some((a) => a === '-N' || a === '--show-only' || a.startsWith('--show-only='))) return undefined;
    return RUNNERS[name];
  }
  if (/^python(?:\d+(?:\.\d+)?)?$/.test(name)) {
    if (args[0] !== '-m') return undefined;
    if (args[1] === 'pytest' || args[1] === 'unittest') return 'test';
    return args[1] === 'build' ? 'build' : undefined;
  }
  if (['npm', 'pnpm', 'yarn', 'bun'].includes(name)) {
    const exec = name === 'pnpm' && ['exec', 'dlx'].includes(args[0]) || name === 'yarn' && ['exec', 'dlx'].includes(args[0]);
    return exec ? program(args.slice(1)) : packageManager(name, args);
  }
  if (['npx', 'bunx', 'xcrun'].includes(name) || (name === 'uv' || name === 'poetry' || name === 'pipenv') && args[0] === 'run' ||
      name === 'bundle' && args[0] === 'exec') {
    const start = ['npx', 'bunx', 'xcrun'].includes(name) ? 0 : 1;
    let j = start;
    while (j < args.length && args[j].startsWith('-')) {
      j += ['--sdk', '-sdk', '--toolchain', '--with', '--project', '--python'].includes(args[j]) ? 2 : 1;
    }
    return program(args.slice(j));
  }
  if (name === 'swiftc') {
    if (args.some(a => ['-typecheck', '-parse', '-dump-ast', '-print-target-info', '-help-hidden', '-###'].includes(a))) return;
    return args.some(a => a.endsWith('.swift')) ? 'build' : undefined;
  }
  if (name === 'node') {
    return args.includes('--test') && !args.includes('--watch') ? 'test' : undefined;
  }
  if (name === 'tsc') {
    return args.some((a) => a === '-w' || a === '-v' || a === '--listFilesOnly') ? undefined : 'build';
  }
  if (name === 'make' || name === 'gmake' || name === 'ninja') {
    const targets = [];
    for (let j = 0; j < args.length; j++) {
      const a = args[j];
      if (/^-(?:n|q|t)$|^--(?:question|touch)$/.test(a)) return undefined;
      if (/^-[CfIoW]$|^--(?:file|directory)$/.test(a) || (/^-[jlk]$/.test(a) && /^\d+$/.test(args[j + 1] ?? ''))) j++;
      else if (!a.startsWith('-') && !ASSIGN.test(a)) targets.push(a);
    }
    if (!targets.length) return 'build';
    return goals(targets, (t) => ['test', 'tests', 'check'].includes(t) ? 'test' : ['build', 'all'].includes(t) ? 'build' : undefined);
  }
  if (name === 'cmake') return args[0] === '--build' ? 'build' : undefined;
  if (name === 'rake') return goals(args, (t) => ['test', 'spec'].includes(t) ? 'test' : undefined);
  if (name === 'mvn' || name === 'mvnw') {
    return goals(args.filter((a) => !a.startsWith('-')), (g) => ['test', 'verify', 'integration-test'].includes(g) ? 'test'
      : ['compile', 'test-compile', 'package', 'install'].includes(g) ? 'build' : g === 'clean' ? 'other' : undefined);
  }
  if (name === 'gradle' || name === 'gradlew') {
    return goals(args, (t) => /^(?:test|check|connected\w*AndroidTest|\w+UnitTest)$/.test(t) ? 'test'
      : /^(?:build|assemble\w*|compile\w*)$/.test(t) ? 'build' : t === 'clean' ? 'other' : undefined);
  }
  if (name === 'xcodebuild') {
    const kinds = new Set();
    for (let j = 0; j < args.length; j++) {
      const a = args[j];
      if (a.startsWith('-')) {
        if (!XCODE_FLAGS.has(a) && !a.includes(':') && !a.includes('=')) j++;
        continue;
      }
      if (XCODE_ACTIONS[a]) kinds.add(XCODE_ACTIONS[a]);
    }
    return kinds.has('test') ? 'test' : kinds.has('build') ? 'build' : undefined;
  }
  return undefined;
}

function classifyLine(line, depth) {
  const tokens = lex(line);
  if (!tokens?.length) return undefined;
  // Only `cd dir && step` keeps the step's exit status. Pipelines, lists,
  // background jobs and fallbacks hide it.
  const parts = [[]];
  for (const t of tokens) {
    if (typeof t === 'string') parts.at(-1).push(t);
    else if (t.op === '&&') parts.push([]);
    else return undefined;
  }
  if (parts.some((part) => !part.length)) return undefined;
  const last = parts.at(-1);
  for (const part of parts.slice(0, -1)) {
    if (part[0] !== 'cd' || part.length !== 2) return undefined;
  }
  if (SHELLS.test(base(last[0] ?? '')) && depth < 2) {
    const flags = last.slice(1, -1);
    if (last.length >= 3 && flags.every((f) => /^-[a-z]*c[a-z]*$/.test(f) || /^-[a-z]+$/.test(f)) &&
        flags.some((f) => f.includes('c'))) {
      return classifyLine(last.at(-1), depth + 1);
    }
    return undefined;
  }
  return program(last);
}

/** "test", "build" or undefined for a shell command line (or argv array). */
export function classifyCommand(command) {
  try {
    if (Array.isArray(command)) {
      if (!command.every((w) => typeof w === 'string')) return undefined;
      if (command.length === 3 && SHELLS.test(base(command[0])) && /^-[a-z]*c$/.test(command[1])) {
        return classifyLine(command[2], 1);
      }
      if (command.some((w) => /[\s'"\\$`;&|<>()]/.test(w))) return undefined;
      command = command.join(' ');
    }
    if (typeof command !== 'string' || !command.trim() || command.length > 4000) return undefined;
    return classifyLine(command.trim(), 0);
  } catch {
    return undefined;
  }
}

const text = (v) => typeof v === 'string' ? v
  : Array.isArray(v) ? v.map((b) => typeof b === 'string' ? b : typeof b?.text === 'string' ? b.text : '').join('\n') : '';

// A negative status is a signal or a call that never ran, not a verdict.
const byExit = (code) => !Number.isInteger(code) || code < 0 ? 'unknown' : code === 0 ? 'passed' : 'failed';

/**
 * Pairs tool starts with completions from Claude Code, Codex, Copilot, AGY and
 * FreeHand events. One observation per tool call id; unfinished calls are unknown.
 */
export function createCommandChecks() {
  const calls = new Map();
  let anonymous = 0;
  let freehand = [];

  function start(id, command, unknown = false) {
    if (id == null || calls.has(id) || calls.size >= MAX_CALLS) return;
    const kind = classifyCommand(command);
    if (kind) calls.set(id, { kind, result: unknown ? 'unknown' : undefined, final: unknown });
  }

  function end(id, result) {
    const call = calls.get(id);
    if (!call || call.final) return;
    call.result = result;
    call.final = true;
  }

  function claude(ev) {
    for (const block of ev.message.content) {
      if (ev.type === 'assistant' && block?.type === 'tool_use' && block.name === 'Bash' && block.id && ev.isReplay !== true) {
        start('claude\0' + block.id, block.input?.command, block.input?.run_in_background === true);
      } else if (ev.type === 'user' && block?.type === 'tool_result' && block.tool_use_id) {
        const id = 'claude\0' + block.tool_use_id;
        const raw = ev.toolUseResult ?? ev.tool_use_result;
        const extra = raw && typeof raw === 'object' ? raw : {};
        if (extra.interrupted || extra.backgroundTaskId) end(id, 'unknown');
        else if (Number.isInteger(extra.exitCode)) end(id, byExit(extra.exitCode));
        else if (block.is_error === false) end(id, 'passed');
        else {
          const code = /^\s*(?:Error:\s*)?Exit code (\d+)\b/.exec(text(block.content));
          end(id, code ? byExit(Number(code[1])) : 'unknown');
        }
      }
    }
  }

  function codex(ev) {
    const item = ev.item;
    if (item?.type !== 'command_execution' || item.id == null) return;
    const id = 'codex\0' + item.id;
    start(id, item.command);
    if (ev.type !== 'item.completed') return;
    if (item.status === 'completed' || item.status === 'failed') end(id, byExit(item.exit_code));
    else end(id, 'unknown');
  }

  function copilot(ev) {
    const data = ev.data ?? {};
    if (ev.checkpoint === true || data.toolCallId == null) return;
    const id = 'copilot\0' + data.toolCallId;
    if (ev.type === 'tool.execution_start') {
      if (!/^(?:bash|shell)$/i.test(data.toolName ?? '')) return;
      const args = data.arguments ?? {};
      start(id, args.command, args.mode === 'async' || args.detach === true);
    } else {
      let code = data.shellExecution?.exitCode;
      if (!Number.isInteger(code)) {
        const all = [...text(data.result?.content).matchAll(/exited with exit code (\d+)/g)];
        code = all.length ? Number(all.at(-1)[1]) : undefined;
      }
      end(id, byExit(code));
    }
  }

  function agy(step) {
    if (step?.step_type !== 'tool' || step.tool_name !== 'run_command') return;
    const params = step.tool_info?.parameters ?? {};
    const done = step.state === 'DONE' || step.state === 'ERROR' || step.state === 'CANCELED';
    // Without an index only the final update can be told apart from the others.
    if (step.step_index == null && !done) return;
    const id = 'agy\0' + (step.step_index ?? `#${anonymous++}`);
    start(id, params.CommandLine, params.Blocking === false);
    if (!done) return;
    const info = step.tool_info ?? {};
    const code = [info.exit_code, info.exitCode, info.result?.exit_code, info.result?.exitCode, info.output?.exit_code,
      info.output?.exitCode].find(Number.isInteger);
    end(id, step.state === 'CANCELED' ? 'unknown' : byExit(code));
  }

  function freeHand(ev) {
    if (ev.name !== 'bash') return;
    if (ev.type === 'tool_start') {
      const id = 'freehand\0' + anonymous++;
      freehand.push(id);
      start(id, ev.args?.command);
      return;
    }
    // Calls run one at a time: the end belongs to the oldest open start.
    let id = freehand.shift();
    if (!id) start(id = 'freehand\0' + anonymous++, ev.args?.command);
    const tail = typeof ev.result === 'string' ? ev.result.trimEnd().split('\n').at(-1) : '';
    const m = /^\[exit (-?\d+), [\d.]+s\]$/.exec(tail);
    end(id, m ? byExit(Number(m[1])) : 'unknown');
  }

  return {
    push(ev) {
      try {
        if (!ev || typeof ev !== 'object') return;
        if ((ev.type === 'assistant' || ev.type === 'user') && Array.isArray(ev.message?.content)) claude(ev);
        else if (typeof ev.type === 'string' && ev.type.startsWith('item.')) codex(ev);
        else if (ev.type === 'tool.execution_start' || ev.type === 'tool.execution_complete') copilot(ev);
        else if (ev.event === 'step_update') agy(ev.step_update);
        else if (ev.type === 'tool_start' || ev.type === 'tool_end') freeHand(ev);
      } catch {
        // Detection is passive: a malformed event is never the run's problem.
      }
    },
    finish() {
      return [...calls.values()].filter(Boolean).map(({ kind, result }) => ({ kind, result: result ?? 'unknown' }));
    },
  };
}

/** Sends each observation to the runner's progress callback. */
export function reportCommandChecks(checks, onProgress) {
  if (!onProgress) return;
  for (const commandCheck of checks.finish()) onProgress({ commandCheck });
}
