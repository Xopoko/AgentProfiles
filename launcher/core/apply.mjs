import fs from 'node:fs/promises';
import path from 'node:path';
import { createContext, writeFileAtomic } from './paths.mjs';

export const MANAGED_START = '# >>> orchestration (managed) >>>';
export const MANAGED_END = '# <<< orchestration <<<';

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

/**
 * Build the managed TOML block for the Codex orchestration MCP server.
 * @param {string} nodePath
 * @param {string} mcpPath
 * @param {string} eol
 */
export function buildCodexManagedBlock(nodePath, mcpPath, eol = '\n') {
  return [
    MANAGED_START,
    '[mcp_servers.orchestration]',
    `command = ${tomlString(path.resolve(nodePath))}`,
    `args = [${tomlString(path.resolve(mcpPath))}]`,
    'startup_timeout_sec = 20',
    'tool_timeout_sec = 3600',
    MANAGED_END,
  ].join(eol);
}

/**
 * Update top-level TOML keys (strictly before the first [table] header) and
 * insert/update/remove the managed orchestration block.
 *
 * @param {string} existing
 * @param {{ model?: string, effort?: string, enabled: boolean, nodePath: string, mcpPath: string }} opts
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

  let firstTableIdx = lines.findIndex((line) => /^\s*\[/.test(line));
  if (firstTableIdx === -1) firstTableIdx = lines.length;

  const topLines = lines.slice(0, firstTableIdx);
  const restLines = lines.slice(firstTableIdx);

  const upsertTopKey = (key, value, afterKey) => {
    if (!value) return;
    const formatted = `${key} = ${tomlString(value)}`;
    const pattern = new RegExp(`^(\\s*)${key}\\s*=\\s*(.*)$`);
    const idx = topLines.findIndex((line) => pattern.test(line));
    if (idx !== -1) {
      const prev = topLines[idx];
      const indent = pattern.exec(prev)?.[1] ?? '';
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
      const afterRe = new RegExp(`^\\s*${afterKey}\\s*=`);
      const afterIdx = topLines.findIndex((line) => afterRe.test(line));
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
    changes.push(`${key}=${value}`);
  };

  if (opts.model) upsertTopKey('model', opts.model);
  if (opts.effort) upsertTopKey('model_reasoning_effort', opts.effort, 'model');

  const combinedLines = [...topLines, ...restLines];
  text = combinedLines.length > 0 ? combinedLines.join(eol) + eol : '';

  // 2. Manage the `# >>> orchestration (managed) >>>` ... `# <<< orchestration <<<` block.
  const blockRe = new RegExp(
    `(?:\\r?\\n)*${MANAGED_START.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}[\\s\\S]*?${MANAGED_END.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}[ \\t]*\\r?\\n?`,
  );
  const block = buildCodexManagedBlock(opts.nodePath, opts.mcpPath, eol);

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

  return { content: text, changes };
}

// What of an orchestrator reaches the CLI config: on/off, its home and its first model.
function orchestratorKey(orchestrator, scheme) {
  if (!orchestrator) return 'none';
  const first = (orchestrator.models ?? []).find((m) => m && !m.off && typeof m.model === 'string' && m.model.trim());
  const source = (Array.isArray(scheme?.sources) ? scheme.sources : []).find((s) => s && s.id === orchestrator.source);
  return JSON.stringify([!!orchestrator.off, source?.home ?? null, first?.model?.trim() ?? null, first?.effort ?? null]);
}

/**
 * Apply orchestrator settings from a v2 scheme to Claude Code settings.json and
 * Codex config.toml. Only touches the specified keys / managed block and skips
 * writing when content is unchanged.
 *
 * With `previous`, an orchestrator is applied only when its settings differ from
 * there, so saving a scheme never rewrites a model the user did not change.
 *
 * @param {object} scheme
 * @param {import('./paths.mjs').CoreContextOptions} [envOpts]
 * @param {object} [previous] the scheme as it was before this save
 * @returns {Promise<{ changed: Array<{ orchestrator: string, path: string, changes: string[] }> }>}
 */
export async function applyOrchestrators(scheme, envOpts, previous) {
  const ctx = createContext(envOpts);
  const changed = [];
  const orchestrators = Array.isArray(scheme?.orchestrators) ? scheme.orchestrators : [];
  const sources = Array.isArray(scheme?.sources) ? scheme.sources : [];
  const isClaude = (o) => o && (o.agent === 'claude-code' || o.id === 'claude');
  const isCodex = (o) => o && (o.agent === 'codex' || o.id === 'codex');
  const unchanged = (pick) => {
    if (!previous) return false;
    const before = (Array.isArray(previous.orchestrators) ? previous.orchestrators : []).find(pick);
    return orchestratorKey(before, previous) === orchestratorKey(orchestrators.find(pick), scheme);
  };

  // Claude Code orchestrator -> settings.json `model`
  const claudeOrch = orchestrators.find(isClaude);
  if (claudeOrch && !claudeOrch.off && !unchanged(isClaude)) {
    const firstModel = (claudeOrch.models ?? []).find(
      (m) => m && !m.off && typeof m.model === 'string' && m.model.trim(),
    )?.model?.trim();
    if (firstModel) {
      let existingText = null;
      try {
        existingText = await fs.readFile(ctx.claudeSettingsPath, 'utf8');
      } catch (err) {
        if (err?.code !== 'ENOENT') throw err;
      }
      const settings = existingText !== null ? JSON.parse(existingText.replace(/^\uFEFF/, '')) : {};
      if (!settings || typeof settings !== 'object' || Array.isArray(settings)) {
        throw new Error(`Invalid JSON object in ${ctx.claudeSettingsPath}`);
      }
      if (settings.model !== firstModel) {
        const eol = detectEol(existingText);
        settings.model = firstModel;
        const serialized = JSON.stringify(settings, null, 2).replace(/\n/g, eol) + eol;
        await writeFileAtomic(ctx.claudeSettingsPath, serialized);
        changed.push({
          orchestrator: claudeOrch.id || 'claude',
          path: ctx.claudeSettingsPath,
          changes: [`model=${firstModel}`],
        });
      }
    }
  }

  // Codex orchestrator -> config.toml top-level model/effort + managed MCP block
  const codexOrch = orchestrators.find(isCodex);
  if (codexOrch && !unchanged(isCodex)) {
    const src = sources.find((s) => s && s.id === codexOrch.source);
    const targetHome = (typeof src?.home === 'string' && src.home.trim()) || ctx.codexHome;
    const configPath = path.join(targetHome, 'config.toml');
    const enabled = !codexOrch.off;

    let existingText = null;
    try {
      existingText = await fs.readFile(configPath, 'utf8');
    } catch (err) {
      if (err?.code !== 'ENOENT') throw err;
    }

    // Do not create a brand-new config.toml when Codex orchestrator is off.
    if (existingText !== null || enabled) {
      const firstEntry = (codexOrch.models ?? []).find(
        (m) => m && !m.off && typeof m.model === 'string' && m.model.trim(),
      );
      const mcpPath = path.join(ctx.launcherDir, 'mcp.mjs');
      const { content, changes } = updateCodexConfigToml(existingText ?? '', {
        model: firstEntry?.model?.trim(),
        effort: typeof firstEntry?.effort === 'string' ? firstEntry.effort.trim() : undefined,
        enabled,
        nodePath: ctx.nodePath,
        mcpPath,
      });

      if (content !== (existingText ?? '')) {
        await writeFileAtomic(configPath, content);
        changed.push({
          orchestrator: codexOrch.id || 'codex',
          path: configPath,
          changes,
        });
      }
    }
  }

  return { changed };
}
