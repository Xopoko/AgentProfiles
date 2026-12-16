// Words for tokens, denials and phases shared by the chats list and the run details.
import { pluralRu } from '../domain/format.js';

const TOKENS = new Intl.NumberFormat('ru-RU', { notation: 'compact', maximumFractionDigits: 1 });

const PHASES = {
  develop: 'разработка',
  integrate: 'интеграция',
  review: 'ревью',
  test: 'тесты',
  fix: 'исправление',
  verify: 'проверка',
};

export const counted = (n, one, few, many) => `${n} ${pluralRu(n, one, few, many)}`;
export const formatTokens = (value) => (value == null ? '—' : TOKENS.format(value));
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
    unresolved > 0 && `не решено ${unresolved}`,
    unknown > 0 && `исход неизвестен ${unknown}`,
    recovered > 0 && `решено ${recovered}`,
  ].filter(Boolean);
  if (!(denied > 0) && !outcomes.length) return denied === 0 ? { none: true, text: 'без отказов в доступе' } : null;
  const head = denied > 0 ? `${counted(denied, 'отказ', 'отказа', 'отказов')} в доступе` : 'отказы в доступе';
  return { none: false, text: `${head}: ${outcomes.join(', ')}`, tone: unresolved > 0 || unknown > 0 ? 'warn' : undefined };
}
