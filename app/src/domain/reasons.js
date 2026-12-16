import { t } from '../i18n/index.js';

// One wording for every reason the routers give, wherever the window shows it: the queue,
// the panel, events and History. `label` is the short badge, `text` the plain sentence.
// Words: аккаунт, карточка, Primary Agent, сброс, переезд, личный резерв.

export const REASONS = {
  'source-exhausted': {
    rank: 1, tone: 'danger', limit: true,
    get label() { return t('catalog.reason.label.limitReached'); },
    get text() { return t('catalog.reason.text.accountLimit'); },
  },
  'model-exhausted': {
    rank: 1, tone: 'danger', limit: true,
    get label() { return t('catalog.reason.label.limitReached'); },
    get text() { return t('catalog.reason.text.modelLimit'); },
  },
  exhausted: {
    rank: 1, tone: 'danger', limit: true,
    get label() { return t('catalog.reason.label.limitsReached'); },
    get text() { return t('catalog.reason.text.allLimits'); },
  },
  'agent-missing': {
    rank: 2, tone: 'danger',
    get label() { return t('catalog.reason.label.notInstalled'); },
    get text() { return t('catalog.reason.text.agentMissing'); },
  },
  'missing-source': {
    rank: 2, tone: 'danger',
    get label() { return t('catalog.reason.label.noAccount'); },
    get text() { return t('catalog.reason.text.accountRemoved'); },
  },
  'unsupported-agent': {
    rank: 2, tone: 'danger',
    get label() { return t('catalog.reason.label.cannotRun'); },
    get text() { return t('catalog.reason.text.agentUnsupported'); },
  },
  'unsupported-source': {
    rank: 2, tone: 'danger',
    get label() { return t('catalog.reason.label.cannotRun'); },
    get text() { return t('catalog.reason.text.accountUnsupported'); },
  },
  'gateway-down': {
    rank: 3, tone: 'danger',
    get label() { return t('catalog.reason.label.gatewayDown'); },
    get text() { return t('catalog.reason.text.gatewayDown'); },
  },
  'source-unavailable': {
    rank: 3, tone: 'danger',
    get label() { return t('catalog.reason.label.noConnection'); },
    get text() { return t('catalog.reason.text.sourceUnavailable'); },
  },
  reserve: {
    rank: 4, tone: 'warn', limit: true,
    get label() { return t('catalog.reason.label.reserve'); },
    get text() { return t('catalog.reason.text.reserve'); },
  },
  'reserve-threshold': {
    rank: 4, tone: 'warn', limit: true,
    get label() { return t('catalog.reason.label.reserve'); },
    get text() { return t('catalog.reason.text.reserve'); },
  },
  'reserve-unknown': {
    rank: 5, tone: 'warn',
    get label() { return t('catalog.reason.label.reserveUnknown'); },
    get text() { return t('catalog.reason.text.reserveUnknown'); },
  },
  'executor-off': {
    rank: 8, tone: 'muted', off: true,
    get label() { return t('catalog.reason.label.subagentOff'); },
    get text() { return t('catalog.reason.text.subagentOff'); },
  },
  'source-off': {
    rank: 8, tone: 'muted', off: true,
    get label() { return t('catalog.reason.label.accountOff'); },
    get text() { return t('catalog.reason.text.accountOff'); },
  },
  'tasks-mismatch': {
    rank: 9, tone: 'muted',
    get label() { return t('catalog.reason.label.otherTasks'); },
    get text() { return t('catalog.reason.text.tasksMismatch'); },
  },
  disabled: {
    rank: 9, tone: 'muted',
    get label() { return t('catalog.reason.label.disabled'); },
    get text() { return t('catalog.reason.text.disabled'); },
  },
  'local-unavailable': {
    tone: 'warn',
    get text() { return t('catalog.reason.text.localUnavailable'); },
  },
  'local-no-match': {
    tone: 'warn',
    get text() { return t('catalog.reason.text.localNoMatch'); },
  },
  'model-unavailable': {
    tone: 'warn',
    get text() { return t('catalog.reason.text.modelUnavailable'); },
  },
  'preference-unavailable': {
    tone: 'warn',
    get text() { return t('catalog.reason.text.modelUnavailable'); },
  },
  'model-not-offered': {
    tone: 'danger',
    get text() { return t('catalog.reason.text.modelNotOffered'); },
  },
  'model-not-on-scheme': {
    tone: 'danger',
    get text() { return t('catalog.reason.text.modelNotConfigured'); },
  },
  'no-match': {
    tone: 'warn',
    get text() { return t('catalog.reason.text.noMatch'); },
  },
  'no-eligible': {
    tone: 'danger',
    get text() { return t('catalog.reason.text.noEligible'); },
  },
  'no-available-executor': {
    tone: 'danger',
    get text() { return t('catalog.reason.text.noAvailable'); },
  },
  'execution-failed': {
    tone: 'danger',
    get text() { return t('catalog.reason.text.failed'); },
  },
  'executor-failed': {
    tone: 'danger',
    get text() { return t('catalog.reason.text.failed'); },
  },
  fallback: {
    tone: 'warn',
    get text() { return t('catalog.reason.text.fallback'); },
  },
};

export const EVENT_KINDS = {
  get assigned() { return t('catalog.event.assigned'); },
  get skipped() { return t('catalog.event.skipped'); },
  get fallback() { return t('catalog.event.fallback'); },
  get failed() { return t('catalog.event.failed'); },
};

export function reasonText(reason) {
  return REASONS[reason]?.text || (reason ? String(reason) : '');
}

export function isLimitReason(reason) {
  return Boolean(REASONS[reason]?.limit);
}

// The `Fallback` line of a report is free text written by the runners:
// "codex-second exhausted", "codex-second: model-exhausted",
// "model gpt-6.3-astra unavailable; substituted with codex-main" or a bare reason.
// `executor` is the card the task left, except after a substitution, where it is the card that took it.
export function parseFallback(raw) {
  const text = typeof raw === 'string' ? raw.trim() : '';
  if (!text) return null;
  if (REASONS[text]) return { reason: text };
  let match = /^model (\S+) unavailable(?:; substituted with (\S+))?$/i.exec(text);
  if (match) return { reason: 'model-unavailable', model: match[1], executor: match[2] || null };
  match = /^(\S+) exhausted$/i.exec(text);
  if (match) return { reason: 'source-exhausted', executor: match[1] };
  match = /^(\S+):\s*(\S+)$/.exec(text);
  if (match && REASONS[match[2]]) return { reason: match[2], executor: match[1] };
  return { text };
}

export function fallbackText(raw) {
  const move = parseFallback(raw);
  return move ? move.text || reasonText(move.reason) : '';
}
