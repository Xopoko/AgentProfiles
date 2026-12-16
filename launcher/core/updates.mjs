import path from 'node:path';
import { clearCatalogCache, resolveAgentBinary } from './catalog.mjs';
import { HIDDEN_ENV, createContext, isFile, readJsonFile } from './paths.mjs';
import { message } from './messages.mjs';

const CHECK_CACHE_MS = 60 * 60_000;
const CHECK_TIMEOUT_MS = 20_000;
const UPDATE_TIMEOUT_MS = 5 * 60_000;

// Agents installed from npm update through npm; the rest through their own `update` command.
const UPDATERS = {
  codex: { npm: '@openai/codex' },
  'claude-code': { npm: '@anthropic-ai/claude-code' },
  copilot: {},
  antigravity: {},
};

/** @type {{ at: number, value: Record<string, any> } | null} */
let checkCache = null;

export function clearUpdatesCache() {
  checkCache = null;
}

/**
 * The first `x.y.z` in a version line: `codex-cli 0.177.3` -> `0.177.3`.
 * @param {string | null | undefined} text
 */
export function versionNumber(text) {
  const match = /(\d+)\.(\d+)\.(\d+)/.exec(text || '');
  return match ? match[0] : null;
}

/**
 * @param {string | null} latest
 * @param {string | null} current
 */
export function isNewer(latest, current) {
  const a = versionNumber(latest);
  const b = versionNumber(current);
  if (!a || !b) return false;
  const pa = a.split('.').map(Number);
  const pb = b.split('.').map(Number);
  for (let i = 0; i < 3; i++) {
    if (pa[i] !== pb[i]) return pa[i] > pb[i];
  }
  return false;
}

const probeEnv = (ctx) => ({ ...ctx.env, ...HIDDEN_ENV });
const npmCommand = (ctx) => (ctx.platform === 'win32' ? 'npm.cmd' : 'npm');

// An npm install is the package folder under the global prefix that holds the agent's binary.
async function npmInstall(ctx, agentId, bin) {
  const pkg = UPDATERS[agentId]?.npm;
  if (!pkg || ctx.platform !== 'win32' || !ctx.env.APPDATA) return null;
  const prefix = path.join(ctx.env.APPDATA, 'npm');
  if (!bin.toLowerCase().startsWith(prefix.toLowerCase() + path.sep)) return null;
  const manifest = path.join(prefix, 'node_modules', ...pkg.split('/'), 'package.json');
  if (!(await isFile(manifest))) return null;
  const version = (await readJsonFile(manifest))?.version;
  return { pkg, current: typeof version === 'string' ? version : null };
}

async function firstLine(ctx, cmd, args) {
  const res = await ctx.runCommand(cmd, args, { env: probeEnv(ctx), timeoutMs: CHECK_TIMEOUT_MS });
  if (res.exitCode !== 0) {
    throw new Error((res.stderr || res.stdout || '').trim().slice(0, 400) || message('core.updateExitCode', 'Код выхода {code}.', { code: res.exitCode }));
  }
  const text = `${res.stdout}\n${res.stderr}`.trim();
  if (!versionNumber(text)) throw new Error(message('core.updateVersionUnknown', 'Не удалось узнать версию программы.'));
  return text;
}

async function checkAgent(ctx, agentId) {
  const bin = await resolveAgentBinary(ctx, agentId);
  if (!bin) return { installed: false, available: false };

  const npm = await npmInstall(ctx, agentId, bin);
  if (npm) {
    const res = await firstLine(ctx, npmCommand(ctx), ['view', npm.pkg, 'version']);
    const latest = versionNumber(res);
    if (!versionNumber(npm.current)) throw new Error(message('core.updateInstalledUnknown', 'Не удалось узнать установленную версию.'));
    return { installed: true, via: 'npm', current: npm.current, latest, available: isNewer(latest, npm.current) };
  }

  if (agentId === 'copilot') {
    const res = await firstLine(ctx, bin, ['version']);
    const current = versionNumber(res);
    const latest = versionNumber(/Update available:\s*(\S+)/i.exec(res)?.[1]) ?? current;
    return { installed: true, via: 'self', current, latest, available: isNewer(latest, current) };
  }

  if (agentId === 'antigravity') {
    // Antigravity updates itself in the background and records the outcome here.
    const res = await firstLine(ctx, bin, ['--version']);
    const current = versionNumber(res);
    const last = await readJsonFile(path.join(ctx.home, '.gemini', 'antigravity-cli', 'updater', 'update_status.json'));
    const failed = last?.success === false;
    return {
      installed: true,
      via: 'self',
      current,
      latest: failed ? null : current,
      available: failed,
      ...(failed && { error: last.message || message('core.updateFailed', 'Не удалось обновить программу.') }),
      ...(failed && typeof last.message === 'string' ? { note: last.message } : {}),
    };
  }

  const res = await firstLine(ctx, bin, ['--version']);
  return { installed: true, via: 'self', current: versionNumber(res), latest: null, available: false, note: message('core.updateAutomatic', 'Обновляется самостоятельно.') };
}

/**
 * Installed and latest versions of the agent CLIs. Network lookups are cached for an hour.
 * @param {import('./paths.mjs').CoreContextOptions} [envOpts]
 * @returns {Promise<Record<string, { installed: boolean, available: boolean, via?: 'npm' | 'self', current?: string | null, latest?: string | null, note?: string, error?: string }>>}
 */
export async function checkUpdates(envOpts = {}) {
  const ctx = createContext(envOpts);
  const useCache = !ctx.isCustom && !ctx.bypassCache;
  if (useCache && checkCache && ctx.now() - checkCache.at < CHECK_CACHE_MS) return checkCache.value;
  const entries = await Promise.all(
    Object.keys(UPDATERS).map(async (id) => {
      try {
        return [id, await checkAgent(ctx, id)];
      } catch (err) {
        return [id, { installed: true, available: false, error: err instanceof Error ? err.message : String(err) }];
      }
    }),
  );
  const value = Object.fromEntries(entries);
  if (useCache) checkCache = { at: ctx.now(), value };
  return value;
}

/**
 * Update one agent CLI to its latest release, without a window.
 * @param {string} agentId
 * @param {import('./paths.mjs').CoreContextOptions} [envOpts]
 * @returns {Promise<{ ok: boolean, output?: string, error?: string }>}
 */
export async function updateAgent(agentId, envOpts = {}) {
  const ctx = createContext(envOpts);
  if (!UPDATERS[agentId]) return { ok: false, error: message('core.updateUnsupported', 'Этот агент отсюда не обновляется.') };
  const bin = await resolveAgentBinary(ctx, agentId);
  if (!bin) return { ok: false, error: message('core.updateNotInstalled', 'Агент не установлен.') };

  const npm = await npmInstall(ctx, agentId, bin);
  const [cmd, args] = npm ? [npmCommand(ctx), ['install', '-g', `${npm.pkg}@latest`]] : [bin, ['update']];
  let res;
  try {
    res = await ctx.runCommand(cmd, args, { env: probeEnv(ctx), timeoutMs: UPDATE_TIMEOUT_MS });
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  } finally {
    checkCache = null;
    clearCatalogCache();
  }
  const output = `${res.stdout}\n${res.stderr}`.trim().slice(-2000);
  if (res.exitCode !== 0) return { ok: false, error: output || message('core.updateExit', 'Обновление завершилось с кодом {code}.', { code: res.exitCode }) };
  return { ok: true, output };
}
