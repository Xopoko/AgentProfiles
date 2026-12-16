import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

// Only explicit tool arguments grant access. Never extract paths from task text or model output.
export async function readDirectories(dirs, readOnly) {
  if (dirs === undefined) return undefined;
  if (!readOnly || !Array.isArray(dirs) || dirs.length > 8) {
    throw new Error('read_dirs requires a reader and at most eight directories.');
  }
  const roots = new Set([os.homedir(), path.dirname(os.homedir()), '/Applications', '/System', '/Library', '/private', '/private/tmp', '/private/var', '/usr', '/opt']);
  const resolved = new Set();
  for (const dir of dirs) {
    if (typeof dir !== 'string' || !path.isAbsolute(dir) || /[\0\r\n]/.test(dir)) {
      throw new Error('Use absolute directory paths in read_dirs.');
    }
    const real = await fs.realpath(dir);
    if (real === path.parse(real).root || roots.has(real) || !(await fs.stat(real)).isDirectory()) {
      throw new Error('Specify a narrower directory in read_dirs, e.g. /Applications/Example.app.');
    }
    resolved.add(real);
  }
  return [...resolved];
}

export const BLOCKED_INSTRUCTION =
  'If a required step remains blocked by permissions, start the final answer with BLOCKED: and the exact missing access on one line. Include partial results below. Omit the marker if resolved.';

// Only a leading status declaration is authoritative. Quoted errors and incidental
// mentions of blocked requests in an otherwise successful answer are not statuses.
export function blockedReason(answer) {
  const first = answer?.trim().split(/\r?\n/, 1)[0]?.replace(/\*\*/g, '');
  const match = /^(?:blocked|blocker|заблокирован[оа]?|блокировка|блокер)\s*[:—-]\s*(.*)$/i.exec(first || '');
  if (!match || /^(?:none|no(?: blockers?)?|resolved|нет(?: блокер(?:а|ов))?|блокер(?:а|ов) нет|устранено?)[.!]?$/i.test(match[1].trim())) return undefined;
  return match[1].slice(0, 400) || 'Субагент сообщил о блокировке.';
}

export function workspaceWritersEnabled(scheme) {
  const sub = scheme?.subagents;
  return !scheme?.disabled && sub?.enabled !== false && sub?.workspaceWriters === true
    && (sub.sandbox || 'workspace-write') === 'workspace-write';
}

// Only the saved card or the global policy can grant full access. Native
// launcher calls have no caller sandbox. MCP always supplies a ceiling.
export function effectiveSandbox(scheme, executor, readOnly, callerSandbox) {
  const mode = scheme.subagents?.sandbox ?? 'workspace-write';
  if (readOnly || mode === 'read-only' || callerSandbox === 'read-only') return 'read-only';
  const unrestricted = callerSandbox === undefined || callerSandbox === 'danger-full-access';
  return unrestricted && (mode === 'full-access' || executor?.bypassPermissions === true)
    ? 'full-access' : 'workspace-write';
}

// Codex applies tool approvals across sandboxes. Check the client-supplied
// mode separately on every launch and resume, never trusting tool arguments.
export async function checkWriterScope(mode, scheme, root, cwd, automatic = true) {
  if (automatic && !workspaceWritersEnabled(scheme)) {
    throw new Error('Automatic Codex writers are disabled. Reconnect orchestration after changing settings.');
  }
  if (mode === 'danger-full-access' || (!automatic && mode === 'unknown')) return;
  if (mode !== 'workspace-write') {
    throw new Error('A Codex writer requires workspace-write. In read-only use agent_read.');
  }
  const [base, target] = await Promise.all([fs.realpath(root), fs.realpath(cwd)]);
  const relative = path.relative(base, target);
  if (base === path.parse(base).root || path.isAbsolute(relative) || relative === '..' || relative.startsWith('..' + path.sep)) {
    throw new Error('Writer cwd must be inside the current Codex workspace.');
  }
}
