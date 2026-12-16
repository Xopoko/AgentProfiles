import {
  TASK_SCOPES, checkModelCompatibility, checkSourceCompatibility, compatibleModelsFor, defaultEffortFor,
  defaultModelFor, hasEffortSuffix, inferModelVendor, makeUniqueId, modelEfforts, resolveModelAlias, sameModel,
} from './catalog.js';
import { dropMovedAccess } from './access.js';

export const RUNNERS = new Set(['claude-code', 'codex', 'antigravity', 'copilot', 'freehand']);
export const LEADERS = new Set(['claude-code', 'codex']);

// Gemini encodes effort in the model ID. Changing effort alone is not a fallback.
export function replacedModel(run) {
  const proposed = run.selection?.requestedModel;
  const actual = run.model;
  if (!proposed || !actual || sameModel(proposed, actual)) return null;
  const base = (id) => hasEffortSuffix(id) ? id.slice(0, id.lastIndexOf('-')) : id;
  return sameModel(base(proposed), base(actual)) ? null : proposed;
}

// In both modes the Primary Agent names the model itself.
export const isAgentChoice = (selection) => selection?.mode === 'lead' || selection?.mode === 'smart';

// Reports keep the matched tags under `tags`, a live run may still call them `matchedTags`.
export function choiceTags(selection) {
  const list = [selection?.matchedTags, selection?.tags].find((tags) => Array.isArray(tags) && tags.length) || [];
  return list.filter((tag) => typeof tag === 'string' && tag);
}

export function suggestedTags(id) {
  if (/astra/i.test(id)) return ['код', 'отладка', 'рефакторинг', 'тесты'];
  if (/opus/i.test(id)) return ['архитектура', 'отладка', 'рефакторинг', 'сложная разработка', 'анализ рисков', 'миграции', 'тестирование'];
  if (/sonnet/i.test(id)) return ['сюжет', 'режиссура', 'текст', 'ревью'];
  if (/gemini/i.test(id)) return ['независимое ревью', 'сравнение вариантов', 'документация', 'обзор кодовой базы', 'исследования', 'поиск', 'длинный контекст'];
  if (/qwen/i.test(id) || id === 'local') return ['запуск тестов', 'сборка', 'точечный поиск', 'механические правки', 'сводки', 'логи', 'извлечение данных'];
  return [];
}

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

export function allExecutors(scheme) {
  const levels = Array.isArray(scheme?.subagents?.levels) ? scheme.subagents.levels : [];
  return levels.flatMap((level) => Array.isArray(level?.executors) ? level.executors.filter(isObject) : []);
}

function schemeSources(scheme) {
  return Array.isArray(scheme?.sources) ? scheme.sources.filter(isObject) : [];
}

// Both routers skip unsupported agents and Codex outside a subscription.
export function isRoutablePair(agent, source, catalog) {
  return Boolean(source) && RUNNERS.has(agent) && checkSourceCompatibility(agent, source, catalog).ok;
}

// scheme.mjs rejects a note longer than 2000 characters.
function mergeText(a, b) {
  if (!b || a === b) return a;
  return (a ? `${a}\n${b}` : b).slice(0, 2000);
}

// An alias profile (`opus`) and its catalog id are one profile: the first decides the order.
export function buildProfiles(scheme) {
  const byModel = new Map();
  const saved = (scheme?.rules?.selection ?? scheme?.rules?.savedSelection)?.models;
  for (const row of Array.isArray(saved) ? saved : []) {
    if (typeof row?.model !== 'string' || !row.model.trim()) continue;
    const model = resolveModelAlias(row.model);
    const tags = Array.isArray(row.tags) ? row.tags.filter((t) => typeof t === 'string') : [];
    const existing = byModel.get(model);
    if (!existing) {
      byModel.set(model, {
        model, tags, strong: row.strong || '', avoid: row.avoid || '', executors: [], enabled: false, available: false,
      });
      continue;
    }
    for (const tag of tags) {
      if (!existing.tags.some((t) => t.toLowerCase() === tag.toLowerCase())) existing.tags.push(tag);
    }
    existing.tags = existing.tags.slice(0, 32);
    existing.strong = mergeText(existing.strong, row.strong || '');
    existing.avoid = mergeText(existing.avoid, row.avoid || '');
  }
  const sources = new Map(schemeSources(scheme).map((s) => [s.id, s]));
  for (const exec of allExecutors(scheme)) {
    if (typeof exec.model !== 'string' || !exec.model.trim()) continue;
    const model = resolveModelAlias(exec.model);
    if (!byModel.has(model)) {
      byModel.set(model, { model, tags: [], strong: '', avoid: '', executors: [], enabled: false, available: false });
    }
    const row = byModel.get(model);
    row.executors.push(exec);
    if (exec.off) continue;
    row.enabled = true;
    const source = sources.get(exec.source);
    if (source && !source.off && isRoutablePair(exec.agent, source)) row.available = true;
  }
  return [...byModel.values()];
}

// Profiles own preferences only. Source, access and model availability stay on the actual executor.
export function updateSelection(scheme, patch = {}) {
  const profiles = buildProfiles(scheme);
  scheme.rules ??= {};
  const old = scheme.rules.selection ?? scheme.rules.savedSelection;
  delete scheme.rules.savedSelection;
  const previous = new Map();
  for (const row of Array.isArray(old?.models) ? old.models : []) {
    const key = isObject(row) && typeof row.model === 'string' ? resolveModelAlias(row.model) : '';
    if (key && !previous.has(key)) previous.set(key, row);
  }
  const models = profiles.map(({ model, tags, strong, avoid }) => ({
    ...previous.get(model), model, tags, strong, avoid,
  }));
  const selection = { mode: 'lead', useNotes: true, ...old, models, ...patch };
  // A paused model keeps its fallback role; only a model without executors loses it.
  const kept = profiles.find((p) => p.executors.length && sameModel(p.model, selection.fallback));
  if (kept) {
    selection.fallback = kept.model;
  } else {
    const first = profiles.find((p) => p.available);
    if (first) selection.fallback = first.model;
    else delete selection.fallback;
  }
  scheme.rules.selection = selection;
  return selection;
}

export function restoreLevels(scheme) {
  if (!scheme.rules?.selection) return;
  scheme.rules.savedSelection = scheme.rules.selection;
  delete scheme.rules.selection;
}

// Only a newly added tag switches level routing to automatic choice.
export function updateModelProfile(scheme, model, patch) {
  const active = Boolean(scheme.rules?.selection);
  const current = buildProfiles(scheme).find((p) => sameModel(p.model, model));
  const known = new Set((current?.tags || []).map((t) => t.toLowerCase()));
  const addsTag = Array.isArray(patch.tags) && patch.tags.some((t) => typeof t === 'string' && !known.has(t.toLowerCase()));
  const enable = !active && addsTag && Boolean(current?.enabled);
  const selection = updateSelection(scheme, enable ? { mode: 'lead' } : {});
  if (!active && !enable) restoreLevels(scheme);
  const profile = selection.models.find((m) => sameModel(m.model, model));
  if (profile) Object.assign(profile, patch);
  else selection.models.push({ model: resolveModelAlias(model), tags: [], strong: '', avoid: '', ...patch });
  return enable;
}

// Reorder only the given slots. Unrelated models and level membership counts stay intact.
function moveSlot(positions, from, to) {
  if (!positions[from] || !positions[to] || from === to) return;
  const items = positions.map(([list, i]) => list[i]);
  items.splice(to, 0, items.splice(from, 1)[0]);
  positions.forEach(([list, i], n) => { list[i] = items[n]; });
}

export function moveAccount(scheme, model, from, to) {
  const positions = [];
  for (const level of scheme.subagents.levels) {
    const executors = Array.isArray(level?.executors) ? level.executors : [];
    executors.forEach((exec, i) => { if (isObject(exec) && sameModel(exec.model, model)) positions.push([executors, i]); });
  }
  moveSlot(positions, from, to);
}

export function movePriority(scheme, from, to) {
  const profiles = buildProfiles(scheme);
  const { models } = updateSelection(scheme);
  const positions = profiles.flatMap((p, i) => p.enabled ? [[models, i]] : []);
  moveSlot(positions, from, to);
}

// A fresh Codex login has a home but no models_cache.json until its first run, so its list is
// present and empty. A missing home has no list at all.
function isFreshCodexLogin(agent, source, catalog) {
  const offered = catalog.modelsByAgentSource?.codex?.[source.id];
  return agent === 'codex' && source.kind === 'subscription' && source.vendor === 'openai'
    && Array.isArray(offered) && !offered.length;
}

// Models of the other Codex homes, or the built-in default when no home has listed any.
function freshCodexOffers(model, source, catalog) {
  if (compatibleModelsFor('codex', source, catalog).some((m) => m.id === model)) return true;
  return model === defaultModelFor('codex', source, catalog)
    && !catalog.models?.some((m) => m?.id === model && m.hidden);
}

export function availableBindings(model, scheme, catalog) {
  const active = new Set(buildProfiles(scheme).find((p) => sameModel(p.model, model))?.executors
    .map((e) => e.agent + ':' + e.source));
  // The model's own vendor comes first: Opus on Claude Code before Antigravity.
  const preferred = VENDOR_AGENT[inferModelVendor(model, catalog)];
  const agents = (catalog?.agents || []).filter((a) => a?.installed && RUNNERS.has(a.id));
  return [...agents.filter((a) => a.id === preferred), ...agents.filter((a) => a.id !== preferred)].flatMap(({ id: agent }) => {
    const bySource = catalog.modelsByAgentSource?.[agent];
    return schemeSources(scheme).filter((source) => {
      if (source.off || active.has(agent + ':' + source.id)) return false;
      if (!checkSourceCompatibility(agent, source, catalog).ok) return false;
      if (isFreshCodexLogin(agent, source, catalog)) return freshCodexOffers(model, source, catalog);
      if (bySource) {
        const offered = bySource[source.id] || bySource[source.vendor] || [];
        return offered.some((m) => m?.id === model && !m.hidden);
      }
      return checkModelCompatibility(agent, model, source, catalog).ok;
    }).map((source) => ({ agent, source }));
  });
}

export function addBinding(scheme, model, agent, sourceId, tasks) {
  const levels = scheme.subagents.levels;
  const id = makeUniqueId([agent, sourceId, model].join('-'), allExecutors(scheme).map((e) => e.id));
  const destination = levels.findLast((l) => Array.isArray(l?.executors) && l.executors.some((e) => sameModel(e?.model, model)));
  const executor = { id, agent, source: sourceId, model };
  if (tasks !== 'all') executor.tasks = tasks;
  if (agent === 'codex') executor.clean = true;
  const effort = agent === 'freehand' && defaultEffortFor(model, agent);
  if (effort) executor.effort = effort;
  if (destination) destination.executors.push(executor);
  else levels.push({ id: makeUniqueId('l' + (levels.length + 1), levels.map((l) => l.id)), executors: [executor] });
  if (scheme.rules?.selection) updateSelection(scheme);
  return id;
}

// Copilot prefixes local IDs with the provider. Resolve only on the matching
// executor so a historical run never points to a different model after edits.
function canonicalRun(run, scheme) {
  if (run.agent !== 'copilot' || !run.model?.includes('/') || !run.executor) return run;
  const executor = allExecutors(scheme).find((ex) => ex.id === run.executor);
  if (!executor || executor.agent !== run.agent || (run.source && run.source !== executor.source)) return run;
  const source = schemeSources(scheme).find((s) => s.id === executor.source);
  if (source?.kind !== 'local' || run.model !== source.vendor + '/' + executor.model) return run;
  return { ...run, model: executor.model };
}

export function mergeRuns(status, history, scheme) {
  const stored = new Map((history || []).filter(isObject).map((run) => [run.id, run]));
  const live = (status?.running || []).filter(isObject).map((run) => {
    const previous = stored.get(run.id);
    stored.delete(run.id);
    return { ...previous, ...run, status: 'running' };
  });
  const done = [...stored.values()].map((run) => run.status === 'running' ? { ...run, status: 'stale' } : run);
  return [...live, ...done].map((run) => canonicalRun(run, scheme));
}

// Keep model, allowed models, effort and flags valid for the executor's agent and source.
export function fitExecutor(ex, source, catalog) {
  if (!checkModelCompatibility(ex.agent, ex.model, source, catalog).ok) {
    ex.model = defaultModelFor(ex.agent, source, catalog);
  }
  if (ex.models !== undefined) {
    const list = Array.isArray(ex.models) ? ex.models : [];
    const kept = [...new Set(list.filter((id) => typeof id === 'string' && id.trim()
      && checkModelCompatibility(ex.agent, id, source, catalog).ok))];
    ex.models = kept.some((id) => sameModel(id, ex.model)) ? kept : [ex.model, ...kept];
  }
  const efforts = modelEfforts(ex.model, ex.agent, catalog);
  if (hasEffortSuffix(ex.model) || (ex.agent === 'freehand' && !efforts.length) || (ex.agent === 'claude-code' && ex.model === 'local')) delete ex.effort;
  else if (ex.effort && efforts.length && !efforts.includes(ex.effort)) {
    const fitted = defaultEffortFor(ex.model, ex.agent, catalog);
    if (fitted) ex.effort = fitted;
    else delete ex.effort;
  }
  if (ex.tasks !== undefined && !TASK_SCOPES.some((t) => t.id === ex.tasks && t.id !== 'all')) delete ex.tasks;
  if (ex.agent !== 'codex') delete ex.clean;
  return ex;
}

const VENDOR_AGENT = { openai: 'codex', anthropic: 'claude-code', google: 'antigravity', local: 'copilot', other: 'copilot' };

function runs(agent, source, modelId, catalog) {
  return isRoutablePair(agent, source, catalog) && checkModelCompatibility(agent, modelId, source, catalog).ok;
}

// Pick a model for an executor. A model its agent and source cannot run moves the
// executor to a pairing that can: one another executor already uses, else the defaults.
export function retargetExecutor(draftScheme, executorId, modelId, catalog) {
  const ex = allExecutors(draftScheme).find((e) => e.id === executorId);
  const model = typeof modelId === 'string' ? modelId.trim() : '';
  if (!ex || !model) return { agent: ex?.agent, source: ex?.source, model: ex?.model, switched: false, ok: false };
  const sources = schemeSources(draftScheme);
  const byId = new Map(sources.map((s) => [s.id, s]));
  let agent = ex.agent;
  let source = byId.get(ex.source) || null;
  if (!runs(agent, source, model, catalog)) {
    const pick = (list) => list.find((e) => runs(e.agent, byId.get(e.source), model, catalog));
    const peers = allExecutors(draftScheme).filter((e) => e !== ex && sameModel(e.model, model));
    const peer = pick(peers.filter((e) => !e.off && !byId.get(e.source)?.off)) || pick(peers);
    if (peer) {
      agent = peer.agent;
      source = byId.get(peer.source);
    } else {
      const preferred = VENDOR_AGENT[inferModelVendor(model, catalog)];
      const installed = new Set((catalog?.agents || []).filter((a) => a?.installed).map((a) => a.id));
      const order = [...new Set([preferred, ...RUNNERS].filter(Boolean))]
        .sort((a, b) => (a === preferred ? -1 : b === preferred ? 1 : Number(installed.has(b)) - Number(installed.has(a))));
      let found = null;
      for (const candidate of order) {
        const fits = sources.filter((s) => runs(candidate, s, model, catalog));
        const chosen = fits.find((s) => !s.off) || fits[0];
        if (chosen) {
          found = { agent: candidate, source: chosen };
          break;
        }
      }
      if (!found) return { agent: ex.agent, source: ex.source, model: ex.model, switched: false, ok: false };
      ({ agent, source } = found);
    }
  }
  const switched = agent !== ex.agent || source.id !== ex.source;
  const before = { agent: ex.agent, source: ex.source, model: ex.model };
  if (agent === 'codex' && ex.agent !== 'codex') ex.clean = true;
  // FreeHand starts from its own low effort, and that choice does not follow the card elsewhere.
  if (agent !== ex.agent && (agent === 'freehand' || ex.agent === 'freehand')) delete ex.effort;
  if (Array.isArray(ex.models)) ex.models = ex.models.map((id) => sameModel(id, ex.model) ? model : id);
  ex.agent = agent;
  ex.source = source.id;
  ex.model = model;
  if (switched && !ex.effort) {
    const effort = defaultEffortFor(model, agent, catalog);
    if (effort && !hasEffortSuffix(model)) ex.effort = effort;
  }
  fitExecutor(ex, source, catalog);
  dropMovedAccess(ex, before);
  return { agent, source: source.id, model: ex.model, switched, ok: true };
}
