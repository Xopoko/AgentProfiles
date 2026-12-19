// What the queue says about the next task. The core's route preview is the truth; until it
// answers, the window's own reading of the limits stands in for it.
import { agentLabel, liveModelLabel, modelLabel } from './catalog.js';
import { formatTimeHM } from './format.js';
import { resetAt } from './limits.js';
import { REASONS } from './reasons.js';
import { locale, t } from '../i18n/index.js';

// Reasons a card can be passed over, worded by the shared dictionary.
const PROBLEMS = new Set([
  'source-exhausted', 'model-exhausted', 'agent-missing', 'missing-source', 'unsupported-agent', 'unsupported-source',
  'gateway-down', 'source-unavailable', 'reserve-threshold', 'reserve-unknown', 'executor-off', 'source-off',
]);

const LOCAL = {
  reserved: 'reserve-threshold',
  offline: 'source-unavailable',
};

// With read-only file access every task reads, so a card for writing tasks never gets one.
const noWriters = () => ({
  kind: 'problem',
  reason: 'tasks-mismatch',
  rank: 6,
  tone: 'warn',
  label: t('runs.takesNone'),
  title: t('runs.takesNoneTitle'),
});

const nextRole = () => ({ kind: 'next', tone: 'muted', label: t('runs.next'), title: t('runs.nextTitle') });

const lower = (text) => `${text.charAt(0).toLocaleLowerCase(locale())}${text.slice(1)}`;

function problem(reason, { reset = '', title, estimated = false } = {}) {
  if (!PROBLEMS.has(reason)) return null;
  const info = REASONS[reason];
  const role = { kind: info.off ? 'off' : 'problem', reason, rank: info.rank, tone: info.tone, label: info.label, title: title || info.text };
  if (reason !== 'source-exhausted' && reason !== 'model-exhausted') return role;
  // A guessed reset is when the runner looks again, not when the limit comes back.
  if (estimated) {
    return {
      ...role,
      label: t('runs.limitReached'),
      note: reset ? t('runs.checkAt', { at: resetAt(reset) }) : '',
      title: reset ? t('runs.resetUnknownCheckAt', { at: resetAt(reset) }) : t('runs.resetUnknown'),
      say: reset ? t('runs.limitReachedCheckAt', { at: resetAt(reset) }) : t('runs.limitReachedInline'),
    };
  }
  // A model's own limit leaves the account's bars green: the label says whose limit it is.
  if (reason === 'model-exhausted') {
    return {
      ...role,
      label: t('runs.modelLimit'),
      note: reset ? t('runs.until', { reset }) : '',
      say: reset ? t('runs.modelLimitUntil', { reset }) : t('runs.modelLimitReached'),
    };
  }
  return { ...role, label: reset ? t('runs.limitUntil', { reset }) : t('runs.limitReached') };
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
  if (!preview.writers || !preview.readOnly) return t('runs.noAnswer');
  const failed = [preview.writers, preview.readOnly].find((plan) => plan.reason === 'error');
  return failed ? String(failed?.error || t('runs.noAnswer')) : '';
}

function localProblem(card, { readOnlyAccess = false } = {}) {
  const { executor, source, state, quota } = card;
  if (executor.off === true) return problem('executor-off');
  if (source?.off === true) return problem('source-off');
  if (!source) return problem('missing-source');
  if (readOnlyAccess && executor.tasks === 'writers') return noWriters();
  if (state?.kind === 'exhausted') {
    const reason = state.reason === 'model-exhausted' ? 'model-exhausted' : 'source-exhausted';
    return problem(reason, { reset: exhaustedReset(quota), title: state.title, estimated: state.estimated });
  }
  // The account's reading says why (in the limits column); the badge says what follows.
  if (state?.kind === 'blocked') {
    return { kind: 'problem', reason: state.problem, rank: 3, tone: 'danger', label: t('runs.wontStart'), title: state.title, say: lower(state.label) };
  }
  if (state?.kind === 'reserved' && state.title) return problem('reserve-threshold', { title: state.title });
  if (state?.kind === 'unavailable' && !state.reason) {
    const label = state.label || t('queue.stateUnavailable');
    return { kind: 'problem', rank: 3, tone: state.tone, label, title: state.title, say: lower(state.title || label) };
  }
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

const taker = (label, title) => ({ kind: 'taker', tone: 'accent', label, title });

// Built on every call, so the words follow the language of the window.
function takerRoles(mode) {
  if (mode === 'priority') {
    return {
      all: taker(t('runs.takesAll'), t('runs.takesAllTitle')),
      writers: taker(t('runs.takesWriters'), t('runs.takesWritersTitle')),
      readOnly: taker(t('runs.takesReadOnly'), t('runs.takesReadOnlyTitle')),
    };
  }
  return {
    all: taker(t('runs.defaultAll'), mode === 'smart' ? t('runs.defaultSmartTitle') : t('runs.defaultAllTitle')),
    writers: taker(t('runs.forWriting'), t('runs.defaultWritersTitle')),
    readOnly: taker(t('runs.forReading'), t('runs.defaultReadOnlyTitle')),
  };
}

/**
 * The role of every card in the queue: who takes the next task, who comes next, who is
 * skipped and why. cards: [{ executor, source, state, quota }] in queue order.
 * readOnlyAccess: the scheme's file access is read-only. Returns Map(executorId → role).
 */
export function cardRoles(cards, { preview, enabled = true, resetOf = () => '', readOnlyAccess = false, mode = 'priority' } = {}) {
  const roles = new Map();
  if (!enabled) return roles;
  const local = (card) => localProblem(card, { readOnlyAccess });
  const takes = takerRoles(mode);

  // Without a core preview (tests, an old main process) the first ready card stands in.
  if (preview === undefined) {
    const first = cards.find((card) => card.state?.kind === 'ready' && card.executor.off !== true && !local(card));
    for (const card of cards) {
      const role = card === first ? takes.all : local(card);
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
    else if (readOnlyAccess && mismatched(writers, id) && mismatched(readOnly, id)) role = noWriters();
    else role = previewProblem(skips.get(id) || [], resetOf) || (mode === 'priority' && next.has(id) ? nextRole() : local(card));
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
  return t('runs.skipLine', { card: cardTitle(card, catalog), reason: role.say || lower(role.label) });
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

// Catalog keys of the sentences about the next taker, by the kind of tasks.
const NEXT_KEYS = {
  all: { none: 'runs.nobodyNext', noneUntil: 'runs.nobodyNextUntil', after: 'runs.nextAfter', then: 'runs.nextThen' },
  writers: {
    none: 'runs.nobodyNextWriters', noneUntil: 'runs.nobodyNextWritersUntil', after: 'runs.nextWritersAfter', then: 'runs.nextWritersThen',
  },
  readOnly: {
    none: 'runs.nobodyNextReadOnly', noneUntil: 'runs.nobodyNextReadOnlyUntil', after: 'runs.nextReadOnlyAfter', then: 'runs.nextReadOnlyThen',
  },
};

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
  const sentence = (plan, kind) => {
    const keys = NEXT_KEYS[kind];
    if (!plan.next.ok) {
      const reset = resetOf(plan.next.takerResetsAt ?? plan.takerResetsAt);
      return reset ? t(keys.noneUntil, { reset }) : t(keys.none);
    }
    return account(plan) ? t(keys.after, { account: account(plan), name: name(plan.next) }) : t(keys.then, { name: name(plan.next) });
  };
  if (plans.length === 1) {
    const other = plans[0] === writers ? readOnly : writers;
    const kind = !other.ok ? 'all' : plans[0] === writers ? 'writers' : 'readOnly';
    return [sentence(plans[0], kind)];
  }
  const sameTaker = writers.executor === readOnly.executor;
  const outcome = (plan) => (plan.next.ok ? plan.next.executor : '');
  if (sameTaker && outcome(writers) === outcome(readOnly)) return [sentence(writers, 'all')];
  if (sameTaker && writers.next.ok && readOnly.next.ok) {
    const names = { writer: name(writers.next), reader: name(readOnly.next) };
    return [account(writers) ? t('runs.nextSplitAfter', { account: account(writers), ...names }) : t('runs.nextSplitThen', names)];
  }
  return [sentence(writers, 'writers'), sentence(readOnly, 'readOnly')];
}

// A lead that cannot hand tasks to the queue, from the core's view of its bridge.
function leadGaps(leads, services) {
  const gaps = new Map();
  const mod = services?.claudeMod;
  if (leads.some((lead) => lead.agent === 'claude-code') && mod && typeof mod === 'object') {
    if (mod.installed === false) gaps.set('claude-code', t('runs.claudeModMissing'));
    else if (mod.enabled === false) gaps.set('claude-code', t('runs.claudeModOff'));
  }
  const bridge = services?.codexBridge;
  if (leads.some((lead) => lead.agent === 'codex') && bridge && typeof bridge === 'object' && bridge.configured === false) {
    gaps.set('codex', t('runs.codexUnlinked'));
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
    ? t('runs.staleData', { time: formatTimeHM(Number(statusStale.at)) })
    : '';
  const say = (tone, text, extra = {}) => ({
    tone: stale && tone === 'default' ? 'warn' : tone, lines: [], next: [], skipped: [], warnings: stale ? [stale] : [], text, ...extra,
  });
  // A switched-off app routes nothing: no taker, no next card, no skipped ones.
  if (appOff) return { ...say('warn', t('catalog.app.offRoute')), warnings: [] };
  if (!enabled) return say('warn', t('runs.subagentsOff'));
  if (!cards.length) return say('default', t('runs.addFirst'));
  if (!leads.length) return say('warn', t('runs.noLead'));
  const gaps = leadGaps(leads, services);
  if (gaps.size === leads.length) return say('warn', [...gaps.values()].join(' '));
  if (statusPending) return say('default', t('runs.checkingLimits'), { pending: true });
  if (statusError) return say('warn', t('runs.limitsFailed', { error: statusError }));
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
      return say('default', t('runs.checkingRoute'), { pending: true });
    }
  }
  const failure = previewError(preview);
  if (failure) return say('warn', t('runs.routeFailed', { error: failure }));

  const takers = cards.filter((card) => roles.get(card.executor.id)?.kind === 'taker');
  const usable = pending ? previousPreview : preview;
  const lines = [];
  const byTags = mode !== 'priority';
  const standard = byTags ? t('runs.defaultSubagent') : t('runs.takenBy');
  if (usable) {
    const writer = usable.writers.ok ? byId.get(usable.writers.executor) : null;
    const reader = usable.readOnly.ok ? byId.get(usable.readOnly.executor) : null;
    if (writer && reader && writer === reader) {
      lines.push({ label: standard, ...who(writer, catalog, usable.writers.model) });
    } else {
      const writeLabel = byTags ? t('runs.defaultForWriting') : t('runs.forWriting');
      const readLabel = byTags ? t('runs.defaultForReading') : t('runs.forReading');
      if (writer) lines.push({ label: writeLabel, ...who(writer, catalog, usable.writers.model) });
      if (reader) lines.push({ label: readLabel, ...who(reader, catalog, usable.readOnly.model) });
    }
  } else if (takers[0]) {
    lines.push({ label: standard, ...who(takers[0], catalog) });
  }

  if (pending) return say('default', t('runs.checkingRoute'), { pending, lines });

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
    gap = soonest ? t('runs.nobodyNowReset', { reset: soonest }) : t('runs.nobodyNow');
  } else if (usable && !usable.writers.ok) {
    tone = 'warn';
    gap = t('runs.nobodyWriters');
  } else if (usable && !usable.readOnly.ok) {
    tone = 'warn';
    gap = t('runs.nobodyReadOnly');
  }

  // The core does not know that an account needs a login: the taker would fail at start.
  const broken = lines
    .map((line) => byId.get(line.id))
    .filter((card, index, list) => card?.state?.kind === 'blocked' && list.indexOf(card) === index)
    .map((card) => t('runs.blockedCard', { card: cardTitle(card, catalog), reason: lower(card.state.label) }));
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
