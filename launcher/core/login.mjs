import fs from 'node:fs/promises';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { once } from 'node:events';
import { codexProfileEnv, createContext, HIDDEN_ENV } from './paths.mjs';
import { resolveAgentBinary } from './catalog.mjs';
import { accountIdFromCodexAuth } from './seed.mjs';
import { loadScheme } from './scheme.mjs';
import { prepareSpawnCommand, stopChild } from '../runners/common.mjs';
import { message } from './messages.mjs';

const providers = new Map([
  ['openai', { agent: 'codex', name: 'Codex CLI', args: ['app-server'] }],
  ['anthropic', { agent: 'claude-code', name: 'Claude Code', args: ['auth', 'login', '--claudeai'] }],
  ['google', { agent: 'antigravity', name: 'Antigravity CLI', args: ['login'] }],
  ['github', { agent: 'copilot', name: 'Copilot CLI', args: ['login', '--web-flow'] }],
]);

export function loginEnvironment(ctx, bin, home) {
  const env = home ? codexProfileEnv(ctx, home) : { ...ctx.env };
  const omit = new Set([...Object.keys(HIDDEN_ENV), 'OPENAI_API_KEY', 'CODEX_API_KEY', 'CODEX_ACCESS_TOKEN',
    'COPILOT_GITHUB_TOKEN', 'GH_TOKEN', 'GITHUB_TOKEN', 'ANTHROPIC_BASE_URL']);
  for (const key of Object.keys(env)) {
    if (omit.has(key.toUpperCase())) delete env[key];
  }
  // Desktop launches often lack the directory containing node for npm wrappers.
  if (ctx.platform !== 'win32' && path.isAbsolute(bin)) env.PATH = [path.dirname(bin), env.PATH].filter(Boolean).join(':');
  return env;
}

// The CLI owns the redirect listener and credentials. Only a matching completion
// can finish this attempt. Neither OAuth URLs nor CLI output cross the IPC boundary.
async function signInWithChatGPT(child, openBrowser, signal, existing) {
  const lines = createInterface({ input: child.stdout, signal });
  const send = (method, id, params) => child.stdin.write(JSON.stringify({ method, id, params }) + '\n');
  const start = () => send('account/login/start', 3, { type: 'chatgpt' });
  let loginId;
  try {
    send('initialize', 1, { clientInfo: { name: 'orchestration', title: 'AgentProfiles', version: '1.0.0' } });
    for await (const line of lines) {
      signal.throwIfAborted();
      const { id, method, params, result, error } = JSON.parse(line);
      if (error) return false;
      if (id === 1) {
        send('initialized');
        if (existing) send('account/read', 2, { refreshToken: false });
        else start();
      } else if (id === 2) {
        // A stale status must not cause an already signed-in profile to be overwritten.
        if (result?.account) return result.account.type === 'chatgpt';
        start();
      } else if (id === 3) {
        if (result?.type !== 'chatgpt' || !result.loginId || loginId) return false;
        const url = new URL(result.authUrl);
        if (url.protocol !== 'https:' || !['auth.openai.com', 'chatgpt.com'].includes(url.host) || url.username || url.password) return false;
        loginId = result.loginId;
        await openBrowser(url.href);
      } else if (method === 'account/login/completed' && loginId && params?.loginId === loginId) {
        return params.success === true;
      }
    }
    return false;
  } finally {
    lines.close();
  }
}

async function runLogin(ctx, provider, bin, home, existing, openBrowser, signal) {
  const { command, args } = await prepareSpawnCommand(ctx, bin, provider.args);
  signal.throwIfAborted();
  const child = ctx.spawn(command, args, {
    cwd: home || ctx.home, env: loginEnvironment(ctx, bin, home),
    stdio: ['pipe', home ? 'pipe' : 'ignore', 'ignore'], windowsHide: true,
    detached: ctx.platform !== 'win32',
  });
  const closed = once(child, 'close').then(([code]) => code === 0, () => false);
  let stopping = false;
  function stop() {
    if (stopping || child.exitCode != null || child.signalCode) return;
    stopping = true;
    if (ctx.platform !== 'win32' && child.pid) {
      // npm shims may leave their child listening on the callback port.
      try { process.kill(-child.pid, 'SIGKILL'); return; } catch {}
    }
    void stopChild(ctx, child);
  }
  child.stdin.on('error', stop);
  signal.addEventListener('abort', stop, { once: true });
  try {
    if (!home) return await closed;
    return await signInWithChatGPT(child, openBrowser, signal, existing);
  } finally {
    signal.removeEventListener('abort', stop);
    stop();
    await closed;
  }
}

const openAIAccount = (source) => source.vendor === 'openai' && source.kind === 'subscription';

async function duplicateAccount(ctx, home) {
  const account = await accountIdFromCodexAuth(home);
  if (!account) return { error: message('core.loginNotSaved', 'Codex не сохранил вход в ChatGPT. Проверьте настройки входа и повторите попытку.') };
  const { scheme } = await loadScheme(ctx);
  for (const source of scheme.sources.filter(openAIAccount)) {
    if (await accountIdFromCodexAuth(source.home || ctx.codexHome) === account) return { duplicateId: source.id };
  }
  return null;
}

// Only the main process selects a directory. Existing profiles can be addressed
// by saved source id only. Cleanup is limited to the directory this attempt made.
export async function loginProvider(vendor, { sourceId, openBrowser, signal, context } = {}) {
  const provider = providers.get(vendor);
  if (!provider || (sourceId !== undefined && (vendor !== 'openai' || typeof sourceId !== 'string' || !sourceId))) {
    return { error: message('core.loginUnknown', 'Неизвестный способ входа.') };
  }
  const ctx = createContext(context);
  const timeout = AbortSignal.timeout(5 * 60_000);
  const cancel = signal ? AbortSignal.any([timeout, signal]) : timeout;
  let home;
  let created;
  try {
    const bin = await resolveAgentBinary(ctx, provider.agent);
    if (!bin) return { error: message('core.loginProgramMissing', 'Не удалось найти {name}. Установите программу и повторите вход.', { name: provider.name }) };
    cancel.throwIfAborted();
    if (sourceId) {
      const { scheme, readOnlyReason } = await loadScheme(ctx);
      const source = scheme.sources.find((s) => s.id === sourceId && openAIAccount(s));
      if (readOnlyReason || !source) return { error: message('core.loginProfileChanged', 'Профиль изменился. Обновите список аккаунтов.') };
      home = source.home?.trim() || ctx.codexHome;
      if (!path.isAbsolute(home)) return { error: message('core.loginPathInvalid', 'Проверьте путь в дополнительных настройках аккаунта.') };
      await fs.mkdir(home, { recursive: true, mode: 0o700 });
    } else if (vendor === 'openai') {
      const dir = path.resolve(ctx.orchestrationHome, 'accounts');
      if (/[;\r\n]/.test(dir)) return { error: message('core.loginPathCharacters', 'В пути к настройкам есть недопустимые символы.') };
      await fs.mkdir(dir, { recursive: true, mode: 0o700 });
      created = await fs.mkdtemp(path.join(dir, 'openai-'));
      home = created;
      await fs.writeFile(path.join(home, 'config.toml'), 'cli_auth_credentials_store = "file"\n', { mode: 0o600 });
    }
    const success = await runLogin(ctx, provider, bin, home, Boolean(sourceId), openBrowser, cancel);
    cancel.throwIfAborted();
    if (!success) return { error: message('core.loginIncomplete', 'Вход через {name} не завершён. Повторите попытку.', { name: provider.name }) };
    if (created) {
      const issue = await duplicateAccount(ctx, home);
      cancel.throwIfAborted();
      if (issue) return issue;
      created = null;
      return { ok: true, home };
    }
    return { ok: true };
  } catch {
    if (cancel.aborted) return timeout.aborted ? { error: message('core.loginExpired', 'Время входа истекло. Попробуйте ещё раз.') } : { cancelled: true };
    return { error: message('core.loginStartFailed', 'Не удалось начать вход через {name}. Проверьте установку и доступ к профилю.', { name: provider.name }) };
  } finally {
    if (created) await fs.rm(created, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
  }
}
