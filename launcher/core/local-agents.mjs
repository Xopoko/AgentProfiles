import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { writeFileAtomic } from './paths.mjs';
import { withLock } from './scheme.mjs';

export function localRoute(route) {
  return route.sourceConfig?.kind === 'local' || route.sourceConfig?.vendor === 'strata';
}

export function startsCyberfrost(scheme, source) {
  return scheme.subagents?.autoStartCyberfrost === true && source?.vendor === 'strata' &&
    (!source.url || /^http:\/\/(127\.0\.0\.1|localhost):8081(\/v1)?\/?$/i.test(source.url.trim()));
}

// Shared with the Claude Code mod. Each running local agent owns one entry,
// including time spent loading the model and waiting for tools.
export async function reserveLocalAgent(ctx, subagents) {
  const file = path.join(ctx.orchestrationHome, 'local-agents.json');
  const token = crypto.randomUUID();
  const limit = Number.isInteger(subagents?.localLimit) && subagents.localLimit >= 1 && subagents.localLimit <= 32
    ? subagents.localLimit : 2;
  const update = (op) => withLock(file + '.lock', ctx, async () => {
    const text = await fs.readFile(file, 'utf8').catch(err => {
      if (err.code === 'ENOENT') return '{}';
      throw err;
    });
    const now = ctx.now();
    const active = Object.fromEntries(Object.entries(JSON.parse(text)).filter(([, expiry]) => expiry > now));
    if (op === 'acquire' && Object.keys(active).length >= limit) {
      throw new Error(`Достигнут лимит локальных субагентов в настройках AgentProfiles (${limit}). Сейчас занято ${Object.keys(active).length}. Дождитесь завершения одной задачи и повторите запрос.`);
    }
    if (op === 'release') delete active[token];
    else if (op === 'acquire' || active[token]) active[token] = now + 120_000;
    await writeFileAtomic(file, JSON.stringify(active));
  });
  await update('acquire');
  const timer = setInterval(() => update('renew').catch(() => {}), 25_000);
  timer.unref();
  return async () => {
    clearInterval(timer);
    await update('release');
  };
}

// The installed client serializes starts across processes, verifies the model
// and refuses to replace a different server on the PC.
export async function ensureCyberfrost(ctx, signal) {
  const client = path.join(ctx.home, '.local', 'bin', 'local-model');
  const result = await ctx.runCommand(client, ['start'], {
    env: { HOME: ctx.home, PATH: '/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin',
      ...(ctx.env.SSH_AUTH_SOCK && { SSH_AUTH_SOCK: ctx.env.SSH_AUTH_SOCK }) },
    timeoutMs: 540_000, signal,
  });
  if (result.exitCode !== 0) {
    throw new Error(`Не удалось запустить Qwen 4 на ПК. ${result.stderr.trim().slice(-400) || 'Проверьте подключение к ПК.'}`);
  }
}
