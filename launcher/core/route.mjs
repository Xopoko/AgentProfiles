import { readCodexModelsCache, readCopilotProviders } from './catalog.mjs';
import { createContext } from './paths.mjs';
import { loadScheme, readUsage } from './scheme.mjs';
import { CLAUDE_MODELS } from './seed.mjs';

export const SUPPORTED_AGENTS = new Set([
  'codex',
  'antigravity',
  'copilot',
  'claude-code',
]);

export const UNSUPPORTED_AGENT_REASONS = Object.freeze({
  opencode:
    'opencode run не поддерживает CLI-флаги read-only/sandbox и не имеет подтверждённой схемы JSON-вывода',
  qwen: 'агент qwen CLI не поддерживается',
});

export const EFFORT_LEVELS = Object.freeze([
  'none',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
  'ultra',
]);

export const CLAUDE_EFFORT_LEVELS = Object.freeze([
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
]);

export const GEMINI_EFFORT_LEVELS = Object.freeze([
  'low',
  'medium',
  'high',
  'xhigh',
]);

export const GATEWAY_LOCAL_MODEL = 'local';
export const DEFAULT_GATEWAY_URL = 'http://127.0.0.1:8796';

const CLAUDE_FAMILY_ALIASES = new Set(['sonnet', 'opus', 'fable', 'haiku']);
const CLAUDE_MODEL_ID_RE = /^claude-[a-z0-9.-]+$/i;
const ROUTING_TAG_RE =
  /^[ \t]*\[(?:(model|effort):[ \t]*([a-z0-9._/-]+)[ \t]*|profile:([^\]\r\n\u2028\u2029]*))\][ \t]*/i;

/**
 * Strip leading `[model: …]`, `[effort: …]`, `[profile: …]` tags from a task prompt,
 * matching register.tsx's readRoutingTags.
 *
 * @param {string} prompt
 * @returns {{ model?: string, effort?: string, profile?: string, text: string }}
 */
export function readRoutingTags(prompt) {
  if (typeof prompt !== 'string') return { text: '' };
  let model;
  let effort;
  let profile;
  const text = prompt.replace(/^[ \t]*\[[^\r\n\u2028\u2029]*/gm, (line) => {
    while (true) {
      const tag = ROUTING_TAG_RE.exec(line);
      if (!tag) break;
      const [, kind, value, profileValue] = tag;
      if (profileValue !== undefined) {
        if (profile === undefined) profile = profileValue.trim();
      } else if (kind?.toLowerCase() === 'model') {
        if (model === undefined) model = value;
      } else {
        const level = value?.toLowerCase();
        if (!level || !EFFORT_LEVELS.includes(level)) break;
        if (effort === undefined) effort = level;
      }
      line = line.slice(tag[0].length);
    }
    return line;
  });
  return { model, effort, profile, text };
}

/**
 * Fit a requested effort level to the supported levels of a model:
 * returns exact match if supported, else the highest supported level <= requested,
 * else the minimum supported level.
 *
 * @param {string | undefined} level
 * @param {readonly string[] | undefined} supportedLevels
 * @returns {string}
 */
export function fitEffort(level, supportedLevels) {
  if (!level || level === 'config') return '';
  const norm = String(level).trim().toLowerCase();
  if (!EFFORT_LEVELS.includes(norm)) return '';
  if (!Array.isArray(supportedLevels) || supportedLevels.length === 0) return norm;
  if (supportedLevels.includes(norm)) return norm;
  const rank = EFFORT_LEVELS.indexOf(norm);
  const below = supportedLevels.filter(
    (l) => EFFORT_LEVELS.includes(l) && EFFORT_LEVELS.indexOf(l) <= rank,
  );
  if (below.length > 0) return below[below.length - 1];
  const valid = supportedLevels.filter((l) => EFFORT_LEVELS.includes(l));
  return valid[0] ?? norm;
}

/**
 * Map a reasoning effort to Antigravity/Gemini effort levels (low, medium, high, xhigh).
 *
 * @param {string | undefined} level
 * @returns {'low' | 'medium' | 'high' | 'xhigh'}
 */
export function geminiEffort(level) {
  const norm = typeof level === 'string' ? level.trim().toLowerCase() : '';
  if (norm === 'low' || norm === 'minimal' || norm === 'none') return 'low';
  if (norm === 'medium') return 'medium';
  if (norm === 'xhigh' || norm === 'max' || norm === 'ultra') return 'xhigh';
  return 'high';
}

/**
 * Resolve a Claude family alias (sonnet/opus/fable/haiku) to its catalog id.
 *
 * @param {string} slug
 * @param {readonly string[]} [knownClaudeIds]
 * @returns {string}
 */
export function resolveModelAlias(slug, knownClaudeIds = CLAUDE_MODELS) {
  if (typeof slug !== 'string') return '';
  const trimmed = slug.trim();
  const lower = trimmed.toLowerCase();
  if (CLAUDE_FAMILY_ALIASES.has(lower)) {
    const match = knownClaudeIds.find(
      (id) =>
        typeof id === 'string' &&
        (id.toLowerCase().startsWith(`claude-${lower}-`) ||
          id.toLowerCase() === `claude-${lower}`),
    );
    if (match) return match;
    const fallback = CLAUDE_MODELS.find((id) => id.toLowerCase().startsWith(`claude-${lower}-`));
    if (fallback) return fallback;
  }
  return trimmed;
}

/**
 * Check whether an executor depends on the local Anthropic limit gateway (127.0.0.1:8796).
 *
 * @param {object} exec
 * @param {object | undefined} source
 */
export function executorNeedsGateway(exec, source) {
  if (!exec || exec.agent !== 'claude-code') return false;
  if (typeof exec.model === 'string' && exec.model.trim().toLowerCase() === GATEWAY_LOCAL_MODEL) {
    return true;
  }
  if (source?.vendor === 'strata' || source?.kind === 'local') {
    return true;
  }
  return false;
}

/** @type {{ at: number, url: string, up: boolean } | null} */
let gatewayProbeCache = null;
const GATEWAY_CACHE_MS = 15_000;

/**
 * Check whether the limit gateway is reachable via HTTP GET /gateway/health.
 * Cached briefly (15s) on real machines so parallel `agent_start` calls return immediately.
 *
 * @param {ReturnType<typeof createContext>} ctx
 * @returns {Promise<{ up: boolean, url: string }>}
 */
export async function probeGateway(ctx) {
  const configured = (await ctx.setting('ANTHROPIC_BASE_URL'))?.trim().replace(/\/+$/, '');
  const url =
    configured && /^http:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?$/i.test(configured)
      ? configured
      : DEFAULT_GATEWAY_URL;
  const useCache = !ctx.isCustom && !ctx.bypassCache;
  const now = ctx.now();
  if (useCache && gatewayProbeCache && gatewayProbeCache.url === url && now - gatewayProbeCache.at < GATEWAY_CACHE_MS) {
    return { up: gatewayProbeCache.up, url };
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 4000);
  try {
    const res = await ctx.fetch(`${url}/gateway/health`, { signal: controller.signal });
    if (!res.ok) {
      if (useCache) gatewayProbeCache = { at: now, url, up: false };
      return { up: false, url };
    }
    const data = await res.json();
    const up = data?.ok === true;
    if (useCache) gatewayProbeCache = { at: now, url, up };
    return { up, url };
  } catch {
    if (useCache) gatewayProbeCache = { at: now, url, up: false };
    return { up: false, url };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Resolve the list of models offered by a single executor, plus matching rules.
 *
 * Model offering contract:
 * - If `exec.models` is set: ONLY those models.
 * - Else: default `exec.model` +
 *   - codex: models from that source home's `models_cache.json`
 *   - claude-code / anthropic: `claude-*` ids (catalog + wildcard pattern)
 *   - claude-code / strata: `local`
 *   - copilot / strata (or BYOK provider): ids from `providers.json` (both bare id & provider/id)
 *   - antigravity / google: optional `agyModels` if supplied
 *
 * @param {object} exec
 * @param {object | undefined} source
 * @param {{
 *   codexModelsByHome?: Map<string, Array<{ id: string, efforts?: string[] }>> | Record<string, Array<{ id: string, efforts?: string[] }>>,
 *   copilotProviders?: Record<string, Array<{ id: string, canonical?: string, wireModel?: string }>>,
 *   agyModels?: Array<{ id: string }>,
 * }} [modelData]
 */
export function offeredModelsForExecutor(exec, source, modelData = {}) {
  const explicit = Array.isArray(exec.models) ? exec.models.map((m) => m.trim()).filter(Boolean) : null;
  const defaultModel = typeof exec.model === 'string' ? exec.model.trim() : '';

  const codexList = getCodexModelsForHome(source?.home, modelData.codexModelsByHome);
  const effortsByModel = new Map();
  for (const m of codexList) {
    if (typeof m?.id === 'string' && Array.isArray(m.efforts)) {
      effortsByModel.set(m.id.toLowerCase(), m.efforts);
    }
  }

  const byokProviderName =
    exec.agent === 'copilot' && source && source.vendor !== 'github'
      ? (source.vendor || source.id || '').trim()
      : null;
  const byokEntries =
    byokProviderName && modelData.copilotProviders
      ? modelData.copilotProviders[byokProviderName] ??
        modelData.copilotProviders[source.id] ??
        []
      : [];

  /** @type {Set<string>} */
  const ids = new Set();
  /** @type {Map<string, { model: string, cliModel?: string }>} */
  const lookup = new Map();

  const register = (alias, canonical, cliModel) => {
    if (!alias) return;
    const key = alias.toLowerCase();
    if (!lookup.has(key)) {
      lookup.set(key, { model: canonical, ...(cliModel ? { cliModel } : {}) });
    }
  };

  if (explicit) {
    for (const raw of explicit) {
      const resolved =
        exec.agent === 'claude-code' && source?.vendor === 'anthropic'
          ? resolveModelAlias(raw)
          : raw;
      ids.add(resolved);
      const cli = resolveCopilotCliModel(exec, source, resolved, byokEntries);
      register(raw, resolved, cli);
      register(resolved, resolved, cli);
      if (byokProviderName && resolved.includes('/')) {
        const bare = resolved.slice(resolved.indexOf('/') + 1);
        register(bare, resolved, cli);
      } else if (byokProviderName && !resolved.includes('/')) {
        register(`${byokProviderName}/${resolved}`, resolved, cli);
      }
    }
    return {
      ids: [...ids],
      allowsAnyClaude: false,
      effortsByModel,
      match(requested) {
        return matchAgainstLookup(requested, lookup, false, exec, source, byokEntries);
      },
    };
  }

  // Default model is always offered
  if (defaultModel) {
    const resolvedDefault =
      exec.agent === 'claude-code' && source?.vendor === 'anthropic'
        ? resolveModelAlias(defaultModel)
        : defaultModel;
    ids.add(resolvedDefault);
    const cli = resolveCopilotCliModel(exec, source, resolvedDefault, byokEntries);
    register(defaultModel, resolvedDefault, cli);
    register(resolvedDefault, resolvedDefault, cli);
    if (byokProviderName && !resolvedDefault.includes('/')) {
      register(`${byokProviderName}/${resolvedDefault}`, resolvedDefault, cli);
    } else if (byokProviderName && resolvedDefault.includes('/')) {
      register(resolvedDefault.slice(resolvedDefault.indexOf('/') + 1), resolvedDefault, cli);
    }
  }

  let allowsAnyClaude = false;

  if (exec.agent === 'codex') {
    for (const m of codexList) {
      if (typeof m?.id !== 'string' || !m.id.trim()) continue;
      const slug = m.id.trim();
      ids.add(slug);
      register(slug, slug);
    }
  } else if (exec.agent === 'claude-code' && source?.vendor === 'anthropic') {
    allowsAnyClaude = true;
    for (const cid of CLAUDE_MODELS) {
      ids.add(cid);
      register(cid, cid);
    }
  } else if (exec.agent === 'claude-code' && (source?.vendor === 'strata' || source?.kind === 'local')) {
    ids.add(GATEWAY_LOCAL_MODEL);
    register(GATEWAY_LOCAL_MODEL, GATEWAY_LOCAL_MODEL);
  } else if (exec.agent === 'copilot' && byokProviderName) {
    for (const entry of byokEntries) {
      const bare = typeof entry?.id === 'string' ? entry.id.trim() : '';
      if (!bare) continue;
      const canonical =
        typeof entry.canonical === 'string' && entry.canonical.trim()
          ? entry.canonical.trim()
          : `${byokProviderName}/${bare}`;
      ids.add(bare);
      register(bare, bare, canonical);
      register(canonical, bare, canonical);
    }
  } else if (exec.agent === 'antigravity' && Array.isArray(modelData.agyModels)) {
    for (const m of modelData.agyModels) {
      if (typeof m?.id !== 'string' || !m.id.trim()) continue;
      const id = m.id.trim();
      ids.add(id);
      register(id, id);
    }
  }

  return {
    ids: [...ids],
    allowsAnyClaude,
    effortsByModel,
    match(requested) {
      return matchAgainstLookup(requested, lookup, allowsAnyClaude, exec, source, byokEntries);
    },
  };
}

function getCodexModelsForHome(home, codexModelsByHome) {
  if (!home || !codexModelsByHome) return [];
  if (codexModelsByHome instanceof Map) {
    return codexModelsByHome.get(home) ?? codexModelsByHome.get(home.toLowerCase()) ?? [];
  }
  return codexModelsByHome[home] ?? codexModelsByHome[home.toLowerCase()] ?? [];
}

function resolveCopilotCliModel(exec, source, model, byokEntries) {
  if (exec.agent !== 'copilot' || !source || source.vendor === 'github') return undefined;
  const trimmed = model.trim();
  if (!trimmed) return undefined;
  const lower = trimmed.toLowerCase();
  for (const entry of byokEntries) {
    const bare = typeof entry?.id === 'string' ? entry.id.trim() : '';
    const canonical =
      typeof entry?.canonical === 'string' && entry.canonical.trim()
        ? entry.canonical.trim()
        : `${source.vendor}/${bare}`;
    if (bare.toLowerCase() === lower || canonical.toLowerCase() === lower) {
      return canonical;
    }
  }
  if (trimmed.includes('/')) return trimmed;
  return `${source.vendor}/${trimmed}`;
}

function matchAgainstLookup(requested, lookup, allowsAnyClaude, exec, source, byokEntries) {
  if (typeof requested !== 'string' || !requested.trim()) return null;
  const trimmed = requested.trim();
  const lower = trimmed.toLowerCase();

  // Direct match (exact id or provider/id or alias registered in lookup)
  const direct = lookup.get(lower);
  if (direct) return direct;

  // Claude family alias (sonnet/opus/fable/haiku)
  if (CLAUDE_FAMILY_ALIASES.has(lower)) {
    const resolved = resolveModelAlias(lower);
    const viaAlias = lookup.get(resolved.toLowerCase());
    if (viaAlias) return viaAlias;
    // Also check if explicit lookup contains any `claude-<alias>-*`
    for (const [key, val] of lookup.entries()) {
      if (key.startsWith(`claude-${lower}-`)) return val;
    }
    if (allowsAnyClaude) {
      return { model: resolved };
    }
    return null;
  }

  // Arbitrary claude-* id on claude-code/anthropic
  if (allowsAnyClaude && CLAUDE_MODEL_ID_RE.test(trimmed)) {
    return { model: lower };
  }

  // Explicit Copilot BYOK lookup with `provider/id`
  if (exec.agent === 'copilot' && source && source.vendor !== 'github') {
    const prefix = `${source.vendor.toLowerCase()}/`;
    if (lower.startsWith(prefix)) {
      const bare = trimmed.slice(prefix.length);
      const byBare = lookup.get(bare.toLowerCase());
      if (byBare) {
        return {
          model: byBare.model,
          cliModel: byBare.cliModel ?? resolveCopilotCliModel(exec, source, bare, byokEntries),
        };
      }
    }
  }

  return null;
}

/**
 * Resolve final model + effort + cliModel for a chosen candidate.
 */
function finalizeSelection(candidate, selectedModel, requestedEffort, substituted, requestedModel, cliModelOverride) {
  const { executor, source, level, levelId, offered } = candidate;
  let model = selectedModel || executor.model;
  let cliModel = cliModelOverride;

  if (!cliModel && executor.agent === 'copilot' && source.vendor !== 'github') {
    const matched = offered.match(model);
    cliModel = matched?.cliModel ?? (model.includes('/') ? model : `${source.vendor}/${model}`);
  }

  // Determine raw effort: task effort takes precedence unless we substituted and task didn't specify one.
  const rawEffort = requestedEffort || (executor.effort && executor.effort !== 'config' ? executor.effort : '');
  let effort = '';

  if (executor.agent === 'antigravity') {
    // Antigravity models often carry the effort suffix (e.g. gemini-4-neon-high).
    const suffixMatch = /^(gemini-[a-z0-9.-]+)-(low|medium|high|xhigh)$/i.exec(model);
    if (requestedEffort) {
      effort = geminiEffort(requestedEffort);
      if (suffixMatch) {
        model = `${suffixMatch[1]}-${effort}`;
      }
    } else if (suffixMatch) {
      effort = suffixMatch[2].toLowerCase();
    } else if (rawEffort) {
      effort = geminiEffort(rawEffort);
    } else {
      effort = 'high';
    }
  } else if (executor.agent === 'codex') {
    const supported = offered.effortsByModel.get(model.toLowerCase());
    effort = rawEffort ? fitEffort(rawEffort, supported) : '';
  } else if (executor.agent === 'copilot') {
    const norm = rawEffort ? rawEffort.trim().toLowerCase() : '';
    if (norm === 'ultra') effort = 'max';
    else if (EFFORT_LEVELS.includes(norm)) effort = norm;
  } else if (executor.agent === 'claude-code') {
    if (model.toLowerCase() === GATEWAY_LOCAL_MODEL) {
      effort = '';
    } else if (rawEffort) {
      effort = fitEffort(rawEffort, CLAUDE_EFFORT_LEVELS);
    }
  }

  return {
    ok: true,
    executor: executor.id,
    executorConfig: executor,
    agent: executor.agent,
    source: source.id,
    sourceConfig: source,
    model,
    cliModel: cliModel || model,
    effort,
    level,
    levelId,
    substituted: Boolean(substituted),
    ...(requestedModel ? { requestedModel } : {}),
  };
}

/**
 * Determine active exhaustion timestamp (ms) for a candidate on a given model.
 */
function getCandidateExhaustedUntil(usage, source, agent, model, now) {
  let until = 0;
  const srcEntry = usage?.sources?.[source.id];
  if (typeof srcEntry?.exhaustedUntil === 'number' && srcEntry.exhaustedUntil > now && srcEntry.exhaustedUntil <= 8.64e15) {
    until = Math.max(until, srcEntry.exhaustedUntil);
  }
  if (agent === 'claude-code' && source.vendor === 'anthropic' && model) {
    const modEntry = usage?.models?.[model.toLowerCase()] ?? usage?.models?.[model];
    const modUntil =
      typeof modEntry === 'number'
        ? modEntry
        : typeof modEntry?.exhaustedUntil === 'number'
          ? modEntry.exhaustedUntil
          : 0;
    if (modUntil > now && modUntil <= 8.64e15) {
      until = Math.max(until, modUntil);
    }
  }
  return until > now ? until : null;
}

/**
 * Format Step-5 error message listing when exhausted executors/sources will be free again.
 */
function buildNoExecutorError(eligible, skipped, usage, now, requestedModel, extraReason) {
  const details = [];
  const seenSources = new Set();

  for (const cand of eligible) {
    const until = getCandidateExhaustedUntil(usage, cand.source, cand.executor.agent, cand.executor.model, now);
    const label = `${cand.executor.id} (${cand.source.name || cand.source.id})`;
    if (until) {
      details.push(`${label} — до ${new Date(until).toISOString()}`);
      seenSources.add(cand.source.id);
    } else {
      details.push(`${label} — уже попробован или недоступен`);
    }
  }

  const gatewayDropped = skipped.filter((s) => s.reason === 'gateway-down');
  if (gatewayDropped.length > 0 && (requestedModel?.toLowerCase() === GATEWAY_LOCAL_MODEL || eligible.length === 0)) {
    details.push(
      `${gatewayDropped.map((s) => s.executor).join(', ')} — локальный шлюз лимитов не запущен`,
    );
  }

  if (extraReason) {
    return details.length > 0 ? `${extraReason} (${details.join('; ')}).` : extraReason;
  }
  if (details.length === 0) {
    return 'Нет ни одного подходящего включённого исполнителя в схеме.';
  }
  return `Не осталось доступных исполнителей: ${details.join('; ')}.`;
}

/**
 * Pure synchronous routing planner implementing the algorithm in docs/orchestration.md.
 * Exported for both the launcher runtime and the Electron app's "where would this task go" preview.
 *
 * @param {object} scheme
 * @param {{ model?: string, effort?: string, readOnly?: boolean }} [task]
 * @param {{
 *   usage?: { sources?: Record<string, any>, models?: Record<string, any> },
 *   now?: number,
 *   gatewayUp?: boolean,
 *   codexModelsByHome?: Map<string, any[]> | Record<string, any[]>,
 *   copilotProviders?: Record<string, any[]>,
 *   agyModels?: Array<{ id: string }>,
 *   triedExecutorIds?: Iterable<string>,
 *   afterExecutorId?: string,
 *   substituted?: boolean,
 * }} [envState]
 */
export function planRoute(scheme, task = {}, envState = {}) {
  const subagents = scheme?.subagents;
  if (subagents?.enabled === false) {
    return {
      ok: false,
      reason: 'disabled',
      error: 'Маршрутизация субагентов выключена (subagents.enabled = false).',
      eligible: [],
      skipped: [],
    };
  }

  const now = envState.now ?? Date.now();
  const usage = envState.usage ?? { sources: {}, models: {} };
  const gatewayUp = envState.gatewayUp === true;
  const readOnly = Boolean(task?.readOnly);
  const requestedModel = typeof task?.model === 'string' && task.model.trim() ? task.model.trim() : undefined;
  const requestedEffort = typeof task?.effort === 'string' && task.effort.trim() ? task.effort.trim().toLowerCase() : undefined;
  const tried = new Set(envState.triedExecutorIds ?? []);
  if (envState.afterExecutorId) tried.add(envState.afterExecutorId);
  const alreadySubstituted = Boolean(envState.substituted);

  const sourcesById = new Map();
  for (const src of Array.isArray(scheme?.sources) ? scheme.sources : []) {
    if (src && typeof src.id === 'string') sourcesById.set(src.id, src);
  }

  const modelData = {
    codexModelsByHome: envState.codexModelsByHome,
    copilotProviders: envState.copilotProviders,
    agyModels: envState.agyModels,
  };

  // Step 1: Flatten levels and filter structural eligibility.
  const eligible = [];
  const skipped = [];
  const levels = Array.isArray(subagents?.levels) ? subagents.levels : [];

  for (let li = 0; li < levels.length; li++) {
    const levelObj = levels[li];
    const levelNum = li + 1;
    const levelId = levelObj?.id ?? `l${levelNum}`;
    const executors = Array.isArray(levelObj?.executors) ? levelObj.executors : [];

    for (const exec of executors) {
      if (!exec || typeof exec.id !== 'string') continue;

      if (exec.off === true) {
        skipped.push({ executor: exec.id, level: levelNum, reason: 'executor-off' });
        continue;
      }

      const source = sourcesById.get(exec.source);
      if (!source) {
        skipped.push({ executor: exec.id, level: levelNum, reason: 'missing-source' });
        continue;
      }
      if (source.off === true) {
        skipped.push({ executor: exec.id, level: levelNum, reason: 'source-off', source: source.id });
        continue;
      }

      if (!SUPPORTED_AGENTS.has(exec.agent)) {
        skipped.push({
          executor: exec.id,
          level: levelNum,
          reason: 'unsupported-agent',
          detail: UNSUPPORTED_AGENT_REASONS[exec.agent] ?? `неподдерживаемый агент ${exec.agent}`,
        });
        continue;
      }

      const scope = exec.tasks || 'all';
      if (scope === 'writers' && readOnly) {
        skipped.push({ executor: exec.id, level: levelNum, reason: 'tasks-mismatch', tasks: scope });
        continue;
      }
      if (scope === 'read-only' && !readOnly) {
        skipped.push({ executor: exec.id, level: levelNum, reason: 'tasks-mismatch', tasks: scope });
        continue;
      }

      if (executorNeedsGateway(exec, source) && !gatewayUp) {
        skipped.push({ executor: exec.id, level: levelNum, reason: 'gateway-down', source: source.id });
        continue;
      }

      const offered = offeredModelsForExecutor(exec, source, modelData);
      eligible.push({
        index: eligible.length,
        level: levelNum,
        levelId,
        executor: exec,
        source,
        offered,
      });
    }
  }

  const afterIdx = envState.afterExecutorId
    ? eligible.findIndex((c) => c.executor.id === envState.afterExecutorId)
    : -1;

  // Step 2: Named model (unless we already moved into default substitution after mid-run exhaustion)
  if (requestedModel && !alreadySubstituted) {
    const offering = [];
    for (const cand of eligible) {
      const matched = cand.offered.match(requestedModel);
      if (matched) {
        offering.push({ cand, matched });
      }
    }

    if (offering.length === 0) {
      // Check if an executor was dropped specifically because of gateway-down for `local`
      const reason =
        requestedModel.toLowerCase() === GATEWAY_LOCAL_MODEL &&
        skipped.some((s) => s.reason === 'gateway-down')
          ? 'gateway-down'
          : 'model-not-offered';
      const msg =
        reason === 'gateway-down'
          ? `Модель "${requestedModel}" требует локальный шлюз лимитов (127.0.0.1:8796), но он не запущен.`
          : `Ни один подходящий включённый исполнитель не предлагает модель "${requestedModel}".`;
      return {
        ok: false,
        reason,
        error: msg,
        requestedModel,
        eligible: eligible.map((c) => c.executor.id),
        skipped,
      };
    }

    // First offering executor whose source is not exhausted and not already tried
    for (const { cand, matched } of offering) {
      if (tried.has(cand.executor.id)) continue;
      if (getCandidateExhaustedUntil(usage, cand.source, cand.executor.agent, matched.model, now)) {
        continue;
      }
      return {
        ...finalizeSelection(cand, matched.model, requestedEffort, false, requestedModel, matched.cliModel),
        skipped,
      };
    }

    // All offering executors are exhausted (or already tried):
    // Move to the next eligible non-exhausted executor AFTER the first offering executor,
    // running on its default model.
    const firstOfferingIdx = offering[0].cand.index;
    for (let i = firstOfferingIdx + 1; i < eligible.length; i++) {
      const cand = eligible[i];
      if (tried.has(cand.executor.id)) continue;
      if (getCandidateExhaustedUntil(usage, cand.source, cand.executor.agent, cand.executor.model, now)) {
        continue;
      }
      return {
        ...finalizeSelection(cand, cand.executor.model, requestedEffort, true, requestedModel),
        skipped,
      };
    }

    return {
      ok: false,
      reason: 'exhausted',
      error: buildNoExecutorError(eligible, skipped, usage, now, requestedModel),
      requestedModel,
      eligible: eligible.map((c) => c.executor.id),
      skipped,
      exhausted: eligible.map((c) => ({
        executor: c.executor.id,
        source: c.source.id,
        exhaustedUntil: getCandidateExhaustedUntil(usage, c.source, c.executor.agent, c.executor.model, now),
      })),
    };
  }

  // Step 3 (no model named) or Step 4 continuation after already substituting
  const startIdx = afterIdx >= 0 ? afterIdx + 1 : 0;
  for (let i = startIdx; i < eligible.length; i++) {
    const cand = eligible[i];
    if (tried.has(cand.executor.id)) continue;
    if (getCandidateExhaustedUntil(usage, cand.source, cand.executor.agent, cand.executor.model, now)) {
      continue;
    }
    return {
      ...finalizeSelection(cand, cand.executor.model, requestedEffort, alreadySubstituted, requestedModel),
      skipped,
    };
  }

  return {
    ok: false,
    reason: eligible.length === 0 ? 'no-eligible' : 'exhausted',
    error: buildNoExecutorError(eligible, skipped, usage, now, requestedModel),
    ...(requestedModel ? { requestedModel } : {}),
    eligible: eligible.map((c) => c.executor.id),
    skipped,
    exhausted: eligible.map((c) => ({
      executor: c.executor.id,
      source: c.source.id,
      exhaustedUntil: getCandidateExhaustedUntil(usage, c.source, c.executor.agent, c.executor.model, now),
    })),
  };
}

/**
 * Load lightweight model catalogs (codex models_cache.json files, copilot providers.json)
 * and optionally probe gateway health for a scheme. Fast local I/O only — never spawns CLIs.
 *
 * @param {object} scheme
 * @param {ReturnType<typeof createContext>} ctx
 * @param {{ gatewayUp?: boolean, codexModelsByHome?: Map<string, any[]> | Record<string, any[]>, copilotProviders?: Record<string, any[]>, agyModels?: any[] }} [overrides]
 */
export async function loadRoutingModelData(scheme, ctx, overrides = {}) {
  const sources = Array.isArray(scheme?.sources) ? scheme.sources : [];
  const sourcesById = new Map(sources.filter((s) => s?.id).map((s) => [s.id, s]));
  const levels = Array.isArray(scheme?.subagents?.levels) ? scheme.subagents.levels : [];

  const codexHomes = new Set();
  let needsCopilotProviders = false;
  let needsGatewayProbe = false;

  for (const level of levels) {
    for (const exec of Array.isArray(level?.executors) ? level.executors : []) {
      if (!exec || exec.off === true) continue;
      const src = sourcesById.get(exec.source);
      if (!src || src.off === true) continue;
      if (exec.agent === 'codex' && typeof src.home === 'string' && src.home.trim()) {
        codexHomes.add(src.home.trim());
      }
      if (exec.agent === 'copilot' && src.vendor !== 'github') {
        needsCopilotProviders = true;
      }
      if (executorNeedsGateway(exec, src)) {
        needsGatewayProbe = true;
      }
    }
  }

  const codexModelsPromise =
    overrides.codexModelsByHome !== undefined
      ? Promise.resolve(overrides.codexModelsByHome)
      : (async () => {
          const map = new Map();
          await Promise.all(
            [...codexHomes].map(async (home) => {
              map.set(home, await readCodexModelsCache(home));
            }),
          );
          return map;
        })();

  const copilotProvidersPromise =
    overrides.copilotProviders !== undefined
      ? Promise.resolve(overrides.copilotProviders)
      : needsCopilotProviders
        ? readCopilotProviders(ctx)
        : Promise.resolve({});

  const gatewayPromise =
    overrides.gatewayUp !== undefined
      ? Promise.resolve({ up: Boolean(overrides.gatewayUp), url: DEFAULT_GATEWAY_URL })
      : overrides.skipGatewayProbe
        ? Promise.resolve({ up: undefined, url: DEFAULT_GATEWAY_URL })
        : needsGatewayProbe
          ? probeGateway(ctx)
          : Promise.resolve({ up: false, url: DEFAULT_GATEWAY_URL });

  const [codexModelsByHome, copilotProviders, gateway] = await Promise.all([
    codexModelsPromise,
    copilotProvidersPromise,
    gatewayPromise,
  ]);

  return {
    codexModelsByHome,
    copilotProviders,
    agyModels: overrides.agyModels,
    gatewayUp: gateway.up,
    gatewayUrl: gateway.url,
  };
}

/**
 * Route a task against the current orchestration scheme and usage.json.
 *
 * @param {{ model?: string, effort?: string, readOnly?: boolean }} [task]
 * @param {import('./paths.mjs').CoreContextOptions & {
 *   scheme?: object,
 *   usage?: object,
 *   gatewayUp?: boolean,
 *   codexModelsByHome?: Map<string, any[]> | Record<string, any[]>,
 *   copilotProviders?: Record<string, any[]>,
 *   agyModels?: any[],
 *   triedExecutorIds?: Iterable<string>,
 *   afterExecutorId?: string,
 *   substituted?: boolean,
 * }} [opts]
 */
export async function routeTask(task = {}, opts = {}) {
  const ctx = createContext(opts);
  const scheme = opts.scheme ?? (await loadScheme(ctx)).scheme;
  const usage = opts.usage ?? (await readUsage(ctx));
  const modelData = await loadRoutingModelData(scheme, ctx, {
    ...opts,
    // Defer the localhost HTTP gateway probe until routing would actually pick a gateway-backed executor.
    skipGatewayProbe: opts.gatewayUp === undefined,
  });

  const baseState = {
    usage,
    now: ctx.now(),
    codexModelsByHome: modelData.codexModelsByHome,
    copilotProviders: modelData.copilotProviders,
    agyModels: modelData.agyModels,
    triedExecutorIds: opts.triedExecutorIds,
    afterExecutorId: opts.afterExecutorId,
    substituted: opts.substituted,
  };

  if (opts.gatewayUp !== undefined) {
    return planRoute(scheme, task, { ...baseState, gatewayUp: Boolean(opts.gatewayUp) });
  }

  const optimistic = planRoute(scheme, task, { ...baseState, gatewayUp: true });
  const needsLiveCheck =
    (optimistic.ok && executorNeedsGateway(optimistic.executorConfig, optimistic.sourceConfig)) ||
    task?.model?.trim().toLowerCase() === GATEWAY_LOCAL_MODEL;

  if (!needsLiveCheck) {
    return optimistic;
  }

  const gateway = await probeGateway(ctx);
  if (gateway.up) {
    return optimistic;
  }
  return planRoute(scheme, task, { ...baseState, gatewayUp: false });
}

/**
 * Compute the next executor after mid-run exhaustion on `currentExecutorId`.
 *
 * @param {{ model?: string, effort?: string, readOnly?: boolean }} task
 * @param {{ currentExecutorId: string, triedExecutorIds?: Iterable<string>, substituted?: boolean }} state
 * @param {Parameters<typeof routeTask>[1]} [opts]
 */
export async function routeNext(task, state, opts = {}) {
  const tried = new Set(state?.triedExecutorIds ?? []);
  if (state?.currentExecutorId) tried.add(state.currentExecutorId);
  return routeTask(task, {
    ...opts,
    triedExecutorIds: tried,
    afterExecutorId: state?.currentExecutorId,
    substituted: Boolean(state?.substituted),
  });
}

/**
 * Check whether any enabled, supported executor in the scheme offers `modelSlug`.
 * Used to filter `scheme.rules.models` when building orchestrator instructions.
 *
 * @param {object} scheme
 * @param {string} modelSlug
 * @param {{ codexModelsByHome?: any, copilotProviders?: any, agyModels?: any, gatewayUp?: boolean }} [modelData]
 */
export function isModelOfferedByEnabledExecutors(scheme, modelSlug, modelData = {}) {
  if (!scheme || typeof modelSlug !== 'string' || !modelSlug.trim()) return false;
  if (scheme.subagents?.enabled === false) return false;
  const sourcesById = new Map(
    (Array.isArray(scheme.sources) ? scheme.sources : [])
      .filter((s) => s?.id)
      .map((s) => [s.id, s]),
  );
  const levels = Array.isArray(scheme.subagents?.levels) ? scheme.subagents.levels : [];
  for (const level of levels) {
    for (const exec of Array.isArray(level?.executors) ? level.executors : []) {
      if (!exec || exec.off === true) continue;
      const src = sourcesById.get(exec.source);
      if (!src || src.off === true) continue;
      if (!SUPPORTED_AGENTS.has(exec.agent)) continue;
      if (executorNeedsGateway(exec, src) && modelData.gatewayUp === false) continue;
      const offered = offeredModelsForExecutor(exec, src, modelData);
      if (offered.match(modelSlug)) return true;
    }
  }
  return false;
}

/**
 * Build the orchestrator instructions and concise `agent_start` tool description
 * from the active v2 scheme: MCP tool syntax, `rules.guide`, and filtered `rules.models`.
 *
 * @param {object} scheme
 * @param {{ codexModelsByHome?: any, copilotProviders?: any, agyModels?: any, gatewayUp?: boolean }} [modelData]
 * @returns {{ instructions: string, startToolDescription: string, offeredModelRules: Array<{ model: string, effort?: string, when?: string }> }}
 */
export function buildOrchestratorGuidance(scheme, modelData = {}) {
  const rules = scheme?.rules ?? {};
  const guide = typeof rules.guide === 'string' ? rules.guide.trim() : '';
  const rawModelRules = Array.isArray(rules.models) ? rules.models : [];

  const offeredModelRules = rawModelRules.filter(
    (r) => r && typeof r.model === 'string' && isModelOfferedByEnabledExecutors(scheme, r.model, modelData),
  );

  const modelLines = offeredModelRules.map((r) => {
    const eff = r.effort ? ` (default effort: \`${r.effort}\`)` : '';
    const when = typeof r.when === 'string' && r.when.trim() ? ` — ${r.when.trim()}` : '';
    return `- \`${r.model}\`${eff}${when}`;
  });

  // First line stays <= 245 chars because Codex truncates deferred MCP namespace
  // summaries under <tools> at ~250 characters.
  const modelNames = offeredModelRules.map((r) => r.model).join(', ');
  const baseFirst =
    'Subagent orchestration across scheme levels: agent_start (parallel, non-blocking), agent_wait (all/any), agent_message (follow-up), agent_list, agent_stop.';
  const withModels = modelNames ? `${baseFirst} Models: ${modelNames}.` : baseFirst;
  const firstLine = withModels.length <= 245 ? withModels : baseFirst;

  const toolUsage = [
    firstLine,
    '',
    '## Tools',
    '- `agent_start`: launch a subagent in the background (returns `{ id, executor, agent, source, model, effort, level }` immediately). Start several independent subagents in parallel before waiting.',
    '- `agent_wait`: wait for finished subagents (`mode: "all"` or `"any"`, optional `ids`, `timeout_sec`). Returns final answers for completed agents and progress notes for still-running ones.',
    '- `agent_message`: send a follow-up message on an agent\'s existing thread/session (queued automatically if the agent is still running).',
    '- `agent_list`: list tracked agents and their current status/progress.',
    '- `agent_stop`: cancel a running subagent.',
    'Pass `read_only: true` for read-only exploration/review tasks. Pass `model` and `effort` according to the rules below, or omit them for the default level-1 executor. Reports are written to `~/.orchestration/reports/<id>.md`.',
  ].join('\n');

  const sections = [toolUsage];
  if (guide) {
    sections.push(`## Orchestrator guide\n${guide}`);
  }
  if (modelLines.length > 0) {
    sections.push(`## Model selection rules\n${modelLines.join('\n')}`);
  }

  const instructions = sections.join('\n\n');

  const startParts = [
    'Start a delegated subagent in the background along the orchestration scheme levels. Returns `{ id, executor, agent, source, model, effort, level }` immediately so you can launch multiple independent subagents in parallel and then call `agent_wait`. Set `read_only: true` for read-only investigation/review tasks.',
  ];
  if (modelLines.length > 0) {
    startParts.push('Available model rules:\n' + modelLines.join('\n'));
  }
  if (guide) {
    startParts.push('Guide:\n' + guide);
  }

  return {
    instructions,
    startToolDescription: startParts.join('\n\n'),
    offeredModelRules,
  };
}
