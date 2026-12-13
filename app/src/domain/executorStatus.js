import { inferModelVendor } from './catalog.js';
import {
  accountReserve, currentWindows, formatResetLabel, modelQuota, quotaPercent, sharedExhaustedUntil, windowLabel,
} from './format.js';
import { RUNNERS } from './selection.js';

const states = {
  ready: { tone: 'ok', label: 'Готов' },
  reserved: { tone: 'warn', label: 'В резерве' },
  exhausted: { tone: 'danger', label: 'Лимит исчерпан' },
  offline: { tone: 'unknown', label: 'Нет связи' },
  disabled: { tone: 'unknown', label: 'Выключен' },
  unavailable: { tone: 'unknown', label: 'Недоступен' },
  unknown: { tone: 'unknown', label: 'Нет данных' },
};

function state(kind, title) {
  return { kind, ...states[kind], title };
}

function timestamp(value) {
  return value == null ? NaN : new Date(value).getTime();
}

function quotaWindows(model, source, sourceStatus, nowMs) {
  const modelVendor = inferModelVendor(model);
  return currentWindows(sourceStatus, nowMs).filter((window) => {
    if (source.vendor !== 'google') return true;
    // agy usage оставляет основную квоту Gemini без группы.
    if (modelVendor === 'google') return !window.group;
    if (modelVendor === 'anthropic' || modelVendor === 'openai') {
      return /claude.*gpt/i.test(window.group || '');
    }
    return false;
  });
}

export function executorStatus(
  executor,
  source,
  sourceStatus,
  nowMs = Date.now(),
  { subagentsEnabled = true, gateway, statuses } = {},
) {
  if (!executor || typeof executor !== 'object') return state('unavailable', 'Некорректная запись исполнителя');
  if (executor.off) return state('disabled', 'Исполнитель выключен');
  if (source?.off) return state('disabled', 'Источник выключен');
  if (!subagentsEnabled) return state('disabled', 'Маршрутизация выключена');
  if (!RUNNERS.has(executor.agent)) return state('unavailable', 'Маршрутизатор не запускает этого агента');
  if (!source) return state('unavailable', 'Источник не настроен');
  if (executor.agent === 'codex' && source.kind !== 'subscription') {
    return state('unavailable', 'Codex работает только с подпиской OpenAI');
  }

  const model = typeof executor.model === 'string' ? executor.model.trim() : '';
  const needsGateway = executor.agent === 'claude-code' &&
    (source.kind === 'local' || source.vendor === 'strata' || model.toLowerCase() === 'local');
  if (needsGateway && gateway?.up === false) {
    return state('offline', 'Не отвечает шлюз Claude Code');
  }

  if (statuses && sourceStatus) {
    sourceStatus = { ...sourceStatus, exhaustedUntil: sharedExhaustedUntil(sourceStatus, statuses) };
  }
  sourceStatus = modelQuota(source, sourceStatus, model);
  const reserve = accountReserve(sourceStatus, nowMs);
  const until = timestamp(sourceStatus?.exhaustedUntil);
  if (until > nowMs || reserve?.reason === 'exhausted') {
    const reset = formatResetLabel(until > nowMs ? until : reserve.resetsAt, nowMs);
    return state('exhausted', reset ? `Сброс ${reset}` : 'Лимит исчерпан');
  }
  if (reserve?.blocked) {
    return reserve.reason === 'threshold'
      ? state('reserved', 'Остаток выделен для личной работы')
      : state('unknown', 'Нет свежих данных для проверки резерва');
  }

  if (source.kind === 'local') {
    if (sourceStatus?.loaded === false) return state('unavailable', 'Локальная модель не загружена');
    if (sourceStatus?.ok === false && ['strata', 'ollama'].includes(source.vendor)) {
      return state('offline', 'Локальный источник недоступен');
    }
    if (sourceStatus?.ok === true && (!needsGateway || gateway?.up === true)) {
      return state('ready', 'Локальный источник доступен');
    }
    return state('unknown', 'Нет данных о состоянии локального источника или шлюза');
  }

  if (needsGateway && gateway?.up !== true) return state('unknown', 'Нет данных о шлюзе Claude Code');
  if (sourceStatus?.ok !== true) return state('unknown', 'Не удалось получить данные источника');

  const windows = quotaWindows(model, source, sourceStatus, nowMs);
  const full = windows.find((window) => quotaPercent(window) === 100);
  if (full) {
    const reset = formatResetLabel(full.resetsAt, nowMs);
    const name = windowLabel(full.name, full.group) || 'Лимит источника';
    return state('exhausted', reset ? `${name} · сброс ${reset}` : name);
  }

  if (windows.some((window) => window.unlimited || window.remaining > 0 || quotaPercent(window) !== null)) {
    return state('ready', 'По данным источника лимит доступен');
  }
  return state('unknown', 'Источник отвечает, данных о лимите нет');
}
