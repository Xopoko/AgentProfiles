import type { Register, EngineInterface, TurnStepChunk } from 'claude-code'

// subagents-on-codex: every subagent the engine spawns (Agent tool, teammates,
// Dynamic Workflow agent() calls) gets its model requests answered by the
// Codex CLI instead of a Claude model. The main loop and the engine's own
// forks (compaction, memory) are left alone.
//
// The engine expects some agents to hand their result over through a tool:
// SubagentHandback({ message }) for an Agent-tool subagent in the desktop app,
// StructuredOutput(<json>) for a workflow agent() with a schema. The mod makes
// those calls itself with what Codex returned; a schema rejection goes back
// to the same Codex thread to be fixed.

type DeliveryTool = 'SubagentHandback' | 'StructuredOutput'
type Outcome = { isError: boolean; text: string }

type RoutingOverrides = {
  model?: string
  effort?: string
}

type Routed = RoutingOverrides & {
  id: string
  description: string
  agentType: string
  isReadOnly: boolean
  isWorkflow: boolean
  cwd: string
  isolation?: string
  initializationError?: string
  threadId?: string
  prompt: string
  lastAnswer: string
  pending?: { tool: DeliveryTool; id: string }
  corrections: number
  lastJson?: unknown
  noTool: Set<DeliveryTool>
}

type Plan =
  | { kind: 'text'; answer: string }
  | { kind: 'tool'; tool: DeliveryTool; input: unknown }

const READ_ONLY_TYPES = new Set(['Explore', 'Plan', 'claude-code-guide'])
const DEBUG_LIMIT = 400
const TOOL_ID_PREFIX = 'toolu_codex_'

const routed = new Map<string, Routed>()
const turnText = new Map<string, string>()
const inFlight = new Set<Promise<unknown>>()
const outcomes = new Map<string, Outcome>()
const notCodex = new Set<string>()
const debugLines: string[] = []

let codexBin: string[] = ['codex']
let isEnabled = true
let debugPath: string | undefined
let codexModel = { model: '', effort: '' }

// Unset values and "config" leave Codex's own configuration in charge.
let pinned = { model: '', effort: '' }

// Per-agent reasoning effort. The orchestrator picks it with the Agent tool's
// `effort` parameter or a workflow agent()'s `effort` option, or with a tag at
// the start of a task or message: `[effort: low]` (any Codex level, `ultra`
// included). Claude's levels low…max are Codex's own names. A level the model
// does not take is fitted to a supported level (at least the minimum).
const EFFORT_LEVELS = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra']
const ROUTING_TAG = /^[ \t]*\[(model|effort):[ \t]*([a-z0-9._-]+)[ \t]*\][ \t]*/i
const MODEL_SLUG = /^[a-z0-9._-]+$/i
const agentCallEffort = new Map<string, string>()
const agentCallIsolation = new Map<string, string>()
const agentsByCall = new Map<string, string>()
const definitionCache = new Map<string, Promise<boolean>>()
const unknownModels = new Set<string>()
let sessionCwd = ''
let configDir = ''
let sessionEffort: string | undefined
let modelLevels = new Map<string, string[]>()

const readRoutingTags = (prompt: string) => {
  let model: string | undefined
  let effort: string | undefined
  // The engine may wrap a message in its own text. Check the start of each line.
  const text = prompt.replace(/^[ \t]*\[[^\r\n\u2028\u2029]*/gm, line => {
    while (true) {
      const tag = ROUTING_TAG.exec(line)
      const value = tag?.[2]
      if (!tag || !value) break
      if (tag[1]?.toLowerCase() === 'model') {
        model ??= value
      } else {
        const level = value.toLowerCase()
        if (!EFFORT_LEVELS.includes(level)) break
        effort ??= level
      }
      line = line.slice(tag[0].length)
    }
    return line
  })
  return { model, effort, text }
}

const modelOf = (r?: RoutingOverrides) => r?.model ?? codexModel.model

const isKnownModel = (slug: string) => modelLevels.size === 0 || modelLevels.has(slug.toLowerCase())

const selectTaggedModel = ($: EngineInterface, slug: string) => {
  if (isKnownModel(slug)) return slug
  const key = slug.toLowerCase()
  if (!unknownModels.has(key)) {
    unknownModels.add(key)
    $.ui.toast(`Unknown Codex model ${JSON.stringify(slug)} in [model: …]; using the default.`)
    debug($, { ev: 'model.fallback', value: slug, fallback: codexModel.model || 'Codex config' })
  }
  return undefined
}

const fitEffort = (level: string, model: string) => {
  const levels = modelLevels.get(model.toLowerCase())
  if (!levels?.length || levels.includes(level)) return level
  const rank = EFFORT_LEVELS.indexOf(level)
  const below = levels.filter(l => EFFORT_LEVELS.indexOf(l) <= rank)
  return below.length ? below[below.length - 1] as string : levels[0] as string
}

const effortOf = (r?: RoutingOverrides) => {
  const level = r?.effort ?? pinned.effort
  return level ? fitEffort(level, modelOf(r)) : ''
}

const readModelLevels = async ($: EngineInterface, home: string | undefined) => {
  const byModel = new Map<string, string[]>()
  const codexHome = (await $.env.get('CODEX_HOME')) ?? (home ? `${home}/.codex` : undefined)
  if (!codexHome) return byModel
  try {
    const cache = JSON.parse(await $.fs.read(`${codexHome}/models_cache.json`)) as { models?: { slug?: string; supported_reasoning_levels?: { effort?: string }[] }[] }
    if (!Array.isArray(cache?.models)) return byModel
    for (const entry of cache.models) {
      if (typeof entry?.slug !== 'string' || !entry.slug) continue
      const levels = Array.isArray(entry.supported_reasoning_levels) ? entry.supported_reasoning_levels : []
      byModel.set(entry.slug.toLowerCase(), EFFORT_LEVELS.filter(level => levels.some(l => l?.effort === level)))
    }
  } catch {}
  return byModel
}

const readPinned = async ($: EngineInterface) => {
  const model = (await $.env.get('CODEX_SUBAGENTS_MODEL'))?.trim() || ''
  const effort = (await $.env.get('CODEX_SUBAGENTS_EFFORT'))?.trim() || ''
  return { model: model === 'config' ? '' : model, effort: effort === 'config' ? '' : effort }
}

let writeMode: 'full-access' | 'workspace-write' | 'read-only' = 'workspace-write'

const sandboxOf = (isReadOnly: boolean) =>
  isReadOnly || writeMode === 'read-only' ? 'read-only' : writeMode === 'full-access' ? 'full access' : 'workspace-write'

const WRITE_TOOLS = ['Bash', 'PowerShell', 'Edit', 'Write', 'MultiEdit', 'NotebookEdit']
const unquote = (s: string) => s.trim().replace(/^(['"])([\s\S]*)\1$/, '$2')

// Agent files use a small frontmatter vocabulary; tolerate both comma-separated
// tools and YAML lists without needing a YAML package in the mod environment.
const definitionIsReadOnly = (source: string) => {
  const front = /^\uFEFF?---\s*\r?\n([\s\S]*?)\r?\n---(?:\s|$)/.exec(source)?.[1]
  if (front === undefined) return undefined
  const fields = new Map<string, string[]>()
  let key = ''
  let block = false
  let ambiguous = false
  for (const line of front.split(/\r?\n/)) {
    const field = /^(?:([\w-]+)|"([\w-]+)"|'([\w-]+)'):\s*(.*)$/.exec(line)
    if (field) {
      key = (field[1] ?? field[2] ?? field[3]) as string
      if (fields.has(key)) ambiguous = true
      const value = field[4] ?? ''
      block = /^[>|][+-]?(?:\s+#.*)?$/.test(value)
      fields.set(key, block ? [] : [value])
    } else {
      const item = /^\s*-\s+(.+)$/.exec(line)
      if (block && /^\s+\S/.test(line)) fields.get(key)?.push(line.trim())
      else if (item && key) fields.get(key)?.push(item[1] as string)
      // An indented line continues the previous plain value (YAML folding).
      else if (key && /^\s+\S/.test(line)) fields.get(key)?.push(line.trim())
      else if (line.trim() && !/^\s*#/.test(line)) ambiguous = true
    }
  }
  const scalar = (name: string) => unquote((fields.get(name)?.join(' ') ?? '').replace(/\s+#.*$/, ''))
  const tools = (name: string) => (fields.get(name) ?? []).flatMap(v => unquote(v.replace(/\s+#.*$/, '')).replace(/^\[|\]$/g, '').split(','))
    .map(v => unquote(v).replace(/\(.*$/, '').trim()).filter(Boolean)
  const allowed = tools('tools')
  const denied = new Set(tools('disallowedTools'))
  const unsupported = [...allowed, ...denied].some(t => t !== '*' && /^[&*!{]/.test(t))
  const writable = fields.has('tools') && !allowed.includes('*') ? WRITE_TOOLS.filter(t => allowed.includes(t)) : WRITE_TOOLS
  return {
    name: scalar('name'),
    readOnly: ambiguous || unsupported || /^[&*!{\[]/.test(scalar('permissionMode')) || scalar('permissionMode') === 'plan' || !writable.some(t => !denied.has(t) && !denied.has('*')),
  }
}

const definitionReadOnly = ($: EngineInterface, type: string) => {
  let cached = definitionCache.get(type)
  if (cached) return cached
  cached = (async () => {
    const list = async (dir: string) => { try { return await $.fs.list(dir) } catch { return [] } }
    const find = async (dir: string, name: string): Promise<boolean | undefined> => {
      const entries = await list(dir)
      const files = entries.filter(e => e.kind === 'file' && e.name.endsWith('.md')).map(e => `${dir}/${e.name}`)
      for (const entry of entries.filter(e => e.kind === 'dir')) {
        files.push(...(await list(`${dir}/${entry.name}`)).filter(e => e.kind === 'file' && e.name.endsWith('.md')).map(e => `${dir}/${entry.name}/${e.name}`))
      }
      for (const file of files) {
        try {
          const definition = definitionIsReadOnly(await $.fs.read(file))
          if (definition?.name === name || file.split('/').pop() === `${name}.md`) return definition?.readOnly ?? false
        } catch {}
      }
      return undefined
    }
    if (!type.includes(':')) {
      return (await find(`${sessionCwd}/.claude/agents`, type)) ?? (await find(`${configDir}/agents`, type)) ?? false
    }
    const [plugin, name] = type.split(':')
    if (!plugin || !name) return false
    const versions: { dir: string; mtime: number }[] = []
    const cache = `${configDir}/plugins/cache`
    for (const market of await list(cache)) {
      if (market.kind !== 'dir') continue
      const root = `${cache}/${market.name}/${plugin}`
      for (const version of await list(root)) {
        if (version.kind !== 'dir') continue
        const dir = `${root}/${version.name}`
        try { versions.push({ dir, mtime: (await $.fs.stat(dir)).mtimeMs }) } catch {}
      }
    }
    for (const { dir } of versions.sort((a, b) => b.mtime - a.mtime)) {
      const found = await find(`${dir}/agents`, name)
      if (found !== undefined) return found
    }
    return false
  })()
  definitionCache.set(type, cached)
  return cached
}

// The model Codex runs on, as its config.toml sets it (top level, or the
// selected profile's section), for showing beside each subagent.
const readCodexModel = async ($: EngineInterface, home: string | undefined) => {
  const codexHome = (await $.env.get('CODEX_HOME')) ?? (home ? `${home}/.codex` : undefined)
  if (!codexHome) return { model: '', effort: '' }
  let toml: string
  try { toml = await $.fs.read(`${codexHome}/config.toml`) } catch { return { model: '', effort: '' } }
  const sections = new Map<string, string>()
  let name = ''
  for (const line of toml.split(/\r?\n/)) {
    const header = /^\s*\[([^\]]+)\]\s*$/.exec(line)
    if (header && header[1] !== undefined) { name = header[1].trim(); continue }
    sections.set(name, (sections.get(name) ?? '') + line + '\n')
  }
  const value = (body: string | undefined, key: string) => (body ? new RegExp(`^\\s*${key}\\s*=\\s*"([^"]*)"`, 'm').exec(body)?.[1] : undefined)
  const top = sections.get('')
  const profile = value(top, 'profile')
  const prof = profile ? sections.get(`profiles.${profile}`) ?? sections.get(`profiles."${profile}"`) : undefined
  return {
    model: value(prof, 'model') ?? value(top, 'model') ?? '',
    effort: value(prof, 'model_reasoning_effort') ?? value(top, 'model_reasoning_effort') ?? '',
  }
}

const codexLabel = (sandbox?: string, overrides?: RoutingOverrides) =>
  ['Codex', modelOf(overrides), effortOf(overrides) || codexModel.effort, sandbox].filter(Boolean).join(' · ')

const debug = ($: EngineInterface, entry: Record<string, unknown>) => {
  if (!debugPath) return
  debugLines.push(JSON.stringify({ t: new Date().toISOString(), ...entry }))
  if (debugLines.length > DEBUG_LIMIT) debugLines.splice(0, debugLines.length - DEBUG_LIMIT)
  void $.fs.write(debugPath, debugLines.join('\n') + '\n').catch(() => {})
}

// Each subagent's report, kept on disk under its agent id (the task id the
// engine's notifications carry), so it survives what the session loses: a
// rewind past the notification, or the session ending while Codex runs.
let reportDir: string | undefined

const saveReport = ($: EngineInterface, r: Routed, status: 'running' | 'completed' | 'cut off' | 'failed', answer = '', files: string[] = []): Promise<void> => {
  if (!reportDir) return Promise.resolve()
  const line = (value: string) => value.replace(/[\r\n\u2028\u2029]+/g, ' ')
  const lines = [
    `# Codex subagent ${line(r.id)}`,
    '',
    `- Task: ${line(r.description)}`,
    `- Agent type: ${line(r.agentType)}`,
    `- Status: ${status}`,
    `- Updated: ${new Date().toISOString()}`,
    `- Working directory: ${line(r.cwd)}`,
    `- Codex thread: ${line(r.threadId ?? 'not started yet')}`,
    `- Model: ${line(modelOf(r) || 'Codex config')}${r.model ? '' : ' (default)'}`,
    `- Effort: ${line(effortOf(r) || 'Codex config')}${r.effort ? '' : ' (default)'}`,
    `- Sandbox: ${sandboxOf(r.isReadOnly)}`,
    `- Isolation: ${line(r.isolation ?? 'none')}`,
  ]
  if (files.length) lines.push(`- Files changed: ${line(files.join(', '))}`)
  if (status === 'running' || status === 'cut off') {
    lines.push(
      '',
      status === 'running'
        ? 'Still running when this file was written. If the Claude session that ran it has ended, the run was cut off.'
        : 'The run stopped before Codex finished its turn (the session ended, or the agent was stopped).',
      'Partial changes are in the working directory, and the Codex',
      `thread can be continued with \`codex exec resume ${r.threadId ?? '<thread>'}\`.`,
    )
  }
  lines.push('', '## Task', '', r.prompt)
  if (answer) lines.push('', '## Report', '', answer)
  return $.fs.write(`${reportDir}/${r.id}.md`, lines.join('\n') + '\n').catch(() => {})
}

// The routing state saveReport wrote for an agent, read back.
const restoreFromReport = async ($: EngineInterface, id: string): Promise<Routed | undefined> => {
  if (!reportDir || !/^[\w-]+$/.test(id)) return undefined
  let text: string
  try { text = await $.fs.read(`${reportDir}/${id}.md`) }
  catch (error) {
    if (/ENOENT|not found/i.test(String(error))) return undefined
    throw error
  }
  const lines = text.split(/\r?\n/)
  const taskIndex = lines.indexOf('## Task')
  const fields = new Map<string, string>()
  for (const line of lines.slice(0, taskIndex < 0 ? lines.length : taskIndex)) {
    const match = /^- ([^:]+): (.*)$/.exec(line)
    if (!match) continue
    const key = match[1] as string
    if (fields.has(key)) throw new Error(`Duplicate report field: ${key}`)
    fields.set(key, (match[2] as string).trim())
  }
  const field = (name: string) => fields.get(name)
  const sandbox = field('Sandbox')
  if (sandbox && !['read-only', 'workspace-write', 'full access'].includes(sandbox)) throw new Error('Invalid report Sandbox field')
  const thread = field('Codex thread')
  const cwd = field('Working directory')
  const agentType = field('Agent type') ?? 'general-purpose'
  const model = field('Model')
  const effort = field('Effort')
  if (!cwd) throw new Error('Report has no working directory')
  const task = /\n## Task\n\n([\s\S]*?)(?:\n\n## Report\n|\n?$)/.exec(text)?.[1] ?? ''
  debug($, { ev: 'restore', id, thread, cwd })
  return {
    id,
    description: field('Task') ?? '',
    agentType,
    isReadOnly: READ_ONLY_TYPES.has(agentType) || writeMode === 'read-only' || !field('Sandbox') || field('Sandbox') === 'read-only' || await definitionReadOnly($, agentType),
    isWorkflow: agentType === 'workflow-agent',
    cwd,
    isolation: field('Isolation') === 'worktree' ? 'worktree' : undefined,
    threadId: thread && /^[0-9a-f-]{16,}$/i.test(thread) ? thread : undefined,
    prompt: task,
    model: model && MODEL_SLUG.test(model) ? selectTaggedModel($, model) : undefined,
    effort: effort && !effort.endsWith('(default)') && EFFORT_LEVELS.includes(effort) ? effort : undefined,
    lastAnswer: '',
    corrections: 0,
    noTool: new Set(),
  }
}

const clip = (s: unknown, n = 400) => {
  const text = typeof s === 'string' ? s : JSON.stringify(s)
  return text === undefined ? undefined : text.length > n ? text.slice(0, n) + '…' : text
}

const resolveCodex = async ($: EngineInterface): Promise<string[]> => {
  const override = await $.env.get('CODEX_SUBAGENTS_BIN')
  if (override) return [override]
  if ((await $.env.get('OS')) !== 'Windows_NT') return ['codex']
  // On Windows the npm shim (codex.cmd) cannot be started without a shell:
  // find the native codex.exe the npm package ships.
  try {
    const where = await $.process.run(['where.exe', 'codex'], { timeoutMs: 10000 })
    for (const line of where.stdout.split(/\r?\n/)) {
      const p = line.trim()
      if (!p) continue
      if (p.toLowerCase().endsWith('.exe')) return [p]
      const dir = p.replace(/[\\/][^\\/]+$/, '')
      for (const [pkg, arch] of [['codex-win32-x64', 'x86_64-pc-windows-msvc'], ['codex-win32-arm64', 'aarch64-pc-windows-msvc']]) {
        const exe = `${dir}\\node_modules\\@openai\\codex\\node_modules\\@openai\\${pkg}\\vendor\\${arch}\\bin\\codex.exe`
        if (await $.fs.exists(exe)) return [exe]
      }
    }
  } catch {}
  return ['codex.exe']
}

const wrapPrompt = (r: Routed, task: string) => {
  const lines = [
    `You are running as a delegated subagent (role: ${r.agentType}) for an orchestrating agent.`,
    'Work autonomously in the current working directory. Do not ask questions; if you are blocked, say why in your final message.',
  ]
  if (r.isReadOnly) lines.push('This is a read-only task: investigate and report, do not modify any files.')
  if (r.isWorkflow) {
    lines.push('Your final message is returned verbatim to a script as the return value: return exactly the data asked for, in the form the task asks for, with no preamble. When the task names fields or asks for JSON or structured data, reply with a single JSON object and nothing else.')
  } else {
    lines.push('Your final message is returned verbatim to the orchestrator as your result: make it a complete, self-contained report (what you found or did, files changed, checks run and their results, anything unresolved).')
  }
  return `${lines.join('\n')}\n\nTASK:\n${task}`
}

type CodexRun = {
  answer: string
  threadId?: string
  files: string[]
  commands: number
  errors: string[]
  exitCode: number | null
  stderrTail: string
  isComplete: boolean
}

const HEARTBEAT_MS = 60_000

// Claude Code's own session plumbing and Anthropic credentials stay out of
// the Codex process: the agent has no use for them, and a command that prints
// its environment would hand them to another provider. A spawn inherits the
// host's environment and can only set variables over it, so these go blank.
// The rest of the user's environment passes through, as to any tool.
const HIDDEN_ENV: Record<string, string> = Object.fromEntries([
  'CLAUDECODE', 'CLAUDE_PID', 'CLAUDE_CODE_ENTRYPOINT', 'CLAUDE_CODE_CHILD_SESSION',
  'CLAUDE_CODE_SESSION_ID', 'CLAUDE_CODE_HOST_SESSION_ID', 'CLAUDE_CODE_SSE_PORT',
  'CLAUDE_CODE_MESSAGING_SOCKET', 'CLAUDE_CODE_MESSAGING_TOKEN',
  'CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_CODE_OAUTH_SCOPES',
  'CLAUDE_CODE_USER_EMAIL', 'CLAUDE_CODE_ACCOUNT_UUID', 'CLAUDE_CODE_ORGANIZATION_UUID',
  'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN',
].map(name => [name, '']))

// Runs Codex for one message, yielding progress lines while it works.
async function* runCodex($: EngineInterface, r: Routed, text: string, signal: AbortSignal, onThread: () => void): AsyncGenerator<string, CodexRun, void> {
  const isBypass = !r.isReadOnly && writeMode === 'full-access'
  const sandbox = r.isReadOnly ? 'read-only' : 'workspace-write'
  const common = ['--json', '--skip-git-repo-check']
  // workspace-write keeps .git read-only (Codex's own protection): sandboxed
  // agents edit files, and commits are left to the orchestrator.
  if (isBypass) common.push('--dangerously-bypass-approvals-and-sandbox')
  else common.push('-c', `sandbox_mode="${sandbox}"`, '-c', 'approval_policy="never"')
  const model = r.model ?? pinned.model
  if (model) common.push('-m', model)
  const effort = effortOf(r)
  if (effort) common.push('-c', `model_reasoning_effort="${effort}"`)
  const argv = r.threadId
    ? [...codexBin, 'exec', 'resume', ...common, r.threadId, '-']
    : [...codexBin, 'exec', ...common, ...(isBypass ? [] : ['-s', sandbox]), '-C', r.cwd, '-']
  const input = r.threadId ? text : wrapPrompt(r, text)
  debug($, { ev: 'codex.start', resume: r.threadId, model: modelOf(r), effort, input: clip(input) })

  const run: CodexRun = { answer: '', files: [], commands: 0, errors: [], exitCode: null, stderrTail: '', isComplete: false }
  const startedAt = Date.now()
  let activity = 'starting'
  const notes: string[] = []
  let buffer = ''
  const handleLine = (line: string) => {
    if (!line.trim()) return
    let ev: any
    try { ev = JSON.parse(line) } catch { return }
    if (ev.type === 'thread.started' && typeof ev.thread_id === 'string') {
      run.threadId = ev.thread_id
      r.threadId = ev.thread_id
      notes.push(`Codex thread ${ev.thread_id} started in ${r.cwd}`)
      onThread()
    } else if (ev.type === 'item.started' && ev.item?.type === 'command_execution' && typeof ev.item.command === 'string') {
      activity = `running: ${clip(ev.item.command.replace(/\s+/g, ' '), 120)}`
    } else if (ev.type === 'item.completed' && ev.item) {
      const item = ev.item
      if (item.type === 'agent_message' && typeof item.text === 'string') { run.answer = item.text; activity = 'writing its answer' }
      else if (item.type === 'command_execution') { run.commands++; activity = 'thinking' }
      else if (item.type === 'reasoning') activity = 'thinking'
      else if (item.type === 'file_change' && Array.isArray(item.changes)) {
        for (const c of item.changes) if (c && typeof c.path === 'string' && !run.files.includes(c.path)) run.files.push(c.path)
        activity = `edited ${run.files.length} files`
      } else if (item.type === 'error' && typeof item.message === 'string' && !item.message.startsWith('Under-development features')) {
        run.errors.push(item.message)
      }
    } else if (ev.type === 'turn.completed') {
      run.isComplete = true
    } else if ((ev.type === 'turn.failed' || ev.type === 'error') && (ev.error?.message || ev.message)) {
      run.errors.push(String(ev.error?.message ?? ev.message))
    }
  }
  const progress = () => {
    const minutes = Math.floor((Date.now() - startedAt) / 60000)
    return `Codex working · ${minutes} min · ${run.commands} commands · ${run.files.length} files · ${activity}`
  }

  // The engine gives up on a subagent whose response stream is silent for
  // 10 minutes, and a Codex run can be quiet far longer (a long test suite,
  // deep reasoning). A clock.every tick, run outside this hook's budget,
  // wakes the loop each minute to stream a progress line as thinking.
  let wake: (() => void) | undefined
  const nextTick = () => new Promise<'tick'>(res => { wake = () => res('tick') })
  let tick = nextTick()
  const timer = $.clock.every(HEARTBEAT_MS, () => wake?.())

  let stream: ReturnType<EngineInterface['process']['spawn']> | undefined
  let isDone = false
  try {
    stream = $.process.spawn({ argv, cwd: r.cwd, input, env: HIDDEN_ENV })
    let pull = stream.next()
    while (!signal.aborted) {
      const won = await Promise.race([pull.then(step => ({ step })), tick])
      if (won === 'tick') {
        tick = nextTick()
        yield progress()
        continue
      }
      if (won.step.done) { isDone = true; break }
      pull = stream.next()
      const chunk = won.step.value
      if (chunk.stream === 'stderr') {
        run.stderrTail = (run.stderrTail + chunk.text).slice(-2000)
        continue
      }
      buffer += chunk.text
      const parts = buffer.split('\n')
      buffer = parts.pop() ?? ''
      for (const line of parts) handleLine(line)
      while (notes.length) yield notes.shift() as string
    }
  } finally {
    timer.cancel()
    if (stream && !isDone) await stream.return(undefined as never).catch(() => {})
  }
  handleLine(buffer)
  const ended = isDone && stream ? await stream.result.catch(() => null) : null
  run.exitCode = ended ? ended.code : null
  debug($, { ev: 'codex.end', threadId: run.threadId, exit: run.exitCode, answer: clip(run.answer), errors: run.errors, stderr: clip(run.stderrTail) })
  return run
}

const formatAnswer = (r: Routed, run: CodexRun) => {
  if (!run.isComplete && run.answer) {
    return `Codex was cut off before it finished. Its last message:
${run.answer}`
  }
  if (!run.answer) {
    const why = [...run.errors, run.stderrTail.trim()].filter(Boolean).join('\n') || `codex exited with code ${run.exitCode}`
    const hint = /\b401\b|not logged in|login/i.test(why) ? '\nRun `codex login` to authenticate the Codex CLI.' : ''
    return `Codex subagent failed to produce an answer.\n${why}${hint}`
  }
  if (r.isWorkflow) return run.answer
  const meta = [`codex thread ${run.threadId ?? '?'}`, `${run.commands} commands`]
  if (run.files.length) meta.push(`files changed: ${run.files.join(', ')}`)
  return `${run.answer}\n\n[${meta.join('; ')}]`
}

function parseJson(text: string): unknown {
  let t = text.trim()
  const fence = /^```(?:json)?\s*([\s\S]*?)\s*```$/.exec(t)
  if (fence && fence[1] !== undefined) t = fence[1].trim()
  if (!t.startsWith('{')) return undefined
  try {
    const v = JSON.parse(t)
    return v && typeof v === 'object' && !Array.isArray(v) ? v : undefined
  } catch {
    return undefined
  }
}

type ApiBlock = { type: string; text?: string; tool_use_id?: string; content?: unknown; is_error?: boolean }

async function apiMessages($: EngineInterface, agentId: string) {
  const msgs = await $.session.messages({ agentId, as: 'api' })
  return Array.isArray(msgs) ? msgs : undefined
}

async function readToolResult($: EngineInterface, agentId: string, toolUseId: string): Promise<Outcome | undefined> {
  const msgs = await apiMessages($, agentId)
  if (!msgs) return undefined
  for (const m of [...msgs].reverse()) {
    if (!Array.isArray(m.content)) continue
    for (const b of m.content as ApiBlock[]) {
      if (b.type === 'tool_result' && b.tool_use_id === toolUseId) {
        const text = typeof b.content === 'string' ? b.content
          : Array.isArray(b.content) ? (b.content as ApiBlock[]).map(c => c.text ?? '').join('\n') : ''
        return { isError: b.is_error === true, text }
      }
    }
  }
  return undefined
}

async function lastUserText($: EngineInterface, agentId: string): Promise<string | undefined> {
  const msgs = await apiMessages($, agentId)
  if (!msgs) return undefined
  const last = [...msgs].reverse().find(m => m.role === 'user')
  if (!last) return undefined
  if (typeof last.content === 'string') return last.content
  return (last.content as ApiBlock[]).filter(b => b.type === 'text').map(b => b.text ?? '').join('\n')
}

// A linked worktree's .git is a file naming its git dir; a main checkout's is a directory.
const isLinkedWorktree = async ($: EngineInterface, dir: string) => {
  try { return /^gitdir:\s*\S/i.test((await $.fs.read(`${dir}/.git`)).trim()) } catch { return false }
}

// The git worktree the engine made for an Agent call with isolation: "worktree".
// agent.spawn does not carry it; the agent's environment block does.
async function worktreeOf($: EngineInterface, agentId: string): Promise<string | undefined> {
  const msgs = await apiMessages($, agentId)
  if (!msgs) return undefined
  for (const m of msgs) {
    if (m.role === 'assistant') break
    if (m.role !== 'user') continue
    const text = typeof m.content === 'string' ? m.content
      : Array.isArray(m.content) ? (m.content as ApiBlock[]).map(b => b.text ?? '').join('\n') : ''
    const found = /Primary working directory: ([^\r\n]+)\r?\n\s*- This is a git worktree/.exec(text)
    if (found?.[1] && await $.fs.exists(`${found[1].trim()}/.git`)) return found[1].trim()
  }
  return undefined
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    const started = await next(e)
    isEnabled = (await $.env.get('CODEX_SUBAGENTS')) !== 'off'
    const debugOn = await $.env.get('CODEX_SUBAGENTS_DEBUG')
    const home = (await $.env.get('USERPROFILE')) ?? (await $.env.get('HOME'))
    sessionCwd = started.cwd
    configDir = (await $.env.get('CLAUDE_CONFIG_DIR')) ?? (home ? `${home}/.claude` : '')
    definitionCache.clear()
    unknownModels.clear()
    debugPath = debugOn === '1' && home ? `${home}/.claude/codex-subagents-debug.jsonl` : undefined
    reportDir = home ? `${home}/.claude/codex-subagents/reports` : undefined
    codexBin = await resolveCodex($)
    pinned = await readPinned($)
    const mode = (await $.env.get('CODEX_SUBAGENTS_SANDBOX'))?.trim()
    writeMode = mode === 'full-access' || mode === 'bypass' || mode === 'danger-full-access' ? 'full-access'
      : mode === 'read-only' ? 'read-only' : 'workspace-write'
    if (mode !== undefined && !['workspace-write', 'full-access', 'bypass', 'danger-full-access', 'read-only'].includes(mode)) {
      $.ui.toast(`Unknown CODEX_SUBAGENTS_SANDBOX value ${JSON.stringify(mode)}; falling back to workspace-write.`)
      debug($, { ev: 'sandbox.fallback', value: mode, fallback: 'workspace-write' })
    }
    const fromConfig = await readCodexModel($, home)
    codexModel = { model: pinned.model || fromConfig.model, effort: pinned.effort || fromConfig.effort }
    modelLevels = await readModelLevels($, home)
    debug($, { ev: 'session.start', codexBin, codexModel, modelLevels: modelLevels.get(codexModel.model.toLowerCase()) ?? [], isEnabled })
    return started
  })

  // Record every real subagent spawn so its steps can be routed to Codex.
  on('agent.spawn', async ($, e, next) => {
    if (!isEnabled) return next(e)
    // A resumed loop may step before next resolves; its restriction must be
    // in place before the engine wakes it, even when we already know its id.
    const resumed = e.resume ? routed.get(e.resume.agentId) : undefined
    if (resumed && e.permissionMode === 'plan') {
      resumed.isReadOnly = true
      $.ui.invalidate('ui.render')
    }
    let settle!: () => void
    const marker = new Promise<void>(res => { settle = res })
    inFlight.add(marker)
    try {
      // Resolve restrictions before starting the loop. Its first step can run
      // concurrently with next(e), before the spawn has returned its id.
      const definitionReader = await definitionReadOnly($, e.subagentType)
      if (resumed && definitionReader) {
        resumed.isReadOnly = true
        $.ui.invalidate('ui.render')
      }
      // Name the task after what runs it, so the tasks list says Codex.
      const isLabelled = !e.workflow && !e.resume && !e.isTeammate && !e.description.startsWith('Codex · ')
      const result = await next(isLabelled ? { ...e, description: `Codex · ${e.description}` } : e)
      const id = result.agentId ?? e.resume?.agentId
      debug($, {
        ev: 'agent.spawn', id, callEffort: agentCallEffort.get(e.tool_use_id), type: e.subagentType, workflow: e.workflow, resume: e.resume,
        fork: e.fork, teammate: e.isTeammate, cwd: e.cwd, mode: e.permissionMode, prompt: clip(e.prompt, 200), deny: result.deny,
      })
      // A resumed agent this process has not seen (the session restarted, the
      // mod reloaded): pick up its Codex thread from its report.
      let restoreError: string | undefined
      let restored: Routed | undefined
      if (id && !result.deny && !routed.has(id) && e.resume) {
        try { restored = await restoreFromReport($, id) }
        catch (error) { restoreError = String(error) }
      }
      if (restored) routed.set(restored.id, restored)
      if (id && !result.deny && !routed.has(id)) {
        const tagged = readRoutingTags(e.prompt)
        const callEffort = e.workflow ? undefined : agentCallEffort.get(e.tool_use_id)
        agentCallEffort.delete(e.tool_use_id)
        routed.set(id, {
          id,
          description: e.description,
          agentType: e.workflow ? 'workflow-agent' : e.subagentType,
          isReadOnly: READ_ONLY_TYPES.has(e.subagentType) || e.permissionMode === 'plan' || writeMode === 'read-only' || definitionReader,
          isWorkflow: e.workflow !== undefined,
          cwd: e.cwd ?? (await $.session.cwd()),
          isolation: agentCallIsolation.get(e.tool_use_id),
          initializationError: restoreError,
          prompt: tagged.text,
          model: tagged.model ? selectTaggedModel($, tagged.model) : undefined,
          effort: tagged.effort ?? callEffort,
          lastAnswer: '',
          corrections: 0,
          noTool: new Set(),
        })
      }
      const agent = id ? routed.get(id) : undefined
      if (agent && !result.deny) {
        if (!e.workflow) agentsByCall.set(e.tool_use_id, agent.id)
        agent.isReadOnly ||= e.permissionMode === 'plan' || writeMode === 'read-only' || definitionReader
        $.ui.invalidate('ui.render')
        // On disk before the first step, so a reload never loses the agent.
        if (!agent.initializationError) await saveReport($, agent, 'running')
      }
      agentCallIsolation.delete(e.tool_use_id)
      agentCallEffort.delete(e.tool_use_id)
      return result
    } finally {
      inFlight.delete(marker)
      settle()
    }
  }).catch(($, e, next) => next(e))

  on('turn.start', ($, e, next) => {
    if (e.agentId) {
      turnText.set(e.turnId, e.text)
      debug($, { ev: 'turn.start', agentId: e.agentId, turnId: e.turnId, text: clip(e.text, 200) })
    }
    return next(e)
  })

  on('turn.step', async function* ($, e, next) {
    const id = e.agentId
    if (!id && e.effort !== undefined) sessionEffort = String(e.effort)
    if (!id || !isEnabled) return yield* next(e)
    if (!routed.has(id) && inFlight.size) await Promise.all([...inFlight])
    if (!routed.has(id) && !notCodex.has(id)) {
      // A Codex agent whose state this copy of the mod lost (a reload) has its
      // report, written at spawn. A loop with none was never routed here: the
      // engine's own forks, skills with context: fork, an agent from before the
      // mod was on. Those pass through.
      try {
        const restored = await restoreFromReport($, id)
        if (restored) routed.set(id, restored)
        else notCodex.add(id)
      } catch (error) {
        // A report that exists but cannot be read must not send a Codex agent to Claude.
        routed.set(id, {
          id, description: id, agentType: 'general-purpose', isReadOnly: true,
          isWorkflow: false, cwd: sessionCwd, prompt: '', lastAnswer: '',
          corrections: 0, noTool: new Set(), initializationError: String(error),
        })
      }
    }
    const r = routed.get(id)
    if (!r) {
      debug($, { ev: 'turn.step.passthrough', agentId: id, index: e.index })
      return yield* next(e)
    }
    debug($, { ev: 'turn.step', agentId: id, index: e.index, turnId: e.turnId, effort: e.effort, sessionEffort, pending: r.pending })

    // Codex's progress streams as one thinking block (shown, not recorded);
    // the answer or delivery call follows it as the next block.
    let block = 0
    const codex = async function* (task: string): AsyncGenerator<TurnStepChunk, string, void> {
      if (r.initializationError) throw new Error(r.initializationError)
      // Check at the point of creating a thread, including late engine nudges
      // and retries of an agent whose previous attempt never started Codex.
      if (!r.threadId && !r.isWorkflow) {
        const found = await worktreeOf($, id)
        // Isolation asked for a separate checkout: only a linked worktree counts.
        const worktree = found && (r.isolation !== 'worktree' || await isLinkedWorktree($, found)) ? found : undefined
        if (worktree) r.cwd = worktree
        if (!worktree && r.isolation === 'worktree') {
          throw new Error('The requested git worktree was not found. The mod will not run this agent in the main checkout.')
        }
        debug($, { ev: 'workdir', cwd: r.cwd, worktree })
      }
      saveReport($, r, 'running')
      const run = runCodex($, r, task, next.signal, () => saveReport($, r, 'running'))
      try {
        while (true) {
          const step = await run.next()
          if (step.done) {
            if (next.signal.aborted) {
              saveReport($, r, 'cut off', step.value.answer, step.value.files)
              return ''
            }
            const answer = formatAnswer(r, step.value)
            saveReport($, r, step.value.answer ? step.value.isComplete ? 'completed' : 'cut off' : 'failed', answer, step.value.files)
            return answer
          }
          block = 1
          yield { kind: 'thinking', index: 0, text: `${step.value}\n` }
        }
      } finally {
        await run.return(undefined as never)
      }
    }
    const text = (answer: string): Plan => ({ kind: 'text', answer })
    const call = (tool: DeliveryTool, input: unknown): Plan => ({ kind: 'tool', tool, input })
    const rememberJson = (answer: string) => {
      const json = parseJson(answer)
      if (json !== undefined) r.lastJson = json
      return json
    }

    // How the result reaches the engine: by the tool it expects, else as text.
    const deliver = (answer: string): Plan => {
      r.lastAnswer = answer
      if (r.isWorkflow) {
        const json = rememberJson(answer)
        return json !== undefined && !r.noTool.has('StructuredOutput') ? call('StructuredOutput', json) : text(answer)
      }
      return r.noTool.has('SubagentHandback') ? text(answer) : call('SubagentHandback', { message: answer })
    }

    let plan: Plan
    try {
      if (e.index === 0) {
        // A new turn: the spawn's task, or the message that woke the agent.
        r.pending = undefined
        r.corrections = 0
        r.lastJson = undefined
        // A workflow agent() with its own `effort` runs at a level other than
        // the session's; one without inherits the session's and keeps the default.
        if (r.isWorkflow && !r.threadId && r.effort === undefined && e.effort !== undefined && sessionEffort !== undefined && String(e.effort) !== sessionEffort) {
          const level = String(e.effort)
          if (EFFORT_LEVELS.includes(level)) r.effort = level
        }
        // A later message can change the model and effort of the same thread.
        const started = turnText.get(e.turnId)
        const woke = r.threadId || r.isWorkflow && started?.trim() ? started : undefined
        const tagged = woke ? readRoutingTags(woke) : undefined
        if (tagged?.model) r.model = selectTaggedModel($, tagged.model)
        if (tagged?.effort) r.effort = tagged.effort
        $.ui.invalidate('ui.render')
        if (!r.threadId && r.isWorkflow && tagged) r.prompt = tagged.text
        plan = deliver(yield* codex(tagged ? tagged.text : r.prompt))
      } else if (r.pending) {
        // The step after one of our delivery calls: how did it go?
        const p = r.pending
        r.pending = undefined
        const outcome = outcomes.get(p.id) ?? (await readToolResult($, id, p.id))
        outcomes.delete(p.id)
        debug($, { ev: 'tool.outcome', tool: p.tool, outcome: outcome && { ...outcome, text: clip(outcome.text, 800) } })
        if (outcome && !outcome.isError) {
          plan = text(r.lastAnswer)
        } else if (!outcome || /no such tool|not available|unknown tool/i.test(outcome.text)) {
          r.noTool.add(p.tool)
          plan = text(r.lastAnswer)
        } else if (p.tool === 'StructuredOutput' && r.corrections < 3) {
          r.corrections++
          const fixed = yield* codex(`Your JSON was rejected by the output schema validator:\n${outcome.text}\n\nReply with the corrected JSON object only, keeping the same data.`)
          r.lastAnswer = fixed
          const json = rememberJson(fixed)
          plan = json !== undefined ? call('StructuredOutput', json) : text(fixed)
        } else {
          plan = text(r.lastAnswer)
        }
      } else {
        // The engine appended a message of its own, such as a nudge to deliver.
        const nudge = await lastUserText($, id)
        debug($, { ev: 'nudge', text: clip(nudge, 300) })
        if (nudge === undefined || /StructuredOutput/.test(nudge)) {
          r.noTool.delete('StructuredOutput')
          let json = rememberJson(r.lastAnswer) ?? (r.corrections >= 3 ? r.lastJson : undefined)
          if (json === undefined && r.corrections < 3) {
            r.corrections++
            r.lastAnswer = yield* codex('Return the result of your work as a single JSON object only, nothing else.')
            json = rememberJson(r.lastAnswer)
          }
          plan = json !== undefined ? call('StructuredOutput', json) : text(r.lastAnswer)
        } else if (/SubagentHandback/.test(nudge)) {
          r.noTool.delete('SubagentHandback')
          plan = call('SubagentHandback', { message: r.lastAnswer })
        } else {
          plan = deliver(yield* codex(nudge))
        }
      }
    } catch (error) {
      if (next.signal.aborted) return
      const why = error instanceof Error ? error.message : String(error)
      const answer = `Codex subagent failed: ${why}\nInstall the Codex CLI and run \`codex login\`, or set CODEX_SUBAGENTS_BIN to its executable.`
      debug($, { ev: 'codex.failure', id, error: why })
      saveReport($, r, 'failed', answer)
      plan = deliver(answer)
    }
    if (next.signal.aborted) return

    if (plan.kind === 'text') {
      yield { kind: 'text', index: block, text: plan.answer }
      yield { kind: 'stop', stopReason: 'end_turn', usage: null }
      return { turnId: e.turnId, index: e.index, answer: plan.answer, toolUses: [], stopReason: 'end_turn', usage: null }
    }
    const toolUseId = TOOL_ID_PREFIX + crypto.randomUUID().replace(/-/g, '')
    r.pending = { tool: plan.tool, id: toolUseId }
    debug($, { ev: 'deliver', tool: plan.tool, id: toolUseId, input: clip(plan.input, 300) })
    yield { kind: 'tool', index: block, id: toolUseId, name: plan.tool }
    yield { kind: 'input', index: block, json: JSON.stringify(plan.input) }
    yield { kind: 'stop', stopReason: 'tool_use', usage: null }
    return { turnId: e.turnId, index: e.index, answer: '', toolUses: [{ name: plan.tool, input: plan.input }], stopReason: 'tool_use', usage: null }
  })

  // Outcomes of the delivery calls this mod made, by tool_use_id.
  on('tool.call', async ($, e, next) => {
    if (e.tool === 'Agent' && isEnabled) {
      const level = e.effort
      if (level) agentCallEffort.set(e.tool_use_id, level)
      if (e.isolation) agentCallIsolation.set(e.tool_use_id, e.isolation)
    }
    if (!e.tool_use_id.startsWith(TOOL_ID_PREFIX)) return next(e)
    const result = await next(e)
    const isError = result.deny !== undefined || (result as { isError?: boolean }).isError === true
    const resultText = result.deny ?? (result as { text?: string }).text ?? clip(result.result, 4000) ?? ''
    outcomes.set(e.tool_use_id, { isError, text: resultText })
    debug($, { ev: 'tool.call', tool: e.tool, isError, text: clip(resultText, 1500) })
    return result
  }).catch(($, e, next) => next(e))

  on('classic.PostToolUseFailure', ($, e, next) => {
    if (e.tool_use_id.startsWith(TOOL_ID_PREFIX)) {
      outcomes.set(e.tool_use_id, { isError: true, text: e.error })
      debug($, { ev: 'tool.failure', tool: e.tool_name, error: clip(e.error, 1500) })
    }
    return next(e)
  }).catch(($, e, next) => next(e))

  // A line under each Agent and Workflow row naming the Codex model behind it.
  on('ui.render', { component: 'ToolUse' }, async ($, e, next) => {
    const tool = e.props.tool
    if (!isEnabled || (tool !== 'Agent' && tool !== 'Workflow')) return next(e)
    const row = await next(e)
    const input = (e.props.input ?? {}) as { subagent_type?: string; effort?: string; prompt?: string }
    const agentId = tool === 'Agent' ? agentsByCall.get(e.props.tool_use_id) : undefined
    const agent = agentId ? routed.get(agentId) : undefined
    const tagged = !agent && tool === 'Agent' && typeof input.prompt === 'string' ? readRoutingTags(input.prompt) : undefined
    const label = tool === 'Workflow'
      ? `agents: ${codexLabel()}`
      : codexLabel(sandboxOf(agent?.isReadOnly ?? READ_ONLY_TYPES.has(input.subagent_type ?? '')), agent ?? {
        model: tagged?.model && isKnownModel(tagged.model) ? tagged.model : undefined,
        effort: tagged?.effort ?? input.effort,
      })
    const { Box, Text } = $.ui.resolve(e)
    return (
      <Box flexDirection="column">
        {row}
        <Text dimColor>{label}</Text>
      </Box>
    )
  })

  on('turn.complete', ($, e, next) => {
    if (e.agentId && routed.has(e.agentId)) {
      debug($, { ev: 'turn.complete', agentId: e.agentId, reason: e.reason, answer: clip(e.answer, 300) })
      turnText.delete(e.turnId)
    }
    return next(e)
  })
}
