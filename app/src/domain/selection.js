import {
  TASK_SCOPES, checkModelCompatibility, checkSourceCompatibility, defaultEffortFor,
  defaultModelFor, hasEffortSuffix, inferModelVendor, makeUniqueId, modelEfforts, offeredModels, resolveModelAlias, sameModel,
} from './catalog.js';
import { dropMovedAccess } from './access.js';
import { t } from '../i18n/index.js';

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
  if (/astra/i.test(id)) return [
      t('catalog.tag.code'),
      t('catalog.tag.debugging'),
      t('catalog.tag.refactoring'),
      t('catalog.tag.tests'),
    ];
  if (/opus/i.test(id)) return [
      t('catalog.tag.architecture'),
      t('catalog.tag.debugging'),
      t('catalog.tag.refactoring'),
      t('catalog.tag.complexDevelopment'),
      t('catalog.tag.riskAnalysis'),
      t('catalog.tag.migrations'),
      t('catalog.tag.testing'),
    ];
  if (/sonnet/i.test(id)) return [
      t('catalog.tag.story'),
      t('catalog.tag.direction'),
      t('catalog.tag.writing'),
      t('catalog.tag.review'),
    ];
  if (/gemini/i.test(id)) return [
      t('catalog.tag.independentReview'),
      t('catalog.tag.comparingOptions'),
      t('catalog.tag.documentation'),
      t('catalog.tag.codebaseOverview'),
      t('catalog.tag.research'),
      t('catalog.tag.search'),
      t('catalog.tag.longContext'),
    ];
  if (/qwen/i.test(id) || id === 'local') return [
      t('catalog.tag.runningTests'),
      t('catalog.tag.builds'),
      t('catalog.tag.targetedSearch'),
      t('catalog.tag.mechanicalEdits'),
      t('catalog.tag.summaries'),
      t('catalog.tag.logs'),
      t('catalog.tag.dataExtraction'),
    ];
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

// Queue edits can run before updateSelection. Use the same merge when reading
// and writing so aliases keep their combined tags, notes and first position.
export function mergeProfiles(saved) {
  const merged = new Map();
  for (const row of Array.isArray(saved) ? saved : []) {
    if (typeof row?.model !== 'string' || !row.model.trim()) continue;
    const key = resolveModelAlias(row.model).toLowerCase();
    const existing = merged.get(key);
    if (!existing) {
      merged.set(key, row);
      continue;
    }
    const tags = profileTags(existing);
    for (const tag of profileTags(row)) {
      if (!tags.some((t) => t.toLowerCase() === tag.toLowerCase())) tags.push(tag);
    }
    merged.set(key, {
      ...row, ...existing, tags: tags.slice(0, 32),
      strong: mergeText(existing.strong || '', row.strong || ''),
      avoid: mergeText(existing.avoid || '', row.avoid || ''),
    });
  }
  return merged;
}

function profileTags(row) {
  return Array.isArray(row.tags) ? row.tags.filter(t => typeof t === 'string') : [];
}

export function buildProfiles(scheme) {
  const saved = scheme?.rules?.selection ?? scheme?.rules?.savedSelection;
  return profilesFor(scheme, mergeProfiles(saved?.models));
}

function profilesFor(scheme, saved) {
  const byModel = new Map();
  for (const [key, row] of saved) {
    byModel.set(key, {
      model: resolveModelAlias(row.model), tags: profileTags(row), strong: row.strong || '', avoid: row.avoid || '',
      executors: [], enabled: false, available: false,
    });
  }
  const sources = new Map(schemeSources(scheme).map((s) => [s.id, s]));
  for (const exec of allExecutors(scheme)) {
    if (typeof exec.model !== 'string' || !exec.model.trim()) continue;
    const model = resolveModelAlias(exec.model);
    const key = model.toLowerCase();
    if (!byModel.has(key)) {
      byModel.set(key, { model, tags: [], strong: '', avoid: '', executors: [], enabled: false, available: false });
    }
    const row = byModel.get(key);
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
  scheme.rules ??= {};
  const old = scheme.rules.selection ?? scheme.rules.savedSelection;
  delete scheme.rules.savedSelection;
  const previous = mergeProfiles(old?.models);
  const profiles = profilesFor(scheme, previous);
  const models = profiles.map(({ model, tags, strong, avoid }) => ({
    ...previous.get(model.toLowerCase()), model, tags, strong, avoid,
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

export function availableBindings(model, scheme, catalog) {
  const active = new Set(buildProfiles(scheme).find((p) => sameModel(p.model, model))?.executors
    .map((e) => e.agent + ':' + e.source));
  // The model's own vendor comes first: Opus on Claude Code before Antigravity.
  const preferred = VENDOR_AGENT[inferModelVendor(model, catalog)];
  const agents = (catalog?.agents || []).filter((a) => a?.installed && RUNNERS.has(a.id));
  return [...agents.filter((a) => a.id === preferred), ...agents.filter((a) => a.id !== preferred)].flatMap(({ id: agent }) => {
    return schemeSources(scheme).filter((source) => {
      if (source.off || active.has(agent + ':' + source.id)) return false;
      if (!checkSourceCompatibility(agent, source, catalog).ok) return false;
      const offered = offeredModels(agent, source, catalog);
      if (offered) return offered.some((m) => m.id === model && !m.hidden);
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
    // An account with no listed models has no default; an empty model would block saving the scheme.
    ex.model = defaultModelFor(ex.agent, source, catalog) || ex.model;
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

function buildRetargetPlan(scheme, executorId, catalog) {
  const executors = allExecutors(scheme);
  const ex = executors.find((e) => e.id === executorId) || null;
  const sources = schemeSources(scheme);
  const byId = new Map(sources.map((s) => [s.id, s]));
  const currentSource = ex ? byId.get(ex.source) || null : null;
  const currentRoutable = Boolean(ex && isRoutablePair(ex.agent, currentSource, catalog));

  let peersByModel = null;
  let baseOrder = null;
  let routableSourcesByAgent = null;

  const ensureFallbackIndexes = () => {
    if (peersByModel) return;
    peersByModel = new Map();
    for (const peer of executors) {
      if (peer === ex) continue;
      const key = resolveModelAlias(peer.model).toLowerCase();
      if (!key) continue;
      const peerSource = byId.get(peer.source) || null;
      if (!isRoutablePair(peer.agent, peerSource, catalog)) continue;
      let bucket = peersByModel.get(key);
      if (!bucket) {
        bucket = { active: [], inactive: [] };
        peersByModel.set(key, bucket);
      }
      const entry = { agent: peer.agent, source: peerSource };
      if (!peer.off && !peerSource.off) bucket.active.push(entry);
      else bucket.inactive.push(entry);
    }

    const installed = new Set((catalog?.agents || []).filter((a) => a?.installed).map((a) => a.id));
    baseOrder = [...RUNNERS].sort((a, b) => Number(installed.has(b)) - Number(installed.has(a)));
    routableSourcesByAgent = new Map();
    for (const candidate of RUNNERS) {
      const routable = sources.filter((s) => isRoutablePair(candidate, s, catalog));
      routableSourcesByAgent.set(candidate, [...routable.filter((s) => !s.off), ...routable.filter((s) => s.off)]);
    }
  };

  const decide = (modelId) => {
    const model = typeof modelId === 'string' ? modelId.trim() : '';
    if (!ex || !model) {
      return { agent: ex?.agent, source: ex?.source, model: ex?.model, switched: false, ok: false };
    }
    let agent = ex.agent;
    let source = currentSource;
    if (!(currentRoutable && checkModelCompatibility(agent, model, source, catalog).ok)) {
      ensureFallbackIndexes();
      const bucket = peersByModel.get(resolveModelAlias(model).toLowerCase());
      const peer = bucket && (
        bucket.active.find((p) => checkModelCompatibility(p.agent, model, p.source, catalog).ok)
        || bucket.inactive.find((p) => checkModelCompatibility(p.agent, model, p.source, catalog).ok)
      );
      if (peer) {
        ({ agent, source } = peer);
      } else {
        const preferred = VENDOR_AGENT[inferModelVendor(model, catalog)];
        const order = preferred ? [preferred, ...baseOrder.filter((a) => a !== preferred)] : baseOrder;
        let found = null;
        for (const candidate of order) {
          const chosen = (routableSourcesByAgent.get(candidate) || [])
            .find((s) => checkModelCompatibility(candidate, model, s, catalog).ok);
          if (chosen) {
            found = { agent: candidate, source: chosen };
            break;
          }
        }
        if (!found) {
          return { agent: ex.agent, source: ex.source, model: ex.model, switched: false, ok: false };
        }
        ({ agent, source } = found);
      }
    }
    const switched = agent !== ex.agent || source.id !== ex.source;
    return { agent, source, model, switched, ok: true };
  };

  const plan = (modelId) => {
    const result = decide(modelId);
    return result.ok
      ? { agent: result.agent, source: result.source.id, model: result.model, switched: result.switched, ok: true }
      : result;
  };

  return { ex, decide, plan };
}

// Pure, reusable retarget planner for one fixed executor card.
export function createRetargetPlanner(scheme, executorId, catalog) {
  return buildRetargetPlan(scheme, executorId, catalog).plan;
}

// Pick a model for an executor. A model its agent and source cannot run moves the
// executor to a pairing that can: one another executor already uses, else the defaults.
export function retargetExecutor(draftScheme, executorId, modelId, catalog) {
  const { ex, decide } = buildRetargetPlan(draftScheme, executorId, catalog);
  const decision = decide(modelId);
  if (!decision.ok) return decision;
  const { agent, source, model, switched } = decision;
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
