// One wording for every reason the routers give, wherever the window shows it: the queue,
// the panel, events and History. `label` is the short badge, `text` the plain sentence.
// Words: аккаунт, карточка, Primary Agent, сброс, переезд, личный резерв.

export const REASONS = {
  'source-exhausted': { rank: 1, tone: 'danger', limit: true, label: 'Лимит исчерпан', text: 'Кончился лимит аккаунта' },
  'model-exhausted': { rank: 1, tone: 'danger', limit: true, label: 'Лимит исчерпан', text: 'Кончился лимит этой модели' },
  exhausted: { rank: 1, tone: 'danger', limit: true, label: 'Лимиты исчерпаны', text: 'Лимиты кончились у всех подходящих субагентов' },
  'agent-missing': { rank: 2, tone: 'danger', label: 'Не установлен', text: 'Программа агента не установлена' },
  'missing-source': { rank: 2, tone: 'danger', label: 'Нет аккаунта', text: 'Аккаунт субагента удалён' },
  'unsupported-agent': { rank: 2, tone: 'danger', label: 'Не запустится', text: 'Этот агент не подключён к субагентам' },
  'unsupported-source': { rank: 2, tone: 'danger', label: 'Не запустится', text: 'Агент не работает с этим аккаунтом' },
  'gateway-down': { rank: 3, tone: 'danger', label: 'Шлюз не запущен', text: 'Субагенту нужен шлюз лимитов Claude Code, а он не отвечает' },
  'source-unavailable': { rank: 3, tone: 'danger', label: 'Нет связи', text: 'Аккаунт или локальный сервер не отвечает' },
  reserve: { rank: 4, tone: 'warn', limit: true, label: 'Бережёт резерв', text: 'Остаток оставлен для личной работы' },
  'reserve-threshold': { rank: 4, tone: 'warn', limit: true, label: 'Бережёт резерв', text: 'Остаток оставлен для личной работы' },
  'reserve-unknown': { rank: 5, tone: 'warn', label: 'Резерв не проверен', text: 'Нет свежих данных о лимите, а у аккаунта задан личный резерв' },
  'executor-off': { rank: 8, tone: 'muted', off: true, label: 'Выключен', text: 'Субагент выключен' },
  'source-off': { rank: 8, tone: 'muted', off: true, label: 'Аккаунт выключен', text: 'Аккаунт выключен' },
  'tasks-mismatch': { rank: 9, tone: 'muted', label: 'Другой тип задач', text: 'Субагент не берёт такие поручения' },
  disabled: { rank: 9, tone: 'muted', label: 'Выключено', text: 'Субагенты выключены' },
  'local-unavailable': { tone: 'warn', text: 'Локальная модель не ответила' },
  'local-no-match': { tone: 'warn', text: 'Локальная модель не нашла подходящей модели' },
  'model-unavailable': { tone: 'warn', text: 'Выбранная модель недоступна' },
  'preference-unavailable': { tone: 'warn', text: 'Выбранная модель недоступна' },
  'model-not-offered': { tone: 'danger', text: 'Эту модель не запускает ни один подходящий субагент' },
  'model-not-on-scheme': { tone: 'danger', text: 'Запрошенной модели нет среди субагентов' },
  'no-match': { tone: 'warn', text: 'Нет подходящей модели' },
  'no-eligible': { tone: 'danger', text: 'Нет подходящих субагентов' },
  'no-available-executor': { tone: 'danger', text: 'Нет доступных субагентов' },
  'execution-failed': { tone: 'danger', text: 'Агент завершился с ошибкой' },
  'executor-failed': { tone: 'danger', text: 'Агент завершился с ошибкой' },
  fallback: { tone: 'warn', text: 'Переход к следующему субагенту' },
};

export const EVENT_KINDS = {
  assigned: 'Назначен субагент',
  skipped: 'Пропущен',
  fallback: 'Переход к следующему субагенту',
  failed: 'Ошибка',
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
