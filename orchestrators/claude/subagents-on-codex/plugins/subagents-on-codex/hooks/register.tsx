import type { Child, Register, EngineInterface, ProcessSpawnRequest, StreamNext, TurnStepChunk, TurnStepResult } from 'claude-code'

// subagents-on-codex: every subagent the engine spawns (Agent tool, teammates,
// Dynamic Workflow agent() calls) gets its model requests answered by the
// Codex CLI by default, with a fallback chain when its accounts are exhausted.
// A model tag can select GitHub Copilot CLI directly. The engine's own
// forks (compaction, memory) are left alone.
//
// The engine expects some agents to hand their result over through a tool:
// SubagentHandback({ message }) for an Agent-tool subagent in the desktop app,
// StructuredOutput(<json>) for a workflow agent() with a schema. The mod makes
// those calls itself with what the harness returned; a schema rejection goes
// back to the same thread or session to be fixed.

type DeliveryTool = 'SubagentHandback' | 'StructuredOutput'
type Outcome = { isError: boolean; text: string }
const FALLBACK_HARNESSES = ['antigravity', 'copilot', 'local'] as const
type FallbackHarness = typeof FALLBACK_HARNESSES[number]
type Harness = 'codex' | FallbackHarness

const isFallbackHarness = (name: string): name is FallbackHarness =>
  FALLBACK_HARNESSES.some(harness => harness === name)
const LOCAL_MODEL = 'strata/qwen4'
const CLAUDE_MODEL_TAG = /^(?:sonnet|opus|haiku|fable|claude-[a-z0-9.-]+)$/i
const LOCAL_MODEL_TAGS = new Set(['local', 'qwen4'])
// What the limit gateway (orchestrators/claude/limit-gateway) serves locally.
const GATEWAY_LOCAL_MODEL = 'local'
const DEFAULT_CLAUDE_MODEL = 'claude-sonnet-5-5'
// Claude models in the order a loop moves along when the subscription's usage for
// one runs out; CODEX_SUBAGENTS_CLAUDE_CHAIN replaces it, `off` turns it off.
const DEFAULT_CLAUDE_CHAIN = ['claude-fable-5-2', 'claude-opus-5-5', 'claude-sonnet-5-5']
// A spent model is tried again after this long: the probe that finds it still
// spent costs one refused request.
const CLAUDE_LIMIT_RECHECK_MS = 30 * 60_000
const CLAUDE_LIMITS_CACHE_MS = 30_000

type RoutingOverrides = {
  harness?: Harness
  model?: string
  effort?: string
  profile?: string
  account?: string
  settings?: RoutingSettings
}

type Routed = RoutingOverrides & {
  harness: Harness
  settings: RoutingSettings
  id: string
  description: string
  agentType: string
  isReadOnly: boolean
  isWorkflow: boolean
  cwd: string
  isolation?: string
  initializationError?: string
  threadId?: string
  profileMissingFor?: string
  prompt: string
  lastAnswer: string
  fallbackFailure?: string
  accountResets?: string
  fallback?: boolean
  fallbackReason?: string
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
let copilotBin = 'copilot'
let antigravityBin = 'agy'
let gatewayUrl: string | undefined
type NativeRoute = { model: string; effort?: string }
// Agents the Claude Code loop runs, with the model each of their steps goes to.
const native = new Map<string, NativeRoute>()
let claudeChain: string[] = DEFAULT_CLAUDE_CHAIN
// Spent Claude models and when to try each again, shared by sessions through a file.
let claudeLimitsPath: string | undefined
let claudeLimits = new Map<string, number>()
let claudeLimitsReadAt = 0
let localAppData: string | undefined
let isWindows = false
let localQueue: Promise<void> | undefined
let isEnabled = true
let debugPath: string | undefined
const codexFeatures = new Map<string, Promise<Set<string>>>()
const STANDARD_PROFILE = 'standard'
const PROFILE_NAME = /^[a-z0-9][a-z0-9-]{0,40}$/
const profileWarnings = new Set<string>()

type CodexDefaults = { model: string; effort: string }
type SandboxMode = 'full-access' | 'workspace-write' | 'read-only'
type RoutingSettings = {
  pinned: CodexDefaults
  codexModel: CodexDefaults
  codexModelsByAccount: Map<string, CodexDefaults>
  writeMode: SandboxMode
  cleanCodex: boolean
  accounts: CodexAccount[]
  resetAccounts: string[]
  accountConfigError?: string
  fallbackOrder: FallbackHarness[]
  nativeFallback: boolean
  claudeFallbackModel: string
  copilotFallbackModel: string
}

// Each routed agent keeps the settings it was spawned with.
let routingSettings: RoutingSettings = {
  pinned: { model: '', effort: '' },
  codexModel: { model: '', effort: '' },
  codexModelsByAccount: new Map(),
  writeMode: 'workspace-write',
  cleanCodex: true,
  accounts: [{ name: '' }],
  resetAccounts: [],
  fallbackOrder: [],
  nativeFallback: true,
  claudeFallbackModel: DEFAULT_CLAUDE_MODEL,
  copilotFallbackModel: 'auto',
}

// Per-agent reasoning effort. The orchestrator picks it with the Agent tool's
// `effort` parameter or a workflow agent()'s `effort` option, or with a tag at
// the start of a task or message: `[effort: low]` (any Codex level, `ultra`
// included). Claude's levels low…max are Codex's own names. A level the model
// does not take is fitted to a supported level (at least the minimum).
const EFFORT_LEVELS = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra']
const ROUTING_TAG = /^[ \t]*\[(?:(model|effort):[ \t]*([a-z0-9._/-]+)[ \t]*|profile:([^\]\r\n\u2028\u2029]*))\][ \t]*/i
const MODEL_SLUG = /^[a-z0-9._-]+$/i
const COPILOT_MODEL_SLUG = /^[a-z0-9._-]+\/[a-z0-9._-]+$/i
const agentCallEffort = new Map<string, string>()
const agentCallIsolation = new Map<string, string>()
const agentsByCall = new Map<string, string>()
const workflowRunByCall = new Map<string, string>()
const workflowAgentsByRun = new Map<string, Set<string>>()
const workflowAgentsByCall = new Map<string, Set<string>>()
const definitionCache = new Map<string, Promise<boolean>>()
const unknownModels = new Set<string>()
let sessionCwd = ''
let configDir = ''
let sessionEffort: string | undefined
let modelLevels = new Map<string, string[]>()
let copilotModels = new Map<string, string | null>()

const readRoutingTags = (prompt: string) => {
  let model: string | undefined
  let effort: string | undefined
  let profile: string | undefined
  // The engine may wrap a message in its own text. Check the start of each line.
  const text = prompt.replace(/^[ \t]*\[[^\r\n\u2028\u2029]*/gm, line => {
    while (true) {
      const tag = ROUTING_TAG.exec(line)
      if (!tag) break
      const [, kind, value, profileValue] = tag
      if (profileValue !== undefined) {
        profile ??= profileValue.trim()
      } else if (kind?.toLowerCase() === 'model') {
        model ??= value
      } else {
        const level = value?.toLowerCase()
        if (!level || !EFFORT_LEVELS.includes(level)) break
        effort ??= level
      }
      line = line.slice(tag[0].length)
    }
    return line
  })
  return { model, effort, profile, text }
}

const warnProfileOnce = ($: EngineInterface, message: string) => {
  if (profileWarnings.has(message)) return
  profileWarnings.add(message)
  $.ui.toast(message)
}

const selectProfile = ($: EngineInterface, value: string) => {
  if (PROFILE_NAME.test(value)) return value
  warnProfileOnce($, `Invalid agent profile ${JSON.stringify(value)}; running standard`)
  return STANDARD_PROFILE
}

async function profileFromDirectory($: EngineInterface, cwd: string) {
  const path = cwd.replaceAll('\\', '/')
  const root = /^(?:[a-z]:\/|\/\/[^/]+\/[^/]+\/?|\/)/i.exec(path)?.[0].replace(/\/?$/, '/') ?? ''
  const segments = path.slice(root.length).split('/').filter(Boolean)
  while (true) {
    const directory = root + segments.join('/')
    const marker = `${directory}${segments.length ? '/' : ''}.agent-profile`
    if ((await $.fs.stat(marker).catch(() => undefined))?.kind === 'file') {
      const text = await $.fs.read(marker).catch(() => '')
      const value = text.split(/\r?\n/).map(line => line.trim()).find(line => line && !line.startsWith('#'))
      return value === undefined ? STANDARD_PROFILE : selectProfile($, value)
    }
    if (!segments.length) return STANDARD_PROFILE
    segments.pop()
  }
}

const codexDefaultsOf = (r?: RoutingOverrides) => {
  const { codexModelsByAccount, codexModel } = r?.settings ?? routingSettings
  return codexModelsByAccount.get(r?.account ?? '') ?? codexModel
}
const geminiEffort = (r?: RoutingOverrides) => {
  const level = r?.effort ?? (r?.settings ?? routingSettings).pinned.effort
  if (level === 'low' || level === 'minimal') return 'low'
  if (level === 'medium') return 'medium'
  if (['xhigh', 'max', 'ultra'].includes(level)) return 'xhigh'
  return 'high'
}

const modelOf = (r?: RoutingOverrides) => {
  if (r?.harness === 'antigravity') return 'gemini-4-neon-' + geminiEffort(r)
  if (r?.harness === 'local') return LOCAL_MODEL
  return r?.model ?? codexDefaultsOf(r).model
}
const harnessName = (harness: Harness = 'codex') =>
  ({ codex: 'Codex', antigravity: 'Gemini', copilot: 'Copilot', local: 'Local' })[harness]
const sessionFieldOf = (harness: Harness) =>
  ({ codex: 'Codex thread', antigravity: 'Gemini conversation', copilot: 'Copilot session', local: 'Copilot session' })[harness]
const isCodex = (r?: RoutingOverrides) => !r?.harness || r.harness === 'codex'

const isKnownModel = (slug: string) =>
  MODEL_SLUG.test(slug) && (modelLevels.size === 0 || modelLevels.has(slug.toLowerCase()))

// A model the Claude Code loop answers itself: a Claude model, or the local
// model behind the limit gateway. Without the gateway `local` means Copilot's qwen4.
const findNativeModel = (slug?: string) => {
  if (!slug) return undefined
  if (CLAUDE_MODEL_TAG.test(slug)) return slug.toLowerCase()
  if (gatewayUrl && LOCAL_MODEL_TAGS.has(slug.toLowerCase())) return GATEWAY_LOCAL_MODEL
  return undefined
}
const nativeName = (model: string) => model === GATEWAY_LOCAL_MODEL ? 'Local' : 'Claude'

const findTaggedModel = (slug?: string): { harness: Harness; model: string } | undefined => {
  if (!slug) return undefined
  const copilot = copilotModels.get(slug.toLowerCase() === GATEWAY_LOCAL_MODEL ? 'qwen4' : slug.toLowerCase())
  if (copilot) return { harness: 'copilot', model: copilot }
  if (isKnownModel(slug)) return { harness: 'codex', model: slug }
  return undefined
}

const warnUnknownModel = ($: EngineInterface, slug: string, agent?: Routed) => {
  const name = harnessName(agent?.harness)
  const key = `${name}/${slug.toLowerCase()}`
  if (unknownModels.has(key)) return
  unknownModels.add(key)
  if (agent && agent.harness !== 'codex') {
    $.ui.toast(`Unknown ${name} model ${JSON.stringify(slug)} in [model: …]; keeping ${modelOf(agent)}.`)
    debug($, { ev: 'model.fallback', value: slug, fallback: modelOf(agent) })
  } else {
    $.ui.toast(`Unknown Codex model ${JSON.stringify(slug)} in [model: …]; using the default.`)
    debug($, { ev: 'model.fallback', value: slug, fallback: codexDefaultsOf(agent).model || 'Codex config' })
  }
}

const selectTaggedModel = ($: EngineInterface, slug: string | undefined, agent?: Routed) => {
  const selected = findTaggedModel(slug)
  if (slug && !selected) warnUnknownModel($, slug, agent)
  return selected
}

const fitEffort = (level: string, model: string) => {
  const levels = modelLevels.get(model.toLowerCase())
  if (!levels?.length || levels.includes(level)) return level
  const rank = EFFORT_LEVELS.indexOf(level)
  const below = levels.filter(l => EFFORT_LEVELS.indexOf(l) <= rank)
  return below.length ? below[below.length - 1] as string : levels[0] as string
}

const effortOf = (r?: RoutingOverrides) => {
  const level = r?.effort ?? (r?.settings ?? routingSettings).pinned.effort
  if (r?.harness === 'antigravity') return geminiEffort(r)
  if (r?.harness === 'copilot' || r?.harness === 'local') return level === 'ultra' ? 'max' : level
  return level ? fitEffort(level, modelOf(r)) : ''
}

const readCopilotModels = async ($: EngineInterface, home: string | undefined) => {
  const names = new Map<string, string | null>()
  try {
    const config = await $.env.get('COPILOT_PROVIDERS_CONFIG')
    const copilotHome = (await $.env.get('COPILOT_HOME')) || (home ? `${home}/.copilot` : undefined)
    const path = config || (copilotHome ? `${copilotHome}/providers.json` : undefined)
    if (!path) return names
    const registry = JSON.parse((await $.fs.read(path)).replace(/^\uFEFF/, '')) as {
      providers?: { name?: string; baseUrl?: string }[]
      models?: { id?: string; provider?: string }[]
    }
    if (!Array.isArray(registry?.providers) || !Array.isArray(registry?.models)) return names
    const providers = new Set<string>()
    for (const provider of registry.providers) {
      if (typeof provider?.name !== 'string' || !provider.name || providers.has(provider.name) ||
          typeof provider.baseUrl !== 'string' || !provider.baseUrl) return names
      providers.add(provider.name)
    }
    for (const model of registry.models) {
      if (typeof model?.id !== 'string' || !model.id ||
          typeof model.provider !== 'string' || !providers.has(model.provider)) return names
    }
    const index = (tag: string, canonical: string) => {
      const key = tag.toLowerCase()
      names.set(key, !names.has(key) || names.get(key) === canonical ? canonical : null)
    }
    for (const { id, provider } of registry.models) {
      const canonical = `${provider}/${id}`
      if (id && COPILOT_MODEL_SLUG.test(canonical)) {
        index(canonical, canonical)
        index(id, canonical)
      }
    }
  } catch {}
  return names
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

const readPinned = async ($: EngineInterface, file: FileSettings) => {
  const model = (await setting($, file, 'CODEX_SUBAGENTS_MODEL'))?.trim() || ''
  const effort = (await setting($, file, 'CODEX_SUBAGENTS_EFFORT'))?.trim() || ''
  return { model: model === 'config' ? '' : model, effort: effort === 'config' ? '' : effort }
}

const sandboxOf = (isReadOnly: boolean, writeMode = routingSettings.writeMode) =>
  isReadOnly || writeMode === 'read-only' ? 'read-only' : writeMode === 'full-access' ? 'full access' : 'workspace-write'

const agentSandbox = (r: Routed) => r.fallback && !r.isReadOnly ? 'full access' : sandboxOf(r.isReadOnly, r.settings.writeMode)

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
const readCodexModel = async ($: EngineInterface, codexHome: string | undefined) => {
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

const harnessLabel = (sandbox?: string, overrides?: RoutingOverrides) => {
  const { accounts } = overrides?.settings ?? routingSettings
  if (!overrides?.account && isCodex(overrides) && accounts[0]?.name) {
    overrides = { ...overrides, account: accounts[0].name }
  }
  const account = isCodex(overrides) && accounts.length > 1
    ? overrides?.account || accounts[0]?.name
    : undefined
  const name = account ? `Codex ${account}` : harnessName(overrides?.harness)
  const profile = overrides?.profile === STANDARD_PROFILE ? undefined : overrides?.profile
  return [name, modelOf(overrides), effortOf(overrides) || (isCodex(overrides) ? codexDefaultsOf(overrides).effort : ''), profile, sandbox]
    .filter(Boolean).join(' · ')
}

function rememberWorkflowAgent(links: Map<string, Set<string>>, key: string, agentId: string) {
  const agents = links.get(key) ?? new Set<string>()
  agents.add(agentId)
  links.set(key, agents)
}

function workflowLabel(toolUseId: string) {
  const runId = workflowRunByCall.get(toolUseId)
  const ids = new Set(workflowAgentsByCall.get(toolUseId))
  if (runId) {
    for (const id of workflowAgentsByRun.get(runId) ?? []) ids.add(id)
  }
  const counts = new Map<string, number>()
  for (const id of ids) {
    const agent = routed.get(id)
    if (!agent) continue
    const label = harnessLabel(agent.fallback || agent.settings.accounts.length > 1 && agent.harness === 'codex' ? agentSandbox(agent) : undefined, agent)
    counts.set(label, (counts.get(label) ?? 0) + 1)
  }
  if (!counts.size) return `agents: default ${harnessLabel()}`
  const labels = [...counts]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 3)
    .map(([label, count]) => `${label} ×${count}`)
  if (counts.size > labels.length) labels.push(`+${counts.size - labels.length} more`)
  return `agents: ${labels.join(', ')}`
}

const debug = ($: EngineInterface, entry: Record<string, unknown>) => {
  if (!debugPath) return
  debugLines.push(JSON.stringify({ t: new Date().toISOString(), ...entry }))
  if (debugLines.length > DEBUG_LIMIT) debugLines.splice(0, debugLines.length - DEBUG_LIMIT)
  void $.fs.write(debugPath, debugLines.join('\n') + '\n').catch(() => {})
}

// Each subagent's report, kept on disk under its agent id (the task id the
// engine's notifications carry), so it survives what the session loses: a
// rewind past the notification, or the session ending while the agent runs.
let reportDir: string | undefined
let tasksDir: string | undefined

const saveReport = ($: EngineInterface, r: Routed, status: 'running' | 'completed' | 'cut off' | 'failed', answer = '', files: string[] = []): Promise<void> => {
  if (!reportDir) return Promise.resolve()
  const line = (value: string) => value.replace(/[\r\n\u2028\u2029]+/g, ' ')
  const name = harnessName(r.harness)
  const sessionField = sessionFieldOf(r.harness)
  const profile = r.profile ?? STANDARD_PROFILE
  const profileNote = r.harness !== 'codex' ? ` (not applied on ${r.harness})`
    : r.profileMissingFor ? ` (not installed for ${line(r.profileMissingFor)}; ran standard)` : ''
  const lines = [
    `# ${name} subagent ${line(r.id)}`,
    '',
    `- Task: ${line(r.description)}`,
    `- Agent type: ${line(r.agentType)}`,
    `- Status: ${status}`,
    `- Updated: ${new Date().toISOString()}`,
    `- Working directory: ${line(r.cwd)}`,
    `- Harness: ${line(r.harness)}`,
    `- ${sessionField}: ${line(r.threadId ?? 'not started yet')}`,
    `- Model: ${line(modelOf(r) || 'Codex config')}${r.model || r.fallback ? '' : ' (default)'}`,
    `- Effort: ${line(effortOf(r) || `${name} config`)}${r.effort || r.harness === 'antigravity' ? '' : ' (default)'}`,
    `- Profile: ${profile}${profileNote}`,
    `- Sandbox: ${agentSandbox(r)}`,
    `- Isolation: ${line(r.isolation ?? 'none')}`,
  ]
  if (r.profile === undefined) lines.push('- Profile source: working directory')
  if (r.harness === 'codex' && r.account) lines.push(`- Account: ${line(r.account)}`)
  if (r.fallback) {
    lines.push(`- Fallback: ${r.fallbackReason ?? codexFallbackReason(r.settings)}`)
    if (r.effort) lines.push(`- Requested effort: ${line(r.effort)}`)
  }
  if (r.accountResets) lines.push(`- Usage resets: ${line(r.accountResets)}`)
  if (status === 'failed' && r.fallbackFailure) lines.push(`- Failure: ${line(r.fallbackFailure)}`)
  if (files.length) lines.push(`- Files changed: ${line(files.join(', '))}`)
  if (status === 'running' || status === 'cut off') {
    const profileArg = profile !== STANDARD_PROFILE && !r.profileMissingFor ? ` -p ${profile}` : ''
    const resume = r.harness === 'codex' ? `codex exec${profileArg} resume ${r.threadId ?? '<thread>'}`
      : r.harness === 'antigravity' ? `agy --conversation ${r.threadId ?? '<conversation>'}`
        : `copilot --resume ${r.threadId ?? '<session>'}`
    const home = r.harness === 'codex' && r.account ? ` using the configured Codex home for ${line(r.account)}` : ''
    lines.push(
      '',
      status === 'running'
        ? 'Still running when this file was written. If the Claude session that ran it has ended, the run was cut off.'
        : `The run stopped before ${name} finished its turn (the session ended, or the agent was stopped).`,
      `Partial changes are in the working directory, and the ${sessionField} can be continued with \`${resume}\`${home}.`,
    )
  }
  lines.push('', '## Task', '', r.prompt)
  const report = answer || r.lastAnswer
  if (report) lines.push('', '## Report', '', report)
  return $.fs.write(`${reportDir}/${r.id}.md`, lines.join('\n') + '\n').catch(() => {})
}

const NATIVE_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max']
const nativeStep = <T extends { model: string; effort?: unknown }>(e: T, route: NativeRoute): T => {
  const effort = route.effort === 'ultra' ? 'max' : route.effort
  return route.model !== GATEWAY_LOCAL_MODEL && effort && NATIVE_EFFORTS.includes(effort)
    ? { ...e, model: route.model, effort } : { ...e, model: route.model }
}

type StepNext = StreamNext<'turn.step'>
type StepInput = Parameters<StepNext>[0]

// The id a chain entry is matched by: lower case, without a context suffix like [1m].
const claudeBase = (model: string) => model.trim().toLowerCase().replace(/\[[^\]]*\]$/, '')
const isClaudeModel = (model: string) => CLAUDE_MODEL_TAG.test(claudeBase(model))
// An alias (`opus`) names the chain entry of its family.
const chainEntry = (model: string) => {
  const base = claudeBase(model)
  return claudeChain.find(entry => entry === base || entry.includes(`-${base}-`) || entry.endsWith(`-${base}`))
}
// The key a model's limit is kept under: its chain entry, so an alias and the full id share it.
const limitKey = (model: string) => chainEntry(model) ?? claudeBase(model)
const claudeName = (model: string) => {
  const match = /^claude-([a-z]+)-(\d+)-(\d+)/.exec(claudeBase(model))
  if (!match) return model
  const [, family = '', major, minor] = match
  return `${family.charAt(0).toUpperCase()}${family.slice(1)} ${major}.${minor}`
}

const parseClaudeChain = (value: string | undefined) => {
  if (value === undefined) return DEFAULT_CLAUDE_CHAIN
  const entries = value.split(',').map(claudeBase).filter(Boolean)
  return entries.length === 1 && entries[0] === 'off' ? [] : [...new Set(entries)]
}

async function refreshClaudeLimits($: EngineInterface) {
  const now = Date.now()
  if (!claudeLimitsPath || now - claudeLimitsReadAt < CLAUDE_LIMITS_CACHE_MS) return
  claudeLimitsReadAt = now
  try {
    const data = JSON.parse(await $.fs.read(claudeLimitsPath)) as Record<string, unknown>
    claudeLimits = new Map(Object.entries(data).flatMap(([model, until]) =>
      typeof until === 'number' && until > now && until <= 8.64e15 ? [[model, until]] : []))
  } catch {
    // No file yet, or one being written: keep what this session knows.
  }
}

async function markClaudeLimit($: EngineInterface, model: string) {
  claudeLimitsReadAt = 0
  await refreshClaudeLimits($)
  const now = Date.now()
  claudeLimits.set(limitKey(model), now + CLAUDE_LIMIT_RECHECK_MS)
  for (const [name, until] of claudeLimits) if (until <= now) claudeLimits.delete(name)
  if (!claudeLimitsPath) return
  try {
    await $.fs.write(claudeLimitsPath, JSON.stringify(Object.fromEntries(claudeLimits), null, 2) + '\n')
  } catch (error) {
    debug($, { ev: 'claude.limits.writeFailed', error: clip(String(error)) })
  }
}

const isClaudeSpent = (model: string) => (claudeLimits.get(limitKey(model)) ?? 0) > Date.now()

// The models a step tries in turn: the one it names unless spent, then the free
// models it may move to. The main session may move to any of the chain; an agent
// only to those below its own, so it never spends the orchestrator's usage.
// With every one spent it tries its own: a limit may be over.
const claudeCandidates = (model: string, isAgent: boolean) => {
  const own = chainEntry(model)
  const suffix = /\[[^\]]*\]$/.exec(model.trim())?.[0] ?? ''
  const reachable = !isAgent ? claudeChain : own ? claudeChain.slice(claudeChain.indexOf(own) + 1) : []
  const others = reachable.filter(entry => entry !== own && !isClaudeSpent(entry)).map(entry => entry + suffix)
  const models = isClaudeSpent(model) ? others : [model, ...others]
  return models.length ? models : [model]
}

// The engine ends a step the subscription refused with no stop reason, no usage
// and only its own error chunk, the same as any request that failed. A one-token
// completion on the same model tells a usage limit (429) from the rest.
async function isClaudeLimit($: EngineInterface, model: string) {
  const probe = await $.model.complete({ model, prompt: '.', maxTokens: 1, effort: 'low' }).catch(() => undefined)
  return !!probe && !probe.isAnswered && probe.reason === 'api-error' && probe.status === 429
}

// Runs a step in the Claude Code loop and moves along the Claude chain when the
// subscription's usage for the model is spent. The refused attempt's error chunk
// is held back, so the loop goes on as if the next model had answered.
async function* claudeStep($: EngineInterface, e: StepInput, next: StepNext): AsyncGenerator<TurnStepChunk, TurnStepResult> {
  if (!isClaudeModel(e.model)) return yield* next(e)
  let model = e.model
  if (claudeChain.length) {
    await refreshClaudeLimits($)
    model = claudeCandidates(e.model, !!e.agentId)[0] ?? model
  }
  const attempted: string[] = []
  while (true) {
    attempted.push(model)
    const run = next(model === e.model ? e : { ...e, model })
    const held: TurnStepChunk[] = []
    let isStreaming = false
    let result: TurnStepResult
    while (true) {
      const step = await run.next()
      if (step.done) {
        result = step.value
        break
      }
      if (isStreaming) yield step.value
      else if (step.value.kind === 'engine') held.push(step.value)
      else {
        isStreaming = true
        for (const chunk of held) yield chunk
        yield step.value
      }
    }
    const isRefused = !isStreaming && result.stopReason === null && !result.usage && !result.answer && !result.toolUses.length
    let following: string | undefined
    if (isRefused && !next.signal.aborted) {
      await refreshSettings($)
      if (claudeChain.length) {
        await refreshClaudeLimits($)
        following = claudeCandidates(e.model, !!e.agentId)
          .find(candidate => !attempted.some(previous => limitKey(previous) === limitKey(candidate)))
      }
    }
    if (following === undefined || next.signal.aborted || !await isClaudeLimit($, model)) {
      if (!isStreaming) for (const chunk of held) yield chunk
      return result
    }
    await markClaudeLimit($, model)
    debug($, { ev: 'claude.limit', agentId: e.agentId, model, next: following })
    $.ui.toast(`${claudeName(model)} usage is spent: ${e.agentId ? 'this agent goes on' : 'going on'} with ${claudeName(following)}.`)
    model = following
  }
}

// A native agent's report: enough to send its steps to the same model after a reload.
const saveNativeReport = (
  $: EngineInterface, id: string, route: NativeRoute, description: string, agentType: string, cwd: string,
  prompt: string, reason?: string,
): Promise<void> => {
  if (!reportDir) return Promise.resolve()
  const line = (value: string) => value.replace(/[\r\n\u2028\u2029]+/g, ' ')
  const lines = [
    `# ${nativeName(route.model)} subagent ${line(id)}`,
    '',
    `- Task: ${line(description)}`,
    `- Agent type: ${line(agentType)}`,
    '- Status: native',
    `- Updated: ${new Date().toISOString()}`,
    `- Working directory: ${line(cwd)}`,
    '- Harness: native',
    `- Model: ${line(route.model)}`,
  ]
  if (route.effort) lines.push(`- Effort: ${line(route.effort)}`)
  if (reason) lines.push(`- Fallback: ${line(reason)}`)
  lines.push('', 'The Claude Code loop runs this agent; the session that spawned it tracks its progress and result.',
    '', '## Task', '', prompt)
  return $.fs.write(`${reportDir}/${id}.md`, lines.join('\n') + '\n').catch(() => {})
}

async function restoreNative($: EngineInterface, id: string) {
  if (!reportDir || !/^[\w-]+$/.test(id)) return false
  const text = await $.fs.read(`${reportDir}/${id}.md`).catch(() => '')
  const head = text.split(/\r?\n## Task\r?\n/, 1)[0] ?? ''
  if (!/^- Harness: native$/m.test(head)) return false
  const model = /^- Model: (\S+)$/m.exec(head)?.[1]
  if (!model) return false
  const effort = /^- Effort: (\S+)$/m.exec(head)?.[1]
  native.set(id, effort ? { model, effort } : { model })
  return true
}

// The routing state saveReport wrote for an agent, read back.
const restoreFromReport = async ($: EngineInterface, id: string, settings = routingSettings): Promise<Routed | undefined> => {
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
  const harness = field('Harness') ?? 'codex'
  if (harness !== 'codex' && !isFallbackHarness(harness)) throw new Error('Invalid report Harness field')
  const reason = field('Fallback')
  const fallback = harness !== 'codex' && (reason === 'Codex exhausted' || reason === CODEX_DISABLED || harness !== 'copilot')
  const thread = field(sessionFieldOf(harness))
  const cwd = field('Working directory')
  const agentType = field('Agent type') ?? 'general-purpose'
  const model = field('Model')
  const effort = fallback ? field('Requested effort') : field('Effort')
  const profileField = field('Profile')
  const profile = profileField?.split(' ', 1)[0] ?? STANDARD_PROFILE
  if (!PROFILE_NAME.test(profile)) throw new Error('Invalid report Profile field')
  const profileMissingFor = / \(not installed for (.+); ran standard\)$/.exec(profileField ?? '')?.[1]
  if (harness === 'copilot' && (!model || !(COPILOT_MODEL_SLUG.test(model) || fallback && MODEL_SLUG.test(model)))) {
    throw new Error('Invalid report Copilot model')
  }
  const knownModel = harness === 'copilot' || harness === 'codex' && model && isKnownModel(model) ? model : undefined
  if (harness === 'codex' && model && MODEL_SLUG.test(model) && !knownModel) warnUnknownModel($, model)
  if (!cwd) throw new Error('Report has no working directory')
  const body = taskIndex < 0 ? '' : lines.slice(taskIndex + 1).join('\n').replace(/^\n/, '')
  const reportIndex = body.indexOf('\n\n## Report\n\n')
  const task = (reportIndex < 0 ? body : body.slice(0, reportIndex)).trimEnd()
  const lastAnswer = reportIndex >= 0 ? body.slice(reportIndex + '\n\n## Report\n\n'.length).trimEnd() : ''
  const account = harness === 'codex' ? field('Account') : undefined
  debug($, { ev: 'restore', id, harness, thread, cwd, account })
  return {
    id,
    harness,
    settings,
    description: field('Task') ?? '',
    agentType,
    isReadOnly: READ_ONLY_TYPES.has(agentType) || settings.writeMode === 'read-only' || !sandbox || sandbox === 'read-only' || await definitionReadOnly($, agentType),
    isWorkflow: agentType === 'workflow-agent',
    cwd,
    isolation: field('Isolation') === 'worktree' ? 'worktree' : undefined,
    threadId: thread && /^[0-9a-f-]{16,}$/i.test(thread) ? thread : undefined,
    prompt: task,
    model: knownModel,
    effort: effort && !effort.endsWith('(default)') && EFFORT_LEVELS.includes(effort) ? effort : undefined,
    profile: field('Profile source') === 'working directory' ? undefined : profile,
    profileMissingFor,
    lastAnswer,
    account,
    accountResets: field('Usage resets'),
    fallback,
    fallbackReason: reason === CODEX_DISABLED || reason === 'Codex exhausted' ? reason : undefined,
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

const resolveCopilot = async ($: EngineInterface): Promise<string> => {
  const override = await $.env.get('CODEX_SUBAGENTS_COPILOT_BIN')
  if (override) return override
  if ((await $.env.get('OS')) !== 'Windows_NT') return 'copilot'
  try {
    const where = await $.process.run(['where.exe', 'copilot'], { timeoutMs: 10000 })
    const exe = where.stdout.split(/\r?\n/).map(line => line.trim()).find(line => /\.exe$/i.test(line))
    if (exe) return exe
  } catch {}
  return 'copilot.exe'
}

async function resolveAntigravity($: EngineInterface) {
  if (!isWindows) return 'agy'
  try {
    const where = await $.process.run(['where.exe', 'agy'], { timeoutMs: 10000 })
    const exe = where.stdout.split(/\r?\n/).map(line => line.trim()).find(line => /\.exe$/i.test(line))
    if (exe) return exe
  } catch {}
  return localAppData ? `${localAppData}/agy/bin/agy.exe` : 'agy.exe'
}

// The limit gateway answers on ANTHROPIC_BASE_URL; its local model then serves
// `[model: local]` agents and the read-only ones past the CLI fallbacks.
async function detectGateway($: EngineInterface) {
  const base = (await $.env.get('ANTHROPIC_BASE_URL'))?.trim().replace(/\/+$/, '')
  if (!base || !/^http:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?$/i.test(base)) return undefined
  try {
    const health = await $.http.fetch(base + '/gateway/health')
    return health.ok && /"ok"\s*:\s*true/.test(health.text) ? base : undefined
  } catch {
    return undefined
  }
}

// Where an agent goes once Codex and the CLI fallbacks are out: code writing to
// Claude, the rest to the local model when the gateway serves one.
const nativeFallbackRoute = (r: Routed): NativeRoute =>
  r.isReadOnly && gatewayUrl ? { model: GATEWAY_LOCAL_MODEL } : { model: r.settings.claudeFallbackModel }

async function configureFallbacks($: EngineInterface, file: FileSettings) {
  const order = await setting($, file, 'CODEX_SUBAGENTS_FALLBACK')
  const choices: readonly string[] = order === undefined ? [...FALLBACK_HARNESSES, 'claude']
    : order.toLowerCase().split(',').map(name => name.trim()).filter(Boolean)
  const unknown = choices.filter(name => !isFallbackHarness(name) && name !== 'claude')
  if (unknown.length) $.ui.toast(`Unknown CODEX_SUBAGENTS_FALLBACK entries: ${unknown.join(', ')}.`)
  return {
    fallbackOrder: [...new Set(choices.filter(isFallbackHarness))],
    nativeFallback: choices.includes('claude'),
    claudeFallbackModel: (await setting($, file, 'CODEX_SUBAGENTS_CLAUDE_MODEL'))?.trim() || DEFAULT_CLAUDE_MODEL,
    copilotFallbackModel: (await setting($, file, 'CODEX_SUBAGENTS_COPILOT_MODEL'))?.trim() || 'auto',
  }
}

// The harness never sees a workflow agent's schema (the engine does not hand
// it to mods), and the validator names a few errors at a time, so reaching the
// right shape can take several rounds.
const MAX_SCHEMA_CORRECTIONS = 6

const schemaCorrection = (errors: string) => [
  'The workflow rejected your JSON. Its output schema validator says:',
  errors,
  '',
  'You cannot see the schema, and the validator reports only some errors at a time: fix every error above and anything else of the same kind.',
  'Use exactly the field names it asks for. A field limited to allowed values takes exactly one of them; put any explanation in another string field. A field that must be a string takes one string, not a list.',
  'Keep your findings and change only their shape. Reply with the corrected JSON object only.',
].join('\n')

const READ_ONLY_INSTRUCTION = 'This is a read-only task: investigate and report, do not modify any files.'

const wrapPrompt = (r: Routed, task: string) => {
  const lines = [
    `You are running as a delegated subagent (role: ${r.agentType}) for an orchestrating agent.`,
    'Work autonomously in the current working directory. Do not ask questions; if you are blocked, say why in your final message.',
  ]
  if (r.isReadOnly) lines.push(READ_ONLY_INSTRUCTION)
  if (r.isWorkflow) {
    lines.push('Your final message is returned verbatim to a script as the return value: return exactly the data asked for, in the form the task asks for, with no preamble. When the task names fields or asks for JSON or structured data, reply with a single JSON object and nothing else.')
  } else {
    lines.push('Your final message is returned verbatim to the orchestrator as your result: make it a complete, self-contained report (what you found or did, files changed, checks run and their results, anything unresolved).')
  }
  return `${lines.join('\n')}\n\nTASK:\n${task}`
}

type HarnessRun = {
  answer: string
  threadId?: string
  files: string[]
  commands: number
  errors: string[]
  exitCode: number | null
  stderrTail: string
  isComplete: boolean
  usageLimitEvent?: boolean
  usageLimitStderr?: boolean
  quotaError?: string
}

const HEARTBEAT_MS = 60_000
// Least time between progress lines streamed from harness output.
let progressGapMs = HEARTBEAT_MS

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

const CLEAN_FEATURES = [
  'apps', 'plugins', 'memories', 'hooks', 'image_generation', 'browser_use',
  'browser_use_external', 'computer_use', 'in_app_browser', 'goals', 'multi_agent',
  'remote_plugin', 'skill_mcp_dependency_install', 'plugin_sharing',
]

async function supportedCodexFeatures($: EngineInterface, account: CodexAccount) {
  const key = codexBin.join('\0')
  let features = codexFeatures.get(key)
  if (!features) {
    features = (async () => {
      const supported = new Set<string>()
      try {
        const { stdout, exitCode, isStdoutTruncated } = await $.process.run([...codexBin, 'features', 'list'], { env: accountEnv(account), timeoutMs: 5000 })
        if (exitCode !== 0 || isStdoutTruncated) return supported
        for (const line of stdout.split(/\r?\n/)) {
          const feature = /^(\w+)\s+(.+?)\s+(?:true|false)\s*$/.exec(line.trim())
          if (feature?.[1] && feature[2] !== 'removed') supported.add(feature[1])
        }
      } catch {}
      return supported
    })()
    codexFeatures.set(key, features)
  }
  return features
}

async function codexFeatureArgs($: EngineInterface, account: CodexAccount, hasProfile: boolean, cleanCodex: boolean) {
  if (!cleanCodex && !isWindows) return []
  const supported = await supportedCodexFeatures($, account)
  const args: string[] = []
  if (cleanCodex) {
    if (!hasProfile) args.push('-c', 'skills.include_instructions=false', '-c', 'mcp_servers={}')
    for (const name of CLEAN_FEATURES) {
      if (supported.has(name) && !(hasProfile && name === 'plugins')) args.push('--disable', name)
    }
  }
  if (isWindows && supported.has('prefer_mxc')) {
    args.push('--enable', 'prefer_mxc', '-c', 'suppress_unstable_features_warning=true')
  }
  return args
}

type CodexAccount = { name: string; home?: string }
type ResetAttempt = { at: number; outcome: string }
type AccountState = { exhaustedUntil?: number; lastResetAttempt?: ResetAttempt }
type RateLimits = {
  rateLimits?: {
    primary?: { usedPercent?: number; resetsAt?: number }
    secondary?: { usedPercent?: number; resetsAt?: number }
  }
  rateLimitResetCredits?: { availableCount?: number } | null
}

const USAGE_LIMIT = /usage limit|usageLimitReached|usage_limit_reached/i
const PROBE_CACHE_MS = 60_000
const RESET_COOLDOWN_MS = 600_000
const EXHAUSTION_FALLBACK_MS = 1_800_000
const RESET_METHOD = 'account/rateLimitResetCredit/consume'
const inheritedAccount: CodexAccount = { name: '' }
let inheritedCodexHome: string | undefined
let accountsPath: string | undefined
let accountState = new Map<string, AccountState>()
let pendingReset: Promise<void> | undefined
let rateLimitProbes = new WeakMap<CodexAccount, { at: number; result: Promise<RateLimits | undefined> }>()

async function configureAccounts($: EngineInterface, file: FileSettings) {
  if (file.accountSettings) return file.accountSettings
  const configured = await setting($, file, 'CODEX_SUBAGENTS_ACCOUNTS')
  let accounts = [inheritedAccount]
  let accountConfigError: string | undefined
  if (configured !== undefined) {
    const named = configured.split(';').map(entry => {
      const pair = /^([^=;\r\n\u2028\u2029]+)=([^;\r\n\u2028\u2029]+)$/.exec(entry.trim())
      return { name: pair?.[1]?.trim() ?? '', home: pair?.[2]?.trim() ?? '' }
    })
    if (named.some(account => !account.name || !account.home) ||
        new Set(named.map(account => account.name.toLowerCase())).size !== named.length) {
      accountConfigError = 'Invalid CODEX_SUBAGENTS_ACCOUNTS. Use semicolon-separated Name=path entries with unique names.'
    } else {
      accounts = named
    }
  } else {
    if (localAppData) {
      const root = localAppData + '/ProfileStore/codex-homes'
      const homes = [{ name: 'Main', home: root + '/account-2' }, { name: 'Second', home: root + '/second' }]
      const exists = await Promise.all(homes.map(async account =>
        (await $.fs.stat(account.home).catch(() => undefined))?.kind === 'dir'))
      if (exists.every(Boolean)) accounts = homes
    }
  }
  const resetAccounts = [...new Set(((await setting($, file, 'CODEX_SUBAGENTS_RESET_ACCOUNTS')) ?? 'Second')
    .split(',').map(name => name.trim()).filter(Boolean))]
  return { accounts, resetAccounts, accountConfigError }
}

const accountEnv = (account: CodexAccount) => account.home ? { ...HIDDEN_ENV, CODEX_HOME: account.home } : HIDDEN_ENV

const AGENTS_COPY_MARK = '<!-- Copied from the default Codex home by subagents-on-codex; changes here are replaced. -->'

// Codex reads AGENTS.md from its own home, so an account home gets a copy of
// the default one before each run. An AGENTS.md written there by hand stays.
async function syncAgentsFile($: EngineInterface, account: CodexAccount) {
  const key = (path: string) => path.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
  if (!account.home || !inheritedCodexHome || key(account.home) === key(inheritedCodexHome)) return
  const target = `${account.home}/AGENTS.md`
  const [source, current] = await Promise.all([
    $.fs.read(`${inheritedCodexHome}/AGENTS.md`).catch(() => undefined),
    $.fs.read(target).catch(() => undefined),
  ])
  if (current !== undefined && !current.startsWith(AGENTS_COPY_MARK)) return
  const copy = source === undefined ? undefined : `${AGENTS_COPY_MARK}\n${source}`
  if (copy === current) return
  try {
    if (copy === undefined) await $.fs.remove(target)
    else await $.fs.write(target, copy)
  } catch (error) {
    debug($, { ev: 'agents.syncFailed', account: account.name, error: clip(String(error)) })
  }
}

async function missingProfileAccount($: EngineInterface, profile: string | undefined, account: CodexAccount) {
  if (!profile || profile === STANDARD_PROFILE) return undefined
  const home = account.home ?? inheritedCodexHome
  if (home && (await $.fs.stat(`${home}/${profile}.config.toml`).catch(() => undefined))?.kind === 'file') return undefined
  const name = account.name || 'default'
  warnProfileOnce($, `Profile ${profile} is not installed for Codex account ${name}; running standard`)
  return name
}

async function readAccounts($: EngineInterface, path: string) {
  const stat = await $.fs.stat(path).catch(error => {
    if (/ENOENT|not found/i.test(String(error))) return undefined
    throw error
  })
  const saved = new Map<string, AccountState>()
  if (stat) {
    const data = JSON.parse(await $.fs.read(path)) as Record<string, AccountState>
    for (const [name, value] of Object.entries(data)) {
      if (!value || typeof value !== 'object') continue
      const { exhaustedUntil, lastResetAttempt } = value
      saved.set(name, {
        exhaustedUntil: typeof exhaustedUntil === 'number' && Number.isFinite(exhaustedUntil) &&
          Math.abs(exhaustedUntil) <= 8.64e15 ? exhaustedUntil : undefined,
        lastResetAttempt: typeof lastResetAttempt?.at === 'number' && Number.isFinite(lastResetAttempt.at) &&
          typeof lastResetAttempt.outcome === 'string' ? lastResetAttempt : undefined,
      })
    }
  }
  return { version: stat?.version ?? 0, saved }
}

async function refreshAccounts($: EngineInterface) {
  if (!accountsPath) return
  try {
    accountState = (await readAccounts($, accountsPath)).saved
  } catch (error) {
    debug($, { ev: 'account.state.readFailed', error: clip(String(error)) })
  }
}

// Compare versions so two sessions sharing the file cannot both reserve a reset.
async function updateAccounts($: EngineInterface, update: (saved: Map<string, AccountState>) => boolean) {
  const path = accountsPath
  if (!path) return update(accountState)
  try {
    for (let attempt = 0; attempt < 4; attempt++) {
      const { saved, version } = await readAccounts($, path)
      if (!update(saved)) {
        accountState = saved
        return false
      }
      const written = await $.fs.write(path, JSON.stringify(Object.fromEntries(saved), null, 2) + '\n', { ifVersion: version })
      if (written?.isSet) {
        accountState = saved
        return true
      }
      if (!written) return false
    }
  } catch (error) {
    debug($, { ev: 'account.state.writeFailed', error: clip(String(error)) })
  }
  return false
}

const isExhausted = (account: CodexAccount, saved = accountState) =>
  (saved.get(account.name)?.exhaustedUntil ?? 0) > Date.now()

async function appServerRequest(
  $: EngineInterface, account: CodexAccount, method: 'account/rateLimits/read' | typeof RESET_METHOD,
  params: Record<string, string> | null, maySend?: () => boolean,
) {
  const argv = [...codexBin, 'app-server']
  const env = accountEnv(account)
  const initialize = { method: 'initialize', id: 1, params: { clientInfo: { name: 'subagents-on-codex', title: 'Subagents on Codex', version: '0.13.0' } } }
  const initialized = { method: 'initialized' }
  const call = { method, id: 2, params }
  let timer: ReturnType<EngineInterface['clock']['after']> | undefined
  let child: Awaited<ReturnType<EngineInterface['process']['open']>> | undefined
  let closed = false
  try {
    const request = async () => {
      child = await $.process.open({ argv, env })
      const { token } = child
      if (closed) {
        await $.process.close({ token }).catch(() => {})
        return undefined
      }
      const send = (message: object) => $.process.send({ token, text: JSON.stringify(message) + '\n' })
      let buffer = ''
      const receive = async (id: number) => {
        while (!closed) {
          const piece = await $.process.read({ token })
          if ('exit' in piece) break
          if (piece.stream !== 'stdout' || !('text' in piece)) continue
          buffer += piece.text
          let end: number
          while ((end = buffer.indexOf('\n')) >= 0) {
            const line = buffer.slice(0, end)
            buffer = buffer.slice(end + 1)
            const message = parseJson(line) as { id?: number; result?: Record<string, unknown> } | undefined
            if (message?.id === id) return message.result
          }
        }
        return undefined
      }

      await send(initialize)
      if (!await receive(1) || closed) return undefined
      await send(initialized)
      // Check the allowlist at the point that can actually consume a credit.
      if (closed || maySend && !maySend()) return undefined
      await send(call)
      return receive(2)
    }
    const timeout = new Promise<undefined>(resolve => { timer = $.clock.after(8000, () => resolve(undefined)) })
    return await Promise.race([request(), timeout])
  } catch (error) {
    debug($, { ev: 'account.rpc.failed', account: account.name, method, error: clip(String(error)) })
    return undefined
  } finally {
    closed = true
    timer?.cancel()
    if (child) await $.process.close(child).catch(() => {})
  }
}

function readRateLimits($: EngineInterface, account: CodexAccount) {
  const now = Date.now()
  const cached = rateLimitProbes.get(account)
  if (cached && now - cached.at < PROBE_CACHE_MS) return cached.result
  const result = appServerRequest($, account, 'account/rateLimits/read', null) as Promise<RateLimits | undefined>
  rateLimitProbes.set(account, { at: now, result })
  return result
}

async function markExhausted($: EngineInterface, account: CodexAccount) {
  const limits = await readRateLimits($, account)
  const now = Date.now()
  const windows = [limits?.rateLimits?.primary, limits?.rateLimits?.secondary].flatMap(window =>
    typeof window?.resetsAt === 'number' && window.resetsAt * 1000 > now && window.resetsAt * 1000 <= 8.64e15
      ? [{ until: window.resetsAt * 1000, full: (window.usedPercent ?? 0) >= 100 }]
      : [])
  const full = windows.filter(window => window.full).map(window => window.until)
  const until = full.length ? Math.max(...full) : windows.length ? Math.min(...windows.map(window => window.until)) : now + EXHAUSTION_FALLBACK_MS
  const mark = (saved: Map<string, AccountState>) => {
    saved.set(account.name, { ...saved.get(account.name), exhaustedUntil: until })
    return true
  }
  if (!await updateAccounts($, mark)) mark(accountState)
  debug($, { ev: 'account.exhausted', account: account.name, until: new Date(until).toISOString() })
}

// Codex keeps a run going on paid credits once an account's usage is spent, with
// no usage-limit error. A full window counts as spent, so the next account, a
// reset or a fallback takes over instead of the credits.
async function isUsedUp($: EngineInterface, account: CodexAccount) {
  const limits = await readRateLimits($, account)
  return [limits?.rateLimits?.primary, limits?.rateLimits?.secondary].some(window => (window?.usedPercent ?? 0) >= 100)
}

// The first candidate with usage left, probing one at a time (each probe
// starts a Codex app-server); spent ones are marked on the way.
async function firstUsable($: EngineInterface, candidates: readonly CodexAccount[]) {
  for (const account of candidates) {
    if (isExhausted(account)) continue
    // A lapsed exhaustion means a new window: read it afresh.
    if ((accountState.get(account.name)?.exhaustedUntil ?? Infinity) <= Date.now()) rateLimitProbes.delete(account)
    if (!await isUsedUp($, account)) return account
    await markExhausted($, account)
  }
  return undefined
}

// One reset attempt at a time in this process; the saved attempt guards other sessions.
async function resetOnce($: EngineInterface, r: Routed, signal: AbortSignal) {
  if (pendingReset) return pendingReset
  const reset = redeemReset($, r, signal)
  pendingReset = reset
  try { await reset } finally { pendingReset = undefined }
}

const USAGE_POLL_MS = 300_000

// Checks a running Codex account every few minutes. When its usage is spent, a
// reset (once every account is out) keeps the run going; otherwise the run stops
// and moves on like one that hit the usage limit.
function watchUsage($: EngineInterface, r: Routed, account: CodexAccount, signal: AbortSignal) {
  const watch = new AbortController()
  const stop = () => watch.abort()
  signal.addEventListener('abort', stop, { once: true })
  let isSpent = false
  let isStopped = false
  let timer: { cancel: () => void } | undefined
  const arm = () => {
    if (isStopped) return
    timer = $.clock.after(USAGE_POLL_MS, async () => {
      if (watch.signal.aborted || isStopped) return
      rateLimitProbes.delete(account)
      if (await isUsedUp($, account)) {
        await markExhausted($, account)
        if (r.settings.accounts.every(candidate => isExhausted(candidate))) await resetOnce($, r, watch.signal)
        if (isExhausted(account) && !watch.signal.aborted) {
          isSpent = true
          debug($, { ev: 'account.spent', account: account.name })
          watch.abort()
          return
        }
      }
      arm()
    })
  }
  arm()
  return {
    signal: watch.signal,
    isSpent: () => isSpent,
    stop: () => { isStopped = true; timer?.cancel(); signal.removeEventListener('abort', stop) },
  }
}

const canAttemptReset = (account: CodexAccount, accounts: CodexAccount[], saved = accountState) => {
  const attempt = saved.get(account.name)?.lastResetAttempt
  return accounts.every(candidate => isExhausted(candidate, saved)) &&
    (!attempt || Date.now() - attempt.at >= RESET_COOLDOWN_MS)
}

async function redeemReset($: EngineInterface, r: Routed, signal: AbortSignal) {
  const { accounts, resetAccounts } = r.settings
  for (const name of resetAccounts) {
    const account = accounts.find(candidate => candidate.name === name)
    if (!account?.home || name.toLowerCase() === 'main' || !canAttemptReset(account, accounts) || signal.aborted) continue
    const limits = await readRateLimits($, account)
    const availableCount = limits?.rateLimitResetCredits?.availableCount ?? 0
    if (!Number.isInteger(availableCount) || availableCount <= 0 || signal.aborted) continue
    const at = Date.now()
    const reserved = await updateAccounts($, saved => {
      if (!canAttemptReset(account, accounts, saved)) return false
      saved.set(name, { ...saved.get(name), lastResetAttempt: { at, outcome: 'pending' } })
      return true
    })
    if (!reserved) continue
    const response = await appServerRequest($, account, RESET_METHOD, { idempotencyKey: crypto.randomUUID() },
      () => !signal.aborted && accounts.every(candidate => isExhausted(candidate)))
    rateLimitProbes.delete(account)
    const outcome = typeof response?.outcome === 'string' ? response.outcome : 'unknown'
    const cleared = outcome === 'reset' || outcome === 'alreadyRedeemed'
    const finish = (saved: Map<string, AccountState>) => {
      const current = saved.get(name)
      if (current?.lastResetAttempt?.at !== at) return false
      saved.set(name, { exhaustedUntil: cleared ? undefined : current.exhaustedUntil, lastResetAttempt: { at, outcome } })
      return true
    }
    if (!await updateAccounts($, finish)) finish(accountState)
    debug($, { ev: 'account.reset', account: name, outcome })
    r.accountResets = [r.accountResets, name + ' (' + outcome + ')'].filter(Boolean).join(', ')
    if (cleared) return
  }
}

class AccountsExhausted extends Error {
  constructor(message: string, readonly previousAnswer?: string) {
    super(message)
  }
}

// The harness CLI did not start at all: missing, or not an executable.
class LaunchFailed extends Error {}

const CODEX_DISABLED = 'Codex is turned off in the settings'
const codexFallbackReason = (settings: RoutingSettings) => settings.accounts.length ? 'Codex exhausted' : CODEX_DISABLED

function codexExhaustion(settings: RoutingSettings) {
  const { accounts } = settings
  if (!accounts.length) return CODEX_DISABLED + '.'
  const availability = accounts.map(account => {
    const until = accountState.get(account.name)?.exhaustedUntil
    return (account.name || 'the default Codex account') + (until ? ' (until ' + new Date(until).toISOString() + ')' : '')
  })
  return 'Codex usage is exhausted on ' + new Intl.ListFormat('en').format(availability) + '; no reset available.'
}

async function chooseAccount($: EngineInterface, r: Routed, preferred: CodexAccount | undefined, signal: AbortSignal) {
  const { accounts, accountConfigError } = r.settings
  if (accountConfigError) throw new Error(accountConfigError)
  const candidates = preferred ? [preferred, ...accounts.filter(account => account !== preferred)] : accounts
  const available = () => candidates.find(account => !isExhausted(account))
  const account = await firstUsable($, candidates)
  if (account) return account
  await resetOnce($, r, signal)
  signal.throwIfAborted()
  return available()
}

function continuationPrompt(r: Routed, previousAnswer: string, message: string, source: Harness = 'codex') {
  return [
    'This continues earlier work from another ' + harnessName(source) + ' session.',
    'Original task:\n' + r.prompt,
    'Last answer so far:\n' + (previousAnswer || '(No answer yet.)'),
    'New message:\n' + message,
  ].join('\n\n')
}

async function* runCodexWithAccounts(
  $: EngineInterface, r: Routed, task: string, signal: AbortSignal, onThread: () => Promise<void>,
): AsyncGenerator<string, HarnessRun, void> {
  const { accounts } = r.settings
  if (!accounts.length) return yield* runFallbacks($, r, task, signal, onThread)
  const originalThread = r.threadId
  const originalAccount = r.account
  const originalProfileMissingFor = r.profileMissingFor
  const preferred = originalThread
    ? r.account ? accounts.find(account => account.name === r.account) : inheritedAccount
    : undefined
  let previousAnswer = r.lastAnswer
  await refreshAccounts($)
  while (true) {
    signal.throwIfAborted()
    const account = await chooseAccount($, r, preferred, signal)
    if (!account) return yield* runFallbacks($, r, task, signal, onThread, previousAnswer)
    const moving = !!originalThread && account !== preferred
    if (moving) await requireWorktree($, r)
    r.account = account.name || undefined
    r.threadId = moving ? undefined : originalThread
    // Keep the layer decision for the existing thread, even if its account's
    // installed layers have changed. A new thread makes its own decision.
    r.profileMissingFor = r.threadId ? originalProfileMissingFor : await missingProfileAccount($, r.profile, account)
    $.ui.invalidate('ui.render')
    await onThread()
    const run = yield* runCodex($, r, account, moving ? continuationPrompt(r, previousAnswer, task) : task, signal, onThread)
    if (signal.aborted || !(run.usageLimitEvent ?? run.usageLimitStderr)) return run
    if (run.answer) previousAnswer = run.answer
    r.account = originalAccount
    r.threadId = originalThread
    r.profileMissingFor = originalProfileMissingFor
    rateLimitProbes.delete(account)
    await markExhausted($, account)
  }
}

const GEMINI_LIMIT = /quota|rate limit|usage limit|exhausted|RESOURCE_EXHAUSTED|\b429\b/i
const COPILOT_LIMIT = /quota|rate[\s_-]*limit|usage[\s_-]*limit|RESOURCE_EXHAUSTED|\b429\b|premium[\s_-]*requests?.{0,80}(?:limit|exhaust|exceed|allowance)|(?:limit|exhaust|exceed).{0,80}premium[\s_-]*requests?/i

function quotaErrorOf(harness: FallbackHarness, run: HarnessRun) {
  if (run.quotaError) return run.quotaError
  const pattern = harness === 'antigravity' ? GEMINI_LIMIT : COPILOT_LIMIT
  if (!run.isComplete && pattern.test(run.stderrTail)) return run.stderrTail
}

function rememberQuota(run: HarnessRun, event: unknown, pattern: RegExp, errorFields = event) {
  const text = JSON.stringify(event)
  if (pattern.test(JSON.stringify(errorFields))) run.quotaError = [run.quotaError, text].filter(Boolean).join('\n')
}

function resetTime(text: string, now: number) {
  const label = /(?:resets?(?:[_\s-]*(?:at|in|time|timestamp))?|available[_\s-]*at|retry[_\s-]*(?:after|in)|try again in)["\s:=]+/ig
  const times = [...text.matchAll(label)].flatMap(match => {
    const value = text.slice(match.index! + match[0].length)
    const iso = /^\d{4}-\d\d-\d\d[T ]\d\d:\d\d(?::\d\d(?:\.\d+)?)?(?:Z|[+-]\d\d:?\d\d)/i.exec(value)?.[0]
    if (iso) return [Date.parse(iso)]
    const number = /^(\d+)(?:\s*(ms|milliseconds?|s|seconds?|m|minutes?|h|hours?))?(?=$|[\s"',.}])/i.exec(value)
    if (!number?.[1]) return []
    const amount = Number(number[1])
    if (amount >= 1e12) return [amount]
    if (amount >= 1e9) return [amount * 1000]
    const unit = number[2]?.toLowerCase() || 's'
    const factor = unit === 'ms' || unit.startsWith('millisecond') ? 1 : unit.startsWith('m') ? 60_000 : unit.startsWith('h') ? 3_600_000 : 1000
    return [now + amount * factor]
  })
  const future = times.filter(at => at > now && at <= 8.64e15)
  return future.length ? Math.max(...future) : undefined
}

async function antigravityExhaustion($: EngineInterface) {
  try {
    const usage = await $.process.run([antigravityBin, 'usage'], { env: HIDDEN_ENV, timeoutMs: 10000 })
    if (usage.exitCode !== 0 || usage.isStdoutTruncated) return undefined
    const now = Date.now()
    const resets = usage.stdout.split(/\r?\n/).flatMap(line => {
      const [group, window, remaining, reset] = line.split('\t').map(part => part.trim())
      if (group !== 'Gemini Models' || !window?.endsWith('Limit Remaining') || !/^0(?:\.0+)?%$/.test(remaining ?? '')) return []
      const until = Date.parse(reset ?? '')
      return Number.isNaN(until) ? [now + EXHAUSTION_FALLBACK_MS] : until > now ? [until] : []
    })
    return resets.length ? Math.max(...resets) : undefined
  } catch {
    return undefined
  }
}

// An equals sign cannot appear in a configured Codex account name.
const fallbackKey = (harness: FallbackHarness) => 'fallback=' + harness
const fallbackUntil = (harness: FallbackHarness) => accountState.get(fallbackKey(harness))?.exhaustedUntil ?? 0

async function markFallbackExhausted($: EngineInterface, harness: FallbackHarness, until: number) {
  const key = fallbackKey(harness)
  const mark = (saved: Map<string, AccountState>) => {
    saved.set(key, { exhaustedUntil: Math.max(until, saved.get(key)?.exhaustedUntil ?? 0) })
    return true
  }
  if (!await updateAccounts($, mark)) mark(accountState)
  debug($, { ev: 'fallback.exhausted', harness, until: new Date(fallbackUntil(harness)).toISOString() })
}

async function requireWorktree($: EngineInterface, r: Routed) {
  if (r.isolation === 'worktree' && !await isLinkedWorktree($, r.cwd)) {
    throw new Error('The saved git worktree was not found. The mod will not continue this agent in the main checkout.')
  }
}

async function* runFallbacks(
  $: EngineInterface, r: Routed, task: string, signal: AbortSignal, onThread: () => Promise<void>, previousAnswer = r.lastAnswer,
): AsyncGenerator<string, HarnessRun, void> {
  const { fallbackOrder, nativeFallback, copilotFallbackModel } = r.settings
  const original = { harness: r.harness, model: r.model, account: r.account, threadId: r.threadId, fallback: r.fallback }
  const start = original.harness === 'codex' ? 0 : Math.max(0, fallbackOrder.indexOf(original.harness))
  // The gateway's local model replaces Copilot's for everyone; writers go to Claude instead.
  const order = [...fallbackOrder.slice(start), ...fallbackOrder.slice(0, start)]
    .filter(harness => harness !== 'local' || !gatewayUrl && !(nativeFallback && !r.isReadOnly))
  const failures = new Map<FallbackHarness, string>()
  let source = original.harness
  let keepRoute = false
  await refreshAccounts($)
  try {
    for (const harness of order) {
      signal.throwIfAborted()
      if (fallbackUntil(harness) > Date.now()) continue
      if (harness === 'antigravity') {
        const until = await antigravityExhaustion($)
        signal.throwIfAborted()
        if (until !== undefined) {
          await markFallbackExhausted($, harness, until)
          continue
        }
        // Another agent can mark the harness while this agent probes it.
        if (fallbackUntil(harness) > Date.now()) continue
      }
      const sameHarness = original.fallback && original.harness === harness
      if (!sameHarness || !original.threadId) await requireWorktree($, r)
      r.harness = harness
      r.fallback = true
      r.account = undefined
      r.threadId = sameHarness ? original.threadId : undefined
      r.model = sameHarness ? original.model : harness === 'copilot' ? copilotFallbackModel : undefined
      $.ui.invalidate('ui.render')
      await onThread()

      const moving = !!original.threadId || !!previousAnswer
      const input = moving && !r.threadId ? continuationPrompt(r, previousAnswer, task, source) : task
      try {
        const run = harness === 'antigravity'
          ? yield* runAntigravity($, r, input, signal, onThread)
          : yield* runCopilotTurn($, r, input, signal, onThread)
        const quotaError = quotaErrorOf(harness, run)
        if (signal.aborted || !quotaError && run.isComplete && run.answer.trim()) {
          keepRoute = true
          return run
        }
        if (quotaError) {
          const until = harness === 'antigravity' ? await antigravityExhaustion($) : undefined
          const now = Date.now()
          if (harness !== 'local') await markFallbackExhausted($, harness, until ?? resetTime(quotaError, now) ?? now + EXHAUSTION_FALLBACK_MS)
        } else {
          failures.set(harness, [...run.errors, run.stderrTail.trim()].filter(Boolean).join(' ') || `CLI exited with code ${run.exitCode}${run.answer ? ' before finishing' : ' without an answer'}`)
        }
        if (run.answer) {
          previousAnswer = run.answer
          source = harness
        }
      } catch (error) {
        signal.throwIfAborted()
        const why = error instanceof Error ? error.message : String(error)
        failures.set(harness, why)
      }
    }

    const availability = fallbackOrder.map(harness => {
      const name = harnessName(harness)
      const until = fallbackUntil(harness)
      if (until > Date.now()) return `${name} (until ${new Date(until).toISOString()})`
      const why = failures.get(harness)
      if (why) return `${name} (unavailable, retry time unknown: ${clip(why.replace(/\s+/g, ' '))})`
      return `${name} (unavailable, retry time unknown)`
    })
    const summary = availability.length ? ' Fallbacks: ' + availability.join(', ') + '.' : ''
    throw new AccountsExhausted(codexExhaustion(r.settings) + summary, previousAnswer)
  } finally {
    if (!keepRoute) {
      const changed = r.harness !== original.harness
      Object.assign(r, original)
      if (changed) $.ui.invalidate('ui.render')
    }
  }
}

const COPILOT_ENV: Record<string, string> = {
  ...HIDDEN_ENV,
  ...Object.fromEntries([
    'COPILOT_PROVIDER_BASE_URL', 'COPILOT_PROVIDER_TYPE', 'COPILOT_PROVIDER_API_KEY',
    'COPILOT_PROVIDER_BEARER_TOKEN', 'COPILOT_PROVIDER_WIRE_API',
    'COPILOT_PROVIDER_MODEL_ID', 'COPILOT_PROVIDER_WIRE_MODEL',
    'COPILOT_PROVIDER_API_KEY_COMMAND', 'COPILOT_PROVIDER_HEADERS', 'COPILOT_MODEL',
    'COPILOT_ALLOW_ALL', 'COPILOT_ASSISTED_APPROVAL',
  ].map(name => [name, ''])),
}

type Progress = { activity?: string; note?: string }

// Runs Codex for one message, yielding progress lines while it works.
async function* runCodex($: EngineInterface, r: Routed, account: CodexAccount, text: string, signal: AbortSignal, onThread: () => void): AsyncGenerator<string, HarnessRun, void> {
  const { writeMode, pinned, cleanCodex } = r.settings
  const isBypass = !r.isReadOnly && writeMode === 'full-access'
  const sandbox = r.isReadOnly ? 'read-only' : 'workspace-write'
  const profile = r.profile !== STANDARD_PROFILE && !r.profileMissingFor ? r.profile : undefined
  const common = ['--json', '--skip-git-repo-check', ...await codexFeatureArgs($, account, !!profile, cleanCodex)]
  // workspace-write keeps .git read-only (Codex's own protection): sandboxed
  // agents edit files, and commits are left to the orchestrator.
  if (isBypass) common.push('--dangerously-bypass-approvals-and-sandbox')
  else common.push('-c', `sandbox_mode="${sandbox}"`, '-c', 'approval_policy="never"')
  const model = r.model ?? pinned.model
  if (model) common.push('-m', model)
  const effort = effortOf(r)
  if (effort) common.push('-c', `model_reasoning_effort="${effort}"`)
  // The profile flag is an exec option, including when exec runs resume.
  const exec = [...codexBin, 'exec', ...(profile ? ['-p', profile] : [])]
  const argv = r.threadId
    ? [...exec, 'resume', ...common, r.threadId, '-']
    : [...exec, ...common, ...(isBypass ? [] : ['-s', sandbox]), '-C', r.cwd, '-']
  const input = r.threadId ? text : wrapPrompt(r, text)
  debug($, { ev: 'codex.start', resume: r.threadId, account: r.account, model: modelOf(r), effort, input: clip(input) })

  const onEvent = (ev: any, run: HarnessRun): Progress | void => {
    if (ev.type === 'thread.started' && typeof ev.thread_id === 'string') {
      run.threadId = ev.thread_id
      r.threadId = ev.thread_id
      onThread()
      return { note: `Codex thread ${ev.thread_id} started in ${r.cwd}` }
    } else if (ev.type === 'item.started' && ev.item?.type === 'command_execution' && typeof ev.item.command === 'string') {
      return { activity: commandActivity(ev.item.command) }
    } else if (ev.type === 'item.completed' && ev.item) {
      const item = ev.item
      if (item.type === 'agent_message' && typeof item.text === 'string') {
        run.answer = item.text
        return { activity: 'writing its answer' }
      } else if (item.type === 'command_execution') {
        run.commands++
        return { activity: 'thinking' }
      } else if (item.type === 'reasoning') {
        return { activity: 'thinking' }
      } else if (item.type === 'file_change' && Array.isArray(item.changes)) {
        for (const c of item.changes) if (c && typeof c.path === 'string' && !run.files.includes(c.path)) run.files.push(c.path)
        return { activity: `edited ${run.files.length} files` }
      } else if (item.type === 'error' && typeof item.message === 'string' && !/^\s*Under-development features\b/i.test(item.message)) {
        run.errors.push(item.message)
      }
    } else if (ev.type === 'turn.completed') {
      run.isComplete = true
    } else if (ev.type === 'turn.failed' || ev.type === 'error') {
      run.usageLimitEvent = !!run.usageLimitEvent || USAGE_LIMIT.test(JSON.stringify(ev))
      if (ev.error?.message || ev.message) run.errors.push(String(ev.error?.message ?? ev.message))
    }
  }
  await syncAgentsFile($, account)
  const watch = watchUsage($, r, account, signal)
  try {
    const run = yield* runProcess($, r.harness, { argv, cwd: r.cwd, input, env: accountEnv(account) }, watch.signal, onEvent)
    if (watch.isSpent() && !signal.aborted) run.usageLimitEvent = true
    return run
  } finally {
    watch.stop()
  }
}

const commandActivity = (command: string) => `running: ${clip(command.replace(/\s+/g, ' '), 120)}`

async function* runAntigravity(
  $: EngineInterface, r: Routed, task: string, signal: AbortSignal, onThread: () => void,
): AsyncGenerator<string, HarnessRun, void> {
  const model = modelOf(r)
  const effort = geminiEffort(r)
  const argv = [antigravityBin, '--input-format', 'stream-json', '--output-format', 'stream-json',
    '--disable-slash-commands', '--model', model, '--effort', effort]
  if (r.isReadOnly) {
    argv.push('--sandbox', '--settings', JSON.stringify({
      toolPermission: 'request-review',
      permissions: { deny: ['write_file(*)', 'command(*)', 'unsandboxed(*)', 'mcp(*)', 'execute_url(*)'] },
    }))
  } else {
    argv.push('--dangerously-skip-permissions', '--settings', JSON.stringify({ enableTerminalSandbox: false }))
  }
  if (r.threadId) argv.push('--conversation', r.threadId)
  const text = r.threadId ? r.isReadOnly ? READ_ONLY_INSTRUCTION + '\n\n' + task : task : wrapPrompt(r, task)
  const input = JSON.stringify({ event: 'user', message: { content: text } }) + '\n'
  debug($, { ev: 'antigravity.start', resume: r.threadId, model, effort, input: clip(text) })

  return yield* runProcess($, r.harness, { argv, cwd: r.cwd, input, env: HIDDEN_ENV }, signal, (ev, run) => {
    const conversation = ev.event === 'init' ? ev.conversation_id : ev.event === 'result' ? ev.result?.conversation_id : undefined
    let note: string | undefined
    if (typeof conversation === 'string') {
      run.threadId = conversation
      if (r.threadId !== conversation) {
        r.threadId = conversation
        onThread()
        note = `Gemini conversation ${conversation} started in ${r.cwd}`
      }
    }
    if (ev.event === 'result') {
      run.isComplete = ev.result?.status === 'SUCCESS'
      if (typeof ev.result?.response === 'string' && (run.isComplete || ev.result.response)) run.answer = ev.result.response
      if (!run.isComplete) {
        run.errors.push(String(ev.result?.error ?? ev.result?.status ?? 'Missing Antigravity result'))
        rememberQuota(run, ev, GEMINI_LIMIT, { status: ev.result?.status, error: ev.result?.error, code: ev.result?.code })
      }
    } else if (ev.event === 'error') {
      run.errors.push(String(ev.error?.message ?? ev.error ?? ev.message ?? JSON.stringify(ev)))
      rememberQuota(run, ev, GEMINI_LIMIT)
    } else if (ev.event === 'step_update') {
      const step = ev.step_update
      if (step?.step_type === 'tool' && step.tool_name === 'run_command') {
        if (step.state === 'DONE') run.commands++
        const command = step.tool_info?.parameters?.CommandLine
        return { activity: typeof command === 'string' ? commandActivity(command) : 'running a command' }
      }
      if (step?.step_type === 'agent_response' && typeof step.text_delta === 'string') {
        const first = !run.answer
        run.answer += step.text_delta
        return { activity: 'writing its answer', note: first ? 'Gemini · writing its answer' : undefined }
      }
    }
    return { note }
  })
}

const COPILOT_PROMPT_LIMIT = 24_000
const writeCopilotTask = async ($: EngineInterface, id: string, prompt: string) => {
  if (!tasksDir || !/^[\w-]+$/.test(id)) throw new Error('Cannot create a task file for this agent.')
  // Keep files from previous runs, including those from before a reload.
  let number = 1
  let path = `${tasksDir}/${id}-${number}.md`
  while (await $.fs.exists(path)) path = `${tasksDir}/${id}-${++number}.md`
  await $.fs.write(path, prompt)
  return { path, dir: tasksDir }
}

async function* runCopilot($: EngineInterface, r: Routed, text: string, signal: AbortSignal, onThread: () => void): AsyncGenerator<string, HarnessRun, void> {
  const model = r.harness === 'local' ? LOCAL_MODEL : r.model
  if (!model) throw new Error('No Copilot model was selected.')
  const sessionId = r.threadId ?? crypto.randomUUID()
  const effort = effortOf(r)
  const argv = [copilotBin, '--output-format', 'json', '--no-ask-user', '--disable-builtin-mcps',
    '--no-custom-instructions', '--model', model, '-C', r.cwd, r.threadId ? '--resume' : '--session-id', sessionId]
  if (effort) argv.push('--reasoning-effort', effort)
  if (r.isReadOnly) argv.push('--deny-tool', 'write')
  else if (r.fallback || r.settings.writeMode === 'full-access') argv.push('--allow-all')
  else argv.push('--allow-all-tools', '--sandbox')
  const input = r.threadId ? r.fallback && r.isReadOnly ? READ_ONLY_INSTRUCTION + '\n\n' + text : text : wrapPrompt(r, text)
  if (input.length > COPILOT_PROMPT_LIMIT) {
    const { path, dir } = await writeCopilotTask($, r.id, input)
    argv.push('--add-dir', dir, '-p', `Your full task is in the file ${path}. Read the whole file before doing anything else, then do the task exactly as written there.`)
  } else {
    argv.push('-p', input)
  }
  debug($, { ev: 'copilot.start', resume: r.threadId, sessionId, model, effort, input: clip(input) })

  return yield* runProcess($, r.harness, { argv, cwd: r.cwd, env: COPILOT_ENV }, signal, (ev, run) => {
    let note: string | undefined
    // Keep the requested UUID as soon as the CLI shows the session exists.
    // A failure before startup can then be retried as a fresh session.
    if (!r.threadId && (ev.type === 'session.start' || ev.type === 'assistant.turn_start' ||
        ev.type === 'assistant.message' || ev.type === 'tool.execution_start' || ev.type === 'result' && ev.exitCode === 0)) {
      r.threadId = sessionId
      onThread()
      note = `Copilot session ${sessionId} started in ${r.cwd}`
    }
    run.threadId = r.threadId
    let activity: string | undefined
    if (ev.type === 'assistant.message' && typeof ev.data?.content === 'string' && ev.data.content.trim()) {
      run.answer = ev.data.content
      activity = 'writing its answer'
    } else if (ev.type === 'tool.execution_start' && /^(powershell|bash|shell)$/i.test(ev.data?.toolName ?? '')) {
      run.commands++
      const command = ev.data?.arguments?.command
      if (typeof command === 'string') activity = commandActivity(command)
    } else if (ev.type === 'tool.execution_complete' || ev.type === 'assistant.turn_end') {
      activity = 'thinking'
    } else if (ev.type === 'session.error' || ev.type === 'error') {
      run.errors.push(String(ev.data?.message ?? ev.error?.message ?? ev.message ?? JSON.stringify(ev)))
      rememberQuota(run, ev, COPILOT_LIMIT)
    } else if (ev.type === 'result') {
      run.isComplete = ev.exitCode === 0
      if (!run.isComplete) {
        if (typeof ev.error === 'string') run.errors.push(ev.error)
        else if (typeof ev.error?.message === 'string') run.errors.push(ev.error.message)
        rememberQuota(run, ev, COPILOT_LIMIT)
      }
      if (typeof ev.exitCode === 'number') run.exitCode = ev.exitCode
      const files = ev.usage?.codeChanges?.filesModified
      if (Array.isArray(files)) run.files = files.filter(path => typeof path === 'string')
    }
    return { activity, note }
  })
}

const STRATA_START_TIMEOUT = 300_000
const STRATA_HEALTH = 'http://127.0.0.1:8081/health'

// Keep the Windows mutex owned by the helper until its stdin closes or the
// engine terminates it, so separate Claude sessions also share the GPU.
const STRATA_MUTEX = `
$mutex = [System.Threading.Mutex]::new($false, 'Local\\SubagentsOnCodexStrata8081')
$locked = $false
try {
  while (-not $locked) {
    try { $locked = $mutex.WaitOne(0) }
    catch [System.Threading.AbandonedMutexException] { $locked = $true }
    if (-not $locked) {
      [Console]::WriteLine('waiting')
      try { $locked = $mutex.WaitOne(60000) }
      catch [System.Threading.AbandonedMutexException] { $locked = $true }
    }
  }
  [Console]::WriteLine('ready')
  [void][Console]::ReadLine()
} finally {
  if ($locked) { $mutex.ReleaseMutex() }
  $mutex.Dispose()
}
`

async function* acquireStrataMutex(
  $: EngineInterface, signal: AbortSignal,
): AsyncGenerator<string, Child, void> {
  const { token } = await $.process.open({
    argv: ['pwsh', '-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', STRATA_MUTEX],
    env: HIDDEN_ENV,
  })
  const close = () => $.process.close({ token }).catch(() => {})
  const abort = () => { void close() }
  signal.addEventListener('abort', abort, { once: true })
  let acquired = false
  let buffer = ''
  let stderr = ''
  try {
    while (!signal.aborted) {
      const piece = await $.process.read({ token })
      if ('exit' in piece) break
      if (!('text' in piece)) continue
      if (piece.stream === 'stderr') {
        stderr = (stderr + piece.text).slice(-2000)
        continue
      }
      buffer += piece.text
      const lines = buffer.split('\n')
      buffer = lines.pop() ?? ''
      for (const line of lines) {
        if (line.trim() === 'ready') {
          acquired = true
          return token
        }
        if (line.trim() === 'waiting') yield 'Local · waiting for Strata'
      }
    }
    signal.throwIfAborted()
    throw new Error('Could not acquire the Strata mutex.' + (stderr ? ' ' + stderr.trim() : ''))
  } finally {
    signal.removeEventListener('abort', abort)
    if (!acquired) await close()
  }
}

async function strataReady($: EngineInterface, timeoutMs = 3000) {
  try {
    const maxTime = String(Math.min(timeoutMs / 1000, 2))
    const response = await $.process.run(['curl', '--fail', '--silent', '--noproxy', '*', '--max-time', maxTime, STRATA_HEALTH], {
      env: HIDDEN_ENV, timeoutMs,
    })
    const health = parseJson(response.stdout) as { loaded?: boolean } | undefined
    return response.exitCode === 0 && health?.loaded === true
  } catch {
    return false
  }
}

async function* ensureStrata($: EngineInterface, signal: AbortSignal): AsyncGenerator<string, void, void> {
  if (copilotModels.get(LOCAL_MODEL) !== LOCAL_MODEL) throw new Error('Configure strata/qwen4 in Copilot providers.json.')
  if (await strataReady($)) return
  signal.throwIfAborted()
  const script = localAppData && `${localAppData}/Programs/llama.cpp/qwen4-server.ps1`
  if (!script || !await $.fs.exists(script)) throw new Error('Strata is down and the Windows start script was not found.')
  const deadline = await $.clock.now() + STRATA_START_TIMEOUT
  yield 'Local · starting Strata'
  signal.throwIfAborted()
  const start = await $.process.run(['pwsh', '-NoProfile', '-WindowStyle', 'Hidden', '-File', script, 'start', 'strata', 'local-model'], {
    env: HIDDEN_ENV, timeoutMs: Math.max(1, deadline - await $.clock.now()),
  })
  if (start.exitCode !== 0) throw new Error('Strata failed to start. ' + (start.stderr.trim() || start.stdout.trim()))
  while (!signal.aborted) {
    const remaining = deadline - await $.clock.now()
    if (remaining <= 0) break
    if (await strataReady($, Math.min(3000, remaining))) return
    const delay = Math.min(2000, deadline - await $.clock.now())
    if (delay > 0) await $.clock.sleep(delay, { signal })
  }
  signal.throwIfAborted()
  throw new Error('Strata did not become ready within five minutes.')
}

async function waitForLocal($: EngineInterface, slot: Promise<void>, signal: AbortSignal) {
  const wait = new AbortController()
  const abort = () => wait.abort()
  signal.addEventListener('abort', abort, { once: true })
  if (signal.aborted) abort()
  try {
    return await Promise.race([slot.then(() => true), $.clock.sleep(HEARTBEAT_MS, { signal: wait.signal }).then(() => false)])
  } finally {
    signal.removeEventListener('abort', abort)
    wait.abort()
  }
}

async function* runCopilotTurn(
  $: EngineInterface, r: Routed, task: string, signal: AbortSignal, onThread: () => void,
): AsyncGenerator<string, HarnessRun, void> {
  if (r.harness !== 'local' && r.model?.toLowerCase() !== LOCAL_MODEL) {
    return yield* runCopilot($, r, task, signal, onThread)
  }
  const previous = localQueue
  let release!: () => void
  const slot = new Promise<void>(resolve => { release = resolve })
  localQueue = slot
  const finish = () => {
    if (localQueue === slot) localQueue = undefined
    release()
  }
  let acquired = !previous
  let mutex: Child | undefined
  try {
    while (!acquired && previous) {
      yield 'Local · waiting for Strata'
      signal.throwIfAborted()
      acquired = await waitForLocal($, previous, signal)
    }
    signal.throwIfAborted()
    if (isWindows) mutex = yield* acquireStrataMutex($, signal)
    signal.throwIfAborted()
    if (r.harness === 'local') {
      await refreshAccounts($)
      if (fallbackUntil('local') > Date.now()) throw new Error('Local is exhausted.')
      yield* ensureStrata($, signal)
    }
    const run = yield* runCopilot($, r, task, signal, onThread)
    if (r.harness === 'local' && !signal.aborted) {
      const quotaError = quotaErrorOf('local', run)
      const now = Date.now()
      if (quotaError) await markFallbackExhausted($, 'local', resetTime(quotaError, now) ?? now + EXHAUSTION_FALLBACK_MS)
    }
    return run
  } finally {
    if (mutex) await $.process.close({ token: mutex }).catch(() => {})
    if (acquired || !previous) finish()
    else void previous.then(finish)
  }
}

async function* runProcess(
  $: EngineInterface, harness: Harness, request: ProcessSpawnRequest, signal: AbortSignal,
  onEvent: (ev: any, run: HarnessRun) => Progress | void,
): AsyncGenerator<string, HarnessRun, void> {
  const run: HarnessRun = { answer: '', files: [], commands: 0, errors: [], exitCode: null, stderrTail: '', isComplete: false }
  if (signal.aborted) return run
  const startedAt = Date.now()
  let activity = 'starting'
  const notes: string[] = []
  let buffer = ''
  const handleLine = (line: string) => {
    if (!line.trim()) return
    let ev: any
    try { ev = JSON.parse(line) } catch { return }
    if (typeof ev?.type !== 'string' && typeof ev?.event !== 'string') return
    const progress = onEvent(ev, run)
    if (progress?.activity) activity = progress.activity
    if (progress?.note) notes.push(progress.note)
  }
  const progress = () => {
    const minutes = Math.floor((Date.now() - startedAt) / 60000)
    return `${harnessName(harness)} working · ${minutes} min · ${run.commands} commands · ${run.files.length} files · ${activity}`
  }

  // The engine gives up on a subagent whose response stream is silent for
  // 10 minutes, and a run can be quiet far longer (a long test suite,
  // deep reasoning). A tick each minute, run outside this hook's budget,
  // wakes the loop to stream a progress line as thinking. The tick re-arms
  // clock.after rather than using clock.every: a hot reload of the mod stops
  // every timers while this generator runs on, and the engine then cuts the
  // agent off ten minutes later. Harness output also streams a progress line
  // once a minute, so an active run stays alive even without ticks.
  let wake: ((reason: 'tick' | 'abort') => void) | undefined
  const nextTick = () => new Promise<'tick' | 'abort'>(res => { wake = res })
  let tick = nextTick()
  let lastProgressAt = startedAt
  let isStopped = false
  let timer: { cancel: () => void } | undefined
  const arm = () => {
    if (isStopped) return
    timer = $.clock.after(HEARTBEAT_MS, () => {
      arm()
      wake?.('tick')
    })
  }
  arm()
  const abort = () => wake?.('abort')
  signal.addEventListener('abort', abort, { once: true })
  const isProgressDue = () => Date.now() - lastProgressAt >= progressGapMs
  const progressLine = () => {
    lastProgressAt = Date.now()
    return progress()
  }

  let stream: ReturnType<EngineInterface['process']['spawn']> | undefined
  let isDone = false
  try {
    const launchFailed = (error: unknown) => new LaunchFailed(error instanceof Error ? error.message : String(error))
    try {
      stream = $.process.spawn(request)
    } catch (error) {
      throw launchFailed(error)
    }
    let pull = stream.next().catch(error => { throw launchFailed(error) })
    while (!signal.aborted) {
      const won = await Promise.race([pull.then(step => ({ step })), tick])
      if (won === 'abort') break
      if (won === 'tick') {
        tick = nextTick()
        yield progressLine()
        continue
      }
      if (won.step.done) { isDone = true; break }
      pull = stream.next()
      const chunk = won.step.value
      if (chunk.stream === 'stderr') {
        const stderr = run.stderrTail + chunk.text
        if (harness === 'codex' && USAGE_LIMIT.test(stderr)) run.usageLimitStderr = true
        run.stderrTail = stderr.slice(-2000)
      } else {
        buffer += chunk.text
        const parts = buffer.split('\n')
        buffer = parts.pop() ?? ''
        for (const line of parts) handleLine(line)
        while (notes.length) {
          lastProgressAt = Date.now()
          yield notes.shift() as string
        }
      }
      if (isProgressDue()) yield progressLine()
    }
  } finally {
    isStopped = true
    timer?.cancel()
    signal.removeEventListener('abort', abort)
    if (stream && !isDone) await stream.return(undefined as never).catch(() => {})
  }
  handleLine(buffer)
  const ended = isDone && stream ? await stream.result.catch(() => null) : null
  run.exitCode ??= ended?.code ?? null
  debug($, { ev: `${harness}.end`, threadId: run.threadId, exit: run.exitCode, answer: clip(run.answer), errors: run.errors, stderr: clip(run.stderrTail) })
  return run
}

const formatAnswer = (r: Routed, run: HarnessRun) => {
  const name = harnessName(r.harness)
  if (!run.isComplete && run.answer) {
    return `${name} was cut off before it finished. Its last message:
${run.answer}`
  }
  if (!run.answer) {
    const why = [...run.errors, run.stderrTail.trim()].filter(Boolean).join('\n') || `${r.harness} exited with code ${run.exitCode}`
    const hint = r.harness === 'codex' && /\b401\b|not logged in|login/i.test(why) ? '\nRun `codex login` to authenticate the Codex CLI.' : ''
    return `${name} subagent failed to produce an answer.\n${why}${hint}`
  }
  if (r.isWorkflow || r.harness === 'antigravity') return run.answer
  const session = sessionFieldOf(r.harness).toLowerCase()
  const meta = [`${session} ${run.threadId ?? '?'}`, `${run.commands} commands`]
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

// Built from the settings, so it names only the routes and fallbacks this session has.
const nativeGuide = () => {
  const { accounts, fallbackOrder, nativeFallback, claudeFallbackModel } = routingSettings
  const local = !!gatewayUrl || fallbackOrder.includes('local')
  const names = [...(accounts.length ? ['Codex'] : []), ...fallbackOrder.filter(harness => harness !== 'local').map(harnessName)]
  const spent = names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names.at(-1)} are` : `${names[0]} is`
  const when = names.length ? `When ${spent} out of usage` : 'With Codex turned off in the settings'
  return [
    '# Subagents in this session',
    'Besides the Codex models, `[model: sonnet]` (or another Claude model) runs a subagent in this Claude Code session' +
      (gatewayUrl ? ', and `[model: local]` runs it on the local model on this PC: free, fast, and more error-prone.' : '.'),
    ...(nativeFallback ? [`${when}, ` + (local
      ? `code-writing subagents run on ${claudeFallbackModel} and read-only ones on the local model.`
      : `subagents run on ${claudeFallbackModel}.`)] : []),
    ...(local ? [
      'Keep larger code changes on Codex or Claude, and give the local model only mechanical edits that tests or a build will check. ' +
        'Give local subagents small, checkable tasks with complete instructions: the exact files, commands and expected result, ' +
        'what to leave alone, and every decision already made. They follow a prompt closely but do not fill gaps or guess intent. ' +
        'Check their work yourself (read the diff, rerun the checks) before you rely on it.',
    ] : []),
  ].join('\n\n')
}

type FileSettings = {
  values: Map<SettingName, string>
  accountSettings?: Pick<RoutingSettings, 'accounts' | 'resetAccounts' | 'accountConfigError'>
}

type SettingName =
  | 'CODEX_SUBAGENTS'
  | 'CODEX_SUBAGENTS_SANDBOX'
  | 'CODEX_SUBAGENTS_MODEL'
  | 'CODEX_SUBAGENTS_EFFORT'
  | 'CODEX_SUBAGENTS_CLEAN'
  | 'CODEX_SUBAGENTS_ACCOUNTS'
  | 'CODEX_SUBAGENTS_RESET_ACCOUNTS'
  | 'CODEX_SUBAGENTS_FALLBACK'
  | 'CODEX_SUBAGENTS_COPILOT_MODEL'
  | 'CODEX_SUBAGENTS_CLAUDE_MODEL'
  | 'CODEX_SUBAGENTS_CLAUDE_CHAIN'

// Each $.env.get call keeps a literal name so the hook loader can list read variables.
const envSetting = ($: EngineInterface, name: SettingName) => {
  switch (name) {
    case 'CODEX_SUBAGENTS': return $.env.get('CODEX_SUBAGENTS')
    case 'CODEX_SUBAGENTS_SANDBOX': return $.env.get('CODEX_SUBAGENTS_SANDBOX')
    case 'CODEX_SUBAGENTS_MODEL': return $.env.get('CODEX_SUBAGENTS_MODEL')
    case 'CODEX_SUBAGENTS_EFFORT': return $.env.get('CODEX_SUBAGENTS_EFFORT')
    case 'CODEX_SUBAGENTS_CLEAN': return $.env.get('CODEX_SUBAGENTS_CLEAN')
    case 'CODEX_SUBAGENTS_ACCOUNTS': return $.env.get('CODEX_SUBAGENTS_ACCOUNTS')
    case 'CODEX_SUBAGENTS_RESET_ACCOUNTS': return $.env.get('CODEX_SUBAGENTS_RESET_ACCOUNTS')
    case 'CODEX_SUBAGENTS_FALLBACK': return $.env.get('CODEX_SUBAGENTS_FALLBACK')
    case 'CODEX_SUBAGENTS_COPILOT_MODEL': return $.env.get('CODEX_SUBAGENTS_COPILOT_MODEL')
    case 'CODEX_SUBAGENTS_CLAUDE_MODEL': return $.env.get('CODEX_SUBAGENTS_CLAUDE_MODEL')
    case 'CODEX_SUBAGENTS_CLAUDE_CHAIN': return $.env.get('CODEX_SUBAGENTS_CLAUDE_CHAIN')
  }
}

const setting = ($: EngineInterface, file: FileSettings, name: SettingName) =>
  file.values.get(name) ?? envSetting($, name)

const isSettingsObject = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value)

const isSettingsEntry = (value: unknown): value is Record<string, unknown> =>
  isSettingsObject(value) && (value.off === undefined || typeof value.off === 'boolean')

const warnedSettingsFiles = new Set<string>()
const warnedSandboxModes = new Set<string>()
let settingsText: string | undefined
let settingsQueue = Promise.resolve()

function parseSettingsFile($: EngineInterface, path: string, text: string | undefined): FileSettings {
  const file: FileSettings = { values: new Map() }
  if (text === undefined) return file
  const warn = (problem: string) => {
    if (warnedSettingsFiles.has(text)) return
    warnedSettingsFiles.add(text)
    $.ui.toast(`${path}: ${problem}`)
  }
  let config: unknown
  try { config = JSON.parse(text.replace(/^\uFEFF/, '')) }
  catch { warn('Invalid JSON.'); return file }
  if (!isSettingsObject(config)) {
    warn('Expected a JSON object.')
    return file
  }
  if ('version' in config && config.version !== 1) {
    warn('Expected settings version 1.')
    return file
  }

  const ignored: string[] = []
  const stringSetting = (source: Record<string, unknown>, key: string, name: SettingName, label = key) => {
    if (!(key in source)) return
    const value = source[key]
    if (typeof value === 'string') file.values.set(name, value)
    else ignored.push(label)
  }
  const booleanSetting = (source: Record<string, unknown>, key: string, name: SettingName, on: string, off: string, label = key) => {
    if (!(key in source)) return
    const value = source[key]
    if (typeof value === 'boolean') file.values.set(name, value ? on : off)
    else ignored.push(label)
  }
  booleanSetting(config, 'enabled', 'CODEX_SUBAGENTS', 'on', 'off')
  stringSetting(config, 'sandbox', 'CODEX_SUBAGENTS_SANDBOX')
  if (isSettingsObject(config.codex)) {
    const codex = config.codex
    stringSetting(codex, 'model', 'CODEX_SUBAGENTS_MODEL', 'codex.model')
    stringSetting(codex, 'effort', 'CODEX_SUBAGENTS_EFFORT', 'codex.effort')
    booleanSetting(codex, 'clean', 'CODEX_SUBAGENTS_CLEAN', '1', '0', 'codex.clean')
    if ('accounts' in codex) {
      const entries: unknown = codex.accounts
      if (Array.isArray(entries) && entries.every((entry): entry is { name: string; home: string; off?: boolean; resets?: boolean } =>
        isSettingsEntry(entry) && typeof entry.name === 'string' && !!entry.name.trim() && !/[=\r\n\u2028\u2029]/.test(entry.name) &&
        typeof entry.home === 'string' && !!entry.home.trim() && (entry.resets === undefined || typeof entry.resets === 'boolean')) &&
        new Set(entries.map(entry => entry.name.trim().toLowerCase())).size === entries.length) {
        const enabled = entries.filter(entry => !entry.off)
        // Keep homes and names intact when they contain separators used by the environment syntax.
        file.accountSettings = {
          accounts: enabled.map(({ name, home }) => ({ name: name.trim(), home: home.trim() })),
          resetAccounts: enabled.filter(entry => entry.resets).map(entry => entry.name.trim()),
        }
      } else ignored.push('codex.accounts')
    }
  } else if ('codex' in config) ignored.push('codex')

  if ('fallback' in config) {
    const entries: unknown = config.fallback
    if (Array.isArray(entries) && entries.every((entry): entry is { id: string; off?: boolean; model?: string } =>
      isSettingsEntry(entry) && typeof entry.id === 'string' && (isFallbackHarness(entry.id) || entry.id === 'claude') &&
      (entry.model === undefined || typeof entry.model === 'string'))) {
      const enabled = entries.filter(entry => !entry.off)
      file.values.set('CODEX_SUBAGENTS_FALLBACK', enabled.map(entry => entry.id).join(','))
      const fallbackModels: readonly [FallbackHarness | 'claude', SettingName][] = [
        ['copilot', 'CODEX_SUBAGENTS_COPILOT_MODEL'],
        ['claude', 'CODEX_SUBAGENTS_CLAUDE_MODEL'],
      ]
      for (const [id, name] of fallbackModels) {
        const model = enabled.find(entry => entry.id === id && entry.model !== undefined)?.model
        if (model !== undefined) file.values.set(name, model)
      }
    } else ignored.push('fallback')
  }

  if ('claudeChain' in config) {
    const entries: unknown = config.claudeChain
    if (Array.isArray(entries) && entries.every((entry): entry is { model: string; off?: boolean } =>
      isSettingsEntry(entry) && typeof entry.model === 'string' && !!entry.model.trim())) {
      file.values.set('CODEX_SUBAGENTS_CLAUDE_CHAIN', entries.filter(entry => !entry.off).map(entry => entry.model).join(',') || 'off')
    } else ignored.push('claudeChain')
  }
  if (ignored.length) warn(`Ignored invalid settings: ${ignored.join(', ')}.`)
  return file
}

async function applySettings($: EngineInterface, path: string, text: string | undefined) {
  const file = parseSettingsFile($, path, text)
  const enabled = (await setting($, file, 'CODEX_SUBAGENTS')) !== 'off'
  const chain = parseClaudeChain(await setting($, file, 'CODEX_SUBAGENTS_CLAUDE_CHAIN'))
  const pinned = await readPinned($, file)
  const mode = (await setting($, file, 'CODEX_SUBAGENTS_SANDBOX'))?.trim()
  const writeMode = mode === 'full-access' || mode === 'bypass' || mode === 'danger-full-access' ? 'full-access'
    : mode === 'read-only' ? 'read-only' : 'workspace-write'
  if (mode !== undefined && !['workspace-write', 'full-access', 'bypass', 'danger-full-access', 'read-only'].includes(mode) &&
      !warnedSandboxModes.has(mode)) {
    warnedSandboxModes.add(mode)
    $.ui.toast(`Unknown CODEX_SUBAGENTS_SANDBOX value ${JSON.stringify(mode)}; falling back to workspace-write.`)
    debug($, { ev: 'sandbox.fallback', value: mode, fallback: 'workspace-write' })
  }
  const cleanCodex = (await setting($, file, 'CODEX_SUBAGENTS_CLEAN')) !== '0'
  const accountSettings = await configureAccounts($, file)
  const fallbackSettings = await configureFallbacks($, file)
  const modelDefaults = async (home: string | undefined) => {
    const config = await readCodexModel($, home)
    return { model: pinned.model || config.model, effort: pinned.effort || config.effort }
  }
  const codexModel = await modelDefaults(inheritedCodexHome)
  const codexModelsByAccount = new Map(await Promise.all(accountSettings.accounts.filter(account => account.home).map(async account =>
    [account.name, await modelDefaults(account.home)] as const)))
  routingSettings = { pinned, writeMode, cleanCodex, ...accountSettings, ...fallbackSettings, codexModel, codexModelsByAccount }
  claudeChain = chain
  isEnabled = enabled
}

function refreshSettings($: EngineInterface, initial = false) {
  // Serialize application so concurrent spawns cannot overwrite newer settings with an older read.
  const refresh = settingsQueue.then(async () => {
    const path = configDir ? `${configDir}/codex-subagents/config.json` : ''
    let text: string | undefined
    if (path) {
      try { text = await $.fs.read(path) }
      catch (error) {
        if (!/ENOENT|not found/i.test(String(error))) {
          debug($, { ev: 'settings.readFailed', path, error: clip(String(error)) })
          if (!initial) return
        }
      }
    }
    if (!initial && text === settingsText) return
    await applySettings($, path, text)
    settingsText = text
    if (!initial) {
      debug($, { ev: 'settings.reapplied', path, isEnabled })
      $.ui.invalidate('ui.render')
    }
  })
  settingsQueue = refresh.catch(() => {})
  return refresh
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    const started = await next(e)
    const debugOn = await $.env.get('CODEX_SUBAGENTS_DEBUG')
    const home = (await $.env.get('USERPROFILE')) ?? (await $.env.get('HOME'))
    sessionCwd = started.cwd
    configDir = (await $.env.get('CLAUDE_CONFIG_DIR')) ?? (home ? `${home}/.claude` : '')
    definitionCache.clear()
    unknownModels.clear()
    profileWarnings.clear()
    warnedSettingsFiles.clear()
    warnedSandboxModes.clear()
    const gapSetting = (await $.env.get('CODEX_SUBAGENTS_PROGRESS_MS'))?.trim()
    const gap = gapSetting ? Number(gapSetting) : NaN
    progressGapMs = Number.isFinite(gap) && gap >= 0 ? gap : HEARTBEAT_MS
    debugPath = debugOn === '1' && home ? `${home}/.claude/codex-subagents-debug.jsonl` : undefined
    reportDir = home ? `${home}/.claude/codex-subagents/reports` : undefined
    claudeLimitsPath = home ? `${home}/.claude/codex-subagents/claude-limits.json` : undefined
    claudeLimitsReadAt = 0
    tasksDir = home ? `${home}/.claude/codex-subagents/tasks` : undefined
    codexBin = await resolveCodex($)
    copilotBin = await resolveCopilot($)
    gatewayUrl = await detectGateway($)
    localAppData = await $.env.get('LOCALAPPDATA')
    isWindows = (await $.env.get('OS')) === 'Windows_NT'
    antigravityBin = await resolveAntigravity($)
    inheritedCodexHome = (await $.env.get('CODEX_HOME')) || (home ? `${home}/.codex` : undefined)
    accountsPath = home ? `${home}/.claude/codex-subagents/accounts.json` : undefined
    accountState = new Map()
    rateLimitProbes = new WeakMap()
    await refreshAccounts($)
    modelLevels = await readModelLevels($, home)
    copilotModels = await readCopilotModels($, home)
    await refreshSettings($, true)
    const { codexModel } = routingSettings
    debug($, { ev: 'session.start', codexBin, copilotBin, codexModel, modelLevels: modelLevels.get(codexModel.model.toLowerCase()) ?? [], isEnabled })
    return started
  })

  // Record every real subagent spawn so its steps can be routed.
  on('agent.spawn', async ($, e, next) => {
    if (!e.resume) await refreshSettings($)
    // A resumed loop may step before next resolves; its restriction must be
    // in place before the engine wakes it, even when we already know its id.
    const resumed = e.resume ? routed.get(e.resume.agentId) : undefined
    if (!isEnabled && !resumed && !(e.resume && native.has(e.resume.agentId))) {
      agentCallIsolation.delete(e.tool_use_id)
      agentCallEffort.delete(e.tool_use_id)
      return next(e)
    }
    const settings = resumed?.settings ?? routingSettings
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
      const tagged = readRoutingTags(e.prompt)
      const nativeModel = e.resume ? undefined : findNativeModel(tagged.model)
      const selected = nativeModel ? undefined : findTaggedModel(tagged.model)
      const name = nativeModel ? nativeName(nativeModel) : harnessName(selected?.harness)
      const isLabelled = !e.workflow && !e.resume && !e.isTeammate && !e.description.startsWith(`${name} · `)
      // The Claude Code loop runs a native agent on its prompt without the tags.
      const spawning = nativeModel ? { ...e, prompt: tagged.text.trimStart() } : e
      const result = await next(isLabelled ? { ...spawning, description: `${name} · ${e.description}` } : spawning)
      const id = result.agentId ?? e.resume?.agentId
      if (id && !result.deny && nativeModel) {
        const route: NativeRoute = { model: nativeModel, effort: tagged.effort }
        native.set(id, route)
        await saveNativeReport($, id, route, e.description, e.subagentType, e.cwd ?? await $.session.cwd(), tagged.text.trimStart())
        debug($, { ev: 'agent.spawn.native', id, model: nativeModel, effort: tagged.effort })
        return result
      }
      if (id && e.resume && (native.has(id) || await restoreNative($, id))) return result
      debug($, {
        ev: 'agent.spawn', id, tool_use_id: e.tool_use_id ?? null, callEffort: agentCallEffort.get(e.tool_use_id), type: e.subagentType,
        workflow: e.workflow, resume: e.resume,
        fork: e.fork, teammate: e.isTeammate, cwd: e.cwd, mode: e.permissionMode, prompt: clip(e.prompt, 200), deny: result.deny,
      })
      // A resumed agent this process has not seen (the session restarted, the
      // mod reloaded): pick up its thread or session from its report.
      let restoreError: string | undefined
      let restored: Routed | undefined
      if (id && !result.deny && !routed.has(id) && e.resume) {
        try { restored = await restoreFromReport($, id, settings) }
        catch (error) { restoreError = String(error) }
      }
      if (restored) routed.set(restored.id, restored)
      if (id && !result.deny && !routed.has(id)) {
        if (tagged.model && !selected) warnUnknownModel($, tagged.model)
        const callEffort = e.workflow ? undefined : agentCallEffort.get(e.tool_use_id)
        agentCallEffort.delete(e.tool_use_id)
        routed.set(id, {
          id,
          harness: selected?.harness ?? 'codex',
          settings,
          description: e.description,
          agentType: e.workflow ? 'workflow-agent' : e.subagentType,
          isReadOnly: READ_ONLY_TYPES.has(e.subagentType) || e.permissionMode === 'plan' || settings.writeMode === 'read-only' || definitionReader,
          isWorkflow: e.workflow !== undefined,
          cwd: e.cwd ?? (await $.session.cwd()),
          isolation: agentCallIsolation.get(e.tool_use_id),
          initializationError: restoreError,
          prompt: tagged.text,
          model: selected?.model,
          effort: tagged.effort ?? callEffort,
          profile: tagged.profile === undefined ? undefined : selectProfile($, tagged.profile),
          lastAnswer: '',
          corrections: 0,
          noTool: new Set(),
        })
      }
      const agent = id ? routed.get(id) : undefined
      if (agent && !result.deny) {
        if (e.workflow) {
          if (e.workflow.runId) rememberWorkflowAgent(workflowAgentsByRun, e.workflow.runId, agent.id)
          if (e.tool_use_id) rememberWorkflowAgent(workflowAgentsByCall, e.tool_use_id, agent.id)
        } else {
          agentsByCall.set(e.tool_use_id, agent.id)
        }
        agent.isReadOnly ||= e.permissionMode === 'plan' || agent.settings.writeMode === 'read-only' || definitionReader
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

  // The orchestrator learns the Claude Code routes and how to brief local agents.
  on('prompt.compose', async ($, e, next) => {
    const composed = await next(e)
    if (!isEnabled || !routingSettings.nativeFallback && !gatewayUrl || !e.tools.includes('Agent')) return composed
    return { sections: [...composed.sections, { id: 'subagents-on-codex:native-agents', text: nativeGuide(), scope: 'session' as const }] }
  })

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
    if (!id) return yield* claudeStep($, e, next)
    if (!routed.has(id) && inFlight.size) await Promise.all([...inFlight])
    if (!isEnabled && !routed.has(id) && !native.has(id)) return yield* claudeStep($, e, next)
    const nativeRoute = native.get(id) ?? (!routed.has(id) && !notCodex.has(id) && await restoreNative($, id) ? native.get(id) : undefined)
    if (nativeRoute) return yield* claudeStep($, nativeStep(e, nativeRoute), next)
    if (!routed.has(id) && !notCodex.has(id)) {
      // An agent whose state this copy of the mod lost (a reload) has its
      // report, written at spawn. A loop with none was never routed here: the
      // engine's own forks, skills with context: fork, an agent from before the
      // mod was on. Those pass through.
      try {
        const restored = await restoreFromReport($, id)
        if (restored) routed.set(id, restored)
        else notCodex.add(id)
      } catch (error) {
        // A report that exists but cannot be read must not send a routed agent to Claude.
        routed.set(id, {
          id, harness: 'codex', settings: routingSettings, description: id, agentType: 'general-purpose', isReadOnly: true,
          isWorkflow: false, cwd: sessionCwd, prompt: '', lastAnswer: '', profile: STANDARD_PROFILE,
          corrections: 0, noTool: new Set(), initializationError: String(error),
        })
      }
    }
    const r = routed.get(id)
    if (!r) {
      debug($, { ev: 'turn.step.passthrough', agentId: id, index: e.index })
      return yield* claudeStep($, e, next)
    }
    debug($, { ev: 'turn.step', agentId: id, index: e.index, turnId: e.turnId, effort: e.effort, sessionEffort, pending: r.pending })

    // Progress streams as one thinking block (shown, not recorded);
    // the answer or delivery call follows it as the next block.
    let block = 0
    const execute = async function* (task: string): AsyncGenerator<TurnStepChunk, string, void> {
      if (r.initializationError) throw new Error(r.initializationError)
      r.fallbackFailure = undefined
      // Check at the point of creating a thread, including late engine nudges
      // and retries of an agent whose previous attempt never started the CLI.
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
      // The engine can provide the actual working directory after spawn.
      r.profile ??= await profileFromDirectory($, r.cwd)
      $.ui.invalidate('ui.render')
      saveReport($, r, 'running')
      const onThread = () => saveReport($, r, 'running')
      const run = r.harness === 'codex' ? runCodexWithAccounts($, r, task, next.signal, onThread)
        : r.fallback ? runFallbacks($, r, task, next.signal, onThread)
          : runCopilotTurn($, r, task, next.signal, onThread)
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
        // A later message can change model and effort within the same harness.
        const started = turnText.get(e.turnId)
        const woke = r.threadId || r.fallback || r.isWorkflow && started?.trim() ? started : undefined
        const tagged = woke ? readRoutingTags(woke) : undefined
        if (tagged?.profile !== undefined) {
          if (r.threadId || r.fallback) {
            $.ui.toast(`Ignoring [profile: …] on a follow-up; keeping profile ${r.profile ?? STANDARD_PROFILE}`)
          } else {
            r.profile = selectProfile($, tagged.profile)
          }
        }
        if (tagged?.model) {
          const selected = selectTaggedModel($, tagged.model, r.threadId ? r : undefined)
          if (selected) {
            if (r.fallback || r.threadId && selected.harness !== r.harness) {
              const model = modelOf(r) || 'Codex config'
              const warning = r.fallback ? 'Cannot replace the fallback model mid-session' : 'Cannot switch an agent between Codex and Copilot mid-session'
              $.ui.toast(`${warning}; keeping ${model}.`)
              debug($, { ev: 'harness.switch.ignored', id, harness: r.harness, requested: selected.harness, model })
            } else {
              r.harness = selected.harness
              r.model = selected.model
            }
          } else if (!r.fallback && (!r.threadId || r.harness === 'codex')) {
            r.harness = 'codex'
            r.model = undefined
          }
        }
        if (tagged?.effort) r.effort = tagged.effort
        $.ui.invalidate('ui.render')
        if (!r.threadId && !r.fallback && r.isWorkflow && tagged) r.prompt = tagged.text
        plan = deliver(yield* execute(tagged ? tagged.text : r.prompt))
      } else if (r.pending) {
        // The step after one of our delivery calls: how did it go?
        const p = r.pending
        r.pending = undefined
        const outcome = outcomes.get(p.id) ?? (await readToolResult($, id, p.id))
        outcomes.delete(p.id)
        debug($, { ev: 'tool.outcome', tool: p.tool, outcome: outcome && { ...outcome, text: clip(outcome.text, 800) } })
        if (outcome && !outcome.isError) {
          plan = text(r.fallbackFailure ?? r.lastAnswer)
        } else if (!outcome || /no such tool|not available|unknown tool/i.test(outcome.text)) {
          r.noTool.add(p.tool)
          plan = text(r.fallbackFailure ?? r.lastAnswer)
        } else if (p.tool === 'StructuredOutput' && r.corrections < MAX_SCHEMA_CORRECTIONS) {
          r.corrections++
          const fixed = yield* execute(schemaCorrection(outcome.text))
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
          let json = rememberJson(r.lastAnswer) ?? (r.corrections >= MAX_SCHEMA_CORRECTIONS ? r.lastJson : undefined)
          if (json === undefined && r.corrections < MAX_SCHEMA_CORRECTIONS) {
            r.corrections++
            r.lastAnswer = yield* execute('Return the result of your work as a single JSON object only, nothing else.')
            json = rememberJson(r.lastAnswer)
          }
          plan = json !== undefined ? call('StructuredOutput', json) : text(r.lastAnswer)
        } else if (/SubagentHandback/.test(nudge)) {
          r.noTool.delete('SubagentHandback')
          plan = call('SubagentHandback', { message: r.fallbackFailure ?? r.lastAnswer })
        } else {
          plan = deliver(yield* execute(nudge))
        }
      }
    } catch (error) {
      if (next.signal.aborted) return
      if (error instanceof AccountsExhausted && r.settings.nativeFallback && e.index === 0 && !r.isWorkflow) {
        const route = nativeFallbackRoute(r)
        routed.delete(id)
        native.set(id, route)
        await saveNativeReport($, id, route, r.description, r.agentType, r.cwd, r.prompt, error.message)
        debug($, { ev: 'native.fallback', id, model: route.model, why: clip(error.message) })
        $.ui.invalidate('ui.render')
        return yield* claudeStep($, nativeStep(e, route), next)
      }
      const why = error instanceof Error ? error.message : String(error)
      const answer = error instanceof AccountsExhausted || r.settings.accountConfigError === why ? `Codex subagent failed: ${why}`
        : !(error instanceof LaunchFailed) ? `${harnessName(r.harness)} subagent failed: ${why}`
          : r.harness === 'copilot' ? `Copilot subagent failed: ${why}\nInstall GitHub Copilot CLI or set CODEX_SUBAGENTS_COPILOT_BIN to its executable.`
            : r.harness === 'codex' ? `Codex subagent failed: ${why}\nInstall the Codex CLI and run \`codex login\`, or set CODEX_SUBAGENTS_BIN to its executable.`
              : `${harnessName(r.harness)} subagent failed: ${why}`
      debug($, { ev: `${r.harness}.failure`, id, error: why })
      if (error instanceof AccountsExhausted) {
        r.lastAnswer = error.previousAnswer ?? r.lastAnswer
        r.fallbackFailure = answer
        await saveReport($, r, 'failed')
        plan = r.isWorkflow || r.noTool.has('SubagentHandback') ? text(answer) : call('SubagentHandback', { message: answer })
      } else {
        saveReport($, r, 'failed', answer)
        plan = deliver(answer)
      }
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

  on('tool.call', async ($, e, next) => {
    if (e.tool === 'Agent') {
      const level = e.effort
      if (level) agentCallEffort.set(e.tool_use_id, level)
      if (e.isolation) agentCallIsolation.set(e.tool_use_id, e.isolation)
    }
    if (e.tool === 'Workflow') {
      const result = await next(e)
      if (isEnabled && result.deny === undefined && (result as { isError?: boolean }).isError !== true) {
        const text = (result as { text?: string }).text ??
          (typeof result.result === 'string' ? result.result : JSON.stringify(result.result)) ?? ''
        const runId = /\bwf_[a-z0-9-]{6,}(?![\w-])/.exec(text)?.[0]
        if (runId && workflowRunByCall.get(e.tool_use_id) !== runId) {
          workflowRunByCall.set(e.tool_use_id, runId)
          debug($, { ev: 'workflow.link', toolUseId: e.tool_use_id, runId })
          $.ui.invalidate('ui.render')
        }
      }
      return result
    }
    // Outcomes of the delivery calls this mod made, by tool_use_id.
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

  // A line under each Agent and Workflow row showing the routing.
  on('ui.render', { component: 'ToolUse' }, async ($, e, next) => {
    const tool = e.props.tool
    if (tool !== 'Agent' && tool !== 'Workflow') return next(e)
    const agentId = tool === 'Agent' ? agentsByCall.get(e.props.tool_use_id) : undefined
    const agent = agentId ? routed.get(agentId) : undefined
    if (!isEnabled && !agent) return next(e)
    const row = await next(e)
    const input = (e.props.input ?? {}) as { subagent_type?: string; effort?: string; prompt?: string }
    const tagged = !agent && tool === 'Agent' && typeof input.prompt === 'string' ? readRoutingTags(input.prompt) : undefined
    const label = tool === 'Workflow'
      ? workflowLabel(e.props.tool_use_id)
      : harnessLabel(agent ? agentSandbox(agent) : sandboxOf(READ_ONLY_TYPES.has(input.subagent_type ?? '')), agent ?? {
        ...findTaggedModel(tagged?.model),
        effort: tagged?.effort ?? input.effort,
        profile: tagged?.profile && PROFILE_NAME.test(tagged.profile) ? tagged.profile : undefined,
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
