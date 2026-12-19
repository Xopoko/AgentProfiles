// Субагенты идут одной очередью. Порядок карточек хранится в уровнях схемы
// (одна карточка на уровень) и повторяется в приоритете моделей автовыбора,
// поэтому оба маршрутизатора читают ту же очередь, что видит человек.
import { makeUniqueId, resolveModelAlias } from './catalog.js';
import { mergeProfiles } from './selection.js';

const isObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
// Псевдоним (opus) и id из каталога — одна модель, как в маршрутизаторе.
const modelKey = (model) => resolveModelAlias(String(model ?? '')).toLowerCase();

export const MODES = ['lead', 'smart', 'local', 'priority'];

export function queueExecutors(scheme) {
  const list = [];
  for (const level of Array.isArray(scheme?.subagents?.levels) ? scheme.subagents.levels : []) {
    for (const executor of Array.isArray(level?.executors) ? level.executors : []) {
      if (isObject(executor) && typeof executor.id === 'string') list.push(executor);
    }
  }
  return list;
}

export function isRouted(scheme, executor) {
  if (!executor || executor.off === true) return false;
  return !(scheme?.sources || []).some((source) => source?.id === executor.source && source.off === true);
}

export function routeMode(scheme) {
  const mode = scheme?.rules?.selection?.mode;
  return MODES.includes(mode) ? mode : 'priority';
}

// Автовыбор сначала берёт модель (по умолчанию, затем по приоритету),
// а уже потом её аккаунты по порядку уровней.
function routingOrder(scheme, list) {
  const selection = scheme?.rules?.selection;
  if (!isObject(selection)) return list;
  const rank = new Map();
  const add = (model) => {
    const key = modelKey(model);
    if (key && !rank.has(key)) rank.set(key, rank.size);
  };
  if (selection.mode !== 'priority') add(selection.fallback);
  for (const profile of Array.isArray(selection.models) ? selection.models : []) add(profile?.model);
  return list
    .map((executor, index) => ({ executor, index, rank: rank.get(modelKey(executor.model)) ?? Infinity }))
    .sort((a, b) => a.rank - b.rank || a.index - b.index)
    .map((item) => item.executor);
}

// Выключенная карточка остаётся на своём месте: сохранённый порядок
// показывается, пока он совпадает с маршрутом для карточек, берущих задачи.
export function queueOrder(scheme) {
  const stored = queueExecutors(scheme);
  const routed = routingOrder(scheme, stored);
  const active = (list) => list.filter((executor) => isRouted(scheme, executor));
  const expected = active(routed);
  return active(stored).every((card, index) => card === expected[index]) ? stored : routed;
}

// Карточки одной модели стоят подряд: группа занимает место первой карточки.
export function groupByModel(list) {
  const groups = Map.groupBy(list, executor => modelKey(executor.model));
  return [...groups.values()].flat();
}

export function groupSpans(list) {
  const spans = [];
  list.forEach((executor, index) => {
    const key = modelKey(executor.model);
    const last = spans[spans.length - 1];
    if (last?.key === key) last.end = index;
    else spans.push({ key, start: index, end: index });
  });
  return spans;
}

// A file being repaired may have duplicate IDs. The UI can identify the
// actual row by reference. An ID from another caller still denotes the first.
function cardIndex(list, card) {
  return typeof card === 'string' ? list.findIndex(item => item.id === card) : list.indexOf(card);
}

// Перенос карточки на позицию slot (0…n, «перед строкой slot» исходного списка).
// Внутри своей группы меняется порядок аккаунтов, за её пределами переезжает
// вся группа, и только на границу другой группы.
export function moveCardTo(list, card, slot) {
  const from = cardIndex(list, card);
  if (from < 0) return list;
  const target = Math.max(0, Math.min(slot, list.length));
  if (target === from || target === from + 1) return list;
  const spans = groupSpans(list);
  const own = spans.find((span) => span.start <= from && from <= span.end);
  if (own.end > own.start && target >= own.start && target <= own.end + 1) {
    const next = list.slice();
    next.splice(from, 1);
    next.splice(target > from ? target - 1 : target, 0, list[from]);
    return next;
  }
  const group = list.slice(own.start, own.end + 1);
  const others = spans.filter((span) => span !== own);
  let boundary = list.length;
  let best = Infinity;
  for (const edge of [...others.map((span) => span.start), list.length]) {
    const distance = Math.abs(edge - target);
    if (distance < best) {
      best = distance;
      boundary = edge;
    }
  }
  const rest = list.toSpliced(own.start, group.length);
  const position = boundary > own.end ? boundary - group.length : boundary;
  return rest.toSpliced(position, 0, ...group);
}

// Шаг для клавиатуры и кнопок: внутри группы карточка меняется местами с
// соседней, у края группы вся группа обходит соседнюю.
export function stepCard(list, card, direction) {
  const index = cardIndex(list, card);
  if (index < 0) return list;
  const spans = groupSpans(list);
  const at = spans.findIndex((span) => span.start <= index && index <= span.end);
  const own = spans[at];
  if (direction < 0) {
    if (index > own.start) return moveCardTo(list, card, index - 1);
    const previous = spans[at - 1];
    return previous ? moveCardTo(list, card, previous.start) : list;
  }
  if (index < own.end) return moveCardTo(list, card, index + 2);
  const next = spans[at + 1];
  return next ? moveCardTo(list, card, next.end + 1) : list;
}

function syncSelection(scheme, ordered) {
  for (const name of ['selection', 'savedSelection']) {
    const selection = scheme.rules?.[name];
    if (!isObject(selection)) continue;
    const byKey = mergeProfiles(selection.models);
    const seen = new Set();
    const models = [];
    for (const executor of ordered) {
      const key = modelKey(executor.model);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      models.push(byKey.get(key) ?? { model: executor.model, tags: [], strong: '', avoid: '' });
    }
    for (const [key, profile] of byKey) if (!seen.has(key)) models.push(profile);
    selection.models = models;
    const first = ordered.find((executor) => isRouted(scheme, executor));
    if (first) selection.fallback = first.model;
  }
}

// A card without a usable id would drop out of the queue and the file on the next edit; it gets one.
function giveIds(list) {
  const taken = list.map((executor) => executor.id).filter((id) => typeof id === 'string' && id.trim());
  for (const executor of list) {
    if (typeof executor.id === 'string' && executor.id.trim()) continue;
    const base = typeof executor.id === 'number' ? String(executor.id)
      : [executor.agent, executor.source, executor.model].filter((part) => typeof part === 'string').join('-');
    executor.id = makeUniqueId(base || 'card', taken);
    taken.push(executor.id);
  }
}

// Записать порядок: одна карточка на уровень, приоритет моделей по первому
// появлению, модель по умолчанию — у первой включённой карточки.
// Cards are matched by place, so two cards sharing an id in the file keep their order.
export function applyQueueOrder(scheme, requested) {
  scheme.subagents = isObject(scheme.subagents) ? scheme.subagents : {};
  const levels = Array.isArray(scheme.subagents.levels) ? scheme.subagents.levels : [];
  const all = levels.flatMap((level) => (Array.isArray(level?.executors) ? level.executors.filter(isObject) : []));
  const remaining = new Set(all);
  const picked = [];
  // Edits pass IDs, drag and drop passes the cards themselves. Preserve the
  // order of repeated IDs in a file being repaired.
  let byId;
  for (const card of requested) {
    if (!isObject(card)) byId ??= Map.groupBy(all, item => item.id);
    const executor = isObject(card) ? card : byId.get(card)?.find(item => remaining.has(item));
    if (remaining.delete(executor)) picked.push(executor);
  }
  picked.push(...remaining);
  giveIds(picked);
  const ordered = groupByModel(picked);

  // Level keys the window does not know (a label, a note) stay with the level's first card.
  const kept = new Map();
  for (const level of levels) {
    if (!isObject(level)) continue;
    const rest = { ...level };
    delete rest.id;
    delete rest.executors;
    const first = (Array.isArray(level.executors) ? level.executors : []).find(isObject);
    if (first && Object.keys(rest).length) kept.set(first, rest);
  }
  const previous = levels.map((level) => (typeof level?.id === 'string' ? level.id : null));
  const used = new Set();
  const reserved = new Set(previous);
  scheme.subagents.levels = ordered.map((executor, index) => {
    let id = previous[index];
    if (!id || used.has(id)) {
      id = makeUniqueId('l' + (index + 1), reserved);
      reserved.add(id);
    }
    used.add(id);
    return { ...kept.get(executor), id, executors: [executor] };
  });
  syncSelection(scheme, ordered);
  return ordered;
}

// Режим меняет только способ выбора: видимый порядок карточек сохраняется.
// Order mode is the level route: the lead gets the rules by model again, while tags and
// notes wait in savedSelection.
export function setRouteMode(scheme, mode) {
  const order = queueOrder(scheme);
  scheme.rules = isObject(scheme.rules) ? scheme.rules : {};
  const current = scheme.rules.selection;
  if (mode === 'priority') {
    if (isObject(current)) {
      scheme.rules.savedSelection = current;
      delete scheme.rules.selection;
    }
  } else if (isObject(current)) {
    current.mode = mode;
  } else {
    const saved = scheme.rules.savedSelection;
    scheme.rules.selection = { useNotes: true, models: [], ...(isObject(saved) ? saved : {}), mode };
    delete scheme.rules.savedSelection;
  }
  applyQueueOrder(scheme, order);
}

export function setCardOff(scheme, id, off) {
  const order = queueOrder(scheme);
  const executor = queueExecutors(scheme).find((item) => item.id === id);
  if (!executor) return;
  if (off) executor.off = true;
  else delete executor.off;
  delete executor.pausedByModel;
  applyQueueOrder(scheme, order);
}

export function duplicateCard(scheme, id) {
  const order = queueOrder(scheme);
  const index = order.findIndex((executor) => executor.id === id);
  if (index < 0) return null;
  const copy = structuredClone(order[index]);
  copy.id = makeUniqueId(copy.id, order.map((executor) => executor.id));
  delete copy.pausedByModel;
  // Full access is confirmed for one card, a copy asks again.
  delete copy.bypassPermissions;
  scheme.subagents.levels.push({ id: makeUniqueId('l', []), executors: [copy] });
  order.splice(index + 1, 0, copy);
  applyQueueOrder(scheme, order);
  return copy.id;
}

// Deletes one card, the one the panel shows, even when the file repeats its id. Returns the
// new order so the edit does not rebuild it from the old ids.
export function deleteCard(scheme, id) {
  const target = queueExecutors(scheme).find((executor) => executor.id === id);
  const order = queueOrder(scheme).filter((executor) => executor !== target);
  for (const level of scheme.subagents?.levels || []) {
    if (Array.isArray(level?.executors)) level.executors = level.executors.filter((executor) => executor !== target);
  }
  return applyQueueOrder(scheme, order);
}
