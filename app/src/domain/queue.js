// Субагенты идут одной очередью. Порядок карточек хранится в уровнях схемы
// (одна карточка на уровень) и повторяется в приоритете моделей автовыбора,
// поэтому оба маршрутизатора читают ту же очередь, что видит человек.
import { makeUniqueId, resolveModelAlias } from './catalog.js';

const isObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
// Псевдоним (opus) и id из каталога — одна модель, как в маршрутизаторе.
const modelKey = (model) => resolveModelAlias(String(model ?? '')).toLowerCase();

export const MODES = ['lead', 'local', 'priority'];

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
  return mode === 'lead' || mode === 'local' ? mode : 'priority';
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
  const active = (list) => list.filter((executor) => isRouted(scheme, executor)).map((executor) => executor.id).join('\n');
  return active(stored) === active(routed) ? stored : routed;
}

// Карточки одной модели стоят подряд: группа занимает место первой карточки.
export function groupByModel(list) {
  const groups = new Map();
  for (const executor of list) {
    const key = modelKey(executor.model);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(executor);
  }
  return [...groups.values()].flat();
}

function groupSpans(list) {
  const spans = [];
  list.forEach((executor, index) => {
    const key = modelKey(executor.model);
    const last = spans[spans.length - 1];
    if (last?.key === key) last.end = index;
    else spans.push({ key, start: index, end: index });
  });
  return spans;
}

// Перенос карточки на позицию slot (0…n, «перед строкой slot» исходного списка).
// Внутри своей группы меняется порядок аккаунтов, за её пределами переезжает
// вся группа, и только на границу другой группы.
export function moveCardTo(list, id, slot) {
  const from = list.findIndex((executor) => executor.id === id);
  if (from < 0) return list;
  const spans = groupSpans(list);
  const own = spans.find((span) => span.start <= from && from <= span.end);
  const target = Math.max(0, Math.min(slot, list.length));
  if (own.end > own.start && target >= own.start && target <= own.end + 1) {
    const next = list.filter((executor) => executor.id !== id);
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
  const before = list.slice(0, boundary).filter((executor) => !group.includes(executor));
  const after = list.slice(boundary).filter((executor) => !group.includes(executor));
  return [...before, ...group, ...after];
}

// Шаг для клавиатуры и кнопок: внутри группы карточка меняется местами с
// соседней, у края группы вся группа обходит соседнюю.
export function stepCard(list, id, direction) {
  const index = list.findIndex((executor) => executor.id === id);
  if (index < 0) return list;
  const spans = groupSpans(list);
  const at = spans.findIndex((span) => span.start <= index && index <= span.end);
  const own = spans[at];
  if (direction < 0) {
    if (index > own.start) return moveCardTo(list, id, index - 1);
    const previous = spans[at - 1];
    return previous ? moveCardTo(list, id, previous.start) : list;
  }
  if (index < own.end) return moveCardTo(list, id, index + 2);
  const next = spans[at + 1];
  return next ? moveCardTo(list, id, next.end + 1) : list;
}

function syncSelection(scheme, ordered) {
  for (const name of ['selection', 'savedSelection']) {
    const selection = scheme.rules?.[name];
    if (!isObject(selection)) continue;
    const profiles = (Array.isArray(selection.models) ? selection.models : []).filter((profile) => typeof profile?.model === 'string');
    const byKey = new Map();
    for (const profile of profiles) if (!byKey.has(modelKey(profile.model))) byKey.set(modelKey(profile.model), profile);
    const seen = new Set();
    const models = [];
    for (const executor of ordered) {
      const key = modelKey(executor.model);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      models.push(byKey.get(key) ?? { model: executor.model, tags: [], strong: '', avoid: '' });
    }
    for (const profile of profiles) {
      const key = modelKey(profile.model);
      if (seen.has(key)) continue;
      seen.add(key);
      models.push(profile);
    }
    selection.models = models;
    const first = ordered.find((executor) => isRouted(scheme, executor));
    if (first) selection.fallback = first.model;
  }
}

// Записать порядок: одна карточка на уровень, приоритет моделей по первому
// появлению, модель по умолчанию — у первой включённой карточки.
export function applyQueueOrder(scheme, ids) {
  const all = queueExecutors(scheme);
  const byId = new Map(all.map((executor) => [executor.id, executor]));
  const picked = [];
  for (const id of ids) {
    const executor = byId.get(id);
    if (executor && !picked.includes(executor)) picked.push(executor);
  }
  for (const executor of all) if (!picked.includes(executor)) picked.push(executor);
  const ordered = groupByModel(picked);

  scheme.subagents = isObject(scheme.subagents) ? scheme.subagents : {};
  const previous = (Array.isArray(scheme.subagents.levels) ? scheme.subagents.levels : [])
    .map((level) => (typeof level?.id === 'string' ? level.id : null));
  const used = [];
  scheme.subagents.levels = ordered.map((executor, index) => {
    let id = previous[index];
    if (!id || used.includes(id)) id = makeUniqueId('l' + (index + 1), [...used, ...previous.filter(Boolean)]);
    used.push(id);
    return { id, executors: [executor] };
  });
  syncSelection(scheme, ordered);
  return ordered;
}

// Режим меняет только способ выбора: видимый порядок карточек сохраняется.
export function setRouteMode(scheme, mode) {
  const order = queueOrder(scheme).map((executor) => executor.id);
  scheme.rules = isObject(scheme.rules) ? scheme.rules : {};
  const current = scheme.rules.selection;
  if (isObject(current)) {
    current.mode = mode;
  } else if (mode !== 'priority') {
    const saved = scheme.rules.savedSelection;
    scheme.rules.selection = { useNotes: true, models: [], ...(isObject(saved) ? saved : {}), mode };
    delete scheme.rules.savedSelection;
  }
  applyQueueOrder(scheme, order);
}

export function setCardOff(scheme, id, off) {
  const order = queueOrder(scheme).map((executor) => executor.id);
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
  scheme.subagents.levels.push({ id: makeUniqueId('l', []), executors: [copy] });
  const ids = order.map((executor) => executor.id);
  ids.splice(index + 1, 0, copy.id);
  applyQueueOrder(scheme, ids);
  return copy.id;
}

export function deleteCard(scheme, id) {
  const ids = queueOrder(scheme).map((executor) => executor.id).filter((item) => item !== id);
  for (const level of scheme.subagents?.levels || []) {
    if (Array.isArray(level?.executors)) level.executors = level.executors.filter((executor) => executor?.id !== id);
  }
  applyQueueOrder(scheme, ids);
}
