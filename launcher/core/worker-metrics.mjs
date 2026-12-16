// Tokens and permission denials of one CLI call, read from the CLI's own events.
// No I/O here: the same Claude parser serves live streams and saved transcripts.
//
// finish(status) returns { usage: { fresh, cached, output } | null,
//   permissions: { denied, recovered, unresolved, unknown } | null }.
// fresh includes cache writes, output includes reasoning, null means "not reported".

import { blockedReason } from './task-access.mjs';

const ZERO = Object.freeze({ fresh: 0, cached: 0, output: 0 });
const num = (value) => Number.isFinite(value) && value > 0 ? value : 0;
const merge = (a, b, fn) => ({ fresh: fn(a.fresh, b.fresh), cached: fn(a.cached, b.cached), output: fn(a.output, b.output) });
const sum = (list) => list.reduce((a, b) => merge(a, b, (x, y) => x + y), ZERO);
const reported = (usage) => usage && usage.fresh + usage.cached + usage.output > 0 ? usage : null;

// The operating system's own wording, at the start of a line or after a "program: " prefix.
const OS_DENIED = /(?:^|[:\]] )(?:operation not permitted|permission denied)(?=\.?\s*$|[:,]| \(os error)|\bsandbox_apply:|<sandbox_violations>|\byou don['’]t have permission\b/i;
// file:line: error: ... is a compiler talking about source code, whatever the message quotes.
const COMPILER = /^\s*\S[^\n]*?:\d+(?::\d+)?: (?:fatal )?(?:error|warning|note)\b/i;
const osDenied = (text) => text.split(/\r?\n/).some((line) => OS_DENIED.test(line) && !COMPILER.test(line));

const CLAUDE_DENIED = /^\s*(?:<tool_use_error>)?(?:Claude requested permissions? to |This command requires approval|This Bash command contains multiple operations\. The following parts? requires? approval|Permission to use .+ (?:has been|was) denied|The user doesn['’]t want to |[^\n]* requires approval \(|[^\n]* is outside [^\n]*--restricted)/i;
const CODEX_DENIED = /\brejected: (?:blocked by policy|policy forbids)|\b(?:exec command|patch) rejected by user|\bNetwork access to .+ (?:(?:is|was) blocked by policy|requires approval)/i;
const AGY_DENIED = /permission check failed|user denied permission|headless mode cannot prompt|auto-denied/i;

function toText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map((block) => typeof block === 'string' ? block : block?.text ?? '').join('\n');
}

// A denial counts as recovered only when the same action later succeeds. Other
// denials stay unknown unless the call itself ended blocked by permissions.
function createDenials() {
  const denials = new Map();
  const succeeded = new Map();
  let step = 0;
  return {
    next: () => ++step,
    denied(id, key, at = ++step) {
      const name = id ?? Symbol('denial');
      if (!denials.has(name)) denials.set(name, { key, at });
    },
    succeeded(key) {
      if (key) succeeded.set(key, ++step);
    },
    atLeast(count) {
      while (denials.size < count) this.denied();
    },
    finish(status) {
      const denied = denials.size;
      const recovered = [...denials.values()].filter(({ key, at }) => key && succeeded.get(key) > at).length;
      const rest = denied - recovered;
      const unresolved = status === 'blocked' ? rest : 0;
      return { denied, recovered, unresolved, unknown: rest - unresolved };
    },
  };
}

/** Outcome of one call in the terms finish() accepts. */
export function callStatus(run, { aborted = false, blocked = false } = {}) {
  if (aborted) return 'cutOff';
  if (blocked || blockedReason(run.answer)) return 'blocked';
  return run.isComplete ? 'completed' : 'failed';
}

function claudeKey(name, input = {}) {
  if (/^(?:Edit|Write|MultiEdit|NotebookEdit)$/.test(name)) return `edit\0${input?.file_path ?? input?.notebook_path}`;
  if (name === 'Read') return `read\0${input?.file_path}`;
  if (/^(?:Bash|PowerShell)$/.test(name)) return `${name}\0${input?.command}`;
  return `${name}\0${JSON.stringify(input)}`;
}

const claudeUsage = (u) => ({
  fresh: num(u.input_tokens) + num(u.cache_creation_input_tokens),
  cached: num(u.cache_read_input_tokens),
  output: num(u.output_tokens),
});

/**
 * Claude Code and Qwen behind its gateway: `stream-json` events or transcript JSONL.
 */
export function createClaudeMetrics() {
  const tools = new Map();
  const denials = createDenials();
  const messages = new Map();
  const results = [];
  let costState;
  let seen = false;

  function push(ev) {
    if (!ev || typeof ev !== 'object') return;
    if (ev.type === 'cost-state') {
      // The session's running total, so the latest one replaces everything else.
      const models = Object.values(ev.modelUsage ?? {}).filter(Boolean);
      if (models.length) {
        costState = sum(models.map((m) => ({
          fresh: num(m.inputTokens) + num(m.cacheCreationInputTokens),
          cached: num(m.cacheReadInputTokens),
          output: num(m.outputTokens),
        })));
      }
      return;
    }

    const content = Array.isArray(ev.message?.content) ? ev.message.content : [];
    if (ev.type === 'assistant') {
      seen = true;
      if (ev.message?.usage) {
        // One event per content block: all blocks of a message repeat its usage.
        const id = ev.message.id ?? ev.uuid ?? Symbol('message');
        const usage = claudeUsage(ev.message.usage);
        const known = messages.get(id);
        messages.set(id, {
          usage: known ? merge(known.usage, usage, Math.max) : usage,
          side: Boolean(ev.parent_tool_use_id || ev.isSidechain),
        });
      }
      for (const block of content) {
        if (block?.type !== 'tool_use' || !block.id || tools.has(block.id)) continue;
        tools.set(block.id, { key: claudeKey(String(block.name ?? ''), block.input), at: denials.next() });
      }
    } else if (ev.type === 'user') {
      seen = true;
      for (const block of content) {
        if (block?.type !== 'tool_result') continue;
        const key = tools.get(block.tool_use_id)?.key;
        if (!block.is_error) {
          denials.succeeded(key);
          continue;
        }
        const text = toText(block.content);
        const kind = ev.toolDenialKind;
        const violations = ev.sandboxViolations;
        if ((kind && !/abort|cancel|interrupt/i.test(kind)) || CLAUDE_DENIED.test(text) || osDenied(text) ||
          (violations && (typeof violations !== 'object' || Object.keys(violations).length > 0))) {
          denials.denied(block.tool_use_id, key);
        }
      }
    } else if (ev.type === 'system' && ev.subtype === 'permission_denied') {
      seen = true;
      const tool = tools.get(ev.tool_use_id);
      denials.denied(ev.tool_use_id, tool?.key, tool?.at);
    } else if (ev.type === 'result') {
      seen = true;
      if (ev.usage) results.push(claudeUsage(ev.usage));
      const list = Array.isArray(ev.permission_denials)
        ? ev.permission_denials.filter((item) => typeof item?.tool_name === 'string') : [];
      for (const item of list) {
        // This list comes after the fact: date the denial by its call, not by the result.
        const tool = tools.get(item.tool_use_id);
        if (item.tool_use_id) denials.denied(item.tool_use_id, tool?.key, tool?.at);
      }
      denials.atLeast(list.length);
    }
  }

  function usage() {
    if (costState) return costState;
    const of = (side) => sum([...messages.values()].filter((m) => m.side === side).map((m) => m.usage));
    const main = of(false);
    if (!results.length) return merge(main, of(true), (a, b) => a + b);
    // Streamed messages carry exact input but a partial output, so the result is needed.
    // `modelUsage` is not used: on resume it can include earlier calls. Several results
    // are either running totals or separate turns; the messages tell which.
    const last = results.at(-1);
    const all = sum(results);
    const distance = (u) => Math.abs(u.fresh + u.cached - main.fresh - main.cached);
    const total = merge(distance(all) < distance(last) ? all : last, main, Math.max);
    return merge(total, of(true), (a, b) => a + b);
  }

  return {
    push,
    finish: (status) => ({ usage: reported(usage()), permissions: seen ? denials.finish(status) : null }),
  };
}

/** Codex token totals: cached input is part of input, reasoning is part of output. */
export function codexUsage(u) {
  if (!u) return null;
  const cached = Math.min(num(u.cached_input_tokens), num(u.input_tokens));
  return { fresh: num(u.input_tokens) - cached, cached, output: num(u.output_tokens) };
}

/** Growth of a running total. Null when it is unknown or the counter went backwards. */
export function usageSince(before, now) {
  if (!before || !now) return null;
  const delta = merge(now, before, (a, b) => a - b);
  return Math.min(delta.fresh, delta.cached, delta.output) < 0 ? null : reported(delta);
}

/**
 * `codex exec --json`. Its usage is the thread's running total: use turnUsage only for
 * a new thread, and the difference of two totals on resume.
 */
export function createCodexMetrics() {
  const denials = createDenials();
  let turn = null;
  let seen = false;
  return {
    push(ev) {
      if (ev?.type === 'turn.completed') turn = codexUsage(ev.usage) ?? turn;
      if (ev?.type !== 'item.completed' || !ev.item) return;
      seen = true;
      const { id, type, status, command, exit_code: exit, changes, error } = ev.item;
      const key = type === 'command_execution' ? `command\0${command}`
        : type === 'file_change' ? `edit\0${(changes ?? []).map((c) => c?.path).sort().join('\0')}`
          : type === 'mcp_tool_call' ? `mcp\0${ev.item.server}\0${ev.item.tool}\0${JSON.stringify(ev.item.arguments)}` : null;
      if (!key) return;
      const output = [toText(ev.item.aggregated_output), toText(error?.message)].join('\n');
      const failed = status === 'failed' || (exit != null && exit !== 0);
      if (status === 'declined' || (failed && (CODEX_DENIED.test(output) || osDenied(output)))) denials.denied(id, key);
      else if (!failed) denials.succeeded(key);
    },
    turnUsage: () => reported(turn),
    finish: (status) => seen || turn ? denials.finish(status) : null,
  };
}

/**
 * AGY reports counters without saying what contains what. `total_tokens` settles
 * whether cached input and thinking are inside input/output or beside them.
 */
export function agyUsage(u) {
  if (!u) return null;
  const [input, output, cached, thinking, total] =
    [u.input_tokens, u.output_tokens, u.cache_read_tokens, u.thinking_tokens, u.total_tokens].map(num);
  const rest = total - input - output;
  const thinkingApart = thinking > 0 && (rest === thinking || rest === thinking + cached);
  const cachedApart = cached > input || (cached > 0 && (rest === cached || rest === cached + thinking));
  return {
    fresh: cachedApart ? input : input - cached,
    cached,
    output: output + (thinkingApart ? thinking : 0),
  };
}

/** Antigravity `stream-json`. totals() is raw: see the runner for resumed conversations. */
export function createAgyMetrics() {
  const denials = createDenials();
  let total = null;
  let seen = false;
  return {
    push(ev) {
      if (ev?.event === 'result' && ev.result) {
        seen = true;
        total = agyUsage(ev.result.usage) ?? total;
        if (Array.isArray(ev.result.denied_actions)) denials.atLeast(ev.result.denied_actions.length);
      }
      const step = ev?.event === 'step_update' ? ev.step_update : null;
      if (!step) return;
      seen = true;
      if (step.step_type !== 'tool') return;
      const params = step.tool_info?.parameters;
      const key = params && `${step.tool_name}\0${params.CommandLine ?? params.TargetFile ?? JSON.stringify(params)}`;
      const message = toText(step.tool_info?.error?.message);
      if (step.state === 'DONE') denials.succeeded(key);
      else if (step.state === 'ERROR' && (AGY_DENIED.test(message) || osDenied(message))) {
        denials.denied(step.step_index, key);
      }
    },
    totals: () => reported(total),
    finish(status, stderr = '') {
      if (AGY_DENIED.test(stderr)) {
        seen = true;
        denials.atLeast(1);
      }
      return seen ? denials.finish(status) : null;
    },
  };
}

// FreeHand's summary, including on --resume, covers the whole session.
export function freeHandUsage(u) {
  const cached = Math.min(num(u?.cached_tokens), num(u?.input_tokens));
  return reported({ fresh: num(u?.input_tokens) - cached, cached, output: num(u?.output_tokens) });
}

export function freeHandPermissions() {
  const denials = createDenials();
  let key;
  return {
    push(ev) {
      if (ev.type === 'tool_start') key = ev.name + '\0' + (ev.args?.command || JSON.stringify(ev.args));
      if (ev.type !== 'tool_end') return;
      const text = toText(ev.result);
      if (osDenied(text)) denials.denied(undefined, key);
      else if (/\[exit 0[,\]]/.test(text)) denials.succeeded(key);
      key = undefined;
    },
    finish: (status) => denials.finish(status),
  };
}

// Copilot documents inputTokens as including cache reads and writes.
const copilotUsage = (u) => {
  const cached = Math.min(num(u?.cacheReadTokens), num(u?.inputTokens));
  return { fresh: num(u?.inputTokens) - cached, cached, output: num(u?.outputTokens) };
};

/** Copilot CLI `--output-format json`. Totals at shutdown cover the whole session. */
export function createCopilotMetrics({ resumed = false } = {}) {
  const denials = createDenials();
  const tools = new Map();
  const calls = new Map();
  let shutdown = null;
  let seen = false;
  return {
    push(ev) {
      // A checkpoint repeats earlier history.
      if (!ev || ev.checkpoint === true) return;
      const data = ev.data ?? {};
      if (ev.type === 'assistant.usage') calls.set(ev.id ?? Symbol('call'), copilotUsage(data));
      else if (ev.type === 'session.shutdown') {
        shutdown = sum(Object.values(data.modelMetrics ?? {}).map((m) => copilotUsage(m?.usage)));
      } else if (ev.type === 'tool.execution_start') {
        seen = true;
        tools.set(data.toolCallId, `${data.toolName}\0${data.arguments?.command ?? JSON.stringify(data.arguments)}`);
      } else if (ev.type === 'permission.completed') {
        seen = true;
        if (/^denied/.test(data.result?.kind ?? '')) denials.denied(data.toolCallId, tools.get(data.toolCallId));
      } else if (ev.type === 'tool.execution_complete') {
        seen = true;
        const key = tools.get(data.toolCallId);
        const output = toText(data.result?.content);
        const exit = data.shellExecution?.exitCode ?? Number(/\bexited with exit code (\d+)/.exec(output)?.[1] ?? 0);
        if (data.success && exit === 0) denials.succeeded(key);
        else if (/denied|reject/i.test(data.error?.code ?? '') || osDenied(`${toText(data.error?.message)}\n${output}`)) {
          denials.denied(data.toolCallId, key);
        }
      } else if (ev.type === 'assistant.message' || ev.type === 'assistant.turn_start') seen = true;
    },
    finish: (status) => ({
      usage: reported(calls.size ? sum([...calls.values()]) : resumed ? null : shutdown),
      permissions: seen ? denials.finish(status) : null,
    }),
  };
}
