import { access, constants } from 'node:fs/promises';
import path from 'node:path';
import {
  HIDDEN_ENV,
  createContext,
  isDir,
  isFile,
  normPathKey,
  readJsonFile,
} from './paths.mjs';
import {
  CLAUDE_MODELS,
  DEFAULT_STRATA_URL,
  discoverCodexHomes,
  planFromCodexAuth,
  readStrataUrl,
  slugify,
} from './seed.mjs';

const AGENT_SPECS = [
  { id: 'codex', cli: 'codex', envOverride: 'CODEX_SUBAGENTS_BIN' },
  { id: 'claude-code', cli: 'claude' },
  { id: 'copilot', cli: 'copilot', envOverride: 'CODEX_SUBAGENTS_COPILOT_BIN' },
  { id: 'opencode', cli: 'opencode' },
  { id: 'qwen', cli: 'qwen' },
  { id: 'antigravity', cli: 'agy' },
  { id: 'freehand', cli: 'freehand', envOverride: 'CODEX_SUBAGENTS_FREEHAND_BIN' },
];

const LOCAL_STRATA_API = /^http:\/\/(?:127\.0\.0\.1|localhost):8081\/v1\/?$/i;
// `name` or `org/name`; anything else (file paths, URLs) must not reach the catalog.
const PUBLIC_MODEL_ID = /^[a-z0-9][\w.-]*(?:\/[a-z0-9][\w.-]*)?$/i;

const EFFORT_ORDER = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'];

const AGENT_CACHE_TTL_MS = 5 * 60_000;

/** @type {{ at: number, agents: Record<string, any>, agyModels: Array<any> | null } | null} */
let realMachineCache = null;

function cap(word) {
  if (!word) return '';
  return word.charAt(0).toUpperCase() + word.slice(1).toLowerCase();
}

/**
 * Convert a model slug to a concise human-friendly name.
 * Examples:
 * - gpt-6.2-sol -> "Sol 6.2"
 * - gpt-6.2-astra -> "Astra 6.2"
 * - gpt-6-luna -> "Luna 6"
 * - claude-fable-5-2 -> "Fable 5.2"
 * - claude-sonnet-5-5 -> "Sonnet 5.5"
 * - qwen4 -> "Qwen 4"
 * - strata/qwen4 -> "Qwen 4"
 *
 * @param {string} slug
 * @returns {string}
 */
export function humanModelName(slug) {
  if (typeof slug !== 'string') return '';
  const trimmed = slug.trim();
  if (!trimmed) return '';

  const bare = trimmed.includes('/') ? trimmed.slice(trimmed.lastIndexOf('/') + 1) : trimmed;
  const lower = bare.toLowerCase();

  if (lower === 'auto') return 'Auto';
  if (lower === 'local') return 'Local';

  // gpt-6.2-sol -> "Sol 6.2", gpt-6-luna -> "Luna 6"
  const gptMatch = /^gpt-(\d+(?:\.\d+)?)-([a-z][a-z0-9-]*)$/i.exec(bare);
  if (gptMatch) {
    const [, ver, namePart] = gptMatch;
    const prettyName = namePart
      .split('-')
      .map(cap)
      .join(' ');
    return `${prettyName} ${ver}`;
  }

  // claude-fable-5-2 -> "Fable 5.2", claude-opus-5-6-high -> "Opus 5.6 (High)"
  const claudeMatch = /^claude-([a-z]+)-(\d+)-(\d+)(?:-(low|medium|high|xhigh))?$/i.exec(bare);
  if (claudeMatch) {
    const [, family, major, minor, effort] = claudeMatch;
    const base = `${cap(family)} ${major}.${minor}`;
    return effort ? `${base} (${effort.toLowerCase() === 'xhigh' ? 'XHigh' : cap(effort)})` : base;
  }

  // gemini-4-neon-high -> "Gemini 4 Neon (High)"
  const geminiMatch = /^gemini-(\d+(?:\.\d+)?)-([a-z]+)(?:-(low|medium|high|xhigh))?$/i.exec(bare);
  if (geminiMatch) {
    const [, ver, variant, effort] = geminiMatch;
    const base = `Gemini ${ver} ${cap(variant)}`;
    return effort ? `${base} (${effort.toLowerCase() === 'xhigh' ? 'XHigh' : cap(effort)})` : base;
  }

  // qwen4 -> "Qwen 4"
  const shortNum = /^([a-z]+)(\d+(?:\.\d+)?)$/i.exec(bare);
  if (shortNum) {
    return `${cap(shortNum[1])} ${shortNum[2]}`;
  }

  return bare
    .split('-')
    .map((p) => (/^\d/.test(p) ? p : cap(p)))
    .join(' ');
}

function cleanProbeEnv(ctx) {
  return { ...ctx.env, ...HIDDEN_ENV };
}

async function isExecutable(file) {
  return (await isFile(file)) && access(file, constants.X_OK).then(() => true, () => false);
}

/** Install locations to try when PATH has no match, in order of preference. */
function unixFallbacks(ctx, spec) {
  const candidates = [path.join(ctx.home, '.local', 'bin', spec.cli)];
  // Custom (test) contexts must not see this machine's binaries unless they supply their own root.
  const root = ctx.systemRoot ?? (ctx.isCustom ? null : '/');
  if (ctx.platform === 'darwin' && root) {
    candidates.push(
      path.join(root, 'opt', 'homebrew', 'bin', spec.cli),
      path.join(root, 'usr', 'local', 'bin', spec.cli),
    );
    if (spec.id === 'codex') {
      candidates.push(path.join(root, 'Applications', 'Codex.app', 'Contents', 'Resources', 'codex'));
    }
  }
  return candidates;
}

/**
 * Resolve an agent CLI binary path on the current platform.
 * @param {ReturnType<typeof createContext>} ctx
 * @param {'codex' | 'claude-code' | 'copilot' | 'opencode' | 'qwen' | 'antigravity' | 'freehand'} agentId
 * @returns {Promise<string | null>}
 */
export async function resolveAgentBinary(ctx, agentId) {
  if (agentId === 'freehand' && ctx.platform !== 'darwin') return null;
  const spec = AGENT_SPECS.find((s) => s.id === agentId);
  if (!spec) return null;

  if (spec.envOverride && typeof ctx.env[spec.envOverride] === 'string' && ctx.env[spec.envOverride].trim()) {
    return ctx.env[spec.envOverride].trim();
  }

  const isWin = ctx.platform === 'win32';
  const locator = isWin ? 'where.exe' : 'which';

  /** @type {string[]} */
  let found = [];
  try {
    const res = await ctx.runCommand(locator, [spec.cli], {
      env: cleanProbeEnv(ctx),
      timeoutMs: 8000,
    });
    if (res.exitCode === 0) {
      found = res.stdout
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean);
    }
  } catch {
    // Not in PATH; try fallbacks below.
  }

  if (isWin) {
    // For Codex, prefer native codex.exe bundled inside @openai/codex npm package over codex.cmd.
    if (agentId === 'codex') {
      const directExe = found.find((p) => /\.exe$/i.test(p));
      if (directExe) return directExe;
      for (const candidate of found) {
        const dir = path.dirname(candidate);
        for (const [pkg, arch] of [
          ['codex-win32-x64', 'x86_64-pc-windows-msvc'],
          ['codex-win32-arm64', 'aarch64-pc-windows-msvc'],
        ]) {
          const nativeExe = path.join(
            dir,
            'node_modules',
            '@openai',
            'codex',
            'node_modules',
            '@openai',
            pkg,
            'vendor',
            arch,
            'bin',
            'codex.exe',
          );
          if (await isFile(nativeExe)) return nativeExe;
        }
      }
    }

    if (agentId === 'copilot') {
      const exes = found.filter((p) => /\.exe$/i.test(p));
      const standalone = exes.find((p) => /GitHubCopilotCLI/i.test(p));
      if (standalone) return standalone;
      if (exes.length > 0) return exes[0];
      const fallbackExe = path.join(ctx.localAppData, 'GitHubCopilotCLI', 'copilot.exe');
      if (await isFile(fallbackExe)) return fallbackExe;
    }

    if (agentId === 'antigravity') {
      const exe = found.find((p) => /\.exe$/i.test(p)) ?? found.find((p) => /\.cmd$/i.test(p)) ?? found[0];
      if (exe) return exe;
      const fallbackExe = path.join(ctx.localAppData, 'agy', 'bin', 'agy.exe');
      if (await isFile(fallbackExe)) return fallbackExe;
      return null;
    }

    const exe = found.find((p) => /\.exe$/i.test(p));
    if (exe) return exe;
    const cmd = found.find((p) => /\.(?:cmd|bat)$/i.test(p));
    if (cmd) return cmd;
  }

  // Desktop apps may start without the user's interactive shell PATH.
  if (!found.length && !isWin) {
    for (const candidate of unixFallbacks(ctx, spec)) {
      if (await isExecutable(candidate)) return candidate;
    }
  }
  return found[0] ?? null;
}

async function readAgentVersion(ctx, binPath) {
  if (!binPath) return null;
  try {
    const res = await ctx.runCommand(binPath, ['--version'], {
      env: cleanProbeEnv(ctx),
      timeoutMs: 10_000,
    });
    const text = (res.stdout || res.stderr || '').trim();
    if (!text) return null;
    const firstLine = text
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find(Boolean);
    return firstLine ?? null;
  } catch {
    return null;
  }
}

/**
 * Parse `agy models` stdout (`id\tDisplay Name` lines).
 * @param {string} stdout
 */
export function parseAgyModels(stdout) {
  const models = [];
  for (const rawLine of (stdout || '').split(/\r?\n/)) {
    const tabIdx = rawLine.indexOf('\t');
    if (tabIdx === -1) continue;
    const id = rawLine.slice(0, tabIdx).trim();
    const displayName = rawLine.slice(tabIdx + 1).trim();
    if (!id || !displayName) continue;
    models.push({
      id,
      name: displayName,
      displayName,
    });
  }
  return models;
}

/**
 * Read Codex models from `<codexHome>/models_cache.json`.
 * @param {string} codexHome
 */
export async function readCodexModelsCache(codexHome) {
  const cache = await readJsonFile(path.join(codexHome, 'models_cache.json'));
  const entries = Array.isArray(cache?.models) ? cache.models : [];
  const models = [];
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object' || typeof entry.slug !== 'string' || !entry.slug.trim()) {
      continue;
    }
    const slug = entry.slug.trim();
    const levels = Array.isArray(entry.supported_reasoning_levels)
      ? entry.supported_reasoning_levels
          .map((l) => (typeof l === 'string' ? l : l?.effort))
          .filter((e) => typeof e === 'string')
      : [];
    const efforts = EFFORT_ORDER.filter((e) => levels.includes(e));
    const displayName = typeof entry.display_name === 'string' && entry.display_name.trim()
      ? entry.display_name.trim()
      : slug;
    models.push({
      id: slug,
      name: humanModelName(slug),
      displayName,
      efforts,
      hidden: entry.visibility !== undefined && entry.visibility !== null && entry.visibility !== 'list',
    });
  }
  return models;
}

/**
 * Read Copilot BYOK providers & models from ~/.copilot/providers.json.
 * @param {ReturnType<typeof createContext>} ctx
 */
export async function readCopilotProviders(ctx) {
  return copilotModelsByProvider(await readJsonFile(ctx.copilotProvidersPath));
}

export function copilotModelsByProvider(data) {
  const byProvider = {};
  if (!Array.isArray(data?.models)) return byProvider;

  for (const model of data.models) {
    if (typeof model?.id !== 'string' || !model.id.trim()) continue;
    if (typeof model?.provider !== 'string' || !model.provider.trim()) continue;
    const provider = model.provider.trim();
    const id = model.id.trim();
    if (!byProvider[provider]) byProvider[provider] = [];
    const item = {
      id,
      canonical: `${provider}/${id}`,
      name: humanModelName(id),
    };
    if (typeof model.wireModel === 'string' && model.wireModel.trim()) {
      item.wireModel = model.wireModel.trim();
    }
    byProvider[provider].push(item);
  }
  return byProvider;
}

/**
 * Read the freehand model from ~/.freehand/config.json when it points at the local Strata.
 * Only the public model id and name are returned, never the config path, keys or URL.
 * @param {ReturnType<typeof createContext>} ctx
 * @returns {Promise<Array<{ id: string, name: string }>>}
 */
export async function readFreehandStrataModels(ctx) {
  const config = await readJsonFile(path.join(ctx.home, '.freehand', 'config.json'));
  if (config?.provider !== 'openai-chat') return [];
  if (typeof config.api_base !== 'string' || !LOCAL_STRATA_API.test(config.api_base.trim())) return [];
  const id = typeof config.model === 'string' ? config.model.trim() : '';
  return PUBLIC_MODEL_ID.test(id) ? [{ id, name: id === 'qwen4-35b-a3b' ? 'Qwen 4 35B A3B' : humanModelName(id) }] : [];
}

async function fetchJsonWithTimeout(ctx, url, timeoutMs = 3000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await ctx.fetch(url, { signal: controller.signal });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Reset the real-machine catalog cache (primarily for tests or forced refresh).
 */
export function clearCatalogCache() {
  realMachineCache = null;
}

/**
 * Inspect installed agents, available models per agent and source, and
 * discovered local/subscription sources.
 *
 * NEVER runs the `ollama` CLI (only probes http://127.0.0.1:11434/api/tags via HTTP GET).
 *
 * @param {import('./paths.mjs').CoreContextOptions & { scheme?: object }} [envOpts]
 * @returns {Promise<{ agents: Record<string, any>, models: Record<string, Record<string, any[]>>, sources: Array<any> }>}
 */
export async function catalog(envOpts = {}) {
  const ctx = createContext(envOpts);
  const useCache = !ctx.isCustom && !ctx.bypassCache;
  const now = ctx.now();

  let agents;
  let agyModels;

  if (useCache && realMachineCache && now - realMachineCache.at < AGENT_CACHE_TTL_MS) {
    agents = realMachineCache.agents;
    agyModels = realMachineCache.agyModels;
  } else {
    const resolvedEntries = await Promise.all(
      AGENT_SPECS.map(async (spec) => {
        const binPath = await resolveAgentBinary(ctx, spec.id);
        const version = binPath ? await readAgentVersion(ctx, binPath) : null;
        return [
          spec.id,
          {
            id: spec.id,
            cli: spec.cli,
            installed: binPath !== null,
            path: binPath,
            version,
          },
        ];
      }),
    );
    agents = Object.fromEntries(resolvedEntries);

    const agyBin = agents.antigravity?.path;
    agyModels = [];
    if (agyBin) {
      try {
        const res = await ctx.runCommand(agyBin, ['models'], {
          env: cleanProbeEnv(ctx),
          timeoutMs: 12_000,
        });
        if (res.exitCode === 0) {
          agyModels = parseAgyModels(res.stdout);
        }
      } catch {
        agyModels = [];
      }
    }

    if (useCache) {
      realMachineCache = { at: now, agents, agyModels };
    }
  }

  // Discover sources & probe local HTTP endpoints in parallel
  const strataUrl = await readStrataUrl(ctx);
  const [additionalHomes, ownExists, copilotByok, strataHealth, ollamaTags] = await Promise.all([
    discoverCodexHomes(ctx),
    isDir(ctx.codexHome),
    readCopilotProviders(ctx),
    fetchJsonWithTimeout(ctx, `${strataUrl}/health`, 3000),
    // ONLY HTTP GET — never run `ollama` CLI!
    fetchJsonWithTimeout(ctx, 'http://127.0.0.1:11434/api/tags', 2000),
  ]);

  const sources = [];
  const seenOpenAiHomes = new Map(); // normPathKey -> sourceId
  const usedIds = new Set();
  const allocId = (base) => {
    let candidate = base;
    let n = 2;
    while (usedIds.has(candidate)) candidate = `${base}-${n++}`;
    usedIds.add(candidate);
    return candidate;
  };

  // Additional profiles from the configured directory
  for (const h of additionalHomes) {
    const id = allocId(`openai-${slugify(h.name)}`);
    const plan = await planFromCodexAuth(h.home);
    sources.push({
      id,
      kind: 'subscription',
      vendor: 'openai',
      name: h.name,
      home: h.home,
      ...(plan ? { plan } : {}),
    });
    seenOpenAiHomes.set(normPathKey(h.home, ctx.platform), { id, home: h.home });
  }

  // ~/.codex
  const ownKey = normPathKey(ctx.codexHome, ctx.platform);
  if (ownExists && !seenOpenAiHomes.has(ownKey)) {
    const id = allocId('openai-own');
    const plan = await planFromCodexAuth(ctx.codexHome);
    sources.push({
      id,
      kind: 'subscription',
      vendor: 'openai',
      name: 'Codex',
      home: ctx.codexHome,
      ...(plan ? { plan } : {}),
    });
    seenOpenAiHomes.set(ownKey, { id, home: ctx.codexHome });
  }

  // Include any additional OpenAI homes declared in a passed scheme
  if (Array.isArray(envOpts?.scheme?.sources)) {
    for (const s of envOpts.scheme.sources) {
      if (s?.vendor === 'openai' && typeof s.home === 'string' && s.home.trim()) {
        const key = normPathKey(s.home, ctx.platform);
        if (!seenOpenAiHomes.has(key) && (await isDir(s.home))) {
          const id = usedIds.has(s.id) ? allocId(s.id) : (usedIds.add(s.id), s.id);
          const plan = await planFromCodexAuth(s.home);
          sources.push({
            id,
            kind: 'subscription',
            vendor: 'openai',
            name: s.name || id,
            home: s.home,
            ...(plan ? { plan } : {}),
          });
          seenOpenAiHomes.set(key, { id, home: s.home });
        }
      }
    }
  }

  if (agents['claude-code']?.installed) {
    sources.push({ id: 'anthropic', kind: 'subscription', vendor: 'anthropic', name: 'Claude' });
  }
  if (agents.antigravity?.installed) {
    sources.push({ id: 'google', kind: 'subscription', vendor: 'google', name: 'Google AI' });
  }
  if (agents.copilot?.installed) {
    sources.push({ id: 'github', kind: 'subscription', vendor: 'github', name: 'Copilot' });
  }

  const strataUp = Boolean(strataHealth && strataHealth.status !== 'error');
  sources.push({
    id: 'strata',
    kind: 'local',
    vendor: 'strata',
    name: 'Strata',
    url: strataUrl || DEFAULT_STRATA_URL,
    up: strataUp,
    ...(strataUp && typeof strataHealth.model === 'string' ? { model: strataHealth.model } : {}),
    ...(strataUp && typeof strataHealth.family === 'string' ? { family: strataHealth.family } : {}),
  });

  /** @type {Array<{ id: string, name: string, displayName: string }>} */
  let ollamaModels = [];
  if (ollamaTags && Array.isArray(ollamaTags.models)) {
    ollamaModels = ollamaTags.models
      .filter((m) => typeof m?.name === 'string' && m.name.trim())
      .map((m) => {
        const id = m.name.trim();
        return { id, name: humanModelName(id.split(':')[0]), displayName: id };
      });
    sources.push({
      id: 'ollama',
      kind: 'local',
      vendor: 'ollama',
      name: 'Ollama',
      url: 'http://127.0.0.1:11434',
      up: true,
    });
  }

  // Build models map: models[agentId][sourceId] = Model[]
  const codexModelsBySource = {};
  const codexModelsByHome = new Map(); // normPathKey -> Model[]
  await Promise.all(
    [...seenOpenAiHomes].map(async ([key, { id, home }]) => {
      const list = await readCodexModelsCache(home);
      codexModelsByHome.set(key, list);
      codexModelsBySource[id] = list;
    }),
  );
  // A scheme source owns its id: it lists the models of its own home, even when a discovered home
  // got the same id. A missing home lists nothing rather than another account's models.
  for (const s of Array.isArray(envOpts?.scheme?.sources) ? envOpts.scheme.sources : []) {
    if (s?.vendor !== 'openai' || typeof s.id !== 'string') continue;
    const home = typeof s.home === 'string' && s.home.trim() ? s.home : ctx.codexHome;
    codexModelsBySource[s.id] = codexModelsByHome.get(normPathKey(home, ctx.platform)) ?? [];
  }

  const claudeModels = {
    anthropic: CLAUDE_MODELS.map((id) => ({
      id,
      name: humanModelName(id),
    })),
  };
  if (strataUp || copilotByok.strata) {
    claudeModels.strata = [
      {
        id: 'local',
        name: 'Local',
        ...(strataUp && typeof strataHealth.model === 'string' ? { wireModel: strataHealth.model } : {}),
        ...(strataUp && typeof strataHealth.family === 'string' ? { family: strataHealth.family } : {}),
      },
    ];
  }

  const copilotModels = {
    github: [{ id: 'auto', name: 'Auto' }],
    ...copilotByok,
  };
  if (strataUp) {
    const familyId = typeof strataHealth.family === 'string' && strataHealth.family.trim()
      ? strataHealth.family.trim()
      : typeof strataHealth.model === 'string' && strataHealth.model.trim()
        ? strataHealth.model.trim()
        : null;
    if (familyId) {
      const existing = copilotModels.strata ?? [];
      if (!existing.some((m) => m.id === familyId)) {
        copilotModels.strata = [
          ...existing,
          {
            id: familyId,
            canonical: `strata/${familyId}`,
            name: humanModelName(familyId),
            ...(typeof strataHealth.model === 'string' ? { wireModel: strataHealth.model } : {}),
          },
        ];
      }
    }
  }

  const models = {
    codex: codexModelsBySource,
    'claude-code': claudeModels,
    antigravity: {
      google: agyModels,
    },
    copilot: copilotModels,
  };

  if (ollamaModels.length > 0) {
    models.opencode = { ollama: ollamaModels };
  }

  const freehandModels = await readFreehandStrataModels(ctx);
  if (freehandModels.length > 0) {
    models.freehand = { strata: freehandModels };
  }

  return {
    agents,
    models,
    sources,
  };
}
