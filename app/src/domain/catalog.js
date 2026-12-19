import { t } from '../i18n/index.js';

export const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'];

const EFFORT_NAMES = {
  get low() { return t('catalog.effort.low'); },
  get medium() { return t('catalog.effort.medium'); },
  get high() { return t('catalog.effort.high'); },
  get xhigh() { return t('catalog.effort.xhigh'); },
  get max() { return t('catalog.effort.max'); },
  get ultra() { return t('catalog.effort.ultra'); },
};

export function effortName(effort) {
  return EFFORT_NAMES[effort] || String(effort || '');
}

// In a list the effort id stays visible: it is what the CLI and the docs call it.
export function effortLabel(effort) {
  const name = EFFORT_NAMES[effort];
  if (!name) return String(effort || '');
  const title = `${name[0].toUpperCase()}${name.slice(1)}`;
  return name === effort ? title : `${title} (${effort})`;
}

export const SANDBOX_MODES = [
  {
    id: 'workspace-write',
    get label() { return t('catalog.sandbox.workspace.label'); },
    get hint() { return t('catalog.sandbox.workspace.hint'); },
  },
  {
    id: 'full-access',
    get label() { return t('catalog.sandbox.full.label'); },
    get hint() { return t('catalog.sandbox.full.hint'); },
  },
  {
    id: 'read-only',
    get label() { return t('catalog.sandbox.readOnly.label'); },
    get hint() { return t('catalog.sandbox.readOnly.hint'); },
  },
];

// Words of the queue headline: пишущие задачи and задачи на чтение. «Только чтение» is the file access.
export const TASK_SCOPES = [
  {
    id: 'all',
    get label() { return t('catalog.tasks.all.label'); },
    get short() { return t('catalog.tasks.all.short'); },
  },
  {
    id: 'writers',
    get label() { return t('catalog.tasks.writers.label'); },
    get short() { return t('catalog.tasks.writers.short'); },
  },
  {
    id: 'read-only',
    get label() { return t('catalog.tasks.readOnly.label'); },
    get short() { return t('catalog.tasks.readOnly.short'); },
  },
];

export const SOURCE_KINDS = {
  subscription: { get label() { return t('catalog.sourceKind.subscription'); } },
  api: { get label() { return t('catalog.sourceKind.api'); } },
  local: { get label() { return t('catalog.sourceKind.local'); } },
};

export const VENDOR_GROUPS = [
  { id: 'openai', label: 'OpenAI' },
  { id: 'anthropic', label: 'Anthropic' },
  { id: 'google', label: 'Google' },
  { id: 'local', get label() { return t('catalog.vendorGroup.local'); } },
  { id: 'other', get label() { return t('catalog.vendorGroup.other'); } },
];

export const AGENT_META = {
  codex: {
    id: 'codex',
    label: 'Codex',
    family: 'codex',
    defaultEfforts: ['low', 'medium', 'high', 'xhigh'],
    vendors: ['openai', 'openrouter'],
  },
  'claude-code': {
    id: 'claude-code',
    label: 'Claude Code',
    family: 'claude',
    defaultEfforts: ['low', 'medium', 'high', 'max'],
    vendors: ['anthropic', 'strata', 'ollama'],
  },
  antigravity: {
    id: 'antigravity',
    label: 'Antigravity',
    family: 'google',
    defaultEfforts: ['low', 'medium', 'high', 'xhigh'],
    vendors: ['google'],
  },
  copilot: {
    id: 'copilot',
    label: 'Copilot',
    family: 'copilot',
    defaultEfforts: [],
    vendors: ['github', 'strata', 'ollama'],
  },
  freehand: {
    id: 'freehand',
    label: 'FreeHand',
    family: 'freehand',
    defaultEfforts: [],
    vendors: ['strata'],
  },
  opencode: {
    id: 'opencode',
    label: 'OpenCode',
    family: 'opencode',
    defaultEfforts: ['low', 'medium', 'high'],
    vendors: ['openai', 'anthropic', 'google', 'github', 'strata', 'ollama', 'openrouter'],
  },
  qwen: {
    id: 'qwen',
    label: 'Qwen CLI',
    family: 'qwen',
    defaultEfforts: [],
    vendors: ['strata', 'ollama', 'openrouter'],
  },
};

// FreeHand asks Strata for the model by its server id, past the gateway and Copilot's providers.
const FREEHAND_MODEL = 'qwen4-35b-a3b';
const FREEHAND_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];

// The Strata of this computer. A source without a URL means this address, as in the core.
export function isOwnStrata(source) {
  if (source?.kind !== 'local' || source.vendor !== 'strata') return false;
  return !source.url || /^http:\/\/(127\.0\.0\.1|localhost):8081(\/v1)?\/?$/i.test(String(source.url).trim());
}

export const KNOWN_MODELS = [
  { id: 'gpt-6.2-sol', label: 'Sol 6.2', vendor: 'openai', efforts: ['low', 'medium', 'high', 'xhigh'] },
  { id: 'gpt-6.2-astra', label: 'Astra 6.2', vendor: 'openai', efforts: ['low', 'medium', 'high', 'xhigh'] },
  { id: 'gpt-6.1-terra', label: 'Terra 6.1', vendor: 'openai', efforts: ['low', 'medium', 'high'] },
  { id: 'claude-fable-5-2', label: 'Fable 5.2', vendor: 'anthropic', efforts: ['low', 'medium', 'high', 'max'] },
  { id: 'claude-opus-5-5', label: 'Opus 5.5', vendor: 'anthropic', efforts: ['low', 'medium', 'high', 'max'] },
  { id: 'claude-sonnet-5-5', label: 'Sonnet 5.5', vendor: 'anthropic', efforts: ['low', 'medium', 'high'] },
  { id: 'claude-haiku-5-5', label: 'Haiku 5.5', vendor: 'anthropic', efforts: ['low', 'medium'] },
  { id: 'gemini-4-neon-high', label: 'Gemini 4 Neon', vendor: 'google', efforts: ['low', 'medium', 'high', 'xhigh'] },
  { id: 'gemini-4-neon-medium', label: 'Gemini 4 Neon · med', vendor: 'google', efforts: ['low', 'medium', 'high', 'xhigh'] },
  { id: 'auto', label: 'Auto', vendor: 'other', agents: ['copilot'], efforts: [] },
  { id: 'qwen4', label: 'Qwen 4', vendor: 'local', efforts: [] },
  { id: FREEHAND_MODEL, label: 'Qwen 4 35B A3B', vendor: 'local', agents: ['freehand'], efforts: [] },
  { id: 'local', get label() { return t('catalog.model.localShort'); }, vendor: 'local', efforts: [] },
];

export function isMainSource(source) {
  if (!source) return false;
  if (typeof source.name === 'string' && source.name.trim().toLowerCase() === 'main') {
    return true;
  }
  if (typeof source.id === 'string') {
    const id = source.id.trim().toLowerCase();
    if (id === 'main') return true;
    if (!source.name && /(?:^|-)main$/.test(id)) return true;
  }
  return false;
}

// Same rule as route.mjs: Antigravity takes the effort from the model id suffix.
const EFFORT_SUFFIX = /^gemini-[a-z0-9.-]+-(low|medium|high|xhigh)$/i;

export function hasEffortSuffix(modelId) {
  return typeof modelId === 'string' && EFFORT_SUFFIX.test(modelId.trim());
}

const CLAUDE_ALIASES = new Set(['sonnet', 'opus', 'fable', 'haiku']);

// Same rule as resolveModelAlias in route.mjs: a Claude family name is its catalog id.
export function resolveModelAlias(modelId) {
  if (typeof modelId !== 'string') return '';
  const trimmed = modelId.trim();
  const lower = trimmed.toLowerCase();
  if (!CLAUDE_ALIASES.has(lower)) return trimmed;
  return KNOWN_MODELS.find((m) => m.id.startsWith(`claude-${lower}-`))?.id || trimmed;
}

function claudeLimitKey(model) {
  return resolveModelAlias(model.trim().replace(/\[[^\]]*\]$/, '')).toLowerCase();
}

// Match route.mjs: only fall back to older spellings when the canonical mark is inactive.
export function claudeModelMark(models, model, nowMs = Date.now()) {
  if (!models || typeof model !== 'string') return undefined;
  const key = claudeLimitKey(model);
  if (new Date(models[key]?.exhaustedUntil).getTime() > nowMs) return models[key];

  let latest;
  let end = nowMs;
  for (const [id, mark] of Object.entries(models)) {
    const until = new Date(mark?.exhaustedUntil).getTime();
    if (until > end && claudeLimitKey(id) === key) {
      latest = mark;
      end = until;
    }
  }
  return latest;
}

export function sameModel(a, b) {
  const left = resolveModelAlias(a).toLowerCase();
  return Boolean(left) && left === resolveModelAlias(b).toLowerCase();
}

export function getMainLockState(source, sourceStatus) {
  if (isMainSource(source)) {
    return {
      locked: true,
      isMainName: true,
      label: t('catalog.lock.label'),
      hint: t('catalog.lock.main'),
    };
  }
  if (sourceStatus?.mainAccount === true) {
    return {
      locked: true,
      isMainName: false,
      label: t('catalog.lock.label'),
      hint: t('catalog.lock.sameAccount'),
    };
  }
  if (sourceStatus?.accountUnknown === true) {
    return {
      locked: true,
      isMainName: false,
      label: t('catalog.lock.label'),
      hint: t('catalog.lock.unknown'),
    };
  }
  return { locked: false, isMainName: false, label: '', hint: '' };
}

export function agentLabel(agentId, catalog) {
  if (agentId === 'claude' || agentId === 'native') return 'Claude Code';
  if (agentId === 'local') return t('catalog.agent.local');
  const fromCat = catalog?.agents?.find((a) => a.id === agentId);
  if (fromCat?.name) return fromCat.name;
  return AGENT_META[agentId]?.label || agentId || t('catalog.agent.generic');
}

export function executorDisplayTitle(executor, source, catalog) {
  const aName = agentLabel(executor?.agent, catalog);
  const sName = source?.name || executor?.source || '';
  if (!sName || sName.trim().toLowerCase() === aName.trim().toLowerCase()) {
    return aName;
  }
  return `${aName} · ${sName}`;
}

function catalogModel(id, catalog, bare = id) {
  const index = catalog?.modelsById;
  if (index) {
    const exact = index.get(id);
    if (bare === id || !index.has(bare)) return exact;
    if (!exact) return index.get(bare);
  }
  // With both spellings present, preserve the original catalog precedence.
  return catalog?.models?.find(m => m.id === id || m.id === bare);
}

export function inferModelVendor(modelId, catalog) {
  const fromCat = catalogModel(modelId, catalog);
  if (fromCat?.vendor) {
    if (fromCat.vendor === 'strata' || fromCat.vendor === 'ollama') return 'local';
    return fromCat.vendor;
  }
  const known = KNOWN_MODELS.find((m) => m.id === modelId);
  if (known) return known.vendor;
  const id = String(modelId || '').toLowerCase();
  if (id.startsWith('gpt-') || id.startsWith('o3') || id.startsWith('o4') || id.includes('codex')) return 'openai';
  if (id.startsWith('claude-') || ['sonnet', 'opus', 'fable', 'haiku'].includes(id)) return 'anthropic';
  if (id.startsWith('gemini-')) return 'google';
  if (id === 'qwen4' || id === 'local' || id.startsWith('qwen') || id.startsWith('llama')) return 'local';
  return 'other';
}

// The local slot follows the server. Resolve its family only for a live card,
// never retroactively for a run recorded when a different model could be loaded.
export function liveModelLabel(id, catalog, reading) {
  if (id !== 'local') return modelLabel(id, catalog);
  const family = reading?.family || reading?.model;
  return family && family !== 'local' ? modelLabel(family, catalog) : t('catalog.model.local');
}

export function modelLabel(modelId, catalog) {
  if (!modelId || typeof modelId !== 'string') return '—';
  if (modelId === 'unknown') return t('catalog.model.unknown');
  if (modelId === 'local') return t('catalog.model.local');
  const bare = modelId.includes('/') ? modelId.slice(modelId.lastIndexOf('/') + 1) : modelId;

  const fromCat = catalogModel(modelId, catalog, bare);
  if (fromCat?.label || fromCat?.name) return fromCat.label || fromCat.name;
  const known = KNOWN_MODELS.find((m) => m.id === modelId || m.id === bare);
  if (known) return known.label;
  if (bare === 'config') return t('catalog.model.config');
  if (['opus', 'sonnet', 'haiku', 'fable'].includes(bare.toLowerCase())) {
    return bare[0].toUpperCase() + bare.slice(1).toLowerCase();
  }
  const claudeMatch = /^claude-([a-z]+)-(\d+)-(\d+)(?:-(low|medium|high|xhigh))?$/i.exec(bare);
  if (claudeMatch) {
    const [, family, major, minor, eff] = claudeMatch;
    const base = `${family[0].toUpperCase()}${family.slice(1)} ${major}.${minor}`;
    return eff ? `${base} (${eff})` : base;
  }
  const gptMatch = /^gpt-(\d+(?:\.\d+)?)-([a-z][a-z0-9]*(?:-[a-z0-9]+)*)$/i.exec(bare);
  if (gptMatch) {
    const [, ver, family] = gptMatch;
    const pretty = family
      .split('-')
      .map((p) => p[0].toUpperCase() + p.slice(1))
      .join(' ');
    return `${pretty} ${ver}`;
  }
  const gemMatch = /^gemini-(\d+(?:\.\d+)?)-([a-z]+)(?:-(low|medium|high|xhigh))?$/i.exec(bare);
  if (gemMatch) {
    const [, ver, family, eff] = gemMatch;
    const base = `Gemini ${ver} ${family[0].toUpperCase()}${family.slice(1)}`;
    return eff ? `${base} (${eff})` : base;
  }
  return bare;
}

export function vendorHumanName(vendor) {
  const map = {
    openai: 'OpenAI',
    anthropic: 'Claude',
    google: 'Gemini',
    local: t('catalog.vendor.local'),
    strata: 'Strata',
    ollama: 'Ollama',
    github: 'Copilot',
    openrouter: 'OpenRouter',
    other: t('catalog.vendor.other'),
  };
  return map[vendor] || vendor;
}

export function modelEfforts(modelId, agentId, catalog) {
  if (hasEffortSuffix(modelId)) return [];
  // The effort belongs to the FreeHand CLI: the same Qwen 4 under other agents has none.
  if (agentId === 'freehand') return /^qwen4/i.test(modelId || '') ? FREEHAND_EFFORTS : [];
  const fromCat = catalogModel(modelId, catalog);
  if (Array.isArray(fromCat?.efforts)) return fromCat.efforts;
  const known = KNOWN_MODELS.find((m) => m.id === modelId);
  if (known) return known.efforts;
  const vendor = inferModelVendor(modelId, catalog);
  if (vendor === 'openai') return ['low', 'medium', 'high', 'xhigh'];
  if (vendor === 'anthropic') return ['low', 'medium', 'high', 'max'];
  if (vendor === 'google') return ['low', 'medium', 'high', 'xhigh'];
  if (agentId && AGENT_META[agentId]) return AGENT_META[agentId].defaultEfforts;
  return [];
}

// Pairs both routers skip whatever the catalog says: Codex outside a subscription, Claude Code
// outside the Claude subscription or a local server, where it would spend the lead's plan, and
// FreeHand outside the Strata of this computer.
export function routerSourceRule(agentId, source) {
  if (agentId === 'codex' && source?.kind !== undefined && source.kind !== 'subscription') {
    return { ok: false, reason: t('catalog.compat.codexSubscription') };
  }
  if (agentId === 'claude-code' && source
    && !(source.kind === 'local' || (source.vendor === 'anthropic' && source.kind === 'subscription'))) {
    return { ok: false, reason: t('catalog.compat.claudeSource') };
  }
  if (agentId === 'freehand' && source && !isOwnStrata(source)) {
    return { ok: false, reason: t('catalog.compat.freehandSource') };
  }
  return { ok: true };
}

export function checkSourceCompatibility(agentId, source, catalog) {
  if (!source) return { ok: false, reason: t('catalog.compat.accountMissing') };
  const rule = routerSourceRule(agentId, source);
  if (!rule.ok) return rule;
  const agentCat = catalog?.agents?.find((a) => a.id === agentId);
  const vendor = source.vendor || (source.kind === 'local' ? 'local' : 'other');
  if (Array.isArray(agentCat?.vendors) && agentCat.vendors.length) {
    const ok = agentCat.vendors.includes(vendor) || (source.kind === 'local' && agentCat.vendors.includes('local'));
    if (!ok) {
      return { ok: false, reason: t('catalog.compat.agentSource', { agent: agentLabel(agentId, catalog), source: source.name }) };
    }
    return { ok: true };
  }
  if (agentId === 'opencode') return { ok: true };
  if (agentId === 'codex') {
    if (vendor === 'openai') return { ok: true };
    return { ok: false, reason: t('catalog.compat.agentAccount', { agent: 'Codex', source: source.name }) };
  }
  if (agentId === 'claude-code') return { ok: true };
  if (agentId === 'antigravity') {
    if (vendor === 'google') return { ok: true };
    return { ok: false, reason: t('catalog.compat.antigravitySource') };
  }
  if (agentId === 'copilot') {
    if (['github', 'strata', 'ollama'].includes(vendor) || source.kind === 'local') return { ok: true };
    return { ok: false, reason: t('catalog.compat.agentAccount', { agent: 'Copilot', source: source.name }) };
  }
  return { ok: true };
}

export function checkModelCompatibility(agentId, modelId, source, catalog) {
  const aLabel = agentLabel(agentId, catalog);
  const mVendor = inferModelVendor(modelId, catalog);
  const mCat = catalogModel(modelId, catalog);

  if (Array.isArray(mCat?.agents) && mCat.agents.length && !mCat.agents.includes(agentId)) {
    return { ok: false, reason: t('catalog.compat.agentModel', { agent: aLabel, model: vendorHumanName(mVendor) }) };
  }

  // A local source runs only the models it offers; Claude Code reaches them as `local`.
  const byAgent = catalog?.modelsByAgentSource?.[agentId];
  if (source?.kind === 'local' && byAgent && !(agentId === 'claude-code' && modelId === 'local')) {
    if (!offersModel(agentId, source, catalog, modelId)) {
      return { ok: false, reason: t('catalog.compat.agentSourceModel', { agent: aLabel, source: source.name, model: modelLabel(modelId, catalog) }) };
    }
  }

  if (agentId === 'codex') {
    // A known catalog entry from another Codex home cannot be assigned here.
    // Keep manual, uncatalogued IDs available in the quick picker.
    if (byAgent && source && mCat && modelId !== 'config'
      && !offersModel(agentId, source, catalog, modelId)) {
      return { ok: false, reason: t('catalog.compat.codexModel') };
    }
    if (mVendor !== 'openai' && modelId !== 'config') {
      return { ok: false, reason: t('catalog.compat.agentModel', { agent: 'Codex', model: vendorHumanName(mVendor) }) };
    }
    return { ok: true };
  }
  if (agentId === 'claude-code') {
    if (source?.kind === 'local') {
      if (modelId === 'local') return { ok: true };
      return { ok: false, reason: t('catalog.compat.claudeLocalOnly') };
    }
    if (mVendor === 'anthropic') return { ok: true };
    if (modelId === 'local') return { ok: false, reason: t('catalog.compat.localModelServer') };
    return { ok: false, reason: t('catalog.compat.agentModel', { agent: 'Claude Code', model: vendorHumanName(mVendor) }) };
  }
  if (agentId === 'antigravity') {
    if (mVendor === 'google' || mVendor === 'anthropic') return { ok: true };
    return { ok: false, reason: t('catalog.compat.agentModel', { agent: 'Antigravity', model: vendorHumanName(mVendor) }) };
  }
  if (agentId === 'copilot') {
    if (source?.kind === 'local') {
      // A local and a cloud provider may both advertise the same ID.
      if (byAgent || mVendor === 'local') return { ok: true };
      return { ok: false, reason: t('catalog.compat.copilotLocal', { source: source.name }) };
    }
    if (modelId === 'auto' || mVendor === 'openai' || mVendor === 'anthropic' || mVendor === 'google' || mVendor === 'other') {
      return { ok: true };
    }
    return { ok: false, reason: t('catalog.compat.agentModel', { agent: 'Copilot', model: modelLabel(modelId, catalog) }) };
  }
  if (agentId === 'freehand') {
    // The catalog's list was checked above; without it only the known model is certain.
    if (byAgent ? mVendor === 'local' && modelId !== 'local' : modelId === FREEHAND_MODEL) return { ok: true };
    return { ok: false, reason: t('catalog.compat.agentModel', { agent: 'FreeHand', model: modelLabel(modelId, catalog) }) };
  }
  return { ok: true };
}

// Models the catalog lists for this account, or null when it has no lists for the agent.
// Codex accounts differ in what they offer, so a Codex list is found only by the account's own id.
function offeredList(agentId, source, catalog) {
  const byAgent = catalog?.modelsByAgentSource?.[agentId];
  if (!byAgent || !source) return null;
  const list = byAgent[source.id] ?? (agentId === 'codex' ? null : byAgent[source.vendor]);
  return Array.isArray(list) ? list : [];
}

export function offeredModels(agentId, source, catalog) {
  return offeredList(agentId, source, catalog)?.filter(m => m?.id) ?? null;
}

// A fresh account read replaces the array. Share membership checks between
// choices in this catalog, without retaining previous account lists.
const offeredIds = new WeakMap();
function offersModel(agentId, source, catalog, modelId) {
  const list = offeredList(agentId, source, catalog);
  if (!list?.length) return false;
  if (!catalog.modelsById) return list.some(m => m?.id === modelId && !m.hidden);
  if (!offeredIds.has(list)) offeredIds.set(list, new Set(list.filter(m => m?.id && !m.hidden).map(m => m.id)));
  return offeredIds.get(list).has(modelId);
}

export function compatibleModelsFor(agentId, source, catalog) {
  if (source && !checkSourceCompatibility(agentId, source, catalog).ok) return [];
  const offered = offeredModels(agentId, source, catalog);
  // An empty Codex list stays empty: other accounts and built-in models say nothing about this one.
  if (offered && (offered.length || agentId === 'codex')) return offered.filter((m) => !m.hidden);
  if (agentId === 'claude-code' && source?.kind === 'local') {
    return [KNOWN_MODELS.find((m) => m.id === 'local')];
  }
  const all = (catalog?.models?.length ? catalog.models : KNOWN_MODELS).filter((m) => m?.id && !m.hidden);
  return all.filter((m) => checkModelCompatibility(agentId, m.id, source, catalog).ok);
}

export function compatibleSourcesFor(agentId, sources, catalog) {
  return (sources || []).filter((s) => s && typeof s === 'object' && checkSourceCompatibility(agentId, s, catalog).ok);
}

export function defaultSourceForAgent(agentId, sources, catalog) {
  const compat = compatibleSourcesFor(agentId, sources, catalog);
  const active = compat.find((s) => !s.off);
  return active || compat[0] || null;
}

const PREFERRED_MODELS = {
  codex: () => 'gpt-6.2-sol',
  antigravity: () => 'gemini-4-neon-high',
  copilot: (source) => source?.kind === 'local' ? 'qwen4' : 'auto',
  freehand: () => FREEHAND_MODEL,
  'claude-code': (source) => source?.kind === 'local' ? 'local' : 'claude-sonnet-5-5',
};

// Returns '' for a Codex account whose own list has no visible models.
export function defaultModelFor(agentId, source, catalog) {
  const preferred = PREFERRED_MODELS[agentId]?.(source);
  const compat = compatibleModelsFor(agentId, source, catalog);
  if (agentId === 'codex' && !compat.length && offeredModels(agentId, source, catalog)) return '';
  if (preferred && (!compat.length || compat.some((m) => m.id === preferred))) return preferred;
  return compat[0]?.id || preferred || 'gpt-6.2-sol';
}

export function defaultEffortFor(modelId, agentId, catalog) {
  const efforts = modelEfforts(modelId, agentId, catalog);
  if (!efforts.length) return undefined;
  if (agentId === 'freehand') return 'low';
  if (agentId === 'codex' && efforts.includes('xhigh')) return 'xhigh';
  if (efforts.includes('high')) return 'high';
  return efforts[0];
}

export function makeUniqueId(base, existingIds) {
  const clean = String(base || 'item')
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '') || 'item';
  const taken = existingIds instanceof Set ? existingIds : new Set(existingIds);
  if (!taken.has(clean)) return clean;
  let n = 2;
  while (taken.has(`${clean}-${n}`)) n++;
  return `${clean}-${n}`;
}
