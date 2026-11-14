import type { Register, EngineInterface, TurnStepChunk } from 'claude-code'

// codex-subagents: every subagent the engine spawns (Agent tool, teammates,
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

type Routed = {
  id: string
  description: string
  agentType: string
  isReadOnly: boolean
  isWorkflow: boolean
  cwd: string
  threadId?: string
  prompt: string
  // The reasoning effort the orchestrator asked for, if any; else the default.
  effort?: string
  lastAnswer: string
  pending?: { tool: DeliveryTool; id: string; attempts: number }
  noTool: Set<DeliveryTool>
}

type Plan =
  | { kind: 'text'; answer: string }
  | { kind: 'tool'; tool: DeliveryTool; input: unknown; attempts: number }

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

// The model subagents run on unless the environment names another:
// CODEX_SUBAGENTS_MODEL / CODEX_SUBAGENTS_EFFORT, "config" for what Codex's
// own config.toml says.
const DEFAULT_MODEL = 'gpt-6.1-sol'
const DEFAULT_EFFORT = 'high'
let pinned = { model: DEFAULT_MODEL, effort: DEFAULT_EFFORT }

// Per-agent reasoning effort. The orchestrator picks it with the Agent tool's
// `effort` parameter or a workflow agent()'s `effort` option, or with a tag at
// the start of a task or message: `[effort: low]` (any Codex level, `ultra`
// included). Claude's levels low…max are Codex's own names. A level the model
// does not take is lowered to the nearest one it does.
const EFFORT_LEVELS = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra']
// At the start of a line: the engine may wrap a message in its own text.
const EFFORT_TAG = /^[ 	]*\[effort:[ 	]*([a-z]+)[ 	]*\][ 	]*/im
const agentCallEffort = new Map<string, string>()
let sessionEffort: string | undefined
let modelLevels: string[] = []

const readEffortTag = (text: string): { effort?: string; text: string } => {
  const m = EFFORT_TAG.exec(text)
  const level = m?.[1]?.toLowerCase()
  if (!m || !level || !EFFORT_LEVELS.includes(level)) return { text }
  return { effort: level, text: text.slice(0, m.index) + text.slice(m.index + m[0].length) }
}

const fitEffort = (level: string) => {
  if (!modelLevels.length || modelLevels.includes(level)) return level
  const rank = EFFORT_LEVELS.indexOf(level)
  const below = modelLevels.filter(l => EFFORT_LEVELS.indexOf(l) <= rank)
  return below.length ? below[below.length - 1] as string : modelLevels[0] as string
}

const effortOf = (r: Routed | undefined) => {
  const level = r?.effort ?? pinned.effort
  return level ? fitEffort(level) : ''
}

// The levels the subagent model takes, from Codex's models cache.
const readModelLevels = async ($: EngineInterface, home: string | undefined, model: string) => {
  const codexHome = (await $.env.get('CODEX_HOME')) ?? (home ? `${home}/.codex` : undefined)
  if (!codexHome || !model) return []
  try {
    const cache = JSON.parse(await $.fs.read(`${codexHome}/models_cache.json`)) as { models?: { slug?: string; supported_reasoning_levels?: { effort?: string }[] }[] }
    const entry = cache.models?.find(m => m.slug === model)
    const levels = (entry?.supported_reasoning_levels ?? []).map(l => l.effort).filter((l): l is string => typeof l === 'string')
    return levels.sort((a, b) => EFFORT_LEVELS.indexOf(a) - EFFORT_LEVELS.indexOf(b))
  } catch {
    return []
  }
}

const readPinned = async ($: EngineInterface) => {
  const model = (await $.env.get('CODEX_SUBAGENTS_MODEL'))?.trim() || DEFAULT_MODEL
  const effort = (await $.env.get('CODEX_SUBAGENTS_EFFORT'))?.trim() || DEFAULT_EFFORT
  return { model: model === 'config' ? '' : model, effort: effort === 'config' ? '' : effort }
}

// How a writing subagent is confined. `bypass` (the default) runs Codex with
// --dangerously-bypass-approvals-and-sandbox: on Windows its workspace-write
// sandbox grants write through ACLs on the workspace root, which a git
// worktree outside the project, or one moved into it, does not carry.
// CODEX_SUBAGENTS_SANDBOX=workspace-write keeps the sandbox. Read-only
// agents (Explore, Plan, plan mode) always run in the read-only sandbox.
let writeMode: 'bypass' | 'workspace-write' = 'bypass'

const sandboxOf = (isReadOnly: boolean) =>
  isReadOnly ? 'read-only' : writeMode === 'bypass' ? 'full access' : 'workspace-write'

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

const codexLabel = (sandbox?: string, effort?: string) =>
  ['Codex', codexModel.model, effort ? fitEffort(effort) : codexModel.effort, sandbox].filter(Boolean).join(' · ')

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

const saveReport = ($: EngineInterface, r: Routed, status: 'running' | 'completed' | 'cut off' | 'failed', answer = '', files: string[] = []) => {
  if (!reportDir) return
  const lines = [
    `# Codex subagent ${r.id}`,
    '',
    `- Task: ${r.description}`,
    `- Agent type: ${r.agentType}`,
    `- Status: ${status}`,
    `- Updated: ${new Date().toISOString()}`,
    `- Working directory: ${r.cwd}`,
    `- Codex thread: ${r.threadId ?? 'not started yet'}`,
    `- Effort: ${effortOf(r) || 'Codex config'}${r.effort ? '' : ' (default)'}`,
  ]
  if (files.length) lines.push(`- Files changed: ${files.join(', ')}`)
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
  void $.fs.write(`${reportDir}/${r.id}.md`, lines.join('\n') + '\n').catch(() => {})
}

// The routing state saveReport wrote for an agent, read back.
const restoreFromReport = async ($: EngineInterface, id: string): Promise<Routed | undefined> => {
  if (!reportDir || !/^[\w-]+$/.test(id)) return undefined
  let text: string
  try { text = await $.fs.read(`${reportDir}/${id}.md`) } catch { return undefined }
  const field = (name: string) => new RegExp(`^- ${name}: (.*)$`, 'm').exec(text)?.[1]?.trim()
  const thread = field('Codex thread')
  const cwd = field('Working directory')
  const agentType = field('Agent type') ?? 'general-purpose'
  const effort = field('Effort')
  if (!cwd) return undefined
  const task = /\n## Task\n\n([\s\S]*?)(?:\n\n## Report\n|\n?$)/.exec(text)?.[1] ?? ''
  debug($, { ev: 'restore', id, thread, cwd })
  return {
    id,
    description: field('Task') ?? '',
    agentType,
    isReadOnly: READ_ONLY_TYPES.has(agentType),
    isWorkflow: agentType === 'workflow-agent',
    cwd,
    threadId: thread && /^[0-9a-f-]{16,}$/i.test(thread) ? thread : undefined,
    prompt: task,
    effort: effort && !effort.endsWith('(default)') && EFFORT_LEVELS.includes(effort) ? effort : undefined,
    lastAnswer: '',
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

// Runs Codex for one message, yielding progress lines while it works.
async function* runCodex($: EngineInterface, r: Routed, text: string, signal: AbortSignal, onThread: () => void): AsyncGenerator<string, CodexRun, void> {
  const isBypass = !r.isReadOnly && writeMode === 'bypass'
  const sandbox = r.isReadOnly ? 'read-only' : 'workspace-write'
  const common = ['--json', '--skip-git-repo-check']
  if (isBypass) common.push('--dangerously-bypass-approvals-and-sandbox')
  else common.push('-c', `sandbox_mode="${sandbox}"`, '-c', 'approval_policy="never"')
  if (pinned.model) common.push('-m', pinned.model)
  const effort = effortOf(r)
  if (effort) common.push('-c', `model_reasoning_effort="${effort}"`)
  const argv = r.threadId
    ? [...codexBin, 'exec', 'resume', ...common, r.threadId, '-']
    : [...codexBin, 'exec', ...common, ...(isBypass ? [] : ['-s', sandbox]), '-C', r.cwd, '-']
  const input = r.threadId ? text : wrapPrompt(r, text)
  debug($, { ev: 'codex.start', resume: r.threadId, effort, input: clip(input) })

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

  const stream = $.process.spawn({ argv, cwd: r.cwd, input })
  let isDone = false
  try {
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
    if (!isDone) await stream.return(undefined as never).catch(() => {})
  }
  handleLine(buffer)
  const ended = isDone ? await stream.result.catch(() => null) : null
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
    return `Codex subagent failed to produce an answer.\n${why}`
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

// The git worktree the engine made for an Agent call with isolation: "worktree".
// agent.spawn does not carry it; the agent's environment block does.
async function worktreeOf($: EngineInterface, agentId: string): Promise<string | undefined> {
  const msgs = await apiMessages($, agentId)
  if (!msgs) return undefined
  for (const m of msgs) {
    const text = typeof m.content === 'string' ? m.content
      : Array.isArray(m.content) ? (m.content as ApiBlock[]).map(b => b.text ?? '').join('\n') : ''
    const found = /Primary working directory: ([^\r\n]+)\r?\n\s*- This is a git worktree/.exec(text)
    if (found && found[1] !== undefined) return found[1].trim()
  }
  return undefined
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    const started = await next(e)
    isEnabled = (await $.env.get('CODEX_SUBAGENTS')) !== 'off'
    const debugOn = await $.env.get('CODEX_SUBAGENTS_DEBUG')
    const home = (await $.env.get('USERPROFILE')) ?? (await $.env.get('HOME'))
    debugPath = debugOn === '1' && home ? `${home}/.claude/codex-subagents-debug.jsonl` : undefined
    reportDir = home ? `${home}/.claude/codex-subagents/reports` : undefined
    codexBin = await resolveCodex($)
    pinned = await readPinned($)
    writeMode = (await $.env.get('CODEX_SUBAGENTS_SANDBOX'))?.trim() === 'workspace-write' ? 'workspace-write' : 'bypass'
    const fromConfig = await readCodexModel($, home)
    codexModel = { model: pinned.model || fromConfig.model, effort: pinned.effort || fromConfig.effort }
    modelLevels = await readModelLevels($, home, codexModel.model)
    debug($, { ev: 'session.start', codexBin, codexModel, modelLevels, isEnabled })
    return started
  })

  // Record every real subagent spawn so its steps can be routed to Codex.
  on('agent.spawn', async ($, e, next) => {
    if (!isEnabled) return next(e)
    let settle!: () => void
    const marker = new Promise<void>(res => { settle = res })
    inFlight.add(marker)
    try {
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
      const restored = id && !result.deny && !routed.has(id) && e.resume ? await restoreFromReport($, id) : undefined
      if (restored) routed.set(restored.id, restored)
      if (id && !result.deny && !routed.has(id)) {
        const tagged = readEffortTag(e.prompt)
        const callEffort = e.workflow ? undefined : agentCallEffort.get(e.tool_use_id)
        agentCallEffort.delete(e.tool_use_id)
        routed.set(id, {
          id,
          description: e.description,
          agentType: e.workflow ? 'workflow-agent' : e.subagentType,
          isReadOnly: READ_ONLY_TYPES.has(e.subagentType) || e.permissionMode === 'plan',
          isWorkflow: e.workflow !== undefined,
          cwd: e.cwd ?? (await $.session.cwd()),
          prompt: tagged.text,
          effort: tagged.effort ?? callEffort,
          lastAnswer: '',
          noTool: new Set(),
        })
      }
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
      // A Codex agent whose state this copy of the mod lost (a reload) still
      // has its report; the engine's own forks have none and pass through.
      const restored = await restoreFromReport($, id)
      if (restored) routed.set(id, restored)
      else notCodex.add(id)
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
      saveReport($, r, 'running')
      const run = runCodex($, r, task, next.signal, () => saveReport($, r, 'running'))
      while (true) {
        const step = await run.next()
        if (step.done) {
          const answer = formatAnswer(r, step.value)
          saveReport($, r, !step.value.isComplete ? 'cut off' : step.value.answer ? 'completed' : 'failed', answer, step.value.files)
          return answer
        }
        block = 1
        yield { kind: 'thinking', index: 0, text: `${step.value}\n` }
      }
    }
    const text = (answer: string): Plan => ({ kind: 'text', answer })
    const call = (tool: DeliveryTool, input: unknown, attempts = 1): Plan => ({ kind: 'tool', tool, input, attempts })

    // How the result reaches the engine: by the tool it expects, else as text.
    const deliver = (answer: string): Plan => {
      r.lastAnswer = answer
      if (r.isWorkflow) {
        const json = parseJson(answer)
        return json !== undefined && !r.noTool.has('StructuredOutput') ? call('StructuredOutput', json) : text(answer)
      }
      return r.noTool.has('SubagentHandback') ? text(answer) : call('SubagentHandback', { message: answer })
    }

    let plan: Plan
    if (e.index === 0) {
      // A new turn: the spawn's task, or the message that woke the agent.
      r.pending = undefined
      if (!r.threadId && !r.isWorkflow) {
        const worktree = await worktreeOf($, id)
        if (worktree) r.cwd = worktree
        debug($, { ev: 'workdir', cwd: r.cwd, worktree })
      }
      // A workflow agent() with its own `effort` runs at a level other than
      // the session's; one without inherits the session's and keeps the default.
      if (r.isWorkflow && !r.threadId && r.effort === undefined && e.effort !== undefined && sessionEffort !== undefined && String(e.effort) !== sessionEffort) {
        const level = String(e.effort)
        if (EFFORT_LEVELS.includes(level)) r.effort = level
      }
      // A message to a running thread may change its level: `[effort: low] …`.
      const woke = r.threadId ? turnText.get(e.turnId) : undefined
      const tagged = woke ? readEffortTag(woke) : undefined
      if (tagged?.effort) r.effort = tagged.effort
      plan = deliver(yield* codex(tagged ? tagged.text : r.prompt))
    } else if (r.pending) {
      // The step after one of our delivery calls: how did it go?
      const p = r.pending
      r.pending = undefined
      const outcome = outcomes.get(p.id) ?? (await readToolResult($, id, p.id))
      debug($, { ev: 'tool.outcome', tool: p.tool, outcome: outcome && { ...outcome, text: clip(outcome.text, 800) } })
      if (outcome && !outcome.isError) {
        plan = text(r.lastAnswer)
      } else if (!outcome || /no such tool|not available|unknown tool/i.test(outcome.text)) {
        r.noTool.add(p.tool)
        plan = text(r.lastAnswer)
      } else if (p.tool === 'StructuredOutput' && p.attempts < 3) {
        const fixed = yield* codex(`Your JSON was rejected by the output schema validator:\n${outcome.text}\n\nReply with the corrected JSON object only, keeping the same data.`)
        r.lastAnswer = fixed
        const json = parseJson(fixed)
        plan = json !== undefined ? call('StructuredOutput', json, p.attempts + 1) : text(fixed)
      } else {
        plan = text(r.lastAnswer)
      }
    } else {
      // The engine appended a message of its own, such as a nudge to deliver.
      const nudge = await lastUserText($, id)
      debug($, { ev: 'nudge', text: clip(nudge, 300) })
      if (nudge === undefined || /StructuredOutput/.test(nudge)) {
        r.noTool.delete('StructuredOutput')
        let json = parseJson(r.lastAnswer)
        if (json === undefined) {
          r.lastAnswer = yield* codex('Return the result of your work as a single JSON object only, nothing else.')
          json = parseJson(r.lastAnswer)
        }
        plan = json !== undefined ? call('StructuredOutput', json) : text(r.lastAnswer)
      } else if (/SubagentHandback/.test(nudge)) {
        r.noTool.delete('SubagentHandback')
        plan = call('SubagentHandback', { message: r.lastAnswer })
      } else {
        plan = deliver(yield* codex(nudge))
      }
    }

    if (plan.kind === 'text') {
      yield { kind: 'text', index: block, text: plan.answer }
      yield { kind: 'stop', stopReason: 'end_turn', usage: null }
      return { turnId: e.turnId, index: e.index, answer: plan.answer, toolUses: [], stopReason: 'end_turn', usage: null }
    }
    const toolUseId = TOOL_ID_PREFIX + crypto.randomUUID().replace(/-/g, '')
    r.pending = { tool: plan.tool, id: toolUseId, attempts: plan.attempts }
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
    const effort = typeof input.prompt === 'string' ? readEffortTag(input.prompt).effort ?? input.effort : input.effort
    const label = tool === 'Workflow'
      ? `agents: ${codexLabel()}`
      : codexLabel(sandboxOf(READ_ONLY_TYPES.has(input.subagent_type ?? '')), effort)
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
