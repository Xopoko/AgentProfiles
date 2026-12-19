import { execFile, spawn as nodeSpawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const CORE_DIR = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_LAUNCHER_DIR = path.resolve(CORE_DIR, '..');

/**
 * Environment variables stripped from spawned agent/probe subprocesses so
 * host Claude Code session plumbing and Anthropic tokens never leak.
 */
export const HIDDEN_ENV = Object.freeze(
  Object.fromEntries(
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
      'CLAUDE_CODE_OAUTH_TOKEN',
      'CLAUDE_CODE_OAUTH_SCOPES',
      'CLAUDE_CODE_USER_EMAIL',
      'CLAUDE_CODE_ACCOUNT_UUID',
      'CLAUDE_CODE_ORGANIZATION_UUID',
      'ANTHROPIC_API_KEY',
      'ANTHROPIC_AUTH_TOKEN',
    ].map((name) => [name, '']),
  ),
);

// An inherited key can override a selected ChatGPT login in codex exec.
export function codexProfileEnv(ctx, home) {
  const env = { ...ctx.env, ...HIDDEN_ENV };
  if (home) {
    for (const key of Object.keys(env)) {
      if (/^(?:CODEX_HOME|OPENAI_API_KEY|CODEX_API_KEY|CODEX_ACCESS_TOKEN)$/i.test(key)) delete env[key];
    }
    env.CODEX_HOME = home;
  }
  return env;
}

/**
 * Default command runner using child_process.execFile (with shell for .cmd/.bat on Windows).
 * @param {string} cmd
 * @param {string[]} [args]
 * @param {{ env?: Record<string, string | undefined>, cwd?: string, timeoutMs?: number, signal?: AbortSignal }} [opts]
 * @returns {Promise<{ stdout: string, stderr: string, exitCode: number | null }>}
 */
export function defaultRunCommand(cmd, args = [], opts = {}) {
  return new Promise((resolve, reject) => {
    const isWin = process.platform === 'win32';
    const needsShell = isWin && /\.(?:cmd|bat)$/i.test(cmd);
    const execCmd = needsShell ? (process.env.ComSpec || 'cmd.exe') : cmd;
    const execArgs = needsShell ? ['/d', '/s', '/c', cmd, ...args] : args;
    execFile(
      execCmd,
      execArgs,
      {
        cwd: opts.cwd,
        env: opts.env,
        timeout: opts.timeoutMs ?? 15_000,
        signal: opts.signal,
        maxBuffer: 8 * 1024 * 1024,
        windowsHide: true,
        encoding: 'utf8',
      },
      (err, stdout, stderr) => {
        if (err && typeof err.code !== 'number' && !err.killed && err.signal == null) {
          // ENOENT or similar launch failure
          reject(err);
          return;
        }
        resolve({
          stdout: typeof stdout === 'string' ? stdout : String(stdout ?? ''),
          stderr: typeof stderr === 'string' ? stderr : String(stderr ?? ''),
          exitCode: err ? (typeof err.code === 'number' ? err.code : null) : 0,
        });
      },
    );
  });
}

/**
 * Expand %VAR% placeholders for REG_EXPAND_SZ values on Windows.
 * @param {string} value
 * @param {Record<string, string | undefined>} env
 */
export function expandWindowsVars(value, env) {
  const byLower = new Map(
    Object.entries(env).map(([k, v]) => [k.toLowerCase(), v]),
  );
  return value.replace(/%([^%]+)%/g, (match, name) => {
    const found = byLower.get(name.toLowerCase());
    return typeof found === 'string' ? found : match;
  });
}

/**
 * Parse `reg.exe query HKCU\Environment` stdout into a key/value object.
 * @param {string} stdout
 * @param {Record<string, string | undefined>} [env]
 * @returns {Record<string, string>}
 */
export function parseRegEnvironment(stdout, env = process.env) {
  const values = {};
  for (const rawLine of stdout.split(/\r?\n/)) {
    const match = /^\s{4}(.+?)\s{4}(REG_(?:EXPAND_)?SZ)\s{4}(.*)$/.exec(rawLine);
    if (!match) continue;
    const [, name, kind, rawValue] = match;
    values[name] = kind === 'REG_EXPAND_SZ' ? expandWindowsVars(rawValue, env) : rawValue;
  }
  return values;
}

/**
 * Read Windows HKCU\Environment via reg.exe. Returns {} on non-Windows or errors.
 * @param {{ platform: string, env: Record<string, string | undefined>, runCommand: typeof defaultRunCommand }} ctx
 * @returns {Promise<Record<string, string>>}
 */
export async function readWindowsUserEnv(ctx) {
  if (ctx.platform !== 'win32') return {};
  try {
    const res = await ctx.runCommand('reg.exe', ['query', 'HKCU\\Environment'], {
      timeoutMs: 5000,
    });
    if (res.exitCode !== 0) return {};
    return parseRegEnvironment(res.stdout, ctx.env);
  } catch {
    return {};
  }
}

/**
 * Read and parse a JSON file, returning null on missing or invalid JSON.
 * @param {string} filePath
 */
export async function readJsonFile(filePath) {
  try {
    const text = await fs.readFile(filePath, 'utf8');
    return JSON.parse(text.replace(/^\uFEFF/, ''));
  } catch {
    return null;
  }
}

/**
 * Read a text file, returning null on ENOENT or unreadable error.
 * @param {string} filePath
 */
export async function readTextFile(filePath) {
  try {
    return await fs.readFile(filePath, 'utf8');
  } catch {
    return null;
  }
}

/**
 * Check whether a path exists and is a directory.
 * @param {string} dirPath
 */
export async function isDir(dirPath) {
  try {
    return (await fs.stat(dirPath)).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Check whether a path exists and is a regular file.
 * @param {string} filePath
 */
export async function isFile(filePath) {
  try {
    return (await fs.stat(filePath)).isFile();
  } catch {
    return false;
  }
}

// Bound simultaneous file reads and keep results in input order. Each worker
// can reuse scratch space in its own slot.
export async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  const worker = async (_, slot) => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i], slot);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

export const isBusy = (err) => ['EPERM', 'EACCES', 'EBUSY'].includes(err?.code);

export async function retryBusy(operation) {
  for (let delay = 20; ; delay *= 2) {
    try {
      return await operation();
    } catch (err) {
      if (!isBusy(err) || delay > 500) throw err;
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }
}

/**
 * Atomically write UTF-8 text to filePath via a temporary sibling file and rename.
 * `beforeRename` runs right before the rename; when it throws, the target is left as it was.
 * @param {string} filePath
 * @param {string} content
 * @param {{ beforeRename?: () => unknown }} [opts]
 */
export async function writeFileAtomic(filePath, content, opts = {}) {
  const dir = path.dirname(filePath);
  await fs.mkdir(dir, { recursive: true });
  const tmp = path.join(
    dir,
    `.${path.basename(filePath)}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`,
  );
  try {
    await fs.writeFile(tmp, content, { encoding: 'utf8', mode: 0o600 });
    await retryBusy(async () => {
      await opts.beforeRename?.();
      await fs.rename(tmp, filePath);
    });
  } catch (err) {
    await fs.unlink(tmp).catch(() => {});
    throw err;
  }
}

/**
 * Normalize a filesystem path for case-insensitive comparison on Windows.
 * @param {string} target
 * @param {string} [platform]
 */
export function normPathKey(target, platform = process.platform) {
  const normalized = path.normalize(target).replace(/[\\/]+$/, '');
  return platform === 'win32' ? normalized.toLowerCase() : normalized;
}

/**
 * Create an injectable execution context. Tests pass temporary home/env/fakes;
 * production callers omit arguments to use the real machine.
 *
 * @typedef {object} CoreContextOptions
 * @property {string} [home]
 * @property {Record<string, string | undefined>} [env]
 * @property {Record<string, string>} [userEnv]
 * @property {string} [platform]
 * @property {() => number} [now]
 * @property {typeof globalThis.fetch} [fetch]
 * @property {typeof defaultRunCommand} [runCommand]
 * @property {typeof nodeSpawn} [spawn]
 * @property {string} [nodePath]
 * @property {string} [launcherDir]
 * @property {boolean} [bypassCache]
 *
 * @param {CoreContextOptions} [opts]
 */
export function createContext(opts = {}) {
  if (opts && opts._isContext) return opts;

  const isCustom =
    opts.home !== undefined ||
    opts.env !== undefined ||
    opts.userEnv !== undefined ||
    opts.runCommand !== undefined ||
    opts.spawn !== undefined ||
    opts.fetch !== undefined ||
    opts.now !== undefined ||
    opts.platform !== undefined;

  const env = opts.env ? { ...opts.env } : { ...process.env };
  const platform = opts.platform ?? process.platform;
  const home = opts.home ?? env.USERPROFILE ?? env.HOME ?? os.homedir();
  const runCommand = opts.runCommand ?? defaultRunCommand;
  const spawn = opts.spawn ?? nodeSpawn;
  const fetchFn = opts.fetch ?? globalThis.fetch.bind(globalThis);
  const now = opts.now ?? (() => Date.now());
  const nodePath = opts.nodePath ?? process.execPath;
  const launcherDir = opts.launcherDir ?? DEFAULT_LAUNCHER_DIR;

  const orchestrationHome = env.ORCHESTRATION_HOME || path.join(home, '.orchestration');
  const claudeConfigDir = env.CLAUDE_CONFIG_DIR || path.join(home, '.claude');
  const localAppData = env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
  const codexHome = env.CODEX_HOME || path.join(home, '.codex');
  const copilotHome = env.COPILOT_HOME || path.join(home, '.copilot');

  /** @type {Promise<Record<string, string>> | null} */
  let userEnvPromise = opts.userEnv !== undefined ? Promise.resolve({ ...opts.userEnv }) : null;
  /** @type {Promise<Record<string, unknown> | null> | null} */
  let claudeSettingsPromise = null;

  const ctx = {
    _isContext: true,
    isCustom,
    bypassCache: opts.bypassCache === true,
    platform,
    home,
    env,
    now,
    fetch: fetchFn,
    runCommand,
    spawn,
    nodePath,
    launcherDir,

    orchestrationHome,
    schemePath: path.join(orchestrationHome, 'scheme.json'),
    schemeLockPath: path.join(orchestrationHome, 'scheme.json.lock'),
    applyPendingPath: path.join(orchestrationHome, 'apply-pending.json'),
    usagePath: path.join(orchestrationHome, 'usage.json'),
    usageLockPath: path.join(orchestrationHome, 'usage.json.lock'),
    claudeUsagePath: path.join(orchestrationHome, 'claude-usage.json'),
    orchestrationReportsDir: path.join(orchestrationHome, 'reports'),
    orchestrationTasksDir: path.join(orchestrationHome, 'tasks'),

    claudeConfigDir,
    claudeSettingsPath: path.join(claudeConfigDir, 'settings.json'),
    claudeMdPath: path.join(claudeConfigDir, 'CLAUDE.md'),
    claudeReportsDir: path.join(claudeConfigDir, 'codex-subagents', 'reports'),
    legacyAccountsPath: path.join(claudeConfigDir, 'codex-subagents', 'accounts.json'),
    legacyClaudeLimitsPath: path.join(claudeConfigDir, 'codex-subagents', 'claude-limits.json'),

    localAppData,
    // Extra profile discovery is opt-in. Never scan unrelated applications' data.
    codexHomesDir: env.AGENTPROFILES_CODEX_HOMES && path.isAbsolute(env.AGENTPROFILES_CODEX_HOMES)
      ? env.AGENTPROFILES_CODEX_HOMES : null,
    codexHome,
    copilotHome,
    copilotProvidersPath: env.COPILOT_PROVIDERS_CONFIG || path.join(copilotHome, 'providers.json'),

    getUserEnv() {
      if (!userEnvPromise) {
        userEnvPromise = readWindowsUserEnv(ctx);
      }
      return userEnvPromise;
    },

    getClaudeSettings() {
      if (!claudeSettingsPromise) {
        claudeSettingsPromise = readJsonFile(ctx.claudeSettingsPath);
      }
      return claudeSettingsPromise;
    },

    /**
     * Read a CODEX_SUBAGENTS_* (or similar) setting with the same precedence as the mod:
     * ~/.claude/settings.json env > Windows HKCU\Environment > process env.
     * @param {string} name
     * @returns {Promise<string | undefined>}
     */
    async setting(name) {
      const settings = await ctx.getClaudeSettings();
      const fileEnv = settings && typeof settings === 'object' ? settings.env : null;
      if (fileEnv && typeof fileEnv === 'object' && typeof fileEnv[name] === 'string') {
        return fileEnv[name];
      }
      const uEnv = await ctx.getUserEnv();
      if (typeof uEnv[name] === 'string') {
        return uEnv[name];
      }
      return typeof ctx.env[name] === 'string' ? ctx.env[name] : undefined;
    },
  };

  return ctx;
}
