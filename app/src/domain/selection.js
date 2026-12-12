import { checkModelCompatibility, checkSourceCompatibility, makeUniqueId } from './catalog.js';

export const RUNNERS = new Set(['claude-code', 'codex', 'antigravity', 'copilot']);
export const LEADERS = new Set(['claude-code', 'codex']);

export function suggestedTags(id) {
  if (/astra/i.test(id)) return ['код', 'отладка', 'рефакторинг', 'тесты'];
  if (/opus/i.test(id)) return ['сюжет', 'режиссура', 'диалоги', 'сценарий'];
  if (/sonnet/i.test(id)) return ['сюжет', 'режиссура', 'текст', 'ревью'];
  if (/gemini/i.test(id)) return ['исследования', 'поиск', 'длинный контекст'];
  if (/qwen/i.test(id)) return ['сводки', 'логи', 'извлечение данных'];
  return [];
}

export function buildProfiles(scheme) {
  const byModel = new Map();
  const saved = (scheme?.rules?.selection ?? scheme?.rules?.savedSelection)?.models;
  for (const row of Array.isArray(saved) ? saved : []) {
    if (typeof row?.model !== 'string') continue;
    byModel.set(row.model, {
      model: row.model, tags: Array.isArray(row.tags) ? row.tags.filter((t) => typeof t === 'string') : [],
      strong: row.strong || '', avoid: row.avoid || '', executors: [], enabled: false,
    });
  }
  for (const level of scheme?.subagents?.levels || []) {
    for (const exec of level.executors || []) {
      if (!exec.model) continue;
      const model = exec.model;
      if (!byModel.has(model)) byModel.set(model, { model, tags: [], strong: '', avoid: '', executors: [], enabled: false });
      const row = byModel.get(model);
      row.executors.push(exec);
      if (!exec.off) row.enabled = true;
    }
  }
  return [...byModel.values()];
}

// Profiles own preferences only. Source, access and model availability stay on the actual executor.
export function updateSelection(scheme, patch = {}) {
  const profiles = buildProfiles(scheme);
  scheme.rules ??= {};
  const old = scheme.rules.selection ?? scheme.rules.savedSelection;
  delete scheme.rules.savedSelection;
  const previous = new Map((old?.models || []).map((p) => [p.model, p]));
  const models = profiles.map(({ model, tags, strong, avoid }) => ({
    ...previous.get(model), model, tags, strong, avoid,
  }));
  const selection = { mode: 'lead', useNotes: true, ...old, models, ...patch };
  if (!profiles.some((p) => p.model === selection.fallback && p.enabled)) {
    const first = profiles.find((p) => p.enabled);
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

export function updateModelProfile(scheme, model, patch) {
  const active = Boolean(scheme.rules?.selection);
  const enable = !active && patch.tags?.length && buildProfiles(scheme).some((p) => p.model === model && p.enabled);
  const selection = updateSelection(scheme, enable ? { mode: 'lead' } : {});
  if (!active && !enable) restoreLevels(scheme);
  const profile = selection.models.find((m) => m.model === model);
  if (profile) Object.assign(profile, patch);
  else selection.models.push({ model, tags: [], strong: '', avoid: '', ...patch });
  return Boolean(enable);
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
  for (const { executors } of scheme.subagents.levels) {
    executors.forEach((exec, i) => { if (exec.model === model) positions.push([executors, i]); });
  }
  moveSlot(positions, from, to);
}

export function movePriority(scheme, from, to) {
  const profiles = buildProfiles(scheme);
  const { models } = updateSelection(scheme);
  const positions = profiles.flatMap((p, i) => p.enabled ? [[models, i]] : []);
  moveSlot(positions, from, to);
}

export function availableBindings(model, scheme, catalog) {
  const active = new Set(buildProfiles(scheme).find((p) => p.model === model)?.executors
    .map((e) => e.agent + ':' + e.source));
  return catalog.agents.filter((a) => a.installed && RUNNERS.has(a.id)).flatMap(({ id: agent }) => {
    const bySource = catalog.modelsByAgentSource?.[agent];
    return scheme.sources.filter((source) => {
      if (source.off || active.has(agent + ':' + source.id)) return false;
      if (!checkSourceCompatibility(agent, source, catalog).ok) return false;
      if (bySource) {
        const offered = bySource[source.id] || bySource[source.vendor] || [];
        return offered.some((m) => m.id === model && !m.hidden);
      }
      return checkModelCompatibility(agent, model, source, catalog).ok;
    }).map((source) => ({ agent, source }));
  });
}

export function addBinding(scheme, model, agent, sourceId, tasks) {
  const levels = scheme.subagents.levels;
  const existing = levels.flatMap((l) => l.executors);
  const id = makeUniqueId([agent, sourceId, model].join('-'), existing.map((e) => e.id));
  const destination = levels.findLast((l) => l.executors.some((e) => e.model === model));
  const executor = { id, agent, source: sourceId, model };
  if (tasks !== 'all') executor.tasks = tasks;
  if (agent === 'codex') executor.clean = true;
  if (destination) destination.executors.push(executor);
  else levels.push({ id: makeUniqueId('l' + (levels.length + 1), levels.map((l) => l.id)), executors: [executor] });
  if (scheme.rules?.selection) updateSelection(scheme);
  return id;
}

// Copilot prefixes local IDs with the provider. Resolve only on the matching
// executor so a historical run never points to a different model after edits.
function canonicalRun(run, scheme) {
  if (run.agent !== 'copilot' || !run.model?.includes('/') || !run.executor) return run;
  const executor = scheme?.subagents?.levels.flatMap((l) => l.executors).find((ex) => ex.id === run.executor);
  if (!executor || executor.agent !== run.agent || (run.source && run.source !== executor.source)) return run;
  const source = scheme.sources.find((s) => s.id === executor.source);
  if (source?.kind !== 'local' || run.model !== source.vendor + '/' + executor.model) return run;
  return { ...run, model: executor.model };
}

export function mergeRuns(status, history, scheme) {
  const stored = new Map((history || []).map((run) => [run.id, run]));
  const live = (status?.running || []).map((run) => {
    const previous = stored.get(run.id);
    stored.delete(run.id);
    return { ...previous, ...run, status: 'running' };
  });
  const done = [...stored.values()].map((run) => run.status === 'running' ? { ...run, status: 'stale' } : run);
  return [...live, ...done].map((run) => canonicalRun(run, scheme));
}
