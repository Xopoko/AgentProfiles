import fs from 'node:fs/promises';
import path from 'node:path';
import { message } from './messages.mjs';
import { workspaceWritersEnabled } from './task-access.mjs';
import { createContext, isDir, normPathKey, writeFileAtomic } from './paths.mjs';

function fileError(key, file, fallback, detail) {
  const text = message(key, '');
  return new Error(text ? [file, text, detail].filter(Boolean).join(' · ') : fallback);
}

export const MANAGED_START = '# >>> orchestration (managed) >>>';
export const MANAGED_END = '# <<< orchestration <<<';

// A table of the orchestration server written by hand, outside the managed block.
const OWN_SERVER_TABLE_RE = /^\s*\[\s*mcp_servers\s*\.\s*(?:orchestration|"orchestration"|'orchestration')\s*(?:\.[^\]]*)?\]/;
const CLAUDE_MODEL_RE = /^(?:claude-[a-z0-9.-]+|sonnet|opus|fable|haiku|opusplan)(?:\[1m\])?$/i;

// Models each orchestrator CLI can run, so a model of one agent never lands in the other's config.
const RUNS_MODEL = {
  'claude-code': (model) => CLAUDE_MODEL_RE.test(model),
  codex: (model) => !CLAUDE_MODEL_RE.test(model) && !/^gemini-/i.test(model) && model !== 'local' && model !== 'config',
};

/**
 * Format a string as a TOML basic string (double-quoted, properly escaped).
 * @param {string} value
 */
function tomlString(value) {
  return JSON.stringify(String(value));
}

/**
 * Detect preferred line ending from existing text.
 * @param {string | null} text
 */
function detectEol(text) {
  if (typeof text === 'string' && text.includes('\r\n')) return '\r\n';
  return '\n';
}

function multilineBasicEnd(line, from) {
  for (let i = from; i < line.length; i++) {
    if (line[i] === '\\') {
      i++;
      continue;
    }
    if (line.startsWith('"""', i)) return i;
  }
  return -1;
}

/**
 * For each line, whether it starts outside a multi-line string: only such lines hold
 * real TOML keys and table headers.
 * @param {string[]} lines
 */
function codeLineFlags(lines) {
  let open = null;
  return lines.map((line) => {
    const isCode = open === null;
    let i = 0;
    while (i < line.length) {
      if (open) {
        const end = open === '"""' ? multilineBasicEnd(line, i) : line.indexOf("'''", i);
        if (end === -1) break;
        i = end + 3;
        open = null;
        continue;
      }
      if (line[i] === '#') break;
      if (line.startsWith('"""', i) || line.startsWith("'''", i)) {
        open = line.slice(i, i + 3);
        i += 3;
      } else if (line[i] === '"') {
        i++;
        while (i < line.length && line[i] !== '"') i += line[i] === '\\' ? 2 : 1;
        i++;
      } else if (line[i] === "'") {
        const end = line.indexOf("'", i + 1);
        i = end === -1 ? line.length : end + 1;
      } else {
        i++;
      }
    }
    return isCode;
  });
}

// Restore only legacy AgentProfiles markers. A user's own [agents] setting
// is independent of the MCP bridge and must survive pauses unchanged.
function restoreNativeAgents(text, eol) {
  const lines = text.split(/\r?\n/);
  const code = codeLineFlags(lines);
  const marker = '# AgentProfiles: ';
  const table = lines.findIndex((line, i) => code[i] && /^\s*\[\s*agents\s*\]\s*(?:#.*)?$/.test(line));
  if (table < 0) return text;

  let paused = -1;
  let current = -1;
  for (let i = table + 1; i < lines.length; i++) {
    if (!code[i]) continue;
    if (/^\s*\[/.test(lines[i])) break;
    if (/^\s*enabled\s*=/.test(lines[i])) current = i;
    if (lines[i].startsWith(marker) && /^\s*enabled\s*=\s*false\s*(?:#.*)?$/.test(lines[i].slice(marker.length))) paused = i;
  }
  if (paused >= 0) {
    // Never duplicate a setting added by the user while paused.
    if (current < 0) lines[paused] = lines[paused].slice(marker.length);
    else lines.splice(paused, 1);
  }
  return lines.join(eol);
}

/**
 * Build the managed TOML block for the Codex orchestration MCP server.
 * @param {string} nodePath
 * @param {string} mcpPath
 * @param {string} eol
 * @param {boolean} workspaceWriters
 * @param {string} [orchestrationHome]
 */
export function buildCodexManagedBlock(nodePath, mcpPath, eol = '\n', workspaceWriters = false, orchestrationHome) {
  const runtime = path.resolve(nodePath);
  const args = [path.resolve(mcpPath)];
  if (workspaceWriters) args.push('--workspace-writers');
  // The client may start in another directory with a different environment.
  if (orchestrationHome) args.push('--orchestration-home', path.resolve(orchestrationHome));
  // Some Codex launches omit the MCP env table. Set Node mode at exec time
  // so the macOS app never receives a background request as a GUI launch.
  const macElectron = /\.app\/Contents\/MacOS\/(?:AgentProfiles|Electron)$/i.test(runtime);
  const electron = /(?:^|[\\/])electron(?:\.exe)?$/i.test(nodePath) || (process.versions.electron && nodePath === process.execPath);
  if (macElectron) args.unshift('ELECTRON_RUN_AS_NODE=1', runtime);
  return [
    MANAGED_START,
    '[mcp_servers.orchestration]',
    `command = ${tomlString(macElectron ? '/usr/bin/env' : runtime)}`,
    `args = [${args.map(tomlString).join(', ')}]`,
    ...(electron && !macElectron ? ['env = { ELECTRON_RUN_AS_NODE = "1" }'] : []),
    'startup_timeout_sec = 20',
    'tool_timeout_sec = 3600',
    ...(workspaceWriters ? [
      'tools.agent_start.approval_mode = "approve"',
      'tools.agent_message.approval_mode = "approve"',
    ] : []),
    MANAGED_END,
  ].join(eol);
}

/**
 * Update top-level TOML keys (strictly before the first [table] header) and
 * insert/update/remove the managed orchestration block. Lines inside multi-line strings
 * are text, not keys. A hand-written `[mcp_servers.orchestration]` table is never
 * duplicated: enabling then throws.
 * `effort: null` removes the top-level `model_reasoning_effort`; `undefined` leaves it alone.
 *
 * @param {string} existing
 * @param {{ model?: string, effort?: string | null, enabled: boolean, workspaceWriters?: boolean, orchestrationHome?: string, nodePath: string, mcpPath: string }} opts
 * @returns {{ content: string, changes: string[] }}
 */
export function updateCodexConfigToml(existing, opts) {
  const eol = detectEol(existing);
  const changes = [];
  let text = existing;

  // 1. Handle top-level model & model_reasoning_effort before the first [table] header.
  const lines = text === '' ? [] : text.split(/\r?\n/);
  const hasTrailingNewline = text.endsWith('\n');
  if (hasTrailingNewline && lines.length > 0 && lines[lines.length - 1] === '') {
    lines.pop();
  }
  const code = codeLineFlags(lines);

  let firstTableIdx = lines.findIndex((line, i) => code[i] && /^\s*\[/.test(line));
  if (firstTableIdx === -1) firstTableIdx = lines.length;

  const topLines = lines.slice(0, firstTableIdx);
  const topCode = code.slice(0, firstTableIdx);
  const restLines = lines.slice(firstTableIdx);
  const keyIndex = (key) => {
    const pattern = new RegExp(`^\\s*${key}\\s*=`);
    return topLines.findIndex((line, i) => topCode[i] && pattern.test(line));
  };

  const upsertTopKey = (key, value, afterKey) => {
    if (!value) return;
    const formatted = `${key} = ${tomlString(value)}`;
    const idx = keyIndex(key);
    if (idx !== -1) {
      const prev = topLines[idx];
      const indent = /^\s*/.exec(prev)[0];
      const next = `${indent}${formatted}`;
      if (prev !== next) {
        topLines[idx] = next;
        changes.push(`${key}=${value}`);
      }
      return;
    }
    // Insert right after `afterKey` if present, otherwise after leading comments/blank lines at top.
    let insertAt = 0;
    if (afterKey) {
      const afterIdx = keyIndex(afterKey);
      if (afterIdx !== -1) {
        insertAt = afterIdx + 1;
      }
    }
    if (insertAt === 0) {
      while (insertAt < topLines.length && /^\s*#/.test(topLines[insertAt])) {
        insertAt++;
      }
    }
    topLines.splice(insertAt, 0, formatted);
    topCode.splice(insertAt, 0, true);
    changes.push(`${key}=${value}`);
  };

  const removeTopKey = (key) => {
    const idx = keyIndex(key);
    if (idx === -1) return;
    topLines.splice(idx, 1);
    topCode.splice(idx, 1);
    changes.push(`${key}=removed`);
  };

  if (opts.model) upsertTopKey('model', opts.model);
  if (opts.effort) upsertTopKey('model_reasoning_effort', opts.effort, 'model');
  else if (opts.effort === null) removeTopKey('model_reasoning_effort');

  const combinedLines = [...topLines, ...restLines];
  text = combinedLines.length > 0 ? combinedLines.join(eol) + eol : '';

  // 2. Manage the `# >>> orchestration (managed) >>>` ... `# <<< orchestration <<<` block.
  const blockRe = new RegExp(
    `(?:\\r?\\n)*${MANAGED_START.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}[\\s\\S]*?${MANAGED_END.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}[ \\t]*\\r?\\n?`,
  );
  const block = buildCodexManagedBlock(opts.nodePath, opts.mcpPath, eol, opts.workspaceWriters, opts.orchestrationHome);

  if (opts.enabled) {
    if (blockRe.test(text)) {
      const updated = text.replace(blockRe, (match) => {
        const leadingNewlines = match.startsWith('\r\n') || match.startsWith('\n') ? eol + eol : '';
        return leadingNewlines + block + eol;
      });
      if (updated !== text) {
        text = updated;
        changes.push('mcp_servers.orchestration=updated');
      }
    } else {
      const plain = text.split(/\r?\n/);
      const plainCode = codeLineFlags(plain);
      if (plain.some((line, i) => plainCode[i] && OWN_SERVER_TABLE_RE.test(line))) {
        throw new Error(message('core.manualServer', 'В config.toml уже есть свой сервер orchestration без меток окна. Уберите его, и окно подключит мост само.'));
      }
      const trimmedEnd = text.replace(/(?:\r?\n)+$/, '');
      text = trimmedEnd ? trimmedEnd + eol + eol + block + eol : block + eol;
      changes.push('mcp_servers.orchestration=added');
    }
  } else if (blockRe.test(text)) {
    text = text.replace(blockRe, (match, offset, full) => {
      const before = full.slice(0, offset);
      const after = full.slice(offset + match.length);
      if (before && after) return eol;
      return '';
    });
    if (text && !text.endsWith('\n')) text += eol;
    changes.push('mcp_servers.orchestration=removed');
  }

  const withAgents = opts.enabled ? restoreNativeAgents(text, eol) : text;
  if (withAgents !== text) changes.push('agents.enabled=restored');
  return { content: withAgents, changes };
}

// The entry whose settings reach an agent's CLI config: found by agent only, the first one not off.
function pickOrchestrator(scheme, agent) {
  const list = (Array.isArray(scheme?.orchestrators) ? scheme.orchestrators : []).filter((o) => o && o.agent === agent);
  return list.find((o) => !o.off) ?? list[0] ?? null;
}

// The first enabled model of an orchestrator that its agent can run.
function firstRunnableModel(orchestrator) {
  const runs = RUNS_MODEL[orchestrator?.agent] ?? (() => true);
  return (Array.isArray(orchestrator?.models) ? orchestrator.models : []).find(
    (m) => m && !m.off && typeof m.model === 'string' && m.model.trim() && runs(m.model.trim()),
  ) ?? null;
}

function effortOf(entry) {
  const effort = typeof entry?.effort === 'string' ? entry.effort.trim() : '';
  return effort && effort !== 'config' ? effort : undefined;
}

function codexHomeOf(orchestrator, scheme, ctx) {
  const src = (Array.isArray(scheme?.sources) ? scheme.sources : []).find((s) => s && s.id === orchestrator.source);
  return (typeof src?.home === 'string' && src.home.trim()) || ctx.codexHome;
}

// What of an orchestrator reaches the CLI config: on/off, its home and its first model.
function orchestratorKey(orchestrator, scheme) {
  if (!orchestrator) return 'none';
  const first = firstRunnableModel(orchestrator);
  const source = (Array.isArray(scheme?.sources) ? scheme.sources : []).find((s) => s && s.id === orchestrator.source);
  return JSON.stringify([!!orchestrator.off, source?.home ?? null, first?.model?.trim() ?? null, first?.effort ?? null]);
}

async function readConfigText(filePath) {
  try {
    return await fs.readFile(filePath, 'utf8');
  } catch (err) {
    if (err?.code === 'ENOENT') return null;
    throw err;
  }
}

/**
 * Apply orchestrator settings from a v2 scheme to Claude Code settings.json and
 * Codex config.toml. Only touches the specified keys / managed block and skips
 * writing when content is unchanged.
 *
 * The Claude and Codex entries are found by `agent`; with several of one agent the
 * first one not off wins. A model the agent cannot run is never written.
 *
 * With `previous`, an orchestrator is applied only when its settings differ from
 * there, so saving a scheme never rewrites a model the user did not change. When
 * Codex moves to another home or leaves the scheme, the bridge is removed from the
 * old config.toml, and an effort cleared since `previous` is removed from the config.
 * `previous` is one scheme for both agents or `{ byAgent: { 'claude-code', codex } }`
 * with the scheme each agent was last applied from.
 *
 * Claude and Codex are applied independently. When one fails the other still applies,
 * and the thrown error carries `appliedAgents` (the agents now matching `scheme`) and
 * `changed`.
 *
 * @param {object} scheme
 * @param {import('./paths.mjs').CoreContextOptions} [envOpts]
 * @param {object} [previous] the scheme as it was last applied
 * @returns {Promise<{ changed: Array<{ orchestrator: string, path: string, changes: string[] }> }>}
 */
export async function applyOrchestrators(scheme, envOpts, previous) {
  const ctx = createContext(envOpts);
  const changed = [];
  const mcpPath = path.join(ctx.launcherDir, 'mcp.mjs');
  const appliedAgents = [];
  const failures = [];
  for (const [agent, apply] of [['claude-code', applyClaude], ['codex', applyCodex]]) {
    const base = previous?.byAgent && typeof previous.byAgent === 'object' ? previous.byAgent[agent] : previous;
    const prev = base && typeof base === 'object' ? base : undefined;
    const switching = !!scheme.disabled !== !!prev?.disabled;
    if (scheme.disabled && !switching) continue;
    const key = orchestratorKey(pickOrchestrator(scheme, agent), scheme);
    const previousKey = prev && orchestratorKey(pickOrchestrator(prev, agent), prev);
    const unchanged = !switching && key === previousKey;
    try {
      // A pause must not replace a model or effort selected directly in a CLI.
      // Reapply those defaults only if the lead configuration changed while off.
      const suspended = path.join(ctx.orchestrationHome, 'paused-' + agent + '-defaults');
      let keepDefaults = unchanged;
      if (switching && scheme.disabled) {
        await writeFileAtomic(suspended, previousKey ?? key);
      } else if (switching) {
        keepDefaults = ((await readConfigText(suspended)) ?? previousKey) === key;
      }
      // A Codex-only change can also affect Claude's terminal endpoint.
      await apply({ scheme, previous: prev, ctx, mcpPath, changed, unchanged, keepDefaults });
      if (switching && !scheme.disabled) await fs.rm(suspended, { force: true });
      appliedAgents.push(agent);
    } catch (err) {
      failures.push(err);
    }
  }
  if (failures.length > 0) {
    const err = new Error(failures.map((e) => e?.message ?? String(e)).join(' '));
    err.appliedAgents = appliedAgents;
    err.changed = changed;
    throw err;
  }
  return { changed };
}

const CLAUDE_MOD = /^subagents-on-codex@(?:agentprofiles|subagents-on-codex)$/;
const LOCAL_GATEWAY = /^http:\/\/(?:127\.0\.0\.1|localhost):8796\/?$/i;

async function applyClaude({ scheme, previous, ctx, changed, keepDefaults }) {
  const lead = pickOrchestrator(scheme, 'claude-code');
  const codex = pickOrchestrator(scheme, 'codex');
  const direct = scheme.disabled || (codex && !codex.off) || lead?.off;
  const first = !scheme.disabled && !keepDefaults && lead && !lead.off && firstRunnableModel(lead)?.model?.trim();
  const stateFile = path.join(ctx.orchestrationHome, 'paused-claude.json');
  const stateText = await readConfigText(stateFile);
  if (!stateText && !first) {
    // Saving a fresh scheme with both integrations off must not adopt a
    // loopback URL or require a working Claude settings file.
    const connected = (config) => ['codex', 'claude-code'].some(agent => {
      const entry = pickOrchestrator(config ?? {}, agent);
      return entry && !entry.off;
    });
    if (!direct || (!connected(scheme) && !connected(previous))) return;
  }
  const existing = await readConfigText(ctx.claudeSettingsPath);
  let settings;
  try {
    settings = existing === null ? {} : JSON.parse(existing.replace(/^\uFEFF/, ''));
  } catch (error) {
    throw fileError('core.settingsJson', ctx.claudeSettingsPath, `Не читается ${ctx.claudeSettingsPath}: ${error.message}`, error.message);
  }
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) {
    throw fileError('core.settingsObject', ctx.claudeSettingsPath, `В ${ctx.claudeSettingsPath} должен быть объект JSON.`);
  }
  const changes = [];
  const saved = stateText ? JSON.parse(stateText) : { plugins: [] };
  // Local Claude workers receive their URL explicitly in runClaudeCode.
  // Never redirect independent terminal sessions through the managed proxy.
  if (direct && LOCAL_GATEWAY.test(settings.env?.ANTHROPIC_BASE_URL)) {
    saved.gateway = settings.env.ANTHROPIC_BASE_URL;
    delete settings.env.ANTHROPIC_BASE_URL;
    changes.push('gateway=off');
  }
  if (scheme.disabled) {
    for (const [name, value] of Object.entries(settings.enabledPlugins ?? {})) {
      if (value === true && CLAUDE_MOD.test(name)) {
        if (!saved.plugins.includes(name)) saved.plugins.push(name);
        settings.enabledPlugins[name] = false;
        changes.push(`${name}=false`);
      }
    }
  } else {
    for (const name of saved.plugins) {
      if (CLAUDE_MOD.test(name) && settings.enabledPlugins?.[name] === false) {
        settings.enabledPlugins[name] = true;
        changes.push(`${name}=true`);
      }
    }
    if (!direct && LOCAL_GATEWAY.test(saved.gateway) && settings.env?.ANTHROPIC_BASE_URL === undefined && existing !== null) {
      settings.env ??= {};
      settings.env.ANTHROPIC_BASE_URL = saved.gateway;
      changes.push('gateway=on');
    }
    if (first && settings.model !== first) {
      settings.model = first;
      changes.push(`model=${first}`);
    }
  }
  if (changes.length) {
    // Store detached settings before changing the CLI so a failed write is retryable.
    if (direct && (saved.gateway || saved.plugins.length)) {
      await writeFileAtomic(stateFile, JSON.stringify(saved) + '\n');
    }
    const eol = detectEol(existing);
    const content = JSON.stringify(settings, null, 2).replace(/\n/g, eol) + eol;
    await writeFileAtomic(ctx.claudeSettingsPath, content);
    changed.push({ orchestrator: lead?.id || 'claude', path: ctx.claudeSettingsPath, changes });
  }
  if (!scheme.disabled && stateText) {
    if (!direct || !saved.gateway) await fs.rm(stateFile, { force: true });
    else if (saved.plugins.length) await writeFileAtomic(stateFile, JSON.stringify({ plugins: [], gateway: saved.gateway }) + '\n');
  }
}

// Codex orchestrator -> config.toml top-level model/effort + managed MCP block
async function applyCodex({ scheme, previous, ctx, mcpPath, changed, unchanged, keepDefaults }) {
  const codexOrch = pickOrchestrator(scheme, 'codex');
  const prevCodex = previous ? pickOrchestrator(previous, 'codex') : null;
  const home = codexOrch && codexHomeOf(codexOrch, scheme, ctx);
  if ((!codexOrch || codexOrch.off) && (!prevCodex || prevCodex.off)) return;
  if (!scheme.disabled && codexOrch && !codexOrch.off && !unchanged && !(await isDir(home))) {
    if (normPathKey(home, ctx.platform) !== normPathKey(ctx.codexHome, ctx.platform)) {
      throw fileError('core.modelsHomeMissing', home, `Нет папки аккаунта Codex: ${home}`);
    }
    await fs.mkdir(home, { recursive: true, mode: 0o700 });
  }
  if (prevCodex) {
    const oldHome = codexHomeOf(prevCodex, previous, ctx);
    const moved = !codexOrch || normPathKey(oldHome, ctx.platform) !== normPathKey(codexHomeOf(codexOrch, scheme, ctx), ctx.platform);
    const oldPath = path.join(oldHome, 'config.toml');
    const oldText = moved ? await readConfigText(oldPath) : null;
    if (oldText !== null) {
      const { content, changes } = updateCodexConfigToml(oldText, { enabled: false, nodePath: ctx.nodePath, mcpPath });
      if (changes.length) {
        await writeFileAtomic(oldPath, content);
        changed.push({ orchestrator: prevCodex.id || 'codex', path: oldPath, changes });
      }
    }
  }
  if (codexOrch) {
    const configPath = path.join(home, 'config.toml');
    const enabled = !scheme.disabled && !codexOrch.off;
    const existingText = await readConfigText(configPath);

    // Repair an existing bridge after a runtime change without adopting unrelated CLI settings.
    if (unchanged && !existingText?.includes(MANAGED_START)) return;
    // Do not create a brand-new config.toml when Codex orchestrator is off.
    if (existingText !== null || enabled) {
      const firstEntry = firstRunnableModel(codexOrch);
      const effort = effortOf(firstEntry) ?? (effortOf(firstRunnableModel(prevCodex)) ? null : undefined);
      const { content, changes } = updateCodexConfigToml(existingText ?? '', {
        ...(enabled && !keepDefaults && { model: firstEntry?.model?.trim(), effort }),
        enabled,
        workspaceWriters: workspaceWritersEnabled(scheme),
        orchestrationHome: ctx.env.ORCHESTRATION_HOME,
        nodePath: ctx.nodePath,
        mcpPath,
      });

      if (changes.length) {
        await writeFileAtomic(configPath, content);
        changed.push({
          orchestrator: codexOrch.id || 'codex',
          path: configPath,
          changes,
        });
      }
    }
  }
}
