// What the queue says about the next task. The core's route preview is the truth; until it
// answers, the window's own reading of the limits stands in for it.
import { agentLabel, modelLabel } from './catalog.js';

const PROBLEMS = {
  'source-exhausted': { rank: 1, tone: 'danger', title: 'Кончился лимит аккаунта' },
  'model-exhausted': { rank: 1, tone: 'danger', title: 'Кончился лимит этой модели' },
  'missing-source': { rank: 2, tone: 'danger', label: 'Нет аккаунта', title: 'Аккаунт карточки удалён из схемы' },
  'unsupported-agent': { rank: 2, tone: 'danger', label: 'Не запустится', title: 'Маршрутизатор не запускает этого агента' },
  'unsupported-source': { rank: 2, tone: 'danger', label: 'Не запустится', title: 'Агент не работает с этим аккаунтом' },
  'gateway-down': { rank: 3, tone: 'danger', label: 'Шлюз не запущен', title: 'Карточке нужен шлюз лимитов Claude Code, а он не отвечает' },
  'source-unavailable': { rank: 3, tone: 'danger', label: 'Нет связи', title: 'Локальная модель не отвечает' },
  'reserve-threshold': { rank: 4, tone: 'warn', label: 'Бережёт резерв', title: 'Остаток лимита оставлен для личной работы' },
  'reserve-unknown': { rank: 5, tone: 'warn', label: 'Резерв не проверен', title: 'Нет свежих данных о лимите, а у аккаунта задан резерв' },
  'executor-off': { rank: 8, tone: 'muted', label: 'Выключена', title: 'Карточка выключена и пропускается', off: true },
  'source-off': { rank: 8, tone: 'muted', label: 'Аккаунт выключен', title: 'Аккаунт выключен, карточка пропускается', off: true },
};

// Not news: the card simply does not take this kind of task, or the person switched it off.
const QUIET = new Set(['tasks-mismatch', 'executor-off', 'source-off']);

const LOCAL = {
  reserved: 'reserve-threshold',
  offline: 'source-unavailable',
  unavailable: 'unsupported-agent',
};

function limitLabel(reset) {
  return reset ? `Лимит до ${reset}` : 'Лимит исчерпан';
}

function problem(reason, { reset, title } = {}) {
  const info = PROBLEMS[reason];
  if (!info) return null;
  const exhausted = reason === 'source-exhausted' || reason === 'model-exhausted';
  return {
    kind: info.off ? 'off' : 'problem',
    reason,
    rank: info.rank,
    tone: info.tone,
    label: exhausted ? limitLabel(reset) : info.label,
    title: title || info.title,
  };
}

// When the window's own reading says a card's limit ran out, the reset comes from its quota
// view: with several windows used up, the last of them to reset.
export function exhaustedReset(quota) {
  if (!quota) return '';
  if (quota.kind === 'exhausted') return quota.reset || '';
  const full = (quota.rows || []).filter((row) => row.left === 0);
  const last = full.reduce((latest, row) => (!latest || row.resetsAt > latest.resetsAt ? row : latest), null);
  return last?.reset || '';
}

// The preview's state: undefined — this window has no core preview, null — still asked,
// { error } or a kind with reason 'error' — the core could not answer.
export function previewError(preview) {
  if (!preview) return '';
  if (preview.error) return String(preview.error);
  const failed = [preview.writers, preview.readOnly].find((plan) => !plan || plan.reason === 'error');
  return failed ? String(failed?.error || 'нет ответа') : '';
}

function localProblem(card) {
  const { executor, source, state, quota } = card;
  if (executor.off === true) return problem('executor-off');
  if (source?.off === true) return problem('source-off');
  if (!source) return problem('missing-source');
  if (state?.kind === 'exhausted') return problem('source-exhausted', { reset: exhaustedReset(quota), title: state.title });
  if (state?.kind === 'reserved' && state.title) return problem('reserve-threshold', { title: state.title });
  const reason = LOCAL[state?.kind];
  if (!reason) return null;
  const gateway = /шлюз/i.test(state.title || '');
  return problem(gateway ? 'gateway-down' : reason, { title: state.title });
}

function previewProblem(skips, resetOf) {
  let worst = null;
  for (const skip of skips) {
    if (skip.reason === 'tasks-mismatch') continue;
    const found = problem(skip.reason, { reset: resetOf(skip.resetsAt) });
    if (found && (!worst || found.rank < worst.rank)) worst = found;
  }
  return worst;
}

const TAKES = {
  all: { kind: 'taker', tone: 'accent', label: 'Берёт задачи', title: 'Следующее поручение пойдёт сюда' },
  writers: { kind: 'taker', tone: 'accent', label: 'Берёт пишущие', title: 'Следующее пишущее поручение пойдёт сюда' },
  readOnly: { kind: 'taker', tone: 'accent', label: 'Берёт на чтение', title: 'Следующее поручение на чтение пойдёт сюда' },
};

/**
 * The role of every card in the queue: who takes the next task, who is skipped and why.
 * cards: [{ executor, source, state, quota }] in queue order. Returns Map(executorId → role).
 */
export function cardRoles(cards, { preview, enabled = true, resetOf = () => '' } = {}) {
  const roles = new Map();
  if (!enabled) return roles;

  // Without a core preview (tests, an old main process) the first ready card stands in.
  if (preview === undefined) {
    const taker = cards.find((card) => card.state?.kind === 'ready' && card.executor.off !== true);
    for (const card of cards) {
      const role = card === taker ? TAKES.all : localProblem(card);
      if (role) roles.set(card.executor.id, role);
    }
    return roles;
  }
  // While the core is asked, or when it failed, nobody is named the taker.
  if (preview === null || previewError(preview)) {
    for (const card of cards) {
      const role = preview === null ? (card.executor.off === true || card.source?.off === true ? localProblem(card) : null) : localProblem(card);
      if (role) roles.set(card.executor.id, role);
    }
    return roles;
  }
  const usable = preview;

  const writer = usable.writers.ok ? usable.writers.executor : null;
  const reader = usable.readOnly.ok ? usable.readOnly.executor : null;
  const skips = new Map();
  for (const skip of [...(usable.writers.skipped || []), ...(usable.readOnly.skipped || [])]) {
    if (!skips.has(skip.executor)) skips.set(skip.executor, []);
    skips.get(skip.executor).push(skip);
  }
  for (const card of cards) {
    const id = card.executor.id;
    let role = null;
    if (id === writer && id === reader) role = TAKES.all;
    else if (id === writer) role = TAKES.writers;
    else if (id === reader) role = TAKES.readOnly;
    else role = previewProblem(skips.get(id) || [], resetOf) || localProblem(card);
    if (role) roles.set(id, role);
  }
  return roles;
}

function who(card, catalog, model) {
  if (!card) return null;
  const { executor, source } = card;
  return {
    id: executor.id,
    modelId: model || executor.model,
    agent: executor.agent,
    model: modelLabel(model || executor.model, catalog),
    via: [agentLabel(executor.agent, catalog), source?.name || source?.id].filter(Boolean).join(' · '),
  };
}

function skipLine(card, role, catalog) {
  const name = [modelLabel(card.executor.model, catalog), card.source?.name].filter(Boolean).join(' · ');
  return `${name} — ${role.label.charAt(0).toLowerCase()}${role.label.slice(1)}`;
}

function nearestReset(preview, byId, catalog, resetOf) {
  let soonest = null;
  for (const skip of preview ? [...preview.writers.skipped || [], ...preview.readOnly.skipped || []] : []) {
    const at = Date.parse(skip.resetsAt);
    if (Number.isFinite(at) && (!soonest || at < soonest.at)) soonest = { at, skip };
  }
  const reset = soonest && resetOf(soonest.skip.resetsAt);
  if (!reset) return '';
  const card = byId.get(soonest.skip.executor);
  const name = card ? card.source?.name || modelLabel(card.executor.model, catalog) : soonest.skip.executor;
  return `${name}, ${reset}`;
}

const NOTES = {
  lead: 'Так пойдёт поручение без подходящих тегов. По тегам ведущий может отдать его другой модели.',
  local: 'Так пойдёт поручение без подходящих тегов. По тегам локальная модель может отдать его другой модели.',
};

/**
 * The headline above the queue. tone: default | warn | danger.
 * lines: who takes tasks; skipped: why the cards above them do not; note: what tag mode changes.
 */
export function routeSummary(cards, roles, {
  preview, enabled = true, leads = 1, mode = 'priority', catalog, statusPending = false, statusError = '',
  resetOf = () => '',
} = {}) {
  const say = (tone, text, extra = {}) => ({ tone, lines: [], skipped: [], text, ...extra });
  if (!enabled) return say('warn', 'Субагенты выключены: поручения выполняет сам ведущий агент.');
  if (!cards.length) return say('warn', 'Добавьте первую карточку: агент, модель и аккаунт.');
  if (!leads) return say('warn', 'Поручения раздавать некому: ведущий агент выключен.');
  if (statusPending) return say('default', 'Проверяю лимиты аккаунтов…', { pending: true });
  if (statusError) return say('warn', `Не удалось прочитать лимиты: ${statusError}. Повторяю каждые 15 с.`);
  if (preview === null) return say('default', 'Проверяю, кто возьмёт задачу…', { pending: true });
  const failure = previewError(preview);
  if (failure) return say('warn', `Маршрут не проверен: ${failure}.`);

  const byId = new Map(cards.map((card) => [card.executor.id, card]));
  const takers = cards.filter((card) => roles.get(card.executor.id)?.kind === 'taker');
  const usable = preview || null;
  const lines = [];
  if (usable) {
    const writer = usable.writers.ok ? byId.get(usable.writers.executor) : null;
    const reader = usable.readOnly.ok ? byId.get(usable.readOnly.executor) : null;
    if (writer && reader && writer === reader) {
      lines.push({ label: 'Задачи берёт', ...who(writer, catalog, usable.writers.model) });
    } else {
      if (writer) lines.push({ label: reader ? 'Пишущие задачи берёт' : 'Задачи берёт', ...who(writer, catalog, usable.writers.model) });
      if (reader) lines.push({ label: writer ? 'На чтение —' : 'Задачи на чтение берёт', ...who(reader, catalog, usable.readOnly.model) });
    }
  } else if (takers[0]) {
    lines.push({ label: 'Задачи берёт', ...who(takers[0], catalog) });
  }

  const first = lines.length ? cards.findIndex((card) => card.executor.id === lines[0].id) : cards.length;
  const above = cards.slice(0, first < 0 ? cards.length : first);
  const skipped = above
    .map((card) => [card, roles.get(card.executor.id)])
    .filter(([, role]) => role?.kind === 'problem')
    .map(([card, role]) => skipLine(card, role, catalog));

  let tone = 'default';
  let gap = '';
  if (!lines.length) {
    tone = 'danger';
    const soonest = nearestReset(usable, byId, catalog, resetOf);
    gap = soonest ? `Сейчас задачу взять некому. Ближайший сброс: ${soonest}.` : 'Сейчас задачу взять некому.';
  } else if (usable && !usable.writers.ok) {
    tone = 'warn';
    gap = 'Пишущую задачу взять некому.';
  } else if (usable && !usable.readOnly.ok) {
    tone = 'warn';
    gap = 'Задачу на чтение взять некому.';
  }

  const note = lines.length && NOTES[mode] ? NOTES[mode] : '';
  const text = [
    ...lines.map((line) => `${line.label} ${line.model} · ${line.via}.`),
    gap,
    ...skipped.map((line) => `${line}.`),
  ].filter(Boolean).join(' ');
  return { tone, lines, skipped, gap, note, text };
}
