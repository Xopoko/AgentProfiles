import fs from 'node:fs/promises';
import path from 'node:path';
import {
  createContext,
  isDir,
  normPathKey,
  readJsonFile,
  readTextFile,
} from './paths.mjs';

export const EFFORTS = new Set(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'config']);
export const CLAUDE_MODELS = [
  'claude-fable-5-2',
  'claude-opus-5-5',
  'claude-sonnet-5-5',
  'claude-haiku-5-5',
];
export const DEFAULT_CLAUDE_CHAIN = [];
export const DEFAULT_CLAUDE_WRITER_MODEL = 'claude-sonnet-5-5';
export const DEFAULT_FALLBACKS = [];
export const DEFAULT_STRATA_URL = 'http://127.0.0.1:8081';

/**
 * Convert an arbitrary account/folder name to a clean lowercase slug.
 * @param {string} name
 */
export function slugify(name) {
  return (
    String(name)
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '') || 'account'
  );
}

/**
 * Decode ChatGPT plan name (e.g. "Plus", "Pro") from `<home>/auth.json` id_token
 * claims without ever returning or logging token contents.
 * @param {string} codexHome
 * @returns {Promise<string | null>}
 */
export async function planFromCodexAuth(codexHome) {
  const plan = (await codexAuth(codexHome))?.claims?.['https://api.openai.com/auth']?.chatgpt_plan_type;
  if (typeof plan !== 'string' || !plan.trim()) return null;
  const p = plan.trim();
  return p.charAt(0).toUpperCase() + p.slice(1).toLowerCase();
}

/**
 * The ChatGPT account a Codex home is signed in to, or null when it cannot be read.
 * @param {string} codexHome
 */
export async function accountIdFromCodexAuth(codexHome) {
  const auth = await codexAuth(codexHome);
  const id = auth?.claims?.['https://api.openai.com/auth']?.chatgpt_account_id ?? auth?.tokens?.account_id;
  return typeof id === 'string' && id.trim() ? id.trim() : null;
}

// auth.json tokens and the decoded id_token claims; the tokens never leave this module.
async function codexAuth(codexHome) {
  if (!codexHome) return null;
  const auth = await readJsonFile(path.join(codexHome, 'auth.json'));
  const tokens = auth?.tokens;
  if (!tokens || typeof tokens !== 'object') return null;
  let claims = null;
  const parts = typeof tokens.id_token === 'string' ? tokens.id_token.split('.') : [];
  if (parts.length >= 2) {
    try {
      const payload = parts[1].replace(/-/g, '+').replace(/_/g, '/');
      const padded = payload + '='.repeat((4 - (payload.length % 4)) % 4);
      claims = JSON.parse(Buffer.from(padded, 'base64').toString('utf8'));
    } catch {
      claims = null;
    }
  }
  return { tokens: { account_id: tokens.account_id }, claims };
}

/**
 * Read top-level (or active profile) `model` and `model_reasoning_effort` from `<home>/config.toml`.
 * Mirrors register.tsx's readCodexModel.
 * @param {string} codexHome
 * @returns {Promise<{ model: string, effort: string }>}
 */
export async function readCodexConfigModel(codexHome) {
  if (!codexHome) return { model: '', effort: '' };
  const toml = await readTextFile(path.join(codexHome, 'config.toml'));
  if (!toml) return { model: '', effort: '' };

  const sections = new Map();
  let current = '';
  for (const line of toml.split(/\r?\n/)) {
    const header = /^\s*\[([^\]]+)\]\s*$/.exec(line);
    if (header) {
      current = header[1].trim();
      continue;
    }
    sections.set(current, (sections.get(current) ?? '') + line + '\n');
  }

  const pick = (body, key) => {
    if (!body) return undefined;
    const m = new RegExp(`^\\s*${key}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, 'm').exec(body);
    return m ? (m[1] ?? m[2]) : undefined;
  };

  const top = sections.get('');
  const profile = pick(top, 'profile');
  const prof = profile
    ? sections.get(`profiles.${profile}`) ?? sections.get(`profiles."${profile}"`)
    : undefined;

  return {
    model: pick(prof, 'model') ?? pick(top, 'model') ?? '',
    effort: pick(prof, 'model_reasoning_effort') ?? pick(top, 'model_reasoning_effort') ?? '',
  };
}

/**
 * Extract the default effort mentioned in a model rule bullet description.
 * Prefers an effort annotated with `(по умолчанию)` / `(default)`.
 * @param {string} text
 * @returns {string | undefined}
 */
function extractRuleEffort(text) {
  const defaultMatch =
    /`(none|minimal|low|medium|high|xhigh|max|ultra)`\s*\((?:по умолчанию|default)\)/i.exec(text);
  if (defaultMatch) return defaultMatch[1].toLowerCase();

  const effortMatch =
    /\beffort\b[^.\n]*?`?(none|minimal|low|medium|high|xhigh|max|ultra)`?/i.exec(text);
  if (effortMatch) return effortMatch[1].toLowerCase();

  return undefined;
}

/**
 * Parse the Subagents section of CLAUDE.md into `{ guide, models }`.
 * - `models`: from `- \`slug\` — description` bullets with their extracted effort.
 * - `guide`: the rest of the section as clean markdown (without the heading).
 *
 * @param {string | null} markdown
 * @returns {{ guide: string, models: Array<{ model: string, effort?: string, when: string }> }}
 */
export function parseClaudeMdRules(markdown) {
  if (!markdown) return { guide: '', models: [] };

  markdown = markdown.replace(/\r\n?/g, '\n');
  const headingMatch = /^(#{1,6})[ \t]+(?:Subagents|С[ау]багенты)[ \t]*$/im.exec(markdown);
  if (!headingMatch) return { guide: '', models: [] };

  const bodyStart = headingMatch.index + headingMatch[0].length;
  const afterHeading = markdown.slice(bodyStart);
  const nextHeading = new RegExp('\\n#{1,' + headingMatch[1].length + '}[ \\t]').exec(afterHeading);
  const sectionBody = nextHeading ? afterHeading.slice(0, nextHeading.index) : afterHeading;

  const models = [];
  const keptLines = [];
  const bulletRe = /^\s*-\s+`([a-z0-9._/-]+)`\s+[—–-]\s+(.+)$/i;

  for (const line of sectionBody.split(/\r?\n/)) {
    const m = bulletRe.exec(line);
    if (m) {
      const slug = m[1].trim();
      const when = m[2].trim();
      const effort = extractRuleEffort(when);
      const entry = { model: slug };
      if (effort) entry.effort = effort;
      entry.when = when;
      models.push(entry);
    } else {
      keptLines.push(line);
    }
  }

  const guide = keptLines
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  return { guide, models };
}

/**
 * Read Strata base URL from ~/.copilot/providers.json if configured, else default.
 * @param {ReturnType<typeof createContext>} ctx
 */
export async function readStrataUrl(ctx) {
  const providers = await readJsonFile(ctx.copilotProvidersPath);
  if (Array.isArray(providers?.providers)) {
    const strata = providers.providers.find(
      (p) => typeof p?.name === 'string' && p.name.toLowerCase() === 'strata' && typeof p?.baseUrl === 'string',
    );
    if (strata?.baseUrl) {
      return strata.baseUrl.replace(/\/v1\/?$/i, '').replace(/\/+$/, '');
    }
  }
  return DEFAULT_STRATA_URL;
}

/**
 * Discover profiles only in a directory the user selected.
 * @param {ReturnType<typeof createContext>} ctx
 * @returns {Promise<Array<{ name: string, home: string }>>}
 */
export async function discoverCodexHomes(ctx) {
  if (!ctx.codexHomesDir || !(await isDir(ctx.codexHomesDir))) return [];
  let entries;
  try {
    entries = await fs.readdir(ctx.codexHomesDir, { withFileTypes: true });
  } catch {
    return [];
  }
  const found = [];
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (!entry.isDirectory()) continue;
    const home = path.join(ctx.codexHomesDir, entry.name);
    found.push({ name: entry.name, home });
  }
  return found;
}

/**
 * Build an initial v2 orchestration scheme from today's environment variables,
 * ~/.claude/settings.json, Windows user environment, optional additional profiles,
 * ~/.codex/config.toml, and ~/.claude/CLAUDE.md (Subagents).
 *
 * @param {import('./paths.mjs').CoreContextOptions} [envOpts]
 */
export async function seedScheme(envOpts) {
  const ctx = createContext(envOpts);
  const get = (name) => ctx.setting(name);

  const [
    enabledRaw,
    sandboxRaw,
    modelRaw,
    effortRaw,
    cleanRaw,
    accountsRaw,
    resetsRaw,
    fallbackRaw,
    copilotModelRaw,
    claudeModelRaw,
    claudeChainRaw,
    ownConfig,
    claudeMdText,
    discoveredHomes,
  ] = await Promise.all([
    get('CODEX_SUBAGENTS'),
    get('CODEX_SUBAGENTS_SANDBOX'),
    get('CODEX_SUBAGENTS_MODEL'),
    get('CODEX_SUBAGENTS_EFFORT'),
    get('CODEX_SUBAGENTS_CLEAN'),
    get('CODEX_SUBAGENTS_ACCOUNTS'),
    get('CODEX_SUBAGENTS_RESET_ACCOUNTS'),
    get('CODEX_SUBAGENTS_FALLBACK'),
    get('CODEX_SUBAGENTS_COPILOT_MODEL'),
    get('CODEX_SUBAGENTS_CLAUDE_MODEL'),
    get('CODEX_SUBAGENTS_CLAUDE_CHAIN'),
    readCodexConfigModel(ctx.codexHome),
    readTextFile(ctx.claudeMdPath),
    discoverCodexHomes(ctx),
  ]);

  const enabled = enabledRaw !== 'off';
  const mode = (sandboxRaw || '').trim();
  const sandbox =
    mode === 'full-access' || mode === 'bypass' || mode === 'danger-full-access'
      ? 'full-access'
      : mode === 'read-only'
        ? 'read-only'
        : 'workspace-write';

  const clean = cleanRaw !== '0';

  // Codex subagent accounts
  /** @type {Array<{ name: string, home: string }>} */
  let accounts = [];
  if (accountsRaw !== undefined) {
    for (const item of accountsRaw.split(';')) {
      const idx = item.indexOf('=');
      if (idx === -1) continue;
      const name = item.slice(0, idx).trim();
      const home = item.slice(idx + 1).trim();
      if (name && home) accounts.push({ name, home });
    }
  } else {
    // Reuse the profile label if the current home is in the configured directory.
    const currentKey = normPathKey(ctx.codexHome, ctx.platform);
    const known = discoveredHomes.find((h) => normPathKey(h.home, ctx.platform) === currentKey);
    accounts = [{ name: known?.name ?? 'Codex', home: ctx.codexHome }];
  }

  const resetNames = new Set(
    (resetsRaw ?? '')
      .split(',')
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean),
  );
  // Never allow Main to have resets: true
  const allowsResets = (name) => name.toLowerCase() !== 'main' && resetNames.has(name.toLowerCase());

  // Build sources list
  const sources = [];
  const usedSourceIds = new Set();
  const seenHomeKeys = new Set();

  const allocateId = (base) => {
    let candidate = base;
    let n = 2;
    while (usedSourceIds.has(candidate)) {
      candidate = `${base}-${n++}`;
    }
    usedSourceIds.add(candidate);
    return candidate;
  };

  const ownKey = normPathKey(ctx.codexHome, ctx.platform);

  /** @type {Array<{ sourceId: string, name: string, home: string }>} */
  const accountSources = [];
  for (const acc of accounts) {
    const homeKey = normPathKey(acc.home, ctx.platform);
    const isOwn = homeKey === ownKey;
    const baseId = isOwn ? 'openai-own' : `openai-${slugify(acc.name)}`;
    const id = allocateId(baseId);
    const source = {
      id,
      kind: 'subscription',
      vendor: 'openai',
      name: acc.name,
      home: acc.home,
    };
    if (!isOwn && allowsResets(acc.name)) source.resets = true;
    sources.push(source);
    seenHomeKeys.add(homeKey);
    accountSources.push({ sourceId: id, name: acc.name, home: acc.home });
  }

  // Add extra discovered homes not already configured, switched off.
  for (const homeEntry of discoveredHomes) {
    const key = normPathKey(homeEntry.home, ctx.platform);
    if (key === ownKey || seenHomeKeys.has(key)) continue;
    const id = allocateId(`openai-${slugify(homeEntry.name)}`);
    sources.push({
      id,
      kind: 'subscription',
      vendor: 'openai',
      name: homeEntry.name,
      home: homeEntry.home,
      ...(allowsResets(homeEntry.name) ? { resets: true } : {}),
      off: true,
    });
    seenHomeKeys.add(key);
  }

  // Ensure `openai-own` (~/.codex) exists for the Codex orchestrator
  let ownSourceId = accountSources.find((a) => normPathKey(a.home, ctx.platform) === ownKey)?.sourceId;
  if (!ownSourceId) {
    ownSourceId = allocateId('openai-own');
    sources.push({
      id: ownSourceId,
      kind: 'subscription',
      vendor: 'openai',
      name: 'Codex',
      home: ctx.codexHome,
    });
    seenHomeKeys.add(ownKey);
  }

  // The two primary switches need account references, even before sign-in.
  // Keep them off until the user explicitly connects the corresponding CLI.
  sources.push({ id: 'anthropic', kind: 'subscription', vendor: 'anthropic', name: 'Claude' });
  const chain = (claudeChainRaw || '').trim();
  const claudeModels = chain && chain.toLowerCase() !== 'off'
    ? [...new Set(chain.split(',').map(model => model.trim()).filter(Boolean))]
    : DEFAULT_CLAUDE_CHAIN;
  const orchestrators = [
    { id: 'codex', agent: 'codex', source: ownSourceId, models: [], off: true },
    {
      id: 'claude', agent: 'claude-code', source: 'anthropic',
      models: claudeModels.map(model => ({ model })),
      ...(!claudeModels.length && { off: true }),
    },
  ];

  // Do not pin a model from a different account or invent a model ID for a
  // new installation. "config" leaves the choice to the CLI at launch.
  const pinnedModel = (modelRaw || '').trim();
  const pinnedEffort = (effortRaw || '').trim();
  const executors = await Promise.all(accountSources.map(async (account) => {
    const config = account.sourceId === ownSourceId ? ownConfig : await readCodexConfigModel(account.home);
    const model = pinnedModel && pinnedModel !== 'config' ? pinnedModel : config.model || 'config';
    const effort = pinnedEffort && pinnedEffort !== 'config' ? pinnedEffort : config.effort;
    return {
      id: 'codex-' + account.sourceId.slice('openai-'.length), agent: 'codex', source: account.sourceId,
      model, ...(EFFORTS.has(effort) && { effort }), clean,
    };
  }));
  const levels = [{ id: 'l1', executors }];
  // Only opt in to a second provider when the user explicitly requested it.
  const fallbacks = new Set(fallbackRaw ? fallbackRaw.split(',').map(s => s.trim().toLowerCase()) : DEFAULT_FALLBACKS);
  for (const name of fallbacks) {
    let executor;
    if (name === 'antigravity') {
      sources.push({ id: 'google', kind: 'subscription', vendor: 'google', name: 'Google AI' });
      executor = { id: 'agy', agent: 'antigravity', source: 'google', model: 'gemini-4-neon-high' };
    } else if (name === 'copilot') {
      sources.push({ id: 'github', kind: 'subscription', vendor: 'github', name: 'Copilot' });
      executor = { id: 'copilot', agent: 'copilot', source: 'github', model: copilotModelRaw?.trim() || 'auto' };
    } else if (name === 'local') {
      sources.push({ id: 'strata', kind: 'local', vendor: 'strata', name: 'Strata', url: await readStrataUrl(ctx) });
      executor = { id: 'qwen', agent: 'copilot', source: 'strata', model: 'qwen4' };
    } else if (name === 'claude') {
      executor = { id: 'claude-writers', agent: 'claude-code', source: 'anthropic',
        model: claudeModelRaw?.trim() || DEFAULT_CLAUDE_WRITER_MODEL, tasks: 'writers' };
    } else continue;
    levels.push({ id: 'l' + (levels.length + 1), executors: [executor] });
  }

  const rules = parseClaudeMdRules(claudeMdText);

  return {
    version: 2,
    sources,
    orchestrators,
    subagents: {
      enabled,
      sandbox,
      levels,
    },
    rules,
  };
}
