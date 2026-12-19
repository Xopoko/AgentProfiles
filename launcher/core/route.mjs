import { readCodexModelsCache, readCopilotProviders, resolveAgentBinary } from './catalog.mjs';
import { publicHint } from './benchmark-profile.mjs';
import { createContext } from './paths.mjs';
import { loadScheme, readUsage } from './scheme.mjs';
import { CLAUDE_MODELS, DEFAULT_STRATA_URL } from './seed.mjs';
import {
  antigravityQuotaGroup, assembleReserveSnapshot, readReserveSnapshot, resolveReserveAccounts, sourceReserve,
} from './reserve.mjs';
import { loopbackStrata, localStartCommand, startsLocal } from './local-agents.mjs';
import { DEFAULT_PARALLEL, isLocalSource, parallelKey, parallelLimit } from './parallel.mjs';
import { selectLocally } from './local-selector.mjs';
import { effectiveSandbox } from './task-access.mjs';

export const SUPPORTED_AGENTS = new Set([
  'codex',
  'antigravity',
  'copilot',
  'freehand',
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

// Shown to the orchestrating model when the user turns orchestration off in AgentProfiles.
// Kept under ~245 characters, since Codex cuts MCP server summaries at about 250.
export const ORCHESTRATION_DISABLED_MESSAGE =
  'Subagent orchestration is off in AgentProfiles: no new subagents, follow-ups or continuations start. ' +
  'Use Codex built-in tools and subagents instead. agent_wait, agent_list and agent_stop still work for running subagents.';

/** True when the user turned the whole orchestration off (top-level `disabled: true`). */
export function orchestrationDisabled(scheme) {
  return scheme?.disabled === true;
}

const CLAUDE_FAMILY_ALIASES = new Set(['sonnet', 'opus', 'fable', 'haiku']);
const CLAUDE_MODEL_ID_RE = /^claude-[a-z0-9.-]+$/i;
const ROUTING_TAG_RE =
  /^[ \t]*\[(?:(model|effort):[ \t]*([a-z0-9._:/-]+(?:\[[a-z0-9]+\])?)[ \t]*|profile:([^\]\r\n\u2028\u2029]*))\][ \t]*/i;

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
  return isLocalSource(source);
}

export function agentPool(route) {
  return isLocalSource(route.sourceConfig) ? null : parallelKey(route.model, resolveModelAlias);
}

// Advertise configured ceilings, never transient occupancy in cached MCP text.
export function parallelLimits(scheme) {
  const sub = scheme.subagents;
  if (orchestrationDisabled(scheme) || sub?.enabled === false) return;
  const sources = new Map((scheme.sources ?? []).map(s => [s.id, s]));
  const models = new Map();
  let local = false;
  for (const level of sub?.levels ?? []) {
    for (const card of level.executors ?? []) {
      const source = sources.get(card.source);
      if (card.off || !source || source.off) continue;
      if (isLocalSource(source)) {
        local = true;
        continue;
      }
      for (const model of [card.model, ...(card.models ?? [])]) {
        if (!model) continue;
        const key = parallelKey(model, resolveModelAlias);
        models.set(key, parallelLimit(sub, key));
      }
    }
  }
  return {
    models: Object.fromEntries(models), default_per_model: DEFAULT_PARALLEL,
    ...(local && { local_shared: parallelLimit(sub, null) }),
  };
}

export function parallelPermission(scheme) {
  const limits = parallelLimits(scheme);
  if (!limits) return '';
  const entries = Object.entries(limits.models).map(([key, n]) => key + '=' + n);
  if (limits.local_shared) entries.push('all local combined=' + limits.local_shared);
  entries.push('other cloud models each=' + limits.default_per_model);
  const summary = entries.join(', ');
  return 'User-authorized concurrency across chats, accounts and efforts: ' +
    (summary.length > 420 ? 'see agent_models.parallel_limits' : summary) + '.';
}

/**
 * Whether a card's source can run a model at all. Claude Code on a local source
 * always runs the gateway's `local` model, so any other model is not offered there.
 */
function sourceRunsModel(exec, source, model) {
  if (exec.agent === 'claude-code' && isLocalSource(source)) {
    return model.trim().toLowerCase() === GATEWAY_LOCAL_MODEL;
  }
  return true;
}

/**
 * Claude inherits the lead login unless it uses the local gateway. Codex requires a subscription.
 */
function unsupportedSource(exec, source, lead) {
  if (exec.agent === 'freehand') return source.kind !== 'local' || !loopbackStrata(source);
  if (exec.agent === 'claude-code') {
    return source.kind !== 'local' && (source.vendor !== 'anthropic' || source.kind !== 'subscription' ||
      Boolean(lead?.source && lead.source !== source.id));
  }
  return exec.agent === 'codex' && source?.kind !== undefined && source.kind !== 'subscription';
}

/**
 * The local limit gateway address, shared by the availability check and the Claude Code runner.
 *
 * @param {ReturnType<typeof createContext>} ctx
 * @returns {Promise<string>}
 */
export async function gatewayUrl(ctx) {
  const raw = typeof ctx.setting === 'function'
    ? await ctx.setting('ANTHROPIC_BASE_URL')
    : ctx.env?.ANTHROPIC_BASE_URL;
  const configured = typeof raw === 'string' ? raw.trim().replace(/\/+$/, '') : '';
  return configured && /^http:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?$/i.test(configured)
    ? configured
    : DEFAULT_GATEWAY_URL;
}

/** @type {{ at: number, url: string, up: boolean, exhausted?: Record<string, number> } | null} */
let gatewayProbeCache = null;
const GATEWAY_CACHE_MS = 15_000;

/**
 * Check whether the limit gateway is reachable via HTTP GET /gateway/health.
 * Cached briefly (15s) on real machines so parallel `agent_start` calls return immediately.
 *
 * @param {ReturnType<typeof createContext>} ctx
 * @returns {Promise<{ up: boolean, url: string, exhausted?: Record<string, number> }>}
 */
export async function probeGateway(ctx) {
  const url = await gatewayUrl(ctx);
  const useCache = !ctx.isCustom && !ctx.bypassCache;
  const now = ctx.now();
  if (useCache && gatewayProbeCache && gatewayProbeCache.url === url && now - gatewayProbeCache.at < GATEWAY_CACHE_MS) {
    return { up: gatewayProbeCache.up, url, exhausted: gatewayProbeCache.exhausted };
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
    const exhausted = up ? data.exhausted : undefined;
    if (useCache) gatewayProbeCache = { at: now, url, up, exhausted };
    return { up, url, exhausted };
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
 * The configured default is available to automatic selection.
 * For explicit model requests:
 * - If `exec.models` is set: ONLY those models.
 * - Else: default `exec.model` +
 *   - codex: models from that source home's `models_cache.json`
 *   - claude-code / anthropic: `claude-*` ids (catalog + wildcard pattern)
 *   - claude-code / strata: `local` (a local source runs nothing else, even when listed in `models`)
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
  const defaultLookup = new Map();

  const register = (alias, canonical, cliModel, entries = lookup) => {
    if (!alias) return;
    const key = alias.toLowerCase();
    if (!entries.has(key)) {
      entries.set(key, { model: canonical, ...(cliModel ? { cliModel } : {}) });
    }
  };

  const registerConfiguredModel = (raw, entries) => {
    if (!sourceRunsModel(exec, source, raw)) return null;
    const model = exec.agent === 'claude-code' && source?.vendor === 'anthropic'
      ? resolveModelAlias(raw)
      : raw;
    const cliModel = resolveCopilotCliModel(exec, source, model, byokEntries);
    if (byokProviderName && isLocalSource(source) && !cliModel) return null;
    register(raw, model, cliModel, entries);
    register(model, model, cliModel, entries);
    if (byokProviderName) {
      register(cliModel, model, cliModel, entries);
      const alias = model.includes('/') ? model.slice(model.indexOf('/') + 1) : `${byokProviderName}/${model}`;
      register(alias, model, cliModel, entries);
    }
    return model;
  };

  const matchDefault = (requested) => matchAgainstLookup(requested, defaultLookup, false, exec, source, byokEntries);
  if (defaultModel) {
    const model = registerConfiguredModel(defaultModel, defaultLookup);
    if (model && !explicit) {
      ids.add(model);
      for (const [alias, match] of defaultLookup) lookup.set(alias, match);
    }
  }

  if (explicit) {
    if (exec.agent === 'claude-code' && source?.vendor === 'strata' && explicit.includes(GATEWAY_LOCAL_MODEL) &&
        explicit.some(id => id.toLowerCase() === 'qwen4')) {
      register('qwen4', GATEWAY_LOCAL_MODEL);
      register('strata/qwen4', GATEWAY_LOCAL_MODEL);
    }
    for (const raw of explicit) {
      const model = registerConfiguredModel(raw, lookup);
      if (model) ids.add(model);
    }
    return {
      ids: [...ids],
      allowsAnyClaude: false,
      effortsByModel,
      matchDefault,
      match(requested) {
        return matchAgainstLookup(requested, lookup, false, exec, source, byokEntries);
      },
    };
  }

  let allowsAnyClaude = false;

  if (exec.agent === 'codex') {
    // A card with a set model runs only that model; `models` allows more.
    for (const m of defaultModel ? [] : codexList) {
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
  } else if (exec.agent === 'claude-code' && isLocalSource(source)) {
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
    matchDefault,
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
  const normalize = (id) => source.vendor === 'ollama' ? id.toLowerCase().replace(/:latest$/, '') : id.toLowerCase();
  const lower = normalize(trimmed);
  for (const entry of byokEntries) {
    const bare = typeof entry?.id === 'string' ? entry.id.trim() : '';
    const canonical =
      typeof entry?.canonical === 'string' && entry.canonical.trim()
        ? entry.canonical.trim()
        : `${source.vendor}/${bare}`;
    if (normalize(bare) === lower || normalize(canonical) === lower) {
      return canonical;
    }
  }
  if (isLocalSource(source)) return undefined;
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
  const model = executor.agent === 'claude-code' && isLocalSource(source)
    ? GATEWAY_LOCAL_MODEL
    : selectedModel || executor.model;
  let cliModel = cliModelOverride;

  if (!cliModel && executor.agent === 'copilot' && source.vendor !== 'github') {
    const matched = offered.match(model);
    cliModel = matched?.cliModel ?? (model.includes('/') ? model : `${source.vendor}/${model}`);
  }

  return withTaskEffort({
    ok: true,
    executor: executor.id,
    executorConfig: executor,
    agent: executor.agent,
    source: source.id,
    sourceConfig: source,
    model,
    cliModel: cliModel || model,
    ...(executor.agent === 'codex' ? { supportedEfforts: offered.effortsByModel.get(model.toLowerCase()) } : {}),
    level,
    levelId,
    substituted: Boolean(substituted),
    ...(requestedModel ? { requestedModel } : {}),
  }, requestedEffort);
}

// Refit on each turn without rerouting or discarding the runner's session.
export function withTaskEffort(route, requestedEffort) {
  const executor = route.executorConfig;
  let model = route.model;
  // Task effort takes precedence over the card's effort. An effort suffix of a Gemini
  // model is part of the model: only a task effort replaces it, the card's effort does not.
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
    const supported = route.supportedEfforts;
    effort = rawEffort ? fitEffort(rawEffort, supported) : '';
  } else if (executor.agent === 'freehand' && /^qwen4/i.test(model)) {
    effort = fitEffort(rawEffort, ['low', 'medium', 'high', 'xhigh', 'max']) || 'low';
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

  return { ...route, model, cliModel: model === route.model ? route.cliModel : model, effort };
}

/**
 * Old marks may carry a context suffix or family alias.
 */
export function claudeLimitKey(model) {
  return resolveModelAlias(model.trim().replace(/\[[^\]]*\]$/, '')).toLowerCase();
}

function activeMark(entry, now) {
  const until = typeof entry === 'number' ? entry : entry?.exhaustedUntil;
  return Number.isFinite(until) && until > now && until <= 8.64e15
    ? { resetsAt: until, ...(entry?.estimated === true && { estimated: true }),
        ...(entry?.unknownReset === true && { unknownReset: true }) }
    : null;
}

function candidateLimit(usage, source, agent, model, now, accountSources) {
  let latest = null;
  for (const id of [source.id, ...accountSources]) {
    const mark = activeMark(usage?.sources?.[id], now);
    if (mark && mark.resetsAt > (latest?.resetsAt ?? 0)) latest = { reason: 'source-exhausted', ...mark };
  }
  const models = usage?.models ?? {};
  let mark;
  if (agent === 'claude-code' && source.vendor === 'anthropic' && model) {
    const key = claudeLimitKey(model);
    mark = activeMark(models[key], now);
    if (!mark) {
      for (const [id, entry] of Object.entries(models)) {
        if (claudeLimitKey(id) !== key) continue;
        const old = activeMark(entry, now);
        if (old && old.resetsAt > (mark?.resetsAt ?? 0)) mark = old;
      }
    }
  } else if (agent === 'antigravity' && source.vendor === 'google') {
    mark = activeMark(models['antigravity:' + antigravityQuotaGroup(model)], now);
  }
  return mark && mark.resetsAt > (latest?.resetsAt ?? 0) ? { reason: 'model-exhausted', ...mark } : latest;
}

function accountLimit(cand, { usage, now, reserveSnapshot }) {
  const { accountSources } = sourceReserve(cand.source, reserveSnapshot, now);
  return candidateLimit(usage, cand.source, cand.executor.agent, cand.executor.model, now, accountSources);
}

function accountExhaustedUntil(cand, state) {
  return accountLimit(cand, state)?.resetsAt;
}

function buildNoExecutorError(eligible, skipped, state, requestedModel, extraReason) {
  const details = [];
  if (extraReason) return extraReason;

  for (const cand of eligible) {
    const limit = accountLimit(cand, state);
    const label = `${cand.executor.id} (${cand.source.name || cand.source.id})`;
    if (limit) {
      const time = new Date(limit.resetsAt).toISOString();
      const when = limit.estimated ? `проверю в ${time.slice(11, 16)} UTC` : `до ${time}`;
      details.push(`${label} — ${when}`);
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

  if (details.length === 0) {
    return 'Нет ни одного подходящего включённого исполнителя в схеме.';
  }
  return `Не осталось доступных исполнителей: ${details.join('; ')}.`;
}

function legacyRouteError(eligible, skipped, state, requestedModel) {
  return skipped.some((item) => item.reason === 'reserve-threshold' || item.reason === 'reserve-unknown')
    ? describeRouteSkips(skipped)
    : buildNoExecutorError(eligible, skipped, state, requestedModel);
}

function optionalText(value) {
  return typeof value === 'string' ? value.trim() || undefined : undefined;
}

function modelKey(value) {
  return value == null ? '' : resolveModelAlias(String(value).trim()).toLowerCase();
}

function uniqueModels(models) {
  const seen = new Set();
  return models.filter((model) => {
    const key = modelKey(model);
    if (!key || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

// A profile keyed by an alias is the profile of its canonical model: the first
// occurrence keeps its place, later ones add their tags and notes.
function selectionRules(selection) {
  const merged = new Map();
  for (const rule of Array.isArray(selection?.models) ? selection.models : []) {
    if (!optionalText(rule?.model)) continue;
    const key = modelKey(rule.model);
    const tags = Array.isArray(rule.tags) ? rule.tags : [];
    const previous = merged.get(key);
    if (!previous) {
      merged.set(key, { ...rule, model: resolveModelAlias(rule.model), tags });
      continue;
    }
    const seen = new Set(previous.tags.map((tag) => String(tag).trim().toLowerCase()));
    previous.tags = [...previous.tags, ...tags.filter((tag) => !seen.has(String(tag).trim().toLowerCase()))];
    for (const note of ['strong', 'avoid']) {
      const text = optionalText(rule[note]);
      if (text && optionalText(previous[note]) !== text) {
        previous[note] = optionalText(previous[note]) ? `${previous[note].trim()}\n${text}` : text;
      }
    }
  }
  return [...merged.values()];
}

function selectionProfile(rule, useNotes) {
  return {
    model: rule.model,
    tags: Array.isArray(rule.tags) ? rule.tags : [],
    ...(useNotes && rule.strong ? { strong: rule.strong } : {}),
    ...(useNotes && rule.avoid ? { avoid: rule.avoid } : {}),
  };
}

function findSelectionRule(rules, eligible, model) {
  const key = modelKey(model);
  if (!key) return undefined;
  return rules.find((rule) => modelKey(rule.model) === key)
    ?? rules.find((rule) => eligible.some(({ offered }) =>
      offered.matchDefault(model) && offered.matchDefault(rule.model)));
}

function candidateBlock(candidate, model, state) {
  const { usage, reserveSnapshot, now } = state;
  const { source, executor } = candidate;
  const reserve = sourceReserve(source, reserveSnapshot, now, model);
  const limit = candidateLimit(usage, source, executor.agent, model, now, reserve.accountSources);
  if (limit) return limit;
  // The configured gateway already knows its cooldowns, before the CLI starts retrying.
  if (executor.agent === 'claude-code' && source.vendor === 'anthropic' && model) {
    const until = state.gatewayExhausted?.[claudeLimitKey(model)];
    const mark = activeMark(typeof until === 'number' ? until * 1000 : null, now);
    if (mark) return { reason: 'model-exhausted', ...mark };
  }
  if (executor.agent === 'freehand') {
    const loaded = state.localStatus?.[source.id]?.model;
    if (!model || (loaded && loaded !== model)) return { reason: 'source-unavailable' };
  }
  if (executor.agent === 'copilot' && isLocalSource(source)) {
    const served = candidate.offered.match(model) || candidate.offered.matchDefault(model);
    if (!served || !localModelAvailable(source, model, state.localStatus?.[source.id])) {
      return { reason: 'source-unavailable' };
    }
  }
  if (reserve.blocked) {
    const exhaustion = executor.agent === 'antigravity' ? 'model-exhausted' : 'source-exhausted';
    return {
      reason: reserve.reason === 'exhausted' ? exhaustion :
        reserve.reason === 'threshold' ? 'reserve-threshold' : 'reserve-unknown',
      remaining: reserve.remaining,
      resetsAt: reserve.resetsAt,
    };
  }
  if (state.unavailableSources?.has(source.id)) return { reason: 'source-unavailable' };
  return null;
}

function noteSkipped(candidate, model, block) {
  const { executor, source, level } = candidate;
  return { executor: executor.id, source: source.id, model, level, ...block };
}

function legacyBlock(candidate, model, usage, now, state, skipped) {
  const block = candidateBlock(candidate, model, { ...state, usage, now });
  if (!block) return false;
  skipped.push(noteSkipped(candidate, model, block));
  return true;
}

export function primaryChooses(mode) {
  return mode === 'lead' || mode === 'smart';
}

function selectionMetadata({ selection, task, requestedModel, rules, plan }) {
  if (plan?.metadata) return plan.metadata;
  let mode = selection?.mode ?? 'explicit';
  if (requestedModel && !task.localChoice && !(primaryChooses(mode) && task.allowModelFallback === true)) {
    mode = 'explicit';
  }
  const local = task.localChoice;
  const manual = requestedModel && mode === 'explicit';
  const automatic = requestedModel || local?.model;
  const chosen = automatic || (mode !== 'priority' ? selection?.fallback : undefined);
  const rule = rules.find((r) => modelKey(r.model) === modelKey(chosen));
  const canonicalTags = new Map((Array.isArray(rule?.tags) ? rule.tags : [])
    .filter((tag) => typeof tag === 'string').map((tag) => [tag.toLowerCase(), tag]));
  const rawTags = local ? local.model ? local.tags : [] : primaryChooses(mode) ? task.matchedTags : [];
  const tags = Array.isArray(rawTags)
    ? [...new Set(rawTags.filter((tag) => typeof tag === 'string').map((tag) => canonicalTags.get(tag.trim().toLowerCase())).filter(Boolean))].slice(0, 8)
    : [];
  const suppliedReason = local?.reason ?? (primaryChooses(mode) && automatic ? task.selectionReason : undefined);
  const reason = optionalText(suppliedReason)?.replace(/[\r\n\u2028\u2029\u0000-\u001f]/g, ' ').slice(0, 180);
  return {
    mode,
    ...(chosen && { requestedModel: chosen }),
    ...(tags.length && { tags }),
    ...(reason && !manual && { reason }),
  };
}

function planSelectionRoute({ eligible, skipped, selection, task, envState, now, usage, tried, requestedModel, requestedEffort }) {
  const rules = selectionRules(selection);
  const plan = envState.selectionPlan;
  const recommended = !plan && primaryChooses(selection?.mode) && task.allowModelFallback === true;
  const suggestion = recommended ? findSelectionRule(rules, eligible, requestedModel) : undefined;
  const metadata = selectionMetadata({
    selection, task, requestedModel: suggestion?.model ?? requestedModel, rules, plan,
  });
  const primary = metadata.requestedModel;
  const alternatives = recommended && Array.isArray(task.alternativeModels)
    ? task.alternativeModels
        .filter((model) => typeof model === 'string')
        .map((model) => findSelectionRule(rules, eligible, model)?.model)
        .filter(Boolean)
        .slice(0, 8)
    : [];
  const allowFallback = !requestedModel || task.allowModelFallback === true;
  const invalidSuggestion = recommended && requestedModel && !suggestion;
  const ordered = plan?.order ?? uniqueModels([
    invalidSuggestion ? selection?.fallback : primary,
    ...(allowFallback ? [...alternatives, ...rules.map((r) => r.model), ...eligible.map((c) => c.executor.model)] : []),
  ]);
  const inspected = new Set();
  const routingSkipped = [];
  const requestedSkips = [];
  let offered = false;
  for (const [index, model] of ordered.entries()) {
    const key = modelKey(model);
    const requested = requestedModel && key === modelKey(requestedModel);
    const explicit = metadata.mode === 'explicit' && key === modelKey(primary);
    const matches = eligible.flatMap((candidate) => {
      const assigned = candidate.offered.matchDefault(model);
      const match = explicit ? candidate.offered.match(model) : assigned;
      return match ? [{ candidate, match, assigned: Boolean(assigned) }] : [];
    });
    // Prefer actual assignments for a named model, without letting catalog
    // metadata change which unassigned models can be requested explicitly.
    const assignedOnly = selection && explicit && matches.some((item) => item.assigned);
    // Structural eligibility was checked before matching. Report related skips, not
    // unrelated executors that happen to be disabled or require different access.
    for (const skip of skipped) {
      if (modelKey(skip.model) !== key || inspected.has(skip.executor) || tried.has(skip.executor)) continue;
      inspected.add(skip.executor);
      routingSkipped.push(skip);
    }
    for (const { candidate, match, assigned } of matches) {
      if (assignedOnly && !assigned) continue;
      offered = true;
      const attempted = tried.has(candidate.executor.id);
      if (attempted && !requested) continue;
      const block = candidateBlock(candidate, match.model, { ...envState, usage, now });
      if (requested && (attempted || block)) {
        const { executor, source } = candidate;
        requestedSkips.push({
          executor: executor.id, label: `${executor.id} (${source.name || source.id})`,
          ...(attempted && !block?.resetsAt ? { reason: 'tried' } : block),
        });
      }
      if (attempted) continue;
      if (block) {
        const skippedCandidate = noteSkipped(candidate, match.model, block);
        const skipKey = JSON.stringify([candidate.executor.id, block.reason === 'model-exhausted' ? match.model : '']);
        if (!inspected.has(skipKey)) routingSkipped.push(skippedCandidate);
        inspected.add(skipKey);
        continue;
      }
      const substituted = Boolean(primary && modelKey(primary) !== key);
      return {
        ...finalizeSelection(candidate, match.model, requestedEffort, substituted, primary, match.cliModel),
        skipped: [...skipped, ...routingSkipped.filter((item) => !skipped.includes(item))],
        routingSkipped,
        selectionPlan: { metadata, order: ordered.slice(index) },
      };
    }
  }

  const reason = eligible.length === 0 ? 'no-eligible' : offered ? 'exhausted' : 'model-not-offered';
  const reportRequested = requestedModel && reason === 'exhausted';
  return {
    ok: false,
    reason,
    error: reportRequested || routingSkipped.length > 0
      ? describeRouteSkips(reportRequested && requestedSkips.length ? requestedSkips : routingSkipped)
      : buildNoExecutorError(eligible, skipped, { ...envState, usage, now }, requestedModel,
        reason === 'model-not-offered' && requestedModel ? `Ни одна доступная карточка не предлагает модель «${requestedModel}»` : undefined),
    ...(primary ? { requestedModel: primary } : {}),
    eligible: eligible.map((c) => c.executor.id),
    skipped: [...skipped, ...routingSkipped.filter((item) => !skipped.includes(item))],
    routingSkipped,
  };
}

function describeRouteSkips(skipped) {
  if (!skipped.length) return 'Не осталось доступных исполнителей.';
  const descriptions = {
    tried: 'уже попробован',
    'executor-off': 'исполнитель выключен',
    'source-off': 'источник выключен',
    'missing-source': 'источник отсутствует',
    'agent-missing': 'программа не установлена',
    'unsupported-agent': 'агент недоступен для этой схемы',
    'unsupported-source': 'агент не работает с этим источником',
    'tasks-mismatch': 'права на файлы не подходят',
    'gateway-down': 'локальный шлюз не запущен',
    'source-unavailable': 'сервер или модель недоступны',
    'source-exhausted': 'лимит источника исчерпан',
    'model-exhausted': 'лимит модели исчерпан',
    'reserve-threshold': 'достигнут личный резерв',
    'reserve-unknown': 'не удалось проверить личный резерв',
  };
  return 'Не осталось доступных исполнителей. ' + skipped.map((item) => {
    const time = typeof item.resetsAt === 'number' && item.resetsAt <= 8.64e15
      ? new Date(item.resetsAt).toISOString()
      : '';
    if (item.label && ['source-exhausted', 'model-exhausted', 'tried'].includes(item.reason)) {
      const check = time && item.estimated ? `проверю в ${time.slice(11, 16)} UTC` : '';
      const detail = check || (time ? 'до ' + time : descriptions[item.reason] ?? item.reason);
      return `${item.label} — ${detail}.`;
    }
    const reset = time && !item.estimated ? ` (сброс ${time})` : '';
    return `${item.executor}: ${descriptions[item.reason] ?? item.reason}${reset}.`;
  }).join(' ');
}

function selectionProfiles(scheme, task, state, accepts = () => true) {
  if (scheme.subagents?.enabled === false || orchestrationDisabled(scheme)) return [];
  const selection = scheme.rules?.selection;
  const { eligible } = collectRouteCandidates(scheme, task, state);
  const rules = selectionRules(selection);
  return rules.flatMap(rule => {
    const routes = eligible.flatMap(candidate => {
      const { executor, source, offered } = candidate;
      const matched = offered.matchDefault(rule.model);
      if (!matched || !accepts(candidate, matched.model)) return [];
      const model = executorNeedsGateway(executor, source) ? GATEWAY_LOCAL_MODEL : matched.model;
      return [{ agent: executor.agent, source: source.id, model }];
    });
    if (!routes.length) return [];
    const profile = selectionProfile(rule, selection.useNotes !== false);
    if (selection.mode === 'smart') profile.routes = routes;
    return [profile];
  });
}

export function availableSelectionModels(scheme, task, state) {
  return selectionProfiles(scheme, task, state, (candidate, model) => !candidateBlock(candidate, model, state));
}

/**
 * Profiles assigned by the scheme alone, for tool descriptions that clients cache.
 * Limits, servers, catalogs and installed CLIs are checked when a task starts.
 */
export function assignedSelectionModels(scheme, task) {
  // For discovery, build provider aliases from assigned local cards. Never use
  // these in the live route, which checks the real provider catalog.
  const sources = new Map((scheme.sources ?? []).map(source => [source.id, source]));
  const copilotProviders = Object.create(null);
  for (const level of scheme.subagents?.levels ?? []) {
    for (const card of level.executors ?? []) {
      const source = sources.get(card.source);
      if (card.off || card.agent !== 'copilot' || !isLocalSource(source) || !card.model) continue;
      const provider = source.vendor || source.id;
      const prefix = provider.toLowerCase() + '/';
      const id = card.model.trim();
      (copilotProviders[provider] ??= []).push({
        id: id.toLowerCase().startsWith(prefix) ? id.slice(prefix.length) : id,
      });
    }
  }
  return selectionProfiles(scheme, task, { gatewayUp: true, copilotProviders });
}

function collectRouteCandidates(scheme, task, envState) {
  const gatewayUp = envState.gatewayUp === true;
  const readOnly = Boolean(task?.readOnly) || scheme?.subagents?.sandbox === 'read-only';
  const subagents = scheme?.subagents;
  const lead = scheme?.orchestrators?.find((o) => o?.agent === 'claude-code' && !o.off);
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

      const skip = (reason, detail = {}) => skipped.push({
        executor: exec.id, source: exec.source, model: exec.model, level: levelNum, reason, ...detail,
      });
      if (exec.off === true) {
        skip('executor-off');
        continue;
      }

      const source = sourcesById.get(exec.source);
      if (!source) {
        skip('missing-source');
        continue;
      }
      if (source.off === true) {
        skip('source-off');
        continue;
      }

      if (!SUPPORTED_AGENTS.has(exec.agent)) {
        skip('unsupported-agent', {
          detail: UNSUPPORTED_AGENT_REASONS[exec.agent] ?? `неподдерживаемый агент ${exec.agent}`,
        });
        continue;
      }
      if (unsupportedSource(exec, source, lead)) {
        skip('unsupported-source');
        continue;
      }

      if (envState.missingAgents?.has(exec.agent) || (envState.resolveAgentBinary && !envState.resolveAgentBinary(envState, exec.agent))) {
        skip('agent-missing');
        continue;
      }

      const scope = exec.tasks || 'all';
      const fullAccessOnly = task?.excludeFullAccess && scope !== 'read-only' &&
        effectiveSandbox(scheme, exec, false) === 'full-access';
      if (readOnly && (scope === 'writers' || fullAccessOnly)) {
        skip('tasks-mismatch', { tasks: 'writers' });
        continue;
      }
      if (scope === 'read-only' && !readOnly) {
        skip('tasks-mismatch', { tasks: scope });
        continue;
      }

      if (executorNeedsGateway(exec, source) && !gatewayUp) {
        skip('gateway-down');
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

  return { eligible, skipped };
}

// Resuming a session must keep the original executor. Recheck the user's
// current permissions without running discovery or choosing a new model.
export function resumeCandidate(scheme, executorId, readOnly) {
  if (orchestrationDisabled(scheme) || scheme.subagents?.enabled === false) return;
  return collectRouteCandidates(scheme, { readOnly }, { gatewayUp: true }).eligible
    .find(c => c.executor.id === executorId);
}

/**
 * Pure synchronous routing planner implementing the algorithm in docs/orchestration.md.
 * Exported for both the launcher runtime and the Electron app's "where would this task go" preview.
 *
 * @param {object} scheme
 * @param {{ model?: string, effort?: string, readOnly?: boolean, text?: string, allowModelFallback?: boolean, matchedTags?: string[], selectionReason?: string, alternativeModels?: string[] }} [task]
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
 *   selectionPlan?: { metadata: object, order: string[] },
 *   reserveSnapshot?: object,
 *   unavailableSources?: Set<string>,
 *   missingAgents?: Set<string>,
 *   localStatus?: Record<string, object>,
 * }} [envState]
 */
export function planRoute(scheme, task = {}, envState = {}) {
  const subagents = scheme?.subagents;
  if (orchestrationDisabled(scheme)) {
    return { ok: false, reason: 'disabled', error: ORCHESTRATION_DISABLED_MESSAGE, eligible: [], skipped: [] };
  }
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
  const requestedModel = optionalText(task?.model);
  const requestedEffort = optionalText(task?.effort)?.toLowerCase();
  const tried = new Set(envState.triedExecutorIds ?? []);
  if (envState.afterExecutorId) tried.add(envState.afterExecutorId);
  const alreadySubstituted = Boolean(envState.substituted);
  const { eligible, skipped } = collectRouteCandidates(scheme, task, envState);
  const selection = scheme?.rules?.selection;
  if (selection || (requestedModel && task.allowModelFallback === false)) {
    return planSelectionRoute({
      eligible, skipped, selection, task, envState, now, usage, tried, requestedModel, requestedEffort,
    });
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
      if (legacyBlock(cand, matched.model, usage, now, envState, skipped)) {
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
      if (legacyBlock(cand, cand.executor.model, usage, now, envState, skipped)) {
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
      error: legacyRouteError(eligible, skipped, { ...envState, usage, now }, requestedModel),
      requestedModel,
      eligible: eligible.map((c) => c.executor.id),
      skipped,
      exhausted: eligible.map((c) => ({
        executor: c.executor.id,
        source: c.source.id,
        exhaustedUntil: accountExhaustedUntil(c, { ...envState, usage, now }),
      })),
    };
  }

  // Step 3 (no model named) or Step 4 continuation after already substituting
  const startIdx = afterIdx >= 0 ? afterIdx + 1 : 0;
  for (let i = startIdx; i < eligible.length; i++) {
    const cand = eligible[i];
    if (tried.has(cand.executor.id)) continue;
    if (legacyBlock(cand, cand.executor.model, usage, now, envState, skipped)) {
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
    error: legacyRouteError(eligible, skipped, { ...envState, usage, now }, requestedModel),
    ...(requestedModel ? { requestedModel } : {}),
    eligible: eligible.map((c) => c.executor.id),
    skipped,
    exhausted: eligible.map((c) => ({
      executor: c.executor.id,
      source: c.source.id,
      exhaustedUntil: accountExhaustedUntil(c, { ...envState, usage, now }),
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
    gatewayExhausted: gateway.exhausted &&
      (await ctx.setting('ANTHROPIC_BASE_URL'))?.trim().replace(/\/+$/, '') === gateway.url
      ? gateway.exhausted : undefined,
  };
}

function localModelAvailable(source, model, reading) {
  const id = model.toLowerCase().replace(/^(strata|ollama)\//, '');
  if (source.vendor === 'strata') return typeof reading?.family !== 'string' || reading.family.toLowerCase() === id;
  if (source.vendor !== 'ollama' || !Array.isArray(reading?.models)) return true;
  const normalize = (name) => name.toLowerCase().replace(/:latest$/, '');
  return reading.models.some((name) => normalize(name) === normalize(id));
}

async function findUnavailableLocalSources(scheme, ctx, opts, localStatus) {
  if (opts.unavailableSources) return new Set(opts.unavailableSources);
  if (opts.skipPreRunProbe || opts.customRunner) return new Set();
  const activeSourceIds = new Set(scheme.subagents?.levels?.flatMap((level) =>
    level.executors.filter((executor) => !executor.off && (scheme.rules?.selection || ['copilot', 'freehand'].includes(executor.agent))).map((executor) => executor.source),
  ) ?? []);
  const sources = scheme.sources?.filter((s) =>
    !s.off && s.kind === 'local' && ['strata', 'ollama'].includes(s.vendor) && activeSourceIds.has(s.id),
  ) ?? [];
  const checks = new Map();
  const unavailable = new Set();
  await Promise.all(sources.map(async (source) => {
    const ollama = source.vendor === 'ollama';
    let url;
    try {
      url = new URL(source.url || (ollama ? 'http://127.0.0.1:11434' : DEFAULT_STRATA_URL));
    } catch {
      unavailable.add(source.id);
      return;
    }
    // Probe the configured local server. Other endpoints are handled by their
    // executor, without forwarding a request from the model selector.
    if (!['http:', 'https:'].includes(url.protocol) || !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) || url.username || url.password) return;
    const endpoint = url.origin + url.pathname.replace(/\/+$/, '').replace(/\/v1$/, '') + (ollama ? '/api/tags' : '/health');
    if (!checks.has(endpoint)) {
      checks.set(endpoint, (async () => {
        try {
          const signal = AbortSignal.timeout(1600);
          const response = await ctx.fetch(endpoint, {
            signal: opts.signal ? AbortSignal.any([signal, opts.signal]) : signal,
            redirect: 'error',
          });
          if (!response.ok) return false;
          const health = await response.json();
          if (ollama) return Array.isArray(health?.models) && { models: health.models.map((m) => m.name).filter(Boolean) };
          return health != null && typeof health === 'object' && health.loaded !== false && health.status !== 'error' && health;
        } catch {
          return false;
        }
      })());
    }
    const reading = await checks.get(endpoint);
    if (reading) localStatus[source.id] = reading;
    else if (!startsLocal(scheme, source) || !await localStartCommand(ctx)) unavailable.add(source.id);
  }));
  return unavailable;
}

// Without profiles or reserves there is no reserve snapshot. An active source
// mark still has to close every source of the same account.
async function accountMap(scheme, ctx, usage, now) {
  const marked = Object.values(usage?.sources ?? {}).some((entry) =>
    activeMark(entry, now));
  if (!marked) return null;
  return assembleReserveSnapshot(await resolveReserveAccounts(ctx, scheme.sources ?? []), null);
}

const binaries = new Map();

export function binaryLookup(ctx, opts) {
  const lookup = opts.resolveAgentBinary ?? resolveAgentBinary;
  const cacheable = !ctx.isCustom && !ctx.bypassCache && !opts.resolveAgentBinary;
  const cache = cacheable ? binaries : new Map();
  return (agent) => {
    let hit = cache.get(agent);
    if (!hit || ctx.now() - hit.at >= 60_000) {
      hit = { at: ctx.now(), value: lookup(ctx, agent) };
      cache.set(agent, hit);
    }
    return hit.value;
  };
}

export async function missingAgentIds(scheme, ctx, opts, lookup = binaryLookup(ctx, opts), candidates) {
  if (opts.missingAgents) return new Set(opts.missingAgents);
  const missing = new Set();
  if (!opts.resolveAgentBinary && opts.customRunner) return missing;
  const agents = candidates ?? new Set(scheme.subagents?.levels?.flatMap((level) =>
    (level?.executors ?? []).filter((e) => e && !e.off && SUPPORTED_AGENTS.has(e.agent)).map((e) => e.agent)));
  await Promise.all([...agents].map(async (agent) => {
    if (!await lookup(agent)) missing.add(agent);
  }));
  return missing;
}

export async function planningState(scheme, ctx, opts) {
  const hasSelection = Boolean(scheme.rules?.selection);
  const usesReserves = scheme.sources?.some((source) => source.reservePercent > 0);
  const readSnapshot = () => readReserveSnapshot(ctx, scheme);
  const needsRefresh = usesReserves && !opts.skipPreRunProbe && !opts.customRunner;
  let reserveSnapshot = opts.reserveSnapshot;
  if (reserveSnapshot == null && (usesReserves || hasSelection)) {
    reserveSnapshot = needsRefresh
      ? import('./status.mjs').then(({ refreshReserveSnapshot }) => refreshReserveSnapshot(ctx, scheme)).catch(readSnapshot)
      : readSnapshot();
  }
  const localStatus = opts.localStatus ?? {};
  const [usage, modelData, reserve, unavailableSources, missingAgents] = await Promise.all([
    opts.usage ?? readUsage(ctx),
    loadRoutingModelData(scheme, ctx, {
      ...opts,
      // Current model cards require known gateway availability. Legacy planning
      // defers the probe until it picks a gateway-backed executor.
      skipGatewayProbe: !hasSelection || Boolean(opts.skipPreRunProbe || opts.customRunner),
    }),
    reserveSnapshot,
    findUnavailableLocalSources(scheme, ctx, opts, localStatus),
    missingAgentIds(scheme, ctx, opts),
  ]);
  const now = ctx.now();
  return {
    ...modelData,
    usage,
    now,
    reserveSnapshot: reserve ?? await accountMap(scheme, ctx, usage, now),
    unavailableSources, localStatus, missingAgents,
    triedExecutorIds: opts.triedExecutorIds,
    afterExecutorId: opts.afterExecutorId,
    substituted: opts.substituted,
    selectionPlan: opts.selectionPlan,
  };
}

export async function readSelectionCatalog(task = {}, opts = {}) {
  const ctx = createContext(opts);
  const scheme = opts.scheme ?? (await loadScheme(ctx)).scheme;
  const selection = scheme.rules?.selection;
  if (orchestrationDisabled(scheme)) {
    return { enabled: false, disabled: true, mode: selection?.mode ?? 'legacy', models: [], message: ORCHESTRATION_DISABLED_MESSAGE };
  }
  if (!selection || scheme.subagents?.enabled === false) {
    return { enabled: scheme.subagents?.enabled !== false, mode: selection?.mode ?? 'legacy', models: [] };
  }
  const state = await planningState(scheme, ctx, opts);
  let models = availableSelectionModels(scheme, task, state);
  if (selection.mode === 'smart') {
    const { smartSnapshot, smartProfiles } = await import('./smart.mjs');
    models = smartProfiles(models, await smartSnapshot(ctx, scheme), task.readOnly === true, true);
  }
  const fallback = models.find((profile) => modelKey(profile.model) === modelKey(selection.fallback))?.model;
  return { enabled: true, mode: selection.mode, models, ...(fallback ? { fallback } : {}) };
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
  if (scheme.subagents?.enabled === false || orchestrationDisabled(scheme)) return planRoute(scheme, task);
  // A batch shares only concurrent probes. A job arriving after a slow path
  // check reads fresh usage. Local decisions can update their own clock and usage.
  const planning = opts.planning ?? {};
  planning.state ??= planningState(scheme, ctx, opts).finally(() => { planning.state = null; });
  const state = { ...await planning.state };
  opts.signal?.throwIfAborted();
  const selection = scheme.rules?.selection;
  // Defer observation until dispatch, reusing this launch's existing probes.
  if (selection?.mode === 'smart') {
    opts.observeSmart?.(() => availableSelectionModels(scheme, task, state));
  }
  if (selection || opts.gatewayUp !== undefined) {
    if (
      selection?.mode === 'local' &&
      !state.selectionPlan &&
      !optionalText(task.model) &&
      optionalText(task.text)
    ) {
      const candidates = availableSelectionModels(scheme, task, state);
      const pick = opts.selectLocally ?? selectLocally;
      if (candidates.length > 0) {
        const suggested = await pick({
          scheme, task: task.text, candidates, signal: opts.signal, fetchImpl: ctx.fetch,
        });
        opts.signal?.throwIfAborted();
        const model = candidates.find((candidate) => modelKey(candidate.model) === modelKey(suggested?.model))?.model;
        const reason = suggested?.model && !model ? 'Локальная модель предложила недоступный вариант' : suggested?.reason;
        state.now = ctx.now();
        if (opts.usage === undefined) state.usage = await readUsage(ctx);
        task = { ...task, localChoice: { model, reason, tags: model ? suggested.tags : [] } };
      }
    }
    return planRoute(scheme, task, state);
  }

  const optimistic = planRoute(scheme, task, { ...state, gatewayUp: true });
  const needsLiveCheck =
    (optimistic.ok && executorNeedsGateway(optimistic.executorConfig, optimistic.sourceConfig)) ||
    task?.model?.trim().toLowerCase() === GATEWAY_LOCAL_MODEL;
  if (!needsLiveCheck) return optimistic;

  const gateway = await probeGateway(ctx);
  return gateway.up ? optimistic : planRoute(scheme, task, { ...state, gatewayUp: false });
}

/**
 * Compute the next executor after mid-run exhaustion on `currentExecutorId`.
 *
 * @param {{ model?: string, effort?: string, readOnly?: boolean }} task
 * @param {{ currentExecutorId: string, triedExecutorIds?: Iterable<string>, substituted?: boolean, selectionPlan?: { metadata: object, order: string[] } }} state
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
    selectionPlan: state?.selectionPlan,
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
  if (scheme.subagents?.enabled === false || orchestrationDisabled(scheme)) return false;
  const lead = scheme.orchestrators?.find((o) => o?.agent === 'claude-code' && !o.off);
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
      if (!SUPPORTED_AGENTS.has(exec.agent) || unsupportedSource(exec, src, lead)) continue;
      if (executorNeedsGateway(exec, src) && modelData.gatewayUp === false) continue;
      const offered = offeredModelsForExecutor(exec, src, modelData);
      if (offered.match(modelSlug)) return true;
    }
  }
  return false;
}

// Discovery usually has no turn metadata. Use configured routes, independent of
// quotas and CLI availability. Each launch still checks the caller's access.
export function launchAccess(scheme, callerSandbox) {
  const separate = { unifiedLaunch: false, mixedAccess: false, fullAccessModels: [] };
  if (orchestrationDisabled(scheme) || scheme.subagents?.enabled === false || scheme.subagents?.sandbox === 'read-only') return separate;
  const { eligible, skipped } = collectRouteCandidates(scheme, {}, { gatewayUp: true });
  // Keep the advertised reader pool when the client omits the mode. This
  // only filters candidates. Actual sandbox checks still receive 'unknown'.
  const mode = callerSandbox === 'unknown' ? undefined : callerSandbox;
  const full = eligible.filter(({ executor }) => effectiveSandbox(scheme, executor, false, mode) === 'full-access');
  if (!full.length) return separate;
  // The writer query skipped active read-only cards. They still need agent_read.
  const hasReaders = skipped.some(item => item.reason === 'tasks-mismatch');
  const unifiedLaunch = full.length === eligible.length && !hasReaders;
  // The same model can be assigned to more than one account. Only label
  // models exclusive to full-access cards. Routing always checks the card.
  const models = cards => uniqueModels(cards.flatMap(({ executor }) =>
    [executor.model, ...(executor.models ?? [])]).map(model => resolveModelAlias(model)));
  const ordinaryCards = eligible.filter(card => !full.includes(card));
  if (hasReaders) {
    const readers = collectRouteCandidates(scheme, { readOnly: true }, { gatewayUp: true });
    ordinaryCards.push(...readers.eligible.filter(card => card.executor.tasks === 'read-only'));
  }
  const ordinary = new Set(models(ordinaryCards).map(modelKey));
  const fullAccessModels = unifiedLaunch ? [] : models(full).filter(model => !ordinary.has(modelKey(model)));
  return { unifiedLaunch, mixedAccess: !unifiedLaunch, fullAccessModels };
}

// Project the configured profiles without probing accounts, quotas or provider CLIs.
// Discovery and updates must agree on which models each launch tool can select.
export function assignedGuidance(scheme, callerSandbox) {
  const guidance = buildOrchestratorGuidance(scheme, {}, callerSandbox);
  if (!primaryChooses(scheme.rules?.selection?.mode) || orchestrationDisabled(scheme) ||
      scheme.subagents?.enabled === false) return { scheme, ...guidance };
  const choices = readOnly => assignedSelectionModels(scheme, {
    readOnly, excludeFullAccess: readOnly && guidance.mixedAccess,
  }).map(({ routes, ...profile }) => {
    const hint = routes && publicHint(profile.model, routes);
    return hint ? { ...profile, publicBenchmarks: hint } : profile;
  });
  return {
    scheme,
    ...guidance,
    choices: {
      ...(!guidance.unifiedLaunch && { agent_read: choices(true) }),
      agent_start: choices(false),
    },
  };
}

/**
 * Build the orchestrator instructions and concise `agent_start` tool description
 * from the active v2 scheme: MCP tool syntax, `rules.guide`, and filtered `rules.models`.
 *
 * @param {object} scheme
 * @param {{ codexModelsByHome?: any, copilotProviders?: any, agyModels?: any, gatewayUp?: boolean }} [modelData]
 * @param {string} [callerSandbox]
 * @returns {{ instructions: string, startToolDescription: string, unifiedLaunch?: boolean, mixedAccess?: boolean, fullAccessModels?: string[], offeredModelRules: Array<{ model: string, effort?: string, when?: string }> }}
 */
export function buildOrchestratorGuidance(scheme, modelData = {}, callerSandbox) {
  if (orchestrationDisabled(scheme)) {
    return {
      instructions: ORCHESTRATION_DISABLED_MESSAGE,
      startToolDescription: ORCHESTRATION_DISABLED_MESSAGE,
      offeredModelRules: [],
    };
  }
  const rules = scheme?.rules ?? {};
  const permission = parallelPermission(scheme);
  const concurrency = permission && permission + ' Use as many independent workers as useful within these caps. If full, wait for a slot.';
  const guide = typeof rules.guide === 'string' ? rules.guide.trim() : '';
  const selection = rules.selection;
  const routing = selection?.mode === 'lead'
    ? 'Choose by task fit from ordered profiles. Pass model, matched_tags and a short selection_reason. Set allow_model_fallback=true for suggestions. Ties favor earlier profiles. Omit model if none fit. Availability checked at launch.'
    : 'Launch directly. Omit model unless explicitly requested.';
  const access = launchAccess(scheme, callerSandbox);
  const { unifiedLaunch, mixedAccess, fullAccessModels } = access;
  const fullAccessHint = fullAccessModels.length ? ' ' + JSON.stringify(fullAccessModels) : '';
  const launchAdvice = unifiedLaunch
    ? 'Use agent_start for every task. Each subagent gets its configured permissions automatically.'
    : mixedAccess
      ? `Always use agent_start without read_only for Full access cards${fullAccessHint}, including searches and reviews. For other cards use agent_read for inspection, agent_start for edits or mixed jobs (read_only=true for readers).`
      : 'Use agent_read for inspection, agent_start for edits or mixed jobs (read_only=true for readers).';
  const accessAdvice = (unifiedLaunch ? '' : 'For external reads pass exact read_dirs to agent_read. Mac readers can request Git HEAD diff/show, ./dev check and ./dev test changed --plan. ') +
    'Set apple_build on each trusted Xcode test/build turn. Request test results, let the worker choose commands. On blocked, address the reported cause before resuming the same id. Never count partial work as verified.';
  const effortAdvice = 'Choose effort afresh for each task and follow-up. Honor explicit requests. Use the lowest reliable level for the reasoning and risk involved. Raise it for unresolved uncertainty or failed attempts.';
  const batchAdvice = `Batch independent tasks in jobs with shared cwd. ${launchAdvice} Use wait_sec=300 instead of polling. Jobs allow fallback by default. Pin explicit requests with allow_model_fallback=false.`;
  const continuity = 'Keep delegating throughout complex work. At integration, review, testing, fixes and final verification, send remaining independent work back to its owners before doing it yourself. Prefer existing IDs: jobs:[{id,task,effort,phase}] or agent_message; send only the delta. Name owners consistently. Use a different reviewer for independent review. Record decisions and next checks in checkpoint. After compaction, resume or reconnect use agent_list(checkpoint_only=true) then search by ids or query. Use revision=true and since_revision for repeated pages. Reuse available IDs. Check interrupted work before retrying. Stop when verified.';
  const rawModelRules = Array.isArray(rules.models) ? rules.models : [];

  const offeredModelRules = rawModelRules.filter(
    (r) => r && typeof r.model === 'string' && isModelOfferedByEnabledExecutors(scheme, r.model, modelData),
  );

  const modelLines = offeredModelRules.map((r) => {
    const eff = r.effort ? ` (default effort: \`${r.effort}\`)` : '';
    const when = typeof r.when === 'string' && r.when.trim() ? ` — ${r.when.trim()}` : '';
    return `- \`${r.model}\`${eff}${when}`;
  });

  if (selection?.mode === 'smart') {
    const defaultModel = optionalText(selection.fallback);
    return {
      instructions: [
        'You are the Primary Agent. Own key decisions, complex work and integration. Delegate verifiable parts when worthwhile. Check results by risk.',
        `Batch jobs with shared cwd. ${launchAdvice} wait_sec=300 or 0 for parallel work. Wait only for pending IDs.`,
        concurrency,
        'Reuse id with delta and fresh effort. Checkpoint decisions. After restart/compaction use agent_list(checkpoint_only=true), then query or ids. For repeated pages use revision=true then since_revision. Block on agent_wait instead of polling. For redundant work use skip_if_running, omit for independent runs.',
        `Smart: omit model for the default${defaultModel ? ' ' + JSON.stringify(defaultModel) : ''}. Suggest a better fit from profiles with allow_model_fallback=true (default in jobs). Pin user requests with false. agent_models has notes, history and benchmarks if needed.`,
        'Use +/- as public model strengths/weaknesses relative to tested peers. Prefer user guidance and matching local runs. CLI and effort may differ.',
        'Honor explicit effort, otherwise choose the lowest reliable level each turn. ' +
          (unifiedLaunch ? 'Use apple_build for trusted Xcode/Swift builds.' : 'Pass exact read_dirs for external reads and apple_build on trusted Xcode/Swift writer turns.'),
        guide,
      ].filter(Boolean).join('\n'),
      startToolDescription: 'Delegate bounded tasks. Retain key work and integration.',
      ...access,
      offeredModelRules,
    };
  }

  if (scheme.subagents?.economy === true) {
    return {
      instructions: [
        'Send paths, goal & checks once. Use parts only for one shared task at the same effort. Reuse id for related tasks.',
        continuity,
        batchAdvice, concurrency,
        'Handle trivial work directly. Verify key changes and blockers with targeted checks. Skip repeated reads and log dumps.',
        accessAdvice, effortAdvice, !selection && modelLines.length ? modelLines.join('\n') : routing, guide,
      ].filter(Boolean).join('\n'),
      startToolDescription: 'Delegate tasks.',
      ...access,
      offeredModelRules,
    };
  }

  // First line stays <= 245 chars because Codex truncates deferred MCP namespace
  // summaries under <tools> at ~250 characters.
  const modelNames = selection ? '' : offeredModelRules.map((r) => r.model).join(', ');
  const launchTools = unifiedLaunch ? 'agent_start' : 'agent_read (read-only), agent_start';
  const baseFirst =
    `Subagent orchestration: agent_models (current choices), ${launchTools}, agent_wait (all/any), agent_message (follow-up), agent_list, agent_stop.`;
  const withModels = modelNames ? `${baseFirst} Models: ${modelNames}.` : baseFirst;
  const firstLine = withModels.length <= 245 ? withModels : baseFirst;

  const selectionAdvice = selection ? [
    routing,
    'If the user explicitly names a model, pass that model with allow_model_fallback: false unless the user allows a replacement. In local or priority mode, omit model for automatic routing.',
    'The launcher checks permissions, availability, and limits itself. Model notes only describe preferences.',
  ].join('\n') : '';
  const toolUsage = [
    firstLine,
    '',
    '## Tools',
    continuity, batchAdvice, concurrency, accessAdvice, effortAdvice,
    ...(unifiedLaunch ? [] : ['- `agent_read`: the only launch tool to use in a read-only sandbox.']),
    '- `agent_start`: for a single task without wait_sec it returns `{ id, executor, agent, source, model, effort, level }` immediately.',
    '- `agent_models`: optional manual refresh after settings change or when the launch tool requests it. Skip for normal delegation.',
    '- `agent_wait`: wait for finished subagents (`mode: "all"` or `"any"`, optional `ids`, `timeout_sec`). Returns final answers for completed agents and progress notes for still-running ones.',
    '- `agent_message`: send a follow-up message on an agent\'s existing thread/session (queued automatically if the agent is still running).',
    '- `agent_list`: running and unread. Search history by query or ids. Get answers directly with agent_wait(ids).',
    '- `agent_stop`: cancel a running subagent.',
    (selection ? '' : 'Omit `model` for the default level-1 executor. ') + 'Reports are written to `~/.orchestration/reports/<id>.md`.',
  ].join('\n');

  const sections = [toolUsage];
  if (guide) {
    sections.push(`## Orchestrator guide\n${guide}`);
  }
  if (selectionAdvice) {
    sections.push(`## Model selection\n${selectionAdvice}`);
  } else if (modelLines.length > 0) {
    sections.push(`## Model selection rules\n${modelLines.join('\n')}`);
  }

  const instructions = sections.join('\n\n');

  const startParts = [
    'Start a delegated subagent along the orchestration scheme levels. Returns `{ id, executor, agent, source, model, effort, level }` immediately, or the result with wait_sec.',
    batchAdvice,
  ];
  if (selectionAdvice) {
    startParts.push(selectionAdvice);
  } else if (modelLines.length > 0) {
    startParts.push('Available model rules:\n' + modelLines.join('\n'));
  }
  if (guide) {
    startParts.push('Guide:\n' + guide);
  }

  return {
    instructions,
    startToolDescription: startParts.join('\n\n'),
    ...access,
    offeredModelRules,
  };
}
