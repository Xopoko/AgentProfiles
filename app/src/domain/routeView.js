// What the queue says about the next task. The core's route preview is the truth; until it
// answers, the window's own reading of the limits stands in for it.
import { agentLabel, liveModelLabel, modelLabel } from './catalog.js';
import { formatTimeHM } from './format.js';
import { resetAt } from './limits.js';
import { REASONS } from './reasons.js';
import { APP_OFF_ROUTE } from './appSwitch.js';

// Reasons a card can be passed over, worded by the shared dictionary.
const PROBLEMS = Object.fromEntries([
  'source-exhausted', 'model-exhausted', 'agent-missing', 'missing-source', 'unsupported-agent', 'unsupported-source',
  'gateway-down', 'source-unavailable', 'reserve-threshold', 'reserve-unknown', 'executor-off', 'source-off',
].map((reason) => {
  const { rank, tone, label, text, off } = REASONS[reason];
  return [reason, { rank, tone, label, title: text, off }];
}));

const LOCAL = {
  reserved: 'reserve-threshold',
  offline: 'source-unavailable',
  unavailable: 'unsupported-agent',
};

// With file access «Только чтение» every task reads, so a card for writing tasks never gets one.
const NO_WRITERS = {
  kind: 'problem',
  reason: 'tasks-mismatch',
  rank: 6,
  tone: 'warn',
  label: 'Не берёт задачи',
  title: 'Права на файлы — «Только чтение»: пишущих поручений не будет',
};

const NEXT = { kind: 'next', tone: 'muted', label: 'Следующий', title: 'Возьмёт задачи, когда у берущего субагента кончится лимит' };

const lower = (text) => `${text.charAt(0).toLowerCase()}${text.slice(1)}`;

function problem(reason, { reset = '', title, estimated = false } = {}) {
  const info = PROBLEMS[reason];
  if (!info) return null;
  const role = { kind: info.off ? 'off' : 'problem', reason, rank: info.rank, tone: info.tone, label: info.label, title: title || info.title };
  if (reason !== 'source-exhausted' && reason !== 'model-exhausted') return role;
  // A guessed reset is when the runner looks again, not when the limit comes back.
  if (estimated) {
    return {
      ...role,
      label: 'Лимит исчерпан',
      note: reset ? `проверю ${resetAt(reset)}` : '',
      title: reset ? `Время сброса неизвестно, проверю ${resetAt(reset)}` : 'Время сброса неизвестно',
      say: reset ? `лимит исчерпан, проверю ${resetAt(reset)}` : 'лимит исчерпан',
    };
  }
  // A model's own limit leaves the account's bars green: the label says whose limit it is.
  if (reason === 'model-exhausted') {
    return { ...role, label: 'Лимит модели', note: reset ? `до ${reset}` : '', say: reset ? `лимит модели до ${reset}` : 'лимит модели исчерпан' };
  }
  return { ...role, label: reset ? `Лимит до ${reset}` : 'Лимит исчерпан' };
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
  if (!preview.writers || !preview.readOnly) return 'нет ответа';
  const failed = [preview.writers, preview.readOnly].find((plan) => plan.reason === 'error');
  return failed ? String(failed?.error || 'нет ответа') : '';
}

function localProblem(card, { readOnlyAccess = false } = {}) {
  const { executor, source, state, quota } = card;
  if (executor.off === true) return problem('executor-off');
  if (source?.off === true) return problem('source-off');
  if (!source) return problem('missing-source');
  if (readOnlyAccess && executor.tasks === 'writers') return NO_WRITERS;
  if (state?.kind === 'exhausted') {
    const reason = state.reason === 'model-exhausted' ? 'model-exhausted' : 'source-exhausted';
    return problem(reason, { reset: exhaustedReset(quota), title: state.title, estimated: state.estimated });
  }
  // The account's reading says why (in the limits column); the badge says what follows.
  if (state?.kind === 'blocked') {
    return { kind: 'problem', reason: state.problem, rank: 3, tone: 'danger', label: 'Не запустится', title: state.title, say: lower(state.label) };
  }
  if (state?.kind === 'reserved' && state.title) return problem('reserve-threshold', { title: state.title });
  const reason = state?.reason || LOCAL[state?.kind];
  return reason ? problem(reason, { title: state.title }) : null;
}

function previewProblem(skips, resetOf) {
  let worst = null;
  for (const skip of skips) {
    if (skip.reason === 'tasks-mismatch') continue;
    const estimated = skip.estimated === true;
    const found = problem(skip.reason, { reset: resetOf(skip.resetsAt, estimated), estimated });
    if (found && (!worst || found.rank < worst.rank)) worst = found;
  }
  return worst;
}

const TAKES = {
  all: { kind: 'taker', tone: 'accent', label: 'Берёт задачи', title: 'Следующее поручение пойдёт сюда' },
  writers: { kind: 'taker', tone: 'accent', label: 'Берёт пишущие', title: 'Следующее пишущее поручение пойдёт сюда' },
  readOnly: { kind: 'taker', tone: 'accent', label: 'Берёт на чтение', title: 'Следующее поручение на чтение пойдёт сюда' },
};

const DEFAULTS = {
  all: { kind: 'taker', tone: 'accent', label: 'По умолчанию', title: 'Первый в очереди, если нет подходящих тегов или несколько моделей подходят одинаково' },
  writers: { kind: 'taker', tone: 'accent', label: 'Для записи', title: 'По умолчанию для задач с изменениями' },
  readOnly: { kind: 'taker', tone: 'accent', label: 'Для чтения', title: 'По умолчанию для задач на чтение' },
};

const SMART_DEFAULTS = {
  ...DEFAULTS,
  all: { ...DEFAULTS.all, title: 'Возьмёт задачу, если Primary Agent не выбрал модель или выбранная недоступна' },
};

/**
 * The role of every card in the queue: who takes the next task, who comes next, who is
 * skipped and why. cards: [{ executor, source, state, quota }] in queue order.
 * readOnlyAccess: the scheme's file access is «Только чтение». Returns Map(executorId → role).
 */
export function cardRoles(cards, { preview, enabled = true, resetOf = () => '', readOnlyAccess = false, mode = 'priority' } = {}) {
  const roles = new Map();
  if (!enabled) return roles;
  const local = (card) => localProblem(card, { readOnlyAccess });
  const takes = mode === 'priority' ? TAKES : mode === 'smart' ? SMART_DEFAULTS : DEFAULTS;

  // Without a core preview (tests, an old main process) the first ready card stands in.
  if (preview === undefined) {
    const taker = cards.find((card) => card.state?.kind === 'ready' && card.executor.off !== true && !local(card));
    for (const card of cards) {
      const role = card === taker ? takes.all : local(card);
      if (role) roles.set(card.executor.id, role);
    }
    return roles;
  }
  // While the core is asked, or when it failed, nobody is named the taker.
  if (preview === null || previewError(preview)) {
    for (const card of cards) {
      const role = preview === null ? (card.executor.off === true || card.source?.off === true ? local(card) : null) : local(card);
      if (role) roles.set(card.executor.id, role);
    }
    return roles;
  }

  const { writers, readOnly } = preview;
  const writer = writers.ok ? writers.executor : null;
  const reader = readOnly.ok ? readOnly.executor : null;
  const skips = new Map();
  for (const skip of [...(writers.skipped || []), ...(readOnly.skipped || [])]) {
    if (!skips.has(skip.executor)) skips.set(skip.executor, []);
    skips.get(skip.executor).push(skip);
  }
  const mismatched = (plan, id) => (plan.skipped || []).some((skip) => skip.executor === id && skip.reason === 'tasks-mismatch');
  const next = new Set([writers, readOnly].map((plan) => (plan.ok && plan.next?.ok ? plan.next.executor : null)).filter(Boolean));
  for (const card of cards) {
    const id = card.executor.id;
    let role = null;
    if (id === writer && id === reader) role = takes.all;
    else if (id === writer) role = takes.writers;
    else if (id === reader) role = takes.readOnly;
    else if (readOnlyAccess && mismatched(writers, id) && mismatched(readOnly, id)) role = NO_WRITERS;
    else role = previewProblem(skips.get(id) || [], resetOf) || (mode === 'priority' && next.has(id) ? NEXT : local(card));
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
    model: liveModelLabel(model || executor.model, catalog, card.reading),
    via: [agentLabel(executor.agent, catalog), source?.name || source?.id].filter(Boolean).join(' · '),
  };
}

function cardTitle(card, catalog, model) {
  return [liveModelLabel(model || card.executor.model, catalog, card.reading), card.source?.name || card.source?.id].filter(Boolean).join(' · ');
}

function skipLine(card, role, catalog) {
  return `${cardTitle(card, catalog)} — ${role.say || lower(role.label)}`;
}

function nearestReset(preview, byId, catalog, resetOf) {
  let soonest = null;
  for (const skip of preview ? [...preview.writers.skipped || [], ...preview.readOnly.skipped || []] : []) {
    const time = Date.parse(skip.resetsAt);
    if (skip.estimated !== true && Number.isFinite(time) && (!soonest || time < soonest.time)) soonest = { time, skip };
  }
  const reset = soonest && resetOf(soonest.skip.resetsAt);
  if (!reset) return '';
  const card = byId.get(soonest.skip.executor);
  const name = card ? card.source?.name || modelLabel(card.executor.model, catalog) : soonest.skip.executor;
  return `${name}, ${reset}`;
}

// Who takes over when the taker's account runs out: the core's `next` of each plan.
function nextLines(preview, byId, catalog, resetOf) {
  const { writers, readOnly } = preview;
  const plans = [writers, readOnly].filter((plan) => plan.ok && plan.next && typeof plan.next === 'object');
  if (!plans.length) return [];
  const name = (next) => {
    const card = byId.get(next.executor);
    return card ? cardTitle(card, catalog, next.model) : modelLabel(next.model, catalog);
  };
  const account = (plan) => {
    const card = byId.get(plan.executor);
    return card?.source?.name || card?.source?.id || '';
  };
  const sentence = (plan, label) => {
    if (!plan.next.ok) {
      const reset = resetOf(plan.next.takerResetsAt ?? plan.takerResetsAt);
      const whom = label === 'задачи' ? 'брать некому' : `брать ${label} некому`;
      return reset ? `Дальше ${whom} до ${reset}.` : `Дальше ${whom}.`;
    }
    const when = account(plan) ? `Когда у ${account(plan)} кончится лимит, ` : 'Дальше ';
    return `${when}${label} возьмёт ${name(plan.next)}.`;
  };
  if (plans.length === 1) {
    const other = plans[0] === writers ? readOnly : writers;
    const label = !other.ok ? 'задачи' : plans[0] === writers ? 'пишущие задачи' : 'задачи на чтение';
    return [sentence(plans[0], label)];
  }
  const sameTaker = writers.executor === readOnly.executor;
  const outcome = (plan) => (plan.next.ok ? plan.next.executor : '');
  if (sameTaker && outcome(writers) === outcome(readOnly)) return [sentence(writers, 'задачи')];
  if (sameTaker && writers.next.ok && readOnly.next.ok) {
    return [`${sentence(writers, 'пишущие задачи').slice(0, -1)}, на чтение — ${name(readOnly.next)}.`];
  }
  return [sentence(writers, 'пишущие задачи'), sentence(readOnly, 'задачи на чтение')];
}

// A lead that cannot hand tasks to the queue, from the core's view of its bridge.
function leadGaps(leads, services) {
  const gaps = new Map();
  const mod = services?.claudeMod;
  if (leads.some((lead) => lead.agent === 'claude-code') && mod && typeof mod === 'object') {
    if (mod.installed === false) gaps.set('claude-code', 'В Claude Code не установлен мод субагентов: Claude Code выполняет поручения сам.');
    else if (mod.enabled === false) gaps.set('claude-code', 'Мод субагентов в Claude Code выключен: Claude Code выполняет поручения сам.');
  }
  const bridge = services?.codexBridge;
  if (leads.some((lead) => lead.agent === 'codex') && bridge && typeof bridge === 'object' && bridge.configured === false) {
    gaps.set('codex', 'Codex не подключён к очереди: Codex выполняет поручения сам.');
  }
  return gaps;
}

/**
 * The headline above the queue. tone: default | warn | danger.
 * lines: who takes tasks; next: who takes over when their limit runs out; skipped: why the
 * cards above them do not; warnings: leads cut off from the queue and old data; note: what
 * tag mode changes. leads: the switched-on lead agents, [{ agent }].
 */
export function routeSummary(cards, roles, {
  preview, previousPreview, enabled = true, appOff = false, leads = [], mode = 'priority', catalog, statusPending = false, statusError = '',
  statusStale = null, services, readOnlyAccess = false, resetOf = () => '',
} = {}) {
  const stale = statusStale && Number.isFinite(Number(statusStale.at))
    ? `Данные на ${formatTimeHM(Number(statusStale.at))}: обновить не удалось.`
    : '';
  const say = (tone, text, extra = {}) => ({
    tone: stale && tone === 'default' ? 'warn' : tone, lines: [], next: [], skipped: [], warnings: stale ? [stale] : [], text, ...extra,
  });
  // A switched-off app routes nothing: no taker, no next card, no skipped ones.
  if (appOff) return { ...say('warn', APP_OFF_ROUTE), warnings: [] };
  if (!enabled) return say('warn', 'Субагенты выключены: поручения выполняет сам Primary Agent.');
  if (!cards.length) return say('default', 'Добавьте первого субагента: агент, модель и аккаунт.');
  if (!leads.length) return say('warn', 'Поручения раздавать некому: Primary Agent выключен.');
  const gaps = leadGaps(leads, services);
  if (gaps.size === leads.length) return say('warn', [...gaps.values()].join(' '));
  if (statusPending) return say('default', 'Проверяю лимиты аккаунтов…', { pending: true });
  if (statusError) return say('warn', `Не удалось прочитать лимиты: ${statusError}. Повторяю каждые 15 с.`);
  const byId = new Map(cards.map((card) => [card.executor.id, card]));
  const pending = preview === null;
  if (pending) {
    const stillReady = (plan, readOnly) => {
      if (!plan.ok) return true;
      const card = byId.get(plan.executor);
      return card?.state?.kind === 'ready' && !localProblem(card, { readOnlyAccess })
        && card.executor.tasks !== (readOnly ? 'writers' : 'read-only')
        && (!plan.source || plan.source === card.executor.source)
        && (!plan.model || plan.model === card.executor.model);
    };
    if (!previousPreview || previewError(previousPreview)
      || (!previousPreview.writers.ok && !previousPreview.readOnly.ok)
      || !stillReady(previousPreview.writers, readOnlyAccess) || !stillReady(previousPreview.readOnly, true)) {
      return say('default', 'Проверяю, кто возьмёт задачу…', { pending: true });
    }
  }
  const failure = previewError(preview);
  if (failure) return say('warn', `Маршрут не проверен: ${failure}.`);

  const takers = cards.filter((card) => roles.get(card.executor.id)?.kind === 'taker');
  const usable = pending ? previousPreview : preview;
  const lines = [];
  const byTags = mode !== 'priority';
  const standard = mode === 'smart' ? 'Если Primary Agent не выбрал модель —' : byTags ? 'Если теги не подошли —' : 'Задачи берёт';
  if (usable) {
    const writer = usable.writers.ok ? byId.get(usable.writers.executor) : null;
    const reader = usable.readOnly.ok ? byId.get(usable.readOnly.executor) : null;
    if (writer && reader && writer === reader) {
      lines.push({ label: standard, ...who(writer, catalog, usable.writers.model) });
    } else {
      const writeLabel = byTags ? 'По умолчанию для записи —' : reader ? 'Пишущие задачи берёт' : standard;
      const readLabel = byTags ? 'По умолчанию для чтения —' : writer ? 'На чтение —' : 'Задачи на чтение берёт';
      if (writer) lines.push({ label: writeLabel, ...who(writer, catalog, usable.writers.model) });
      if (reader) lines.push({ label: readLabel, ...who(reader, catalog, usable.readOnly.model) });
    }
  } else if (takers[0]) {
    lines.push({ label: standard, ...who(takers[0], catalog) });
  }

  if (pending) return say('default', 'Проверяю, кто возьмёт задачу…', { pending, lines });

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

  // The core does not know that an account needs a login: the taker would fail at start.
  const broken = lines
    .map((line) => byId.get(line.id))
    .filter((card, index, list) => card?.state?.kind === 'blocked' && list.indexOf(card) === index)
    .map((card) => `${cardTitle(card, catalog)} — ${lower(card.state.label)}: задачи не запустятся.`);
  const warnings = [...broken, ...gaps.values(), ...(stale ? [stale] : [])];
  if ((broken.length || stale) && tone === 'default') tone = 'warn';

  const next = usable && lines.length && !byTags ? nextLines(usable, byId, catalog, resetOf) : [];
  const text = [
    ...lines.map((line) => `${line.label} ${line.model} · ${line.via}.`),
    gap,
    ...next,
    ...skipped.map((line) => `${line}.`),
    ...warnings,
  ].filter(Boolean).join(' ');
  return { tone, lines, next, skipped, warnings, gap, text };
}
