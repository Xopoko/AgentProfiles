// Turns Codex rollout and Claude Code transcript records into tool activity.
// Pure and stateful: no I/O, commands are parsed and never run. Messages, thinking
// and the contents of tools that carry conversations are never returned.
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { classifyCommand } from './command-checks.mjs';

const MAX_OUTPUT = 12 * 1024; // bytes, for output and for the text of lines
const MAX_COMMAND = 4 * 1024;
const MAX_RAW = 32 * 1024; // how much of a result is examined or kept while a process runs
const MAX_PARSED = 2 * MAX_RAW; // a longer command is classified by its start only
const MAX_LINES = 400;
const MAX_LINE = 1000;
const MAX_TITLE = 160;
const MAX_PATH = 4096;
const MAX_FILES = 50;
const MAX_CALLS = 200;
const MAX_DONE = 2000;

/**
 * decode(record) returns upserts: an activity with a known id replaces the earlier one.
 * @param {'codex'|'claude'} provider
 */
export function createSessionDecoder(provider) {
  if (provider === 'codex') return createCodexDecoder();
  if (provider === 'claude') return createClaudeDecoder();
  throw new TypeError(`Unknown session provider: ${provider}`);
}

// MARK: Values

const object = (v) => v !== null && typeof v === 'object' && !Array.isArray(v) ? v : undefined;
const list = (v) => Array.isArray(v) ? v : [];
const string = (...values) => values.find((v) => typeof v === 'string' && v !== '');
const integer = (v) => Number.isSafeInteger(v) ? v : undefined;
const millis = (v) => typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.round(v) : undefined;
const callId = (v) => typeof v === 'string' && v !== '' && v.length <= 200 ? v : undefined;
const fileName = (file) => path.basename(file) || file;

function parseObject(v) {
  if (typeof v !== 'string') return object(v);
  try { return object(JSON.parse(v)); } catch { return undefined; }
}

/** Text parts only: images, blobs and metadata are skipped. */
function textOf(v, depth = 0) {
  if (typeof v === 'string') return v;
  if (depth > 4) return '';
  if (Array.isArray(v)) return v.map((part) => textOf(part, depth + 1)).filter(Boolean).join('\n');
  if (!object(v)) return '';
  return string(v.text, v.message) ?? textOf(v.content ?? v.resource, depth + 1);
}

/** Absolute when the working directory is known. Codex writes it as a file URL. */
function resolvePath(file, cwd) {
  if (!file || file.length > MAX_PATH) return undefined;
  if (path.isAbsolute(file) || file.startsWith('~') || typeof cwd !== 'string') return file;
  try {
    const base = cwd.startsWith('file:') ? fileURLToPath(cwd) : cwd;
    return path.isAbsolute(base) ? path.resolve(base, file) : file;
  } catch {
    return file;
  }
}

function remember(map, key, value, max) {
  map.delete(key);
  map.set(key, value);
  if (map.size > max) map.delete(map.keys().next().value);
}

/** Reads record timestamps; a broken one falls back to the previous record. */
function createClock() {
  let last;
  return (value) => {
    const at = typeof value === 'string' ? Date.parse(value) : NaN;
    if (Number.isFinite(at)) last = at;
    return last;
  };
}

// MARK: Limits

const fits = (text, max) => text.length <= max && Buffer.byteLength(text) <= max;
// Going through a Buffer also releases the original string, which slice() would keep alive.
const head = (text, max) => fits(text, max) ? text
  : Buffer.from(text.slice(0, max)).subarray(0, max).toString().replace(/\uFFFD{1,3}$/, '');
const tail = (text, max) => fits(text, max) ? text
  : Buffer.from(text.slice(-max)).subarray(-max).toString().replace(/^\uFFFD{1,3}/, '');

/** What an open call keeps until its result: never the whole patch, script or arguments. */
function retained(call, event) {
  const cap = (text, max) => text.length <= max ? text : Buffer.from(text.slice(0, max)).toString();
  if (call.shell) return { ...call, fields: undefined, shell: { ...call.shell, command: cap(call.shell.command, MAX_PARSED) } };
  const fields = { ...call.fields, title: event.title };
  // One character over the limit, so that the finished activity is marked as truncated too.
  if (fields.command) fields.command = cap(fields.command, MAX_COMMAND + 1);
  if (fields.output) Object.assign(fields, { output: event.output, truncated: event.truncated });
  return { ...call, fields };
}

/** Keeps the start and the end, where commands usually report errors. */
function clipOutput(value) {
  const cut = value.length > 2 * MAX_RAW;
  const text = (cut ? `${value.slice(0, MAX_RAW)}\n…\n${value.slice(-MAX_RAW)}` : value)
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '')
    .replace(/(?:data:[\w/+.-]{1,100};base64,)?[A-Za-z0-9+/]{512,}={0,2}/g, '[base64]');
  if (fits(text, MAX_OUTPUT)) return { text, cut };
  const start = head(text, MAX_OUTPUT / 3).replace(/\n[^\n]*$/, '');
  const end = tail(text, MAX_OUTPUT * 2 / 3 - 8).replace(/^[^\n]*\n(?=[^])/, '');
  return { text: `${start}\n…\n${end}`, cut: true };
}

function clipLines(lines) {
  const kept = [];
  let cut = false;
  let size = 0;
  for (const { number, text } of lines) {
    const short = head(text, MAX_LINE);
    size += Buffer.byteLength(short);
    if (kept.length === MAX_LINES || size > MAX_OUTPUT) return { lines: kept, cut: true };
    cut ||= short !== text;
    kept.push({ number, text: short });
  }
  return { lines: kept, cut };
}

function shortTitle(value) {
  const text = value.trim();
  const short = text.slice(0, MAX_TITLE).split(/\r?\n/, 1)[0].toWellFormed();
  return short.length < text.length ? `${short}…` : short;
}

/** The only place that builds a returned activity: applies limits and drops empty fields. */
function activity({ id, at, kind, title, path: file, command, output, lines, durationMs, exitCode, failed, pending, truncated }) {
  const event = { id, at, kind, title: shortTitle(title), pending: Boolean(pending), failed: Boolean(failed) };
  if (file && file.length <= MAX_PATH) event.path = file;
  if (command) {
    event.command = head(command, MAX_COMMAND);
    truncated ||= event.command !== command;
  }
  if (lines?.length) {
    const clipped = clipLines(lines);
    event.lines = clipped.lines;
    truncated ||= clipped.cut;
  } else if (output) {
    const clipped = clipOutput(output);
    event.output = clipped.text;
    truncated ||= clipped.cut;
  }
  if (millis(durationMs) !== undefined) event.durationMs = millis(durationMs);
  if (integer(exitCode) !== undefined) event.exitCode = exitCode;
  if (truncated) event.truncated = true;
  return event;
}

// MARK: Tools

const wordsOf = (name) => name.replace(/([a-z\d])([A-Z])/g, '$1 $2').toLowerCase().split(/[^a-z\d]+/);

// Tools that carry conversations, plans or the screen: only their name and status are shown.
const PRIVATE = new Set(`agent agents task tasks todo plan message messages thread threads chat chats
  collab collaboration conversation conversations question questions input user teammate mail email gmail slack inbox
  history screen elicitation`.split(/\s+/));
const isPrivate = (name) => wordsOf(name).some((word) => PRIVATE.has(word));

function toolKind(name) {
  const words = wordsOf(name);
  const has = (...stems) => stems.some((stem) => words.some((word) => word.startsWith(stem)));
  if (has('wait', 'poll', 'sleep')) return 'wait';
  if (has('search', 'fetch')) return 'search';
  if (isPrivate(name)) return 'tool';
  if (has('write', 'update', 'patch', 'create', 'edit')) return 'edit';
  if (has('test', 'verify', 'check', 'screenshot')) return 'verify';
  if (has('start', 'run', 'execute', 'build') || words.at(-1) === 'js') return 'run';
  if (has('read')) return 'read';
  return 'tool';
}

// MARK: Shell

const EDIT = /(?:^|[;&|()\n]\s*|\s)(?:git (?:add|commit|restore|push|mv|rm|merge|rebase)|sed -i|apply_patch|patch |tee |mkdir |mv |rm |cp |chmod |defaults write|cat\s*>>?)|\.write_(?:text|bytes)\(|writefile(?:sync)?\(|open\([^\n)]{0,120},\s*['"](?:w|a)/;
const VERIFY = /\b(?:swift test|xcodebuild [^\n;]{0,400}\btest\b|(?:npm|yarn|pnpm|cargo|go) (?:run )?(?:test|check|lint|verify)|pytest|playwright test|xctest|swiftlint|git diff --check|node --test|codesign --verify|plutil -lint|assert |screencapture|simctl io|curl [^;\n]{0,150}(?:localhost|127\.0\.0\.1))/;
const WAIT = /(?:^|[;&]\s*)(?:sleep |wait\b|tail [^;\n]{0,400}\.log|until |while )/;
const SEARCH = /\b(?:curl |wget |gh (?:api|search)|git (?:fetch|clone|ls-remote)|npm view )/;
const RUN = /(?:^|[;&|]\s*|\s)(?:npm|npx|node|bun|swift|xcodebuild|swiftc|make|cmake|docker|xcrun|osascript|open|ffmpeg|cargo|kill|pkill|launchctl|stty|python3?|ruby)\b/;
const INSPECT = /\b(?:git (?:status|diff)|ps |pgrep |lsof |codesign |plutil |--version)/;
const RULES = [[EDIT, 'edit'], [VERIFY, 'verify'], [WAIT, 'wait'], [SEARCH, 'search'], [RUN, 'run'], [INSPECT, 'verify']];

const SEARCHERS = new Set(['grep', 'egrep', 'fgrep', 'rg', 'find']);
const FILTERS = new Set(['cat', 'nl', 'head', 'tail', 'sort', 'uniq', 'wc', 'cut', 'tr']);
const READERS = new Set([...FILTERS, 'sed', 'ls', 'stat', 'file', 'du', 'df', 'tree', 'jq', 'pwd', 'cd', 'echo', 'printf', 'date', 'which']);
const FIND_ACTIONS = new Set(['-delete', '-exec', '-execdir', '-ok', '-okdir', '-fprint', '-fprint0', '-fprintf', '-fls']);

/** Read or search when every step of a longer command line only looks at things. */
function lookupKind(command) {
  const plain = command.replace(/'[^']*'|"(?:[^"\\]|\\.)*"/g, '_').replace(/\d?>\s*\/dev\/null|\d>&\d/g, '');
  if (/[<>`]|\$\(/.test(plain)) return undefined;
  let kind;
  for (const step of plain.split(/[;&|\n]+/)) {
    const words = step.trim().split(/\s+/);
    if (!words[0]) continue;
    const tool = path.basename(words[0]);
    const git = tool === 'git' && ['log', 'show', 'blame', 'grep', 'ls-files'].includes(words[1]);
    if (!git && !READERS.has(tool) && !SEARCHERS.has(tool)) return undefined;
    if (tool === 'sed' && words.some((w) => /^(?:-[a-zA-Z]*i|--in-place)/.test(w))) return undefined;
    if (tool === 'tail' && words.some((w) => /^(?:-[a-zA-Z]*[fF]|--follow)/.test(w))) return undefined;
    if (words.some((w) => FIND_ACTIONS.has(w))) return undefined;
    kind = SEARCHERS.has(tool) || words[1] === 'grep' ? 'search' : kind ?? 'read';
  }
  return kind;
}

function commandKind(command) {
  const text = command.slice(0, 16 * 1024).trim();
  const lookup = lookupKind(text);
  if (lookup) return lookup;
  const step = classifyCommand(text);
  if (step) return step === 'test' ? 'verify' : 'run';
  const lower = text.toLowerCase();
  return RULES.find(([pattern]) => pattern.test(lower))?.[1] ?? 'run';
}

/**
 * Splits a plain pipeline into stages of { text, literal } words. Lists, redirections,
 * substitutions, subshells, comments and unbalanced quotes return undefined; only
 * discarding stderr is allowed. A word the shell would expand is not literal.
 */
function parsePipeline(command) {
  const input = command.trim();
  const stages = [[]];
  let word;
  const add = (text, literal = true) => {
    word ??= { text: '', literal: true };
    word.text += text;
    word.literal &&= literal;
  };
  const endWord = () => {
    if (word) stages.at(-1).push(word);
    word = undefined;
  };
  const substitutes = (i) => input[i] === '`' || (input[i] === '$' && input[i + 1] === '(');

  for (let i = 0; i < input.length; i++) {
    const redirect = !word && ['2>/dev/null', '2> /dev/null', '2>&1'].find((r) => input.startsWith(r, i));
    if (redirect) {
      i += redirect.length;
      if (i < input.length && !' \t|'.includes(input[i])) return undefined;
      i--;
      continue;
    }
    const c = input[i];
    if (substitutes(i) || ';&<>()\n\r'.includes(c)) return undefined;
    if (c === ' ' || c === '\t') {
      endWord();
    } else if (c === '|') {
      endWord();
      if (!stages.at(-1).length) return undefined;
      stages.push([]);
    } else if (c === '#' && !word) {
      return undefined;
    } else if (c === "'") {
      const end = input.indexOf("'", i + 1);
      if (end < 0) return undefined;
      add(input.slice(i + 1, end));
      i = end;
    } else if (c === '"') {
      add('');
      for (i++; i < input.length && input[i] !== '"'; i++) {
        if (substitutes(i)) return undefined;
        if (input[i] === '\\' && i + 1 < input.length && '"\\$`\n'.includes(input[i + 1])) {
          i++;
          if (input[i] !== '\n') add(input[i]);
        } else {
          add(input[i], input[i] !== '$');
        }
      }
      if (i >= input.length) return undefined;
    } else if (c === '\\') {
      if (++i >= input.length) return undefined;
      if (input[i] !== '\n') add(input[i]);
    } else if (c === '$' && `'"`.includes(input[i + 1] ?? ' ')) {
      return undefined;
    } else {
      add(c, !('$*?[]{}'.includes(c) || (c === '=' && !word)));
    }
  }
  endWord();
  return stages.every((stage) => stage.length) ? stages : undefined;
}

const toolOf = (stage) => path.basename(stage[0].text);

const lineNumber = (text) => /^\d{1,10}$/.test(text) && Number(text) >= 1 && Number(text) <= 1e9 ? Number(text) : undefined;

/** `Np`, `A,Bp` and `A,$p` as [first, last]; last is Infinity for `$`. */
function sedRange(script) {
  const match = /^(\d+)(?:,(\d+|\$))?p$/.exec(script);
  const first = match && lineNumber(match[1]);
  if (!first) return undefined;
  if (match[2] === '$') return [first, Infinity];
  const last = match[2] ? lineNumber(match[2]) : first;
  // sed prints the first line even when the range is reversed.
  return last && [first, Math.max(first, last)];
}

function isSearch(stages) {
  return stages.some((stage) => SEARCHERS.has(toolOf(stage))) && stages.every((stage) => {
    const tool = toolOf(stage);
    if (tool === 'find') return !stage.some((word) => FIND_ACTIONS.has(word.text));
    if (tool === 'sed') return stage[1]?.text === '-n' && stage.slice(2).some((word) => sedRange(word.text));
    return SEARCHERS.has(tool) || FILTERS.has(tool);
  });
}

/** One contiguous range of one file, narrowed by each stage: { file, start, end, numberedFrom }. */
function parseFileRead(stages) {
  if (!stages.every((stage) => stage.every((word) => word.literal))) return undefined;
  const read = { file: '', start: 1, end: Infinity, numberedFrom: undefined };
  // Bounds are relative to the current selection.
  const narrow = (first, last) => {
    read.end = Math.min(read.end, read.start + last - 1);
    read.start += first - 1;
    return true;
  };
  const apply = (tool, args) => {
    const option = args.join(' ');
    if (tool === 'cat' && !args.length) return true;
    if ((tool === 'cat' && option === '-n') || (tool === 'nl' && /^-b ?a$/.test(option))) {
      if (read.numberedFrom !== undefined) return false;
      read.numberedFrom = read.start;
      return true;
    }
    if (tool === 'head') {
      const count = args.length ? lineNumber(/^(?:-n ?|--lines=|-)(\d+)$/.exec(option)?.[1] ?? '') : 10;
      return count !== undefined && narrow(1, count);
    }
    if (tool === 'tail') {
      // Only `+N` is exact; a plain count depends on the unknown file length.
      const first = lineNumber(/^-n ?\+(\d+)$/.exec(option)?.[1] ?? '');
      return first !== undefined && narrow(first, Infinity);
    }
    if (tool === 'sed') {
      const range = sedRange(/^-n (?:-e )?(\S+)$/.exec(option)?.[1] ?? '');
      return range !== undefined && narrow(...range);
    }
    return false;
  };

  for (const [index, stage] of stages.entries()) {
    const args = stage.slice(1).map((word) => word.text);
    if (index === 0) {
      read.file = args.pop() ?? '';
      if (args.at(-1) === '--') args.pop();
      else if (read.file.startsWith('-')) return undefined;
      if (!read.file || read.file === '-' || read.file.startsWith('/dev/')) return undefined;
    }
    if (!apply(toolOf(stage), args)) return undefined;
  }
  return read;
}

const splitLines = (text) => {
  const lines = text.split('\n');
  if (lines.at(-1) === '') lines.pop();
  return lines;
};

// Markers that agents insert in place of dropped output.
const TRUNCATED = /(?:…|\.{3}|\[)\s*\+?\d+\s+(?:tokens?|char(?:acter)?s?|lines?|bytes?)\s+(?:truncated|omitted)|omitted \d+ of \d+ lines|^(?:Total output lines: \d+|Warning: truncated output|\s*(?:<persisted-output>|Output too large))/;

/** Numbered source lines, or undefined when the output cannot be the selected range. */
function sourceLines(read, stages, output, cut) {
  const texts = splitLines(output);
  if (cut) texts.pop();
  if (texts.length > Math.max(0, read.end - read.start + 1)) return undefined;
  // A pipeline can exit with 0 even though the reading stage failed.
  const toolError = (line) => /^(?:zsh:|bash:|sh:|\/bin\/).*command not found/.test(line)
    || (line.includes(read.file) && stages.some((s) => line.startsWith(`${toolOf(s)}: `) || line.startsWith(`${s[0].text}: `)));
  if (texts.some(toolError)) return undefined;

  const lines = [];
  for (const [offset, text] of texts.entries()) {
    const number = read.start + offset;
    if (read.numberedFrom === undefined) {
      lines.push({ number, text });
      continue;
    }
    const match = /^ *(\d+)\t([^]*)$/.exec(text);
    if (Number(match?.[1]) !== number - read.numberedFrom + 1) return undefined;
    lines.push({ number, text: match[2] });
  }
  return lines;
}

/** `cat > file <<'END'` with a quoted delimiter writes exactly the text in the log. */
function literalWrite(command) {
  const match = /^cat\s+>>?\s*(?:'([^'\n]+)'|([\w./+-]+))\s*<<\s*'(\w+)'\n([^]*)$/.exec(command);
  const file = match?.[1] ?? match?.[2];
  if (!file || file.startsWith('/dev/')) return undefined;
  const lines = splitLines(match[4]);
  return lines.indexOf(match[3]) === lines.length - 1 && lines.length ? { file, lines: lines.slice(0, -1) } : undefined;
}

/**
 * Fields of a shell call. The kind depends on the command alone, so it stays the same
 * from start to finish. `note` is text added by the agent, never part of a file.
 */
function shellFields({ command, cwd, output = '', cut = false, note = '', exitCode, failed = false, pending = false }) {
  const raw = output.slice(0, MAX_RAW);
  const fields = {
    title: command, command, exitCode, pending,
    // With an exit code the code decides: agents also mark `rg` without matches as failed.
    failed: exitCode === undefined ? failed : exitCode !== 0,
    output: [output, note].filter(Boolean).join(output.endsWith('\n') ? '' : '\n'),
    truncated: cut || TRUNCATED.test(raw),
  };
  const known = command.length < MAX_PARSED;
  const write = known && literalWrite(command);
  if (write) {
    const file = resolvePath(write.file, cwd);
    if (exitCode === 0 && !output) fields.output = write.lines.map((line) => `+${line}`).join('\n');
    return { ...fields, kind: 'edit', path: file, title: fileName(write.file) };
  }

  const stages = known && parsePipeline(command);
  if (stages && isSearch(stages)) {
    // grep and rg exit with 1 when nothing matched.
    if (exitCode === 1 && stages.length === 1 && toolOf(stages[0]) !== 'find' && !output.trim()) fields.failed = false;
    return { ...fields, kind: 'search' };
  }
  const read = stages && parseFileRead(stages);
  if (!read) return { ...fields, kind: commandKind(command) };
  if (!pending && !fields.failed && !fields.truncated && output) {
    fields.lines = sourceLines(read, stages, raw, raw.length < output.length);
    fields.truncated = raw.length < output.length;
  }
  return { ...fields, kind: 'read', path: resolvePath(read.file, cwd), title: fileName(read.file) };
}

/** Bare command: `["/bin/zsh", "-lc", "ls"]` becomes `ls`. */
function commandText(v) {
  if (typeof v === 'string') return v || undefined;
  if (!Array.isArray(v) || !v.length || !v.every((arg) => typeof arg === 'string')) return undefined;
  if (v.length === 3 && /^(?:ba|z)?sh$/.test(path.basename(v[0])) && /^-l?c$/.test(v[1])) return v[2] || undefined;
  return v.map((arg) => /^[\w@%+=:,./-]+$/.test(arg) ? arg : `'${arg.replaceAll("'", "'\\''")}'`).join(' ');
}

// MARK: Codex

// Older events and the item type that carries the same data.
const LEGACY = {
  exec_command_begin: 'CommandExecution',
  exec_command_end: 'CommandExecution',
  patch_apply_begin: 'FileChange',
  patch_apply_end: 'FileChange',
  mcp_tool_call_begin: 'McpToolCall',
  mcp_tool_call_end: 'McpToolCall',
  web_search_end: 'Extension',
  view_image_tool_call: 'ImageView',
};
const SHELL_CALLS = new Set(['exec_command', 'shell', 'shell_command']);

// Text of a refused or interrupted call may quote the user, so it is never shown.
const REFUSED_STATUS = new Set(['declined', 'aborted', 'cancelled', 'canceled']);
const REFUSED = /^(?:Wall time: [\d.]+ seconds\n)?(?:(?:exec(?:ution)? )?(?:command |patch |(?:MCP )?tool (?:call|use) )?(?:was )?(?:aborted|rejected|declined|cancell?ed|denied) by (?:the )?user|(?:the )?user (?:aborted|rejected|declined|cancell?ed|denied) (?:the |this )?(?:command|patch|(?:MCP )?tool (?:call|use)))(?![\w-])/i;

const itemFailed = (item) => item.status === 'failed' || REFUSED_STATUS.has(item.status) || item.success === false;
/** The text of an item, unless it is a refusal. A real exit code means that the command ran. */
const itemText = (item, text, failed) => REFUSED_STATUS.has(item.status)
  || (failed && !(integer(item.exit_code) >= 0) && REFUSED.test(text ?? '')) ? undefined : text;

function itemDuration(item) {
  const secs = millis(item.duration?.secs);
  if (secs === undefined) return millis(item.durationMs);
  return item.duration.secs * 1000 + (millis(item.duration.nanos) ?? 0) / 1e6;
}

function wholeFileDiff(content, sign) {
  const lines = splitLines(content.slice(0, 2 * MAX_RAW));
  if (!lines.length) return '';
  const count = content.length > 2 * MAX_RAW ? '' : sign === '+' ? `@@ -0,0 +1,${lines.length} @@\n` : `@@ -1,${lines.length} +0,0 @@\n`;
  return count + lines.map((line) => sign + line).join('\n');
}

/** One activity per file. The first keeps the call id so that it replaces the pending one. */
function fileActivities(item, base, cwd) {
  const changes = Object.entries(object(item.changes) ?? {}).sort(([a], [b]) => a < b ? -1 : 1).slice(0, MAX_FILES);
  return changes.flatMap(([source, change]) => {
    // Either { type: 'add', ... } or the older { add: { ... } }.
    const type = object(change) && (string(change.type) ?? Object.keys(change)[0]);
    const body = object(change?.[type]) ?? change;
    if (!['add', 'delete', 'update'].includes(type)) return [];
    const content = string(body.content) ?? '';
    const diff = type === 'update' ? string(body.unified_diff) ?? '' : wholeFileDiff(content, type === 'add' ? '+' : '-');
    const file = string(body.move_path) ?? source;
    const error = base.failed ? itemText(item, string(item.stderr), true) : undefined;
    return [{
      ...base, kind: 'edit', title: fileName(file), path: resolvePath(file, cwd),
      output: [error, diff].filter(Boolean).join('\n'), truncated: content.length > 2 * MAX_RAW,
    }];
  }).map((fields, index) => activity({ ...fields, id: index ? `${base.id}:${index}` : base.id }));
}

function mcpFields(item) {
  const tool = string(item.tool);
  if (!tool) return undefined;
  const name = [string(item.server), tool].filter(Boolean).join('.');
  const wrapper = object(item.result);
  const result = object(wrapper?.Ok) ?? wrapper;
  const error = textOf(wrapper?.Err ?? item.error);
  const fields = { kind: toolKind(name), title: name, failed: Boolean(error) || result?.isError === true || result?.is_error === true };
  // A wait returns what others wrote.
  if (isPrivate(name) || fields.kind === 'wait') return { ...fields, hidden: true };
  const structured = result?.structuredContent ?? result?.structured_content;
  return {
    ...fields,
    command: item.arguments === undefined || item.arguments === null ? undefined : string(item.arguments) ?? JSON.stringify(item.arguments),
    output: error || textOf(result?.content) || (structured ? JSON.stringify(structured, null, 2) : ''),
  };
}

function extensionFields(item) {
  const kind = string(item.kind) ?? 'web.search';
  if (kind === 'clock.sleep') return { kind: 'wait', title: kind };
  if (kind.startsWith('image_gen')) {
    const file = string(item.savedPath);
    return { kind: 'edit', title: file ? fileName(file) : kind, path: file, failed: Boolean(item.failure) };
  }
  if (kind !== 'web.search') return { kind: 'tool', title: kind };
  const action = object(item.action) ?? {};
  const url = string(action.url);
  const query = string(item.query, action.query, list(action.queries).filter((q) => typeof q === 'string').join('; '));
  const target = string(action.pattern, url, query) ?? kind;
  const results = list(item.results).map((r) => [r?.title, r?.url, r?.snippet, r?.text].filter((v) => string(v)).join('\n'));
  return { kind: 'search', title: target, path: url, command: target, output: results.filter(Boolean).join('\n\n') };
}

/** Older shell tools answer with JSON and metadata, or with a text header before `Output:`. */
function toolResponse(value) {
  const text = textOf(value);
  const json = text.startsWith('{') ? parseObject(text) : undefined;
  if (typeof json?.output === 'string' && object(json.metadata)) {
    const seconds = json.metadata.duration_seconds;
    const exitCode = integer(json.metadata.exit_code);
    if (!(exitCode >= 0) && REFUSED.test(json.output)) return { output: '', exitCode, failed: true };
    return { output: json.output, exitCode, durationMs: typeof seconds === 'number' ? seconds * 1000 : undefined };
  }
  if (REFUSED.test(text)) return { output: '', failed: true };
  const marker = /^(?:Chunk ID|Exit code|Wall time): /.test(text) ? text.indexOf('\nOutput:') : -1;
  if (marker < 0) return { output: text };
  const header = text.slice(0, marker);
  const number = (pattern) => { const m = pattern.exec(header); return m ? Number(m[1]) : undefined; };
  const seconds = number(/^Wall time: ([\d.]+)/m);
  return {
    // Only the marker's own line break goes: leading blank lines belong to the output.
    output: text.slice(marker + 8).replace(/^\n/, ''),
    exitCode: integer(number(/^(?:Exit code:|Process exited with code) (-?\d+)/m)),
    session: integer(number(/^Process running with session ID (\d+)/m)),
    durationMs: seconds === undefined ? undefined : seconds * 1000,
  };
}

function createCodexDecoder() {
  const clock = createClock();
  const modern = new Set(); // item types seen as items; their legacy twins are ignored
  const calls = new Map(); // open calls by id
  const done = new Map(); // finished ids: a late tool response adds nothing
  const sessions = new Map(); // running process -> id of the call that started it
  const resumed = new Map(); // write_stdin call -> id of the call that started the process
  let cwd;

  function open(id, call) {
    if (done.has(id) || calls.has(id)) return [];
    const event = activity({ ...call.fields, id, at: call.at, pending: true });
    remember(calls, id, { ...retained(call, event), open: [event] }, MAX_CALLS);
    return [event];
  }

  function close(id) {
    calls.delete(id);
    remember(done, id, true, MAX_DONE);
  }

  /** Ends the pending activities of a call that its result does not mention. */
  function settle(call, { failed, durationMs, output }, reported = []) {
    const known = new Set(reported.map((event) => event.id));
    return (call?.open ?? []).filter((event) => !known.has(event.id)).map((event, index) => activity({
      ...event, failed, durationMs, pending: false, truncated: !failed && event.truncated,
      output: failed ? (index ? undefined : output) : event.output,
    }));
  }

  function decodeItem(type, item, { at, startedAt, endedAt, pending }) {
    const id = callId(item.id);
    if (!id || (pending && done.has(id))) return [];
    const base = {
      id, pending, at: calls.get(id)?.at ?? startedAt ?? at,
      durationMs: pending ? undefined : itemDuration(item) ?? (startedAt === undefined ? undefined : endedAt - startedAt),
      failed: itemFailed(item),
    };
    let events = [];
    if (type === 'CommandExecution') {
      const command = commandText(item.command);
      const streams = [item.stdout, item.stderr].filter((v) => string(v)).join('\n');
      const output = itemText(item, string(item.aggregated_output) ?? streams, base.failed);
      if (command) {
        events = [activity({ ...base, ...shellFields({ command, cwd: string(item.cwd) ?? cwd, output, pending, failed: base.failed, exitCode: integer(item.exit_code) }) })];
      }
    } else if (type === 'FileChange') {
      events = fileActivities(item, base, cwd);
    } else {
      const fields = type === 'McpToolCall' ? mcpFields(item)
        : type === 'Extension' ? extensionFields(item)
          : type === 'ImageView' && string(item.path) ? { kind: 'read', title: fileName(item.path), path: resolvePath(item.path, cwd) }
            : undefined;
      const failed = base.failed || fields?.failed;
      if (fields) events = [activity({ ...base, ...fields, failed, output: itemText(item, fields.output, failed) })];
    }
    if (!pending) {
      const call = calls.get(id);
      const output = call?.hidden ? undefined : itemText(item, string(item.stderr), base.failed);
      events.push(...settle(call, { ...base, output }, events));
    }
    if (!events.length) return [];
    if (pending) {
      const open = events.map(({ output, lines, command, ...event }) => event);
      remember(calls, id, { at: base.at, item: true, open }, MAX_CALLS);
    }
    else close(id);
    return events;
  }

  function decodeEvent(payload, at) {
    const { type } = payload;
    if (type === 'item_started' || type === 'item_completed') {
      const item = object(payload.item);
      const itemType = item?.type === 'WebSearch' ? 'Extension' : item?.type;
      if (typeof itemType !== 'string') return [];
      const pending = type === 'item_started';
      if (!pending && Object.values(LEGACY).includes(itemType)) modern.add(itemType);
      return decodeItem(itemType, item, {
        at, pending, startedAt: millis(payload.started_at_ms), endedAt: millis(payload.completed_at_ms) ?? at,
      });
    }
    const itemType = Object.hasOwn(LEGACY, type) ? LEGACY[type] : undefined;
    if (!itemType || modern.has(itemType)) return [];
    const item = { ...payload, ...object(payload.invocation), id: payload.call_id };
    return decodeItem(itemType, item, { at, pending: type.endsWith('_begin') });
  }

  function decodeCall(payload, id, at) {
    const name = string(payload.name);
    // `exec` runs a script whose tool calls are logged as items of their own.
    if (!name || (name === 'exec' && payload.type === 'custom_tool_call')) return [];
    const namespace = string(payload.namespace);
    const mcp = namespace?.startsWith('mcp__');
    const title = [namespace, name].filter(Boolean).join('.');
    // Checked before the special cases: a namespace may reuse the name of a shell tool.
    if (!mcp && isPrivate(title)) return [];
    const args = parseObject(payload.arguments) ?? {};
    const start = (fields, extra) => open(id, { at, fields, ...extra });

    if (mcp) {
      const fields = mcpFields({ server: namespace.slice(5), tool: name, arguments: payload.arguments });
      return start(fields, { hidden: fields.hidden });
    }
    if (SHELL_CALLS.has(name)) {
      const command = commandText(args.cmd ?? args.command);
      const shell = { command, cwd: string(args.workdir) ?? cwd };
      return command ? start(shellFields({ ...shell, pending: true }), { shell, output: '', cut: false }) : [];
    }
    if (name === 'write_stdin') {
      const owner = sessions.get(integer(args.session_id));
      if (owner) remember(resumed, id, owner, MAX_CALLS);
      return [];
    }
    if (name === 'apply_patch') {
      const patch = string(payload.input, args.input, args.patch) ?? '';
      const match = /^\*\*\* (?:Add|Update|Delete) File: (.+)$/m.exec(patch);
      // Copied, because a substring would keep the whole patch in memory.
      const file = match && Buffer.from(match[1].trim()).toString();
      return start({ kind: 'edit', title: file ? fileName(file) : name, path: resolvePath(file, cwd), output: patch }, { keepOutput: true });
    }
    if (name === 'view_image' && string(args.path)) return start({ kind: 'read', title: fileName(args.path), path: resolvePath(args.path, cwd) });
    const kind = toolKind(name);
    return start({ kind, title }, { hidden: kind === 'wait' });
  }

  function decodeOutput(payload, callOrPoll, at) {
    const id = resumed.get(callOrPoll) ?? callOrPoll;
    resumed.delete(callOrPoll);
    const call = calls.get(id);
    if (!call) return [];
    const response = toolResponse(payload.output);
    if (call.item) {
      // A call reported as an item is finished by that item, unless it was interrupted.
      if (!response.failed) return [];
      close(id);
      return settle(call, { failed: true, durationMs: at - call.at });
    }
    const pending = response.session !== undefined;
    // For a resumed process the response only times its last chunk.
    const durationMs = pending ? undefined : id === callOrPoll && response.durationMs !== undefined ? response.durationMs : at - call.at;
    let fields;
    if (call.shell) {
      const output = call.output + response.output;
      const kept = pending ? tail(output, MAX_RAW) : output;
      const cut = call.cut || kept !== output;
      fields = shellFields({ ...call.shell, output: kept, cut, pending, exitCode: response.exitCode, failed: response.failed });
      Object.assign(call, { output: kept, cut });
    } else {
      const failed = response.failed || (response.exitCode ?? 0) !== 0;
      const output = call.hidden ? undefined : call.keepOutput && !failed ? call.fields.output : response.output;
      fields = { ...call.fields, output, failed, exitCode: response.exitCode };
    }
    if (pending) remember(sessions, response.session, id, MAX_CALLS);
    else close(id);
    return [activity({ ...fields, id, at: call.at, durationMs, pending })];
  }

  return {
    decode(record) {
      const payload = object(object(record)?.payload);
      const at = clock(record?.timestamp);
      if (!payload || at === undefined) return [];
      if (record.type === 'session_meta' || record.type === 'turn_context') {
        cwd = string(payload.cwd) ?? cwd;
        return [];
      }
      if (record.type === 'event_msg') return typeof payload.type === 'string' ? decodeEvent(payload, at) : [];
      const id = callId(payload.call_id);
      if (record.type !== 'response_item' || !id) return [];
      if (payload.type === 'function_call' || payload.type === 'custom_tool_call') return decodeCall(payload, id, at);
      if (payload.type === 'function_call_output' || payload.type === 'custom_tool_call_output') return decodeOutput(payload, id, at);
      return [];
    },
  };
}

// MARK: Claude Code

const CLAUDE_KINDS = {
  WebSearch: 'search', WebFetch: 'search', ToolSearch: 'search',
  BashOutput: 'wait', TaskOutput: 'wait', Monitor: 'wait',
};

function claudeDiff(input) {
  const part = (text, sign) => splitLines(text.slice(0, MAX_RAW)).map((line) => sign + line);
  const edits = Array.isArray(input.edits) ? input.edits.filter(object) : [input];
  return edits.flatMap((edit) => [
    ...part(string(edit.old_string) ?? '', '-'),
    ...part(string(edit.new_string, edit.content, edit.new_source) ?? '', '+'),
  ]).join('\n');
}

function structuredPatch(meta) {
  return list(meta.structuredPatch).filter(object).flatMap((hunk) => {
    const range = [hunk.oldStart, hunk.oldLines, hunk.newStart, hunk.newLines];
    const header = range.every(Number.isSafeInteger) ? [`@@ -${range[0]},${range[1]} +${range[2]},${range[3]} @@`] : [];
    return [...header, ...list(hunk.lines).filter((line) => typeof line === 'string')];
  }).join('\n');
}

/** Fields of a started call; `shell` is set when the result needs the shell parser. */
function claudeCall(tool, input, cwd) {
  const file = string(input.file_path, input.notebook_path, input.path);
  const target = { path: resolvePath(file, cwd), title: file ? fileName(file) : tool };
  switch (tool) {
    case 'Bash': {
      const shell = { command: string(input.command) ?? tool, cwd };
      return { shell, fields: shellFields({ ...shell, pending: true }) };
    }
    case 'Read':
    case 'NotebookRead':
      return { fields: { ...target, kind: 'read' } };
    case 'Edit':
    case 'MultiEdit':
    case 'Write':
    case 'NotebookEdit':
      return { fields: { ...target, kind: 'edit', output: claudeDiff(input) } };
    case 'Grep':
    case 'Glob':
      return { fields: { ...target, kind: 'search', title: string(input.pattern) ?? tool, command: string(input.pattern) } };
    default: {
      const [, server, name] = /^mcp__(.+?)__(.+)$/.exec(tool) ?? [];
      const title = server ? `${server}.${name}` : tool;
      const kind = server ? toolKind(title) : CLAUDE_KINDS[tool] ?? 'tool';
      if (isPrivate(title) || (server && kind === 'wait')) return { hidden: true, fields: { kind, title } };
      const detail = server ? JSON.stringify(input) : string(input.url, input.query, input.skill, input.command, input.pattern);
      return { fields: { ...target, kind, title: server || !detail ? title : detail, command: detail } };
    }
  }
}

/** A result whose call was not decoded. Without a known shape it could be a conversation. */
function claudeOrphan(meta, at) {
  const file = string(object(meta.file)?.filePath, meta.filePath);
  if (file && (meta.file || meta.structuredPatch)) {
    return { at, fields: { kind: meta.file ? 'read' : 'edit', title: fileName(file), path: file } };
  }
  return typeof meta.stdout === 'string' ? { at, fields: { kind: 'run', title: 'Bash' } } : undefined;
}

/** Removes what Claude Code wraps around a result: trailing reminders and error tags. */
function cleanResult(raw) {
  let text = raw.trimEnd();
  while (text.endsWith('</system-reminder>')) {
    const start = text.lastIndexOf('<system-reminder>');
    if (start < 0 || (start > 0 && text[start - 1] !== '\n')) break;
    text = text.slice(0, start).trimEnd();
  }
  return /^<tool_use_error>([^]*)<\/tool_use_error>$/.exec(text)?.[1] ?? text;
}

/** Separates real command output from notes and errors written by Claude Code. */
function claudeShellResult(text, meta, failed) {
  if (failed) {
    const match = /^Exit code (\d+)(?:\n([^]*))?$/.exec(text);
    return match ? { exitCode: Number(match[1]), output: match[2] ?? '' } : { note: text };
  }
  if (typeof meta.stdout === 'string') {
    const background = string(meta.backgroundTaskId);
    const unknown = background || meta.interrupted === true || string(meta.returnCodeInterpretation);
    const exitCode = unknown ? undefined : 0;
    // The visible text has leading blank lines trimmed, which would shift line numbers.
    return meta.isImage === true || text.startsWith('<persisted-output>') ? { exitCode, output: text }
      : { exitCode, output: meta.stdout, note: background ? text : string(meta.stderr) };
  }
  if (text === '(Bash completed with no output)') return {};
  const reset = /(?:^|\n)Shell cwd was reset to [^\n]*$/.exec(text);
  return reset ? { output: text.slice(0, reset.index), note: reset[0].trimStart() } : { output: text };
}

/** Line numbers come only from the log: numbered output first, then file metadata. */
function claudeSource(text, file, meta) {
  if (file?.endsWith('.ipynb') || (meta.type ?? 'text') !== 'text') return undefined;
  const lines = [];
  for (const line of splitLines(text.slice(0, 2 * MAX_RAW))) {
    const match = /^ *(\d+)[\t→]([^]*)$/.exec(line);
    const number = match && lineNumber(match[1]);
    // Anything after the consecutive run is a note appended by the tool.
    if (!number || (lines.length && lines.at(-1).number + 1 !== number)) break;
    lines.push({ number, text: match[2] });
  }
  if (lines.length) return { lines, truncated: text.length > 2 * MAX_RAW };
  const source = object(meta.file);
  const start = integer(source?.startLine);
  if (typeof source?.content !== 'string' || !(start >= 1)) return undefined;
  const body = splitLines(source.content.slice(0, 2 * MAX_RAW)).slice(0, Math.max(0, integer(source.numLines) ?? Infinity));
  return { lines: body.map((line, index) => ({ number: start + index, text: line })), truncated: source.content.length > 2 * MAX_RAW };
}

function createClaudeDecoder() {
  const clock = createClock();
  const calls = new Map();
  const done = new Map();

  function start(block, at, cwd) {
    const id = callId(block.id);
    const tool = string(block.name);
    if (!id || !tool || done.has(id) || calls.has(id)) return [];
    const call = { at, ...claudeCall(tool, object(block.input) ?? {}, cwd) };
    const event = activity({ ...call.fields, id, at, pending: true });
    remember(calls, id, retained(call, event), MAX_CALLS);
    return [event];
  }

  function finish(block, meta, at) {
    const id = callId(block.tool_use_id);
    if (!id || done.has(id)) return [];
    const call = calls.get(id) ?? claudeOrphan(meta, at);
    calls.delete(id);
    remember(done, id, true, MAX_DONE);
    if (!call) return [];

    const failed = block.is_error === true;
    const raw = cleanResult(textOf(block.content));
    // A declined call may quote what the user wrote instead.
    const text = failed && /^The user doesn't want to /.test(raw) ? '' : raw;
    const fields = { ...call.fields, failed };
    if (call.shell) {
      Object.assign(fields, shellFields({ ...call.shell, ...claudeShellResult(text, meta, failed), failed }));
    } else if (call.hidden) {
      // Name and status only.
    } else if (failed) {
      fields.output = text;
    } else if (fields.kind === 'edit' && !fields.command) {
      const patch = structuredPatch(meta);
      if (patch) Object.assign(fields, { output: patch, truncated: false });
    } else {
      const source = fields.kind === 'read' ? claudeSource(text, fields.path, meta) : undefined;
      Object.assign(fields, source ?? { output: text, truncated: meta.truncated === true || TRUNCATED.test(text.slice(0, MAX_RAW)) });
    }
    const durationMs = millis(meta.durationMs) ?? millis(meta.totalDurationMs) ?? (at > call.at ? at - call.at : undefined);
    return [activity({ ...fields, id, at: call.at, durationMs, pending: false })];
  }

  return {
    decode(record) {
      const blocks = list(object(object(record)?.message)?.content).filter(object);
      const at = clock(record?.timestamp);
      if (!blocks.length || at === undefined) return [];
      if (record.type === 'assistant') {
        return blocks.filter((b) => b.type === 'tool_use').flatMap((b) => start(b, at, string(record.cwd)));
      }
      if (record.type !== 'user') return [];
      const results = blocks.filter((b) => b.type === 'tool_result');
      // Record metadata describes one result, so it is ambiguous when there are several.
      const meta = results.length === 1 ? object(record.toolUseResult) ?? {} : {};
      return results.flatMap((b) => finish(b, meta, at));
    },
  };
}
