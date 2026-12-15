import fs from 'node:fs/promises';
import path from 'node:path';
import {
  createContext,
  isDir,
  normPathKey,
  readJsonFile,
  readTextFile,
} from './paths.mjs';

export const CLAUDE_MODELS = [
  'claude-fable-5-2',
  'claude-opus-5-5',
  'claude-sonnet-5-5',
  'claude-haiku-5-5',
];
export const DEFAULT_CLAUDE_CHAIN = CLAUDE_MODELS.slice(0, 3);
export const DEFAULT_CLAUDE_WRITER_MODEL = 'claude-sonnet-5-5';
export const DEFAULT_FALLBACKS = ['antigravity', 'copilot', 'local', 'claude'];
export const DEFAULT_STRATA_URL = 'http://127.0.0.1:8081';

const KNOWN_HOME_NAMES = {
  'account-2': 'Main',
  second: 'Second',
};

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
 * Parse the `# Сабагенты` section of CLAUDE.md into `{ guide, models }`.
 * - `models`: from `- \`slug\` — description` bullets with their extracted effort.
 * - `guide`: the rest of the section as clean markdown (without the `# Сабагенты` heading).
 *
 * @param {string | null} markdown
 * @returns {{ guide: string, models: Array<{ model: string, effort?: string, when: string }> }}
 */
export function parseClaudeMdRules(markdown) {
  if (!markdown) return { guide: '', models: [] };

  const headingMatch = /^# Сабагенты[ \t]*\r?$/m.exec(markdown);
  if (!headingMatch) return { guide: '', models: [] };

  const bodyStart = headingMatch.index + headingMatch[0].length;
  const afterHeading = markdown.slice(bodyStart);
  const nextHeading = /\r?\n# /.exec(afterHeading);
  const sectionBody = nextHeading ? afterHeading.slice(0, nextHeading.index) : afterHeading;

  const models = [];
  const keptLines = [];
  const bulletRe = /^\s*-\s+`([a-z0-9._/-]+)`\s+—\s+(.+)$/i;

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
 * Discover ProfileStore codex-homes subdirectories.
 * @param {ReturnType<typeof createContext>} ctx
 * @returns {Promise<Array<{ name: string, dirName: string, home: string }>>}
 */
export async function discoverProfileStoreHomes(ctx) {
  if (!(await isDir(ctx.profileStoreHomesDir))) return [];
  let entries;
  try {
    entries = await fs.readdir(ctx.profileStoreHomesDir, { withFileTypes: true });
  } catch {
    return [];
  }
  const found = [];
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (!entry.isDirectory()) continue;
    const home = path.join(ctx.profileStoreHomesDir, entry.name);
    const name = KNOWN_HOME_NAMES[entry.name] ?? entry.name;
    found.push({ name, dirName: entry.name, home });
  }
  return found;
}

/**
 * Build an initial v2 orchestration scheme from today's environment variables,
 * ~/.claude/settings.json, Windows user environment, ProfileStore codex-homes,
 * ~/.codex/config.toml, and ~/.claude/CLAUDE.md (`# Сабагенты`).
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
    strataUrl,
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
    readStrataUrl(ctx),
    discoverProfileStoreHomes(ctx),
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
    // A current home that is a ProfileStore home keeps its name, so Main stays protected.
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
    if (allowsResets(acc.name)) source.resets = true;
    sources.push(source);
    seenHomeKeys.add(homeKey);
    accountSources.push({ sourceId: id, name: acc.name, home: acc.home });
  }

  // Add any extra discovered ProfileStore homes not already configured, switched off.
  for (const homeEntry of discoveredHomes) {
    const key = normPathKey(homeEntry.home, ctx.platform);
    if (seenHomeKeys.has(key)) continue;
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

  // Non-OpenAI sources
  sources.push(
    { id: 'anthropic', kind: 'subscription', vendor: 'anthropic', name: 'Claude' },
    { id: 'google', kind: 'subscription', vendor: 'google', name: 'Google AI' },
    { id: 'github', kind: 'subscription', vendor: 'github', name: 'Copilot' },
    { id: 'strata', kind: 'local', vendor: 'strata', name: 'Strata', url: strataUrl },
    { id: 'openrouter', kind: 'api', vendor: 'openrouter', name: 'OpenRouter', keyEnv: 'OPENROUTER_API_KEY', off: true },
  );

  // Orchestrators
  const chainStr = (claudeChainRaw || '').trim();
  const chosenChain =
    chainStr.toLowerCase() === 'off'
      ? []
      : chainStr
        ? [...new Set(chainStr.split(',').map((m) => m.trim()).filter(Boolean))]
        : DEFAULT_CLAUDE_CHAIN;

  const claudeOrchModels = [
    ...chosenChain.map((model) => ({ model })),
    ...CLAUDE_MODELS.filter((m) => !chosenChain.includes(m)).map((model) => ({ model, off: true })),
  ];

  const codexOrchModel = ownConfig.model || 'gpt-6.2-astra';
  const codexOrchEffort = ownConfig.effort || (ownConfig.model ? undefined : 'high');
  const codexOrchModelEntry = { model: codexOrchModel };
  if (codexOrchEffort) codexOrchModelEntry.effort = codexOrchEffort;

  const orchestrators = [
    {
      id: 'claude',
      agent: 'claude-code',
      source: 'anthropic',
      models: claudeOrchModels,
    },
    {
      id: 'codex',
      agent: 'codex',
      source: ownSourceId,
      models: [codexOrchModelEntry],
      off: true,
    },
  ];

  // Subagent levels
  const pinnedModel = (modelRaw || '').trim();
  const pinnedEffort = (effortRaw || '').trim();
  const codexSubModel =
    pinnedModel && pinnedModel !== 'config' ? pinnedModel : ownConfig.model || 'gpt-6.2-sol';
  const codexSubEffort =
    pinnedEffort && pinnedEffort !== 'config' ? pinnedEffort : ownConfig.effort || undefined;

  const usedExecIds = new Set();
  const allocExecId = (base) => {
    let candidate = base;
    let n = 2;
    while (usedExecIds.has(candidate)) candidate = `${base}-${n++}`;
    usedExecIds.add(candidate);
    return candidate;
  };

  const l1Executors = accountSources.map((acc) => {
    const exec = {
      id: allocExecId(`codex-${slugify(acc.name)}`),
      agent: 'codex',
      source: acc.sourceId,
      model: codexSubModel,
    };
    if (codexSubEffort) exec.effort = codexSubEffort;
    exec.clean = clean;
    return exec;
  });

  // Fallbacks -> levels l2, l3, l4
  const chosenFallbacks =
    fallbackRaw === undefined
      ? DEFAULT_FALLBACKS
      : [
          ...new Set(
            fallbackRaw
              .split(',')
              .map((s) => s.trim().toLowerCase())
              .filter((s) => DEFAULT_FALLBACKS.includes(s)),
          ),
        ];

  const copilotModel = (copilotModelRaw || '').trim() || 'auto';
  const claudeWriterModel = (claudeModelRaw || '').trim() || DEFAULT_CLAUDE_WRITER_MODEL;

  const isFbEnabled = (name) => chosenFallbacks.includes(name);
  const fbPos = (name) => {
    const idx = chosenFallbacks.indexOf(name);
    return idx === -1 ? 999 : idx;
  };

  const agyExec = {
    id: allocExecId('agy'),
    agent: 'antigravity',
    source: 'google',
    model: 'gemini-4-neon-high',
    ...(isFbEnabled('antigravity') ? {} : { off: true }),
  };
  const copilotExec = {
    id: allocExecId('copilot'),
    agent: 'copilot',
    source: 'github',
    model: copilotModel,
    ...(isFbEnabled('copilot') ? {} : { off: true }),
  };
  const qwenExec = {
    id: allocExecId('qwen'),
    agent: 'copilot',
    source: 'strata',
    model: 'qwen4',
    ...(isFbEnabled('local') ? {} : { off: true }),
  };
  const claudeWritersExec = {
    id: allocExecId('claude-writers'),
    agent: 'claude-code',
    source: 'anthropic',
    model: claudeWriterModel,
    tasks: 'writers',
    ...(isFbEnabled('claude') ? {} : { off: true }),
  };
  const claudeLocalExec = {
    id: allocExecId('claude-local'),
    agent: 'claude-code',
    source: 'strata',
    model: 'local',
    tasks: 'read-only',
    ...(isFbEnabled('claude') ? {} : { off: true }),
  };

  // Order l2 pair according to chosenFallbacks relative order
  const l2Execs =
    fbPos('copilot') < fbPos('antigravity') ? [copilotExec, agyExec] : [agyExec, copilotExec];

  const fallbackGroups = [
    { key: 'cli', order: Math.min(fbPos('antigravity'), fbPos('copilot')), defaultIdx: 0, executors: l2Execs },
    { key: 'local', order: fbPos('local'), defaultIdx: 1, executors: [qwenExec] },
    { key: 'claude', order: fbPos('claude'), defaultIdx: 2, executors: [claudeWritersExec, claudeLocalExec] },
  ].sort((a, b) => a.order - b.order || a.defaultIdx - b.defaultIdx);

  const levels = [
    { id: 'l1', executors: l1Executors },
    ...fallbackGroups.map((group, idx) => ({
      id: `l${idx + 2}`,
      executors: group.executors,
    })),
  ];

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
