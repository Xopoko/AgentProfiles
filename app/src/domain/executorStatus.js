import { t } from '../i18n/index.js';
import { agentLabel, isOwnStrata, routerSourceRule } from './catalog.js';
import {
  accountReserve, formatResetLabel, modelQuota, quotaPercent, isEstimatedMark, windowLabel,
} from './format.js';
import { SOURCE_PROBLEMS, modelWindows } from './limits.js';
import { RUNNERS } from './selection.js';

const states = {
  ready: { tone: 'ok', get label() { return t('queue.stateReady'); } },
  reserved: { tone: 'warn', get label() { return t('queue.stateReserved'); } },
  exhausted: { tone: 'danger', get label() { return t('queue.limitExhausted'); } },
  missing: { tone: 'danger', get label() { return t('queue.notInstalled'); } },
  blocked: { tone: 'danger', get label() { return t('queue.stateBlocked'); } },
  offline: { tone: 'danger', get label() { return t('queue.stateOffline'); } },
  unavailable: { tone: 'danger', get label() { return t('queue.stateUnavailable'); } },
  disabled: { tone: 'muted', get label() { return t('queue.stateDisabled'); } },
  unknown: { tone: 'muted', get label() { return t('queue.stateUnknown'); } },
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

// A file written before the rename keeps the switch under autoStartCyberfrost.
export function startsQwen4(scheme) {
  return (scheme?.subagents?.autoStartQwen4 ?? scheme?.subagents?.autoStartCyberfrost) === true;
}

export function executorStatus(
  executor,
  source,
  sourceStatus,
  nowMs = Date.now(),
  { subagentsEnabled = true, appOff = false, autoStartQwen4 = false, gateway, statuses, catalog } = {},
) {
  if (!executor || typeof executor !== 'object') return state('unavailable', t('queue.invalidEntry'));
  if (executor.off) return state('disabled', t('queue.executorOff'));
  if (source?.off) return state('disabled', t('queue.accountOff'));
  if (appOff) return state('disabled', t('queue.appOff'));
  if (!subagentsEnabled) return state('disabled', t('queue.routingOff'));
  if (!RUNNERS.has(executor.agent)) {
    return state('unavailable', t('queue.agentUnsupported'), { reason: 'unsupported-agent' });
  }
  if (!source) return state('unavailable', t('queue.accountNotSelected'), { reason: 'missing-source' });
  const rule = routerSourceRule(executor.agent, source);
  if (!rule.ok) return state('unavailable', rule.reason, { reason: 'unsupported-source' });
  if (agentMissing(executor.agent, catalog)) {
    return state('missing', t('queue.agentNotInstalled', { agent: agentLabel(executor.agent, catalog) }), { reason: 'agent-missing' });
  }

  const model = typeof executor.model === 'string' ? executor.model.trim() : '';
  const needsGateway = executor.agent === 'claude-code' &&
    (source.kind === 'local' || source.vendor === 'strata' || model.toLowerCase() === 'local');
  if (needsGateway && gateway?.up === false) {
    return state('offline', t('queue.gatewayDown'), { reason: 'gateway-down' });
  }

  const code = sourceStatus?.problem;
  const problem = SOURCE_PROBLEMS[code];
  const error = sourceStatus?.error ? String(sourceStatus.error) : '';
  sourceStatus = modelQuota(source, sourceStatus, model, nowMs, statuses);
  const reserve = accountReserve(sourceStatus, nowMs);
  const until = timestamp(sourceStatus?.exhaustedUntil);
  if (until > nowMs || reserve?.reason === 'exhausted') {
    const reset = formatResetLabel(until > nowMs ? until : reserve.resetsAt, nowMs);
    const estimated = until > nowMs && isEstimatedMark(sourceStatus);
    const reason = sourceStatus?.exhaustionReason ?? 'source-exhausted';
    if (estimated) {
      return state('exhausted', reset ? t('queue.resetUnknownCheck', { reset }) : t('queue.resetUnknown'), { reason, estimated });
    }
    return state('exhausted', reset ? t('queue.resets', { reset }) : t('queue.limitExhausted'), { reason });
  }
  if (reserve?.blocked) {
    return reserve.reason === 'threshold'
      ? state('reserved', t('queue.reservedForYou'))
      : state('unknown', t('queue.reserveNoData'));
  }
  if (code === 'not-installed') return state('missing', error || t('queue.programMissing'), { reason: 'agent-missing' });
  if (problem?.blocking) return state('blocked', error || problem.label, { problem: code, label: problem.label });

  if (source.kind === 'local') {
    if (autoStartQwen4 && isOwnStrata(source) &&
        (sourceStatus?.ok === false || sourceStatus?.loaded === false)) {
      return state('ready', t('queue.qwenStarts'));
    }
    if (sourceStatus?.loaded === false) return state('unavailable', t('queue.localModelNotLoaded'));
    if (sourceStatus?.ok === false && ['strata', 'ollama'].includes(source.vendor)) {
      return state('offline', t('queue.localServerDown'), { reason: 'source-unavailable' });
    }
    if (sourceStatus?.ok === true && (!needsGateway || gateway?.up === true)) {
      return state('ready', t('queue.localServerUp'));
    }
    return state('unknown', t('queue.localNoData'));
  }

  if (needsGateway && gateway?.up !== true) return state('unknown', t('queue.gatewayNoData'));
  if (sourceStatus?.ok !== true) {
    return state('unknown', error || problem?.label || t('queue.limitsUnreadable'));
  }

  const windows = modelWindows(model, source, sourceStatus, nowMs);
  // With several windows used up the account comes back when the last of them resets.
  const full = windows
    .filter((window) => quotaPercent(window) === 100)
    .reduce((latest, window) => (!latest || timestamp(window.resetsAt) > timestamp(latest.resetsAt) ? window : latest), null);
  if (full) {
    const reset = formatResetLabel(full.resetsAt, nowMs);
    const name = windowLabel(full.name, full.group) || t('queue.accountLimit');
    return state('exhausted', reset ? t('queue.windowResets', { window: name, reset }) : name);
  }

  if (windows.some((window) => window.unlimited || window.remaining > 0 || quotaPercent(window) !== null)) {
    return state('ready', t('queue.limitAvailable'));
  }
  return state('unknown', problem?.label || t('queue.limitsNotReported'));
}
