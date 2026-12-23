import { createContext, isDir, readJsonFile } from './paths.mjs';
import { copilotModelsByProvider, humanModelName, parseAgyModels, readFreehandStrataModels, resolveAgentBinary } from './catalog.mjs';
import { loginEnvironment } from './login.mjs';
import { loopbackStrata } from './local-agents.mjs';
import { prepareSpawnCommand, stopChild } from '../runners/common.mjs';
import { message } from './messages.mjs';

const TIMEOUT = 15_000;
const failure = (error) => ({ programs: [], error });
const vendors = new Map([
  ['openai', 'codex'], ['anthropic', 'claude-code'], ['github', 'copilot'], ['google', 'antigravity'],
]);

// The CLI owns credentials. Only request account metadata, never start a turn.
async function queryCli(ctx, bin, agent, { home, claudeUsage = false } = {}) {
  const env = loginEnvironment(ctx, bin, home);
  if (agent === 'antigravity') {
    const res = await ctx.runCommand(bin, ['models'], { env, timeoutMs: TIMEOUT });
    if (res.exitCode !== 0) throw new Error('models');
    return parseAgyModels(res.stdout);
  }
  const copilot = agent === 'copilot';
  const claude = agent === 'claude-code';
  const options = claude ? ['--print', '--input-format', 'stream-json', '--output-format', 'stream-json',
    '--verbose', '--no-session-persistence', '--strict-mcp-config', '--tools', '', '--setting-sources', 'user']
    : copilot ? ['--headless', '--stdio'] : ['app-server'];
  if (claudeUsage) options.push('--safe-mode');
  const { command, args } = await prepareSpawnCommand(ctx, bin, options);
  const child = ctx.spawn(command, args, {
    cwd: ctx.home, env, stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true,
  });
  let timer;
  try {
    return await new Promise((finish, reject) => {
      const fail = () => reject(new Error('Account query failed'));
      timer = setTimeout(fail, TIMEOUT);
      child.once('close', fail);
      child.on('error', fail);
      child.stdin.on('error', fail);
      const send = (message) => {
        const body = JSON.stringify(message);
        child.stdin.write(copilot ? 'Content-Length: ' + Buffer.byteLength(body) + '\r\n\r\n' + body : body + '\n');
      };
      const models = [];
      let page = 2;
      const list = (cursor) => send({ id: ++page, method: 'model/list', params: { includeHidden: false, limit: 100, cursor } });
      function receive(msg) {
        if (msg.error) return fail();
        if (claude) {
          if (msg.type !== 'control_response' || msg.response?.request_id !== '1') return;
          const body = msg.response.response;
          if (claudeUsage) {
            if (msg.response.subtype !== 'success' || !body?.rate_limits_available) return fail();
            return finish(body.rate_limits);
          }
          if (!body?.account?.subscriptionType) return fail();
          return finish(body.models.map((entry) => ({
            id: entry.resolvedModel || entry.value, name: entry.displayName,
          })).filter((m) => m.id !== 'default'));
        }
        const { id, result } = msg;
        if (copilot) {
          if (id !== 1) return;
          const available = result.models.filter((m) => !m.id.includes('/'));
          if (result.auto) available.unshift({ id: 'auto', name: 'Auto' });
          return finish(available);
        }
        if (id === 1) {
          send({ method: 'initialized' });
          send({ id: 2, method: 'account/read', params: { refreshToken: false } });
        } else if (id === 2) {
          if (result.account?.type !== 'chatgpt') return fail();
          list();
        } else if (id === page) {
          for (const m of result.data) {
            if (!m.hidden) models.push({ id: m.model || m.id });
          }
          if (!result.nextCursor) return finish(models);
          if (page > 30) return fail();
          list(result.nextCursor);
        }
      }
      // Copilot frames messages in bytes. Both other protocols use newline-delimited JSON.
      let buffered = Buffer.alloc(0);
      child.stdout.on('data', (chunk) => {
        try {
          buffered = Buffer.concat([buffered, chunk]);
          if (buffered.length > 8 * 1024 * 1024) return fail();
          while (buffered.length) {
            const end = buffered.indexOf(copilot ? '\r\n\r\n' : '\n');
            if (end < 0) return;
            const offset = copilot ? end + 4 : 0;
            const size = copilot ? Number(/Content-Length:\s*(\d+)/i.exec(buffered.toString('ascii', 0, end))[1]) : end;
            if (buffered.length < offset + size) return;
            const payload = buffered.toString('utf8', offset, offset + size).trim();
            buffered = buffered.subarray(copilot ? offset + size : end + 1);
            if (payload) receive(JSON.parse(payload));
          }
        } catch { fail(); }
      });
      if (claude) send({ type: 'control_request', request_id: '1',
        request: claudeUsage ? { subtype: 'get_usage', skip_behaviors: true } : { subtype: 'initialize' } });
      else if (copilot) send({ jsonrpc: '2.0', id: 1, method: 'models.list', params: {} });
      else send({ id: 1, method: 'initialize', params: { clientInfo: { name: 'orchestration', version: '1.0.0' } } });
    });
  } finally {
    clearTimeout(timer);
    child.stdin.end();
    await stopChild(ctx, child);
  }
}

export function queryClaudeRateLimits(ctx, bin) {
  return queryCli(ctx, bin, 'claude-code', { claudeUsage: true });
}

function serverBase(url) {
  const parsed = new URL(url);
  if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new Error('Invalid server');
  }
  if (parsed.hostname === 'localhost') parsed.hostname = '127.0.0.1';
  return parsed.href.replace(/(\/v1)?\/?$/, '');
}

async function localPrograms(ctx, source) {
  const strata = loopbackStrata(source);
  const fallback = strata ? 'http://127.0.0.1:8081' : source.vendor === 'ollama' ? 'http://127.0.0.1:11434' : null;
  if (!source.url && !fallback) return failure(message('core.modelsServerMissing', 'В настройках аккаунта не указан адрес сервера.'));
  const base = serverBase(source.url || fallback);
  const get = async (path) => {
    const res = await ctx.fetch(base + path, { redirect: 'error', signal: AbortSignal.timeout(4000) });
    if (!res.ok) throw new Error('Server unavailable');
    return res.json();
  };
  const [result, health, config] = await Promise.all([
    get(source.vendor === 'ollama' ? '/api/tags' : '/v1/models'),
    strata ? get('/health').catch(() => null) : null,
    readJsonFile(ctx.copilotProvidersPath),
  ]);
  const served = new Set((result.data || result.models || []).map((m) => m.id || m.name).filter(Boolean));
  if (!served.size) return failure(message('core.modelsServerEmpty', 'Сервер не вернул ни одной модели. Проверьте, что модель загружена.'));
  const programs = [];
  if (strata) {
    const freehand = await readFreehandStrataModels(ctx);
    programs.push({ agent: 'freehand', models: freehand.filter((m) => served.has(m.id)) });
    if (served.has(health?.model)) {
      programs.push({ agent: 'claude-code', models: [{ id: 'local', name: humanModelName(health.family || health.model), wireModel: health.model }] });
    }
  }
  const provider = config?.providers?.find((p) => p.name === source.vendor);
  if (provider?.baseUrl && serverBase(provider.baseUrl) === base) {
    const offered = copilotModelsByProvider(config)[source.vendor] || [];
    programs.push({ agent: 'copilot', models: offered.filter((m) => served.has(m.wireModel || m.id)) });
  }
  const installed = await Promise.all(programs.map((p) => p.models.length && resolveAgentBinary(ctx, p.agent)));
  const matched = programs.filter((_, i) => installed[i]);
  return matched.length ? { programs: matched } : failure(message('core.modelsServerUnmatched', 'Ни одна установленная программа не настроена на модели этого сервера.'));
}

export async function accountModels(source, opts = {}) {
  if (!source || source.off) return failure(message('core.modelsAccountOff', 'Аккаунт выключен или удалён.'));
  if (source.kind === 'api') return failure(message('core.modelsApiUnavailable', 'Запуск субагентов по ключу пока недоступен.'));
  const ctx = createContext(opts);
  try {
    if (source.kind === 'local') return await localPrograms(ctx, source);
    const agent = vendors.get(source.vendor);
    if (!agent || source.kind !== 'subscription') return failure(message('core.modelsNoProgram', 'Для этого аккаунта нет подходящей программы.'));
    const bin = await resolveAgentBinary(ctx, agent);
    if (!bin) return failure(message('core.modelsProgramMissing', 'Программа для этого аккаунта не установлена.'));
    const home = agent === 'codex' ? source.home || ctx.codexHome : undefined;
    if (home && !(await isDir(home))) return failure(message('core.modelsHomeMissing', 'Папка профиля Codex не найдена.'));
    const entries = await queryCli(ctx, bin, agent, { home });
    const models = [];
    for (const { id, name, hidden } of entries) {
      if (hidden || typeof id !== 'string' || !id.trim() || models.some((m) => m.id === id)) continue;
      models.push({ id, name: name || humanModelName(id) });
    }
    return models.length ? { programs: [{ agent, models }] } : failure(message('core.modelsEmpty', 'Программа не вернула моделей для этого аккаунта.'));
  } catch {
    return failure(source.kind === 'local' ? message('core.modelsServerFailed', 'Не удалось получить модели сервера. Проверьте адрес и подключение.')
      : message('core.modelsFailed', 'Не удалось получить модели. Проверьте вход в аккаунт и повторите запрос.'));
  }
}
