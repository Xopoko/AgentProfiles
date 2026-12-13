import { agentLabel, claudeModelMark, routerSourceRule } from './catalog.js';
import {
  accountReserve, formatResetLabel, modelQuota, quotaPercent, sharedExhaustedUntil, windowLabel,
} from './format.js';
import { SOURCE_PROBLEMS, estimatedMark, modelWindows } from './limits.js';
import { RUNNERS } from './selection.js';

const states = {
  ready: { tone: 'ok', label: 'Готов' },
  reserved: { tone: 'warn', label: 'В резерве' },
  exhausted: { tone: 'danger', label: 'Лимит исчерпан' },
  missing: { tone: 'danger', label: 'Не установлен' },
  blocked: { tone: 'danger', label: 'Не запустится' },
  offline: { tone: 'danger', label: 'Нет связи' },
  unavailable: { tone: 'danger', label: 'Недоступен' },
  disabled: { tone: 'muted', label: 'Выключен' },
  unknown: { tone: 'muted', label: 'Нет данных' },
};

// `reason` names the router's skip where the window knows it; `problem` is the core's code
// for a broken reading.
function state(kind, title, extra = {}) {
  return { kind, ...states[kind], title, ...extra };
}

function timestamp(value) {
  return value == null ? NaN : new Date(value).getTime();
}

// Before the catalog answers every agent reads as not installed; only a catalog that found
// at least one agent can say that this one is missing.
export function agentMissing(agentId, catalog) {
  const agents = Array.isArray(catalog?.agents) ? catalog.agents : [];
  const agent = agents.find((item) => item?.id === agentId);
  return Boolean(agent && agent.installed === false && agents.some((item) => item?.installed));
}

export function executorStatus(
  executor,
  source,
  sourceStatus,
  nowMs = Date.now(),
  { subagentsEnabled = true, gateway, statuses, catalog } = {},
) {
  if (!executor || typeof executor !== 'object') return state('unavailable', 'Некорректная запись исполнителя');
  if (executor.off) return state('disabled', 'Исполнитель выключен');
  if (source?.off) return state('disabled', 'Аккаунт выключен');
  if (!subagentsEnabled) return state('disabled', 'Маршрутизация выключена');
  if (!RUNNERS.has(executor.agent)) {
    return state('unavailable', 'Очередь не запускает этого агента', { reason: 'unsupported-agent' });
  }
  if (!source) return state('unavailable', 'Аккаунт не выбран', { reason: 'missing-source' });
  const rule = routerSourceRule(executor.agent, source);
  if (!rule.ok) return state('unavailable', rule.reason, { reason: 'unsupported-source' });
  if (agentMissing(executor.agent, catalog)) {
    return state('missing', `${agentLabel(executor.agent, catalog)} не установлен на этом компьютере`, { reason: 'agent-missing' });
  }

  const model = typeof executor.model === 'string' ? executor.model.trim() : '';
  const needsGateway = executor.agent === 'claude-code' &&
    (source.kind === 'local' || source.vendor === 'strata' || model.toLowerCase() === 'local');
  if (needsGateway && gateway?.up === false) {
    return state('offline', 'Не отвечает шлюз Claude Code', { reason: 'gateway-down' });
  }

  const reading = sourceStatus;
  const code = sourceStatus?.problem;
  const problem = SOURCE_PROBLEMS[code];
  const error = sourceStatus?.error ? String(sourceStatus.error) : '';
  if (statuses && sourceStatus) {
    sourceStatus = { ...sourceStatus, exhaustedUntil: sharedExhaustedUntil(sourceStatus, statuses) };
  }
  sourceStatus = modelQuota(source, sourceStatus, model, nowMs);
  const reserve = accountReserve(sourceStatus, nowMs);
  const until = timestamp(sourceStatus?.exhaustedUntil);
  if (until > nowMs || reserve?.reason === 'exhausted') {
    const reset = formatResetLabel(until > nowMs ? until : reserve.resetsAt, nowMs);
    const estimated = until > nowMs && estimatedMark(until, source, statuses || { [source.id]: reading }, model, nowMs);
    // A Claude model's own mark leaves the account's windows open: the limit is the model's.
    const modelMark = source.vendor === 'anthropic' && model
      ? timestamp(claudeModelMark(reading?.models, model, nowMs)?.exhaustedUntil)
      : NaN;
    const reason = until > nowMs && modelMark === until ? 'model-exhausted' : 'source-exhausted';
    if (estimated) {
      return state('exhausted', reset ? `Время сброса неизвестно, проверю ${reset}` : 'Время сброса неизвестно', { reason, estimated });
    }
    return state('exhausted', reset ? `Сброс ${reset}` : 'Лимит исчерпан', { reason });
  }
  if (reserve?.blocked) {
    return reserve.reason === 'threshold'
      ? state('reserved', 'Остаток выделен для личной работы')
      : state('unknown', 'Нет свежих данных для проверки резерва');
  }
  if (code === 'not-installed') return state('missing', error || 'Программа агента не установлена', { reason: 'agent-missing' });
  if (problem?.blocking) return state('blocked', error || problem.label, { problem: code, label: problem.label });

  if (source.kind === 'local') {
    if (sourceStatus?.loaded === false) return state('unavailable', 'Локальная модель не загружена');
    if (sourceStatus?.ok === false && ['strata', 'ollama'].includes(source.vendor)) {
      return state('offline', 'Локальный сервер не отвечает', { reason: 'source-unavailable' });
    }
    if (sourceStatus?.ok === true && (!needsGateway || gateway?.up === true)) {
      return state('ready', 'Локальный сервер отвечает');
    }
    return state('unknown', 'Нет данных о локальном сервере или шлюзе');
  }

  if (needsGateway && gateway?.up !== true) return state('unknown', 'Нет данных о шлюзе Claude Code');
  if (sourceStatus?.ok !== true) {
    return state('unknown', error || problem?.label || 'Не удалось узнать лимиты аккаунта');
  }

  const windows = modelWindows(model, source, sourceStatus, nowMs);
  // With several windows used up the account comes back when the last of them resets.
  const full = windows
    .filter((window) => quotaPercent(window) === 100)
    .reduce((latest, window) => (!latest || timestamp(window.resetsAt) > timestamp(latest.resetsAt) ? window : latest), null);
  if (full) {
    const reset = formatResetLabel(full.resetsAt, nowMs);
    const name = windowLabel(full.name, full.group) || 'Лимит аккаунта';
    return state('exhausted', reset ? `${name} · сброс ${reset}` : name);
  }

  if (windows.some((window) => window.unlimited || window.remaining > 0 || quotaPercent(window) !== null)) {
    return state('ready', 'По данным аккаунта лимит есть');
  }
  return state('unknown', problem?.label || 'Аккаунт не сообщает лимиты');
}
