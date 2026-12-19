// Words for tokens, denials and phases shared by the chats list and the run details.
import { t, locale } from '../i18n/index.js';

// Share number formatters across usage cells and renders.
const tokenFormats = new Map();
function tokenFormat() {
  const language = locale();
  if (!tokenFormats.has(language)) {
    tokenFormats.set(language, {
      compact: new Intl.NumberFormat(language, { notation: 'compact', maximumFractionDigits: 1 }),
      full: new Intl.NumberFormat(language),
    });
  }
  return tokenFormats.get(language);
}

const PHASES = {
  get develop() { return t('history.phaseDevelop'); },
  get integrate() { return t('history.phaseIntegrate'); },
  get review() { return t('history.phaseReview'); },
  get test() { return t('history.phaseTest'); },
  get fix() { return t('history.phaseFix'); },
  get verify() { return t('history.phaseVerify'); },
};

export const formatTokens = (value) => (value == null ? '—' : tokenFormat().compact.format(value));
export const fullTokenCount = value => tokenFormat().full.format(value);
export const phaseLabel = (phase) => (phase ? PHASES[phase] || String(phase) : null);

// Subagents of one MCP session whose chat is not recorded: there is no chat to point at.
export const isUnlinkedTeam = (team) => String(team.id).startsWith('session-');

// Cached input repeats what was already sent, so it never hides in the main figure.
export function newTokens(usage) {
  if (!usage || (usage.fresh === null && usage.output === null)) return null;
  return (usage.fresh ?? 0) + (usage.output ?? 0);
}

export const isWholeUsage = (usage) => Boolean(usage) && usage.fresh !== null && usage.output !== null;

// Takes normalized permissions; null means that the report says nothing about denials.
export function denialsOf(permissions) {
  if (!permissions) return null;
  const { denied, recovered, unresolved } = permissions;
  // Denials the report counts without any outcome are unknown too.
  const unknown = Math.max(permissions.unknown ?? 0, (denied ?? 0) - (recovered ?? 0) - (unresolved ?? 0));
  const outcomes = [
    unresolved > 0 && t('history.denialsUnresolved', { count: unresolved }),
    unknown > 0 && t('history.denialsUnknown', { count: unknown }),
    recovered > 0 && t('history.denialsRecovered', { count: recovered }),
  ].filter(Boolean);
  if (!(denied > 0) && !outcomes.length) return denied === 0 ? { none: true, text: t('history.noDenials') } : null;
  const head = denied > 0 ? t('history.denialsCount', { count: denied }) : t('history.denials');
  return { none: false, text: `${head}: ${outcomes.join(', ')}`, tone: unresolved > 0 || unknown > 0 ? 'warn' : undefined };
}
