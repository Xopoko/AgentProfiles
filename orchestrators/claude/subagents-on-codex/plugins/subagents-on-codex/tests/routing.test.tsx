import { expect, mock, test } from 'claude-code/testing'
import type { Engine, TestBody } from 'claude-code/testing'
import type { AgentInfo, AgentSpawnInput, ApiMessage, Child, ChildPiece, FsEntry, On, ProcessSpawnRequest, TurnStepChunk } from 'claude-code'

type Fixture = ReturnType<typeof fixture>
const normalize = (path: string) => path.replace(/\\/g, '/').replace(/\/$/, '')
const message = (role: 'user' | 'assistant', text: string): ApiMessage => ({ role, content: [{ type: 'text', text }] })
const option = (argv: readonly string[], name: string) => argv.includes(name) ? argv[argv.indexOf(name) + 1] : undefined
const providersJson = (...models: { id: string; provider: string }[]) => JSON.stringify({
  providers: [...new Set(models.map(model => model.provider))].map(name => ({
    name, type: 'openai', baseUrl: 'http://127.0.0.1:11434/v1',
  })),
  models,
})
const mainThread = '01234567-89ab-cdef-0123-456789abcdef'
const secondThread = '22222222-2222-2222-2222-222222222222'
const qwen = { id: 'qwen4', provider: 'strata', wireModel: 'local-model-35b' }
const conversation = 'ab012345-6789-4abc-8012-3456789abcde'
const geminiPrompt = (request: ProcessSpawnRequest) => JSON.parse(request.input ?? '').message.content as string

function fixture($: Engine, on: On) {
  // The kit has no host filesystem beneath its hooks. Keep every file in a
  // disposable filesystem under a unique system-temp path, including reports.
  const root = `C:/Windows/Temp/subagents-on-codex-${crypto.randomUUID()}`
  // On macOS and Linux this Windows-style root is not absolute, so the engine
  // resolves it against its own working directory before a hook sees it. Key
  // the fake filesystem from the root onwards so both forms match.
  const canon = (path: string) => {
    const p = normalize(path)
    const at = p.indexOf(root)
    return at > 0 ? p.slice(at) : p
  }
  const files = new Map<string, string>()
  const dirs = new Map<string, number>([[root, 1]])
  const versions = new Map<string, number>()
  const calls: ProcessSpawnRequest[] = []
  const spawns: AgentSpawnInput[] = []
  const toasts: string[] = []
  const messages = new Map<string, ApiMessage[]>()
  const agents: AgentInfo[] = []
  const readErrors = new Map<string, string>()
  const clock = mock.clock(on)
  let env: Record<string, string> = {}
  let agentId = 'agent-1'
  let closed = 0
  let fallthrough = 0
  const engineSteps: { model: string; effort?: unknown }[] = []
  // Models whose engine step the API refuses, and those whose probe says the usage is spent.
  const refusedModels = new Set<string>()
  const spentModels = new Set<string>()
  const probes: string[] = []
  let gatewayUp = false
  let outputs = ['done']
  let copilotEvents: object[] | ((request: ProcessSpawnRequest) => object[] | undefined) | undefined
  let geminiEvents: object[] | undefined
  let geminiUsage = ''
  let strataHealth = () => true
  const supportCalls: string[][] = []
  let strataMutex: { waits: number } | undefined
  let mutexWaits = 0
  let mutexCloses = 0
  let beforeCopilotExit: (() => Promise<void>) | undefined
  let stderr = ''
  let featureList: string | null = ''
  const featureCalls: string[] = []
  let codexFailure: ((request: ProcessSpawnRequest) => { event?: object; stderr?: string } | undefined) | undefined
  const rpcCalls: { home: string; method: string; params?: unknown }[] = []
  let rpcChild: { home: string; ready: boolean; pieces: ChildPiece[] } | undefined
  let rpcHandler: (home: string, method: string) => object = () => ({})
  const rpcReply = (home: string, method: string, params: unknown) => {
    rpcCalls.push({ home, method, params })
    return rpcHandler(home, method)
  }
  let spawnError = false
  let partial = false
  let deliveryError = ''
  let workflowResult: { result: unknown; text?: string } = { result: {} }
  let spawnStarted: (() => Promise<void>) | undefined
  let beforeRead: ((path: string) => Promise<void>) | undefined
  const put = (path: string, text: string) => {
    const p = canon(path)
    expect(p.startsWith(root + '/')).toBe(true)
    files.set(p, text)
    versions.set(p, (versions.get(p) ?? 0) + 1)
    let parent = p.slice(0, p.lastIndexOf('/'))
    while (parent.startsWith(root)) {
      if (!dirs.has(parent)) dirs.set(parent, 1)
      parent = parent.slice(0, parent.lastIndexOf('/'))
    }
  }
  on('env.get', (_, e) => ({ value: env[e.name] }))
  on('fs.read', async (_, e) => {
    const path = canon(e.path)
    await beforeRead?.(path)
    if (readErrors.has(path)) return { deny: readErrors.get(path) as string }
    return files.has(path) ? { value: files.get(path) as string } : { deny: `ENOENT: ${e.path}` }
  })
  on('fs.write', (_, e) => {
    const path = canon(e.path)
    const version = versions.get(path) ?? 0
    if (e.ifVersion !== undefined && e.ifVersion !== version) return { value: { isSet: false, version } }
    put(path, e.text)
    return { value: e.ifVersion === undefined ? undefined : { isSet: true, version: version + 1 } }
  })
  on('fs.exists', (_, e) => ({ value: files.has(canon(e.path)) || dirs.has(canon(e.path)) }))
  on('fs.list', (_, e) => {
    const dir = canon(e.path)
    const entries: FsEntry[] = []
    for (const [path, mtimeMs] of dirs) {
      if (path.slice(0, path.lastIndexOf('/')) === dir) entries.push({ name: path.slice(path.lastIndexOf('/') + 1), kind: 'dir', mtimeMs, size: 0, isLink: false })
    }
    for (const [path, text] of files) {
      if (path.slice(0, path.lastIndexOf('/')) === dir) entries.push({ name: path.slice(path.lastIndexOf('/') + 1), kind: 'file', mtimeMs: 1, size: text.length, isLink: false })
    }
    return { value: entries }
  })
  on('fs.stat', (_, e) => {
    const path = canon(e.path)
    if (!dirs.has(path) && !files.has(path)) return { deny: `ENOENT: ${e.path}` }
    return { value: { kind: dirs.has(path) ? 'dir' : 'file', mtimeMs: dirs.get(path) ?? 1, size: 0, isLink: false, version: versions.get(path) } }
  })
  on('ui.toast', (_, e) => { toasts.push(e.text); return { value: undefined } })
  on('session.cwd', () => ({ value: `${root}/project` }))
  on('session.messages', (_, e) => ({ value: messages.get(e.agentId ?? '') ?? [] }))
  on('agent.list', () => ({ value: agents }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('turn.start', (_, e) => ({ turnId: e.turnId }))
  on('agent.spawn', async (_, e) => {
    spawns.push(e)
    await spawnStarted?.()
    return { model: 'claude', agentId }
  })
  on('tool.call', (_, e) => {
    if (e.tool === 'Workflow') return workflowResult
    return deliveryError ? { deny: deliveryError } : { result: {} }
  })
  on('ui.render', { component: 'ToolUse' }, ($, e) => {
    const { Text } = $.ui.resolve(e)
    return <Text>engine</Text>
  })
  on('turn.step', async function* (_, e) {
    fallthrough++
    engineSteps.push({ model: e.model, effort: e.effort })
    // The engine's own error chunk cannot be made up here: a refused step ends empty.
    if (refusedModels.has(e.model)) {
      return { turnId: e.turnId, index: e.index, answer: '', toolUses: [], stopReason: null, usage: null }
    }
    return { turnId: e.turnId, index: e.index, answer: 'CLAUDE', toolUses: [], stopReason: 'end_turn', usage: null }
  })
  on('model.complete', (_, e) => {
    probes.push(e.model)
    const usage = { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }
    return { value: spentModels.has(e.model)
      ? { isAnswered: false as const, reason: 'api-error' as const, status: 429, error: 'rate_limit' as const, usage }
      : { isAnswered: true as const, text: '.', usage, model: e.model } }
  })
  on('prompt.compose', () => ({ sections: [{ id: 'intro', text: 'engine prompt', scope: 'shared' as const }] }))
  on('http.fetch', (_, e, next) => e.url === 'http://127.0.0.1:8796/gateway/health'
    ? { value: { status: gatewayUp ? 200 : 502, ok: gatewayUp, headers: {}, text: gatewayUp ? '{"ok": true}' : '' } }
    : next(e))
  on('process.run', (_, e) => {
    if (e.argv.slice(1).join(' ') === 'features list') {
      featureCalls.push(e.argv[0] ?? '')
      return { value: { stdout: featureList ?? '', stderr: '', exitCode: featureList === null ? 1 : 0, isStdoutTruncated: false, isStderrTruncated: false } }
    }
    const result = (stdout: string, exitCode = 0) => ({
      value: { stdout, stderr: '', exitCode, isStdoutTruncated: false, isStderrTruncated: false },
    })
    if (e.argv[0] === 'where.exe' && e.argv[1] === 'agy') return result('', 1)
    if (e.argv[1] === 'usage') {
      supportCalls.push([...e.argv])
      return result(geminiUsage)
    }
    if (e.argv[0] === 'curl') {
      expect(e.argv.at(-1)).toBe('http://127.0.0.1:8081/health')
      supportCalls.push([...e.argv])
      return result(JSON.stringify({ loaded: strataHealth() }))
    }
    if (e.argv[0] === 'pwsh') {
      supportCalls.push([...e.argv])
      return result('')
    }
    expect(e.argv).toEqual(['where.exe', 'copilot'])
    const shim = `${root}/VS Code/bin/copilot-shim/copilot`
    return { value: { stdout: `${shim}\r\n${shim}.exe\r\n`, stderr: '', exitCode: 0, isStdoutTruncated: false, isStderrTruncated: false } }
  })
  on('process.open', (_, e) => {
    if (e.argv[0] === 'pwsh') {
      expect(e.argv.slice(1, -1)).toEqual(['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command'])
      expect(e.argv.at(-1)).toContain('Local\\SubagentsOnCodexStrata8081')
      expect(strataMutex).toBeUndefined()
      const token = crypto.randomUUID() as Child
      strataMutex = { waits: mutexWaits }
      return { value: { token, pid: undefined } }
    }
    expect(e.argv.slice(1)).toEqual(['app-server'])
    expect(e.env?.CLAUDECODE).toBe('')
    const token = crypto.randomUUID() as Child
    expect(rpcChild).toBeUndefined()
    rpcChild = { home: e.env?.CODEX_HOME ?? '', ready: false, pieces: [] }
    return { value: { token, pid: undefined } }
  })
  on('process.send', (_, e) => {
    const child = rpcChild!
    const { id, method, params } = JSON.parse(e.text)
    if (method === 'initialized') {
      child.ready = true
      return { value: undefined }
    }
    let result: object
    if (method === 'initialize') {
      expect(params.clientInfo.name).toBe('subagents-on-codex')
      result = { userAgent: 'fake' }
    } else {
      expect(child.ready).toBe(true)
      result = rpcReply(child.home, method, params)
    }
    const jsonl = JSON.stringify({ id, result }) + '\r\n'
    child.pieces.push({ stream: 'stderr', text: 'server log' },
      { stream: 'stdout', text: jsonl.slice(0, 7) }, { stream: 'stdout', text: jsonl.slice(7) })
    return { value: undefined }
  })
  on('process.read', (_, e) => {
    if (e.subject.argv[0] !== 'pwsh') return { value: rpcChild!.pieces.shift() ?? { exit: { code: 1, signal: null } } }
    return { value: { stream: 'stdout', text: strataMutex!.waits-- > 0 ? 'waiting\r\n' : 'ready\r\n' } }
  })
  on('process.close', (_, e) => {
    if (e.subject.argv[0] === 'pwsh') {
      strataMutex = undefined
      mutexCloses++
    } else rpcChild = undefined
    return { value: undefined }
  })
  on('process.spawn', async function* (_, e) {
    calls.push(e.cwd === undefined ? e : { ...e, cwd: canon(e.cwd) })
    if (spawnError) throw new Error(`ENOENT: missing ${e.argv.includes('--output-format') ? 'Copilot' : 'Codex'} CLI`)
    try {
      if (option(e.argv, '--output-format') === 'stream-json') {
        const answer = outputs.length > 1 ? outputs.shift() as string : outputs[0] ?? ''
        const events = geminiEvents ?? [
          { event: 'init', conversation_id: conversation, init: { model: option(e.argv, '--model') } },
          { event: 'step_update', step_update: { step_type: 'agent_response', text_delta: 'draft' } },
          { event: 'result', result: { status: 'SUCCESS', conversation_id: conversation, response: answer } },
        ]
        const jsonl = events.map(event => JSON.stringify(event)).join('\r\n')
        yield { stream: 'stdout', text: jsonl.slice(0, 17) }
        yield { stream: 'stdout', text: jsonl.slice(17) }
        return { value: { code: 0, signal: null } }
      }
      if (option(e.argv, '--output-format') === 'json') {
        const answer = outputs.length > 1 ? outputs.shift() as string : outputs[0] ?? ''
        const events = (typeof copilotEvents === 'function' ? copilotEvents(e) : copilotEvents) ?? [
          { type: 'session.start' },
          { type: 'assistant.message', data: { content: answer } },
          { type: 'result', exitCode: 0 },
        ]
        // Split a line over chunks and leave the final line unterminated.
        const jsonl = events.map(event => JSON.stringify(event)).join('\r\n')
        yield { stream: 'stdout', text: jsonl.slice(0, 17) }
        yield { stream: 'stdout', text: jsonl.slice(17) }
        await beforeCopilotExit?.()
        return { value: { code: 0, signal: null } }
      }
      const thread = e.argv.includes('resume') ? e.argv.at(-2)
        : e.env?.CODEX_HOME?.endsWith('/second') ? secondThread : mainThread
      yield { stream: 'stdout', text: JSON.stringify({ type: 'thread.started', thread_id: thread }) + '\n' }
      const failure = codexFailure?.(e)
      if (failure) {
        if (failure.event) yield { stream: 'stdout', text: JSON.stringify(failure.event) + '\n' }
        if (failure.stderr) yield { stream: 'stderr', text: failure.stderr }
        return { value: { code: 1, signal: null } }
      }
      if (partial) yield { stream: 'stdout', text: '{"type":"item.started","item":{"type":"command_execution","command":"test"}}\n' }
      const answer = outputs.length > 1 ? outputs.shift() as string : outputs[0] ?? ''
      if (stderr) yield { stream: 'stderr', text: stderr }
      if (answer) yield { stream: 'stdout', text: JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: answer } }) + '\n' }
      yield { stream: 'stdout', text: '{"type":"turn.completed"}\n' }
      return { value: { code: stderr ? 1 : 0, signal: null } }
    } finally { closed++ }
  })
  const start = async (vars: Record<string, string> = {}) => {
    env = { HOME: root, USERPROFILE: root, CLAUDE_CONFIG_DIR: `${root}/config`, CODEX_SUBAGENTS_BIN: 'fake-codex', CODEX_SUBAGENTS_COPILOT_BIN: 'fake-copilot', ...vars }
    await $.session.start({ cwd: `${root}/project`, surface: 'desktop', isInteractive: false })
  }
  const spawn = async (input: Partial<AgentSpawnInput> = {}, id = 'agent-1') => {
    agentId = id
    return $.agent.spawn({ tool_use_id: 'call-1', prompt: 'task', description: 'test task', subagentType: 'general-purpose', provider: { plugin: 'engine', tier: 'core' }, parentModel: 'claude', background: false, fork: false, ...input })
  }
  const step = async (index = 0, id = 'agent-1', turnId = 'turn-1', effort?: 'low' | 'high') => {
    const stream = $.turn.step({ turnId, index, model: 'claude', messageCount: 1, agentId: id, effort })
    const chunks: TurnStepChunk[] = []
    while (true) {
      const part = await stream.next()
      if (part.done) return { chunks, result: part.value }
      chunks.push(part.value)
    }
  }
  // A step of the Claude Code loop on a given model: the main loop's, or an agent's.
  const modelStep = async (model: string, id?: string) => {
    const stream = $.turn.step({ turnId: 'turn-main', index: 0, model, messageCount: 1, agentId: id })
    const chunks: TurnStepChunk[] = []
    while (true) {
      const part = await stream.next()
      if (part.done) return { chunks, result: part.value }
      chunks.push(part.value)
    }
  }
  const outcome = async (chunks: TurnStepChunk[], error = '') => {
    const tool = chunks.find(c => c.kind === 'tool')
    if (tool?.kind !== 'tool') throw new Error('Expected a delivery tool')
    deliveryError = error
    // These two internal delivery tools are absent from the public tool union.
    const args = JSON.parse(chunks.filter(c => c.kind === 'input').map(c => c.json).join('')) as Record<string, unknown>
    await $.tool.call({ tool: tool.name, tool_use_id: tool.id, ...args } as Parameters<Engine['tool']['call']>[0])
    deliveryError = ''
  }
  const input = (chunks: TurnStepChunk[]) => JSON.parse(chunks.filter(c => c.kind === 'input').map(c => c.json).join('')) as Record<string, unknown>
  return {
    root, files, dirs, calls, spawns, toasts, messages, agents, readErrors, clock, put, start, spawn, step, outcome, input,
    featureCalls, rpcCalls, supportCalls, modelStep, refusedModels, spentModels, probes,
    get appServerOpen() { return rpcChild !== undefined },
    set featureList(v: string | null) { featureList = v },
    set codexFailure(v: typeof codexFailure) { codexFailure = v },
    set rpcHandler(v: typeof rpcHandler) { rpcHandler = v },
    report: (id = 'agent-1') => files.get(`${root}/.claude/codex-subagents/reports/${id}.md`) ?? '',
    set outputs(v: string[]) { outputs = v },
    set copilotEvents(v: typeof copilotEvents) { copilotEvents = v },
    set geminiEvents(v: typeof geminiEvents) { geminiEvents = v },
    set geminiUsage(v: string) { geminiUsage = v },
    set strataHealth(v: typeof strataHealth) { strataHealth = v },
    set mutexWaits(v: number) { mutexWaits = v },
    get mutexCloses() { return mutexCloses },
    set beforeCopilotExit(v: (() => Promise<void>) | undefined) { beforeCopilotExit = v },
    set stderr(v: string) { stderr = v },
    set spawnError(v: boolean) { spawnError = v },
    set partial(v: boolean) { partial = v },
    set workflowResult(v: typeof workflowResult) { workflowResult = v },
    set spawnStarted(v: (() => Promise<void>) | undefined) { spawnStarted = v },
    set beforeRead(v: ((path: string) => Promise<void>) | undefined) { beforeRead = v },
    get closed() { return closed },
    get fallthrough() { return fallthrough },
    engineSteps,
    set gatewayUp(v: boolean) { gatewayUp = v },
    cleanup() { files.clear(); dirs.clear(); messages.clear() },
  }
}

function check(name: string, body: ($: Engine, f: Fixture) => ReturnType<TestBody>) {
  test(name, async ($, on) => {
    const f = fixture($, on)
    try { await body($, f) } finally { f.cleanup() }
  })
}

const sandbox = (args: readonly string[], mode: string) => {
  expect(args).toContain(`sandbox_mode="${mode}"`)
  expect(args).toContain('approval_policy="never"')
  expect(args).not.toContain('--dangerously-bypass-approvals-and-sandbox')
}

async function rowLabel($: Engine, toolUseId: string, surface: 'terminal' | 'desktop', prompt?: string) {
  const ui = await $.ui.mount({
    plugin: 'subagents-on-codex', surface, component: 'ToolUse', requestId: toolUseId,
    props: { tool_use_id: toolUseId, tool: 'Agent', input: prompt ? { prompt } : {}, isRunning: false, isErrored: false, isInterrupted: false },
  })
  try { return (await ui.find({ type: 'Text', text: /Codex|Gemini|Copilot|Local/ }))?.text }
  finally { await ui.unmount() }
}

check('writers default to workspace-write and deliver SubagentHandback', async (_, f) => {
  await f.start()
  await f.spawn()
  const first = await f.step()
  const args = f.calls[0]!.argv
  sandbox(args, 'workspace-write')
  expect(args).toContain('-s')
  expect(args).not.toContain('-m')
  expect(args.some(a => a.startsWith('model_reasoning_effort='))).toBe(false)
  expect(first.result.toolUses[0]?.name).toBe('SubagentHandback')
  expect(f.input(first.chunks).message).toContain('done')
  await f.outcome(first.chunks)
  expect((await f.step(1)).result.answer).toContain('done')
  expect(f.calls.length).toBe(1)
  expect(f.report()).toContain('- Model: Codex config (default)\n')
  expect(f.report()).toContain('- Profile: standard\n')
  expect(f.report()).toContain('- Sandbox: workspace-write')
  expect(f.spawns[0]!.description).toBe('Codex · test task')
  expect((await f.step(0, 'engine-fork')).result.answer).toBe('CLAUDE')
  await f.start({ CODEX_SUBAGENTS: 'off' })
  await f.spawn({}, 'disabled')
  expect((await f.step(0, 'disabled')).result.answer).toBe('CLAUDE')
  expect(f.calls.length).toBe(1)
})

check('standard keeps the clean flags and caches the feature list across exec and resume', async ($, f) => {
  f.featureList = 'apps   stable   true\r\nplugins   removed   true\r\nhooks   under development   false\r\n' +
    'unknown_to_the_mod   stable   true\r\nprefer_mxc   under development   false\r\n'
  const bin = f.root + '/features-codex'
  await f.start({ CODEX_SUBAGENTS_BIN: bin })
  await f.spawn()
  await f.step()
  await $.turn.start({ agentId: 'agent-1', turnId: 'resume', text: 'continue' })
  await f.step(0, 'agent-1', 'resume')
  expect(f.featureCalls).toEqual([bin])
  expect(f.calls[1]!.argv).toContain('resume')
  for (const { argv } of f.calls) {
    expect(argv.flatMap((arg, index) => arg === '--disable' ? [argv[index + 1]] : [])).toEqual(['apps', 'hooks'])
    expect(argv).toContain('skills.include_instructions=false')
    expect(argv).toContain('mcp_servers={}')
    expect(argv).not.toContain('-p')
    expect(argv).not.toContain('prefer_mxc')
    expect(argv).not.toContain('suppress_unstable_features_warning=true')
  }
})

check('clean mode can be disabled and keeps config overrides when features list fails', async (_, f) => {
  f.featureList = 'apps stable true'
  await f.start({ CODEX_SUBAGENTS_CLEAN: '0' })
  await f.spawn({}, 'no-clean')
  await f.step(0, 'no-clean')
  expect(f.featureCalls).toEqual([])
  expect(f.calls[0]!.argv).not.toContain('--disable')
  expect(f.calls[0]!.argv).not.toContain('skills.include_instructions=false')
  expect(f.calls[0]!.argv).not.toContain('mcp_servers={}')

  f.featureList = null
  const bin = f.root + '/unreadable-features-codex'
  await f.start({ CODEX_SUBAGENTS_BIN: bin })
  await f.spawn({}, 'unreadable-features')
  await f.step(0, 'unreadable-features')
  expect(f.featureCalls).toEqual([bin])
  expect(f.calls[1]!.argv).not.toContain('--disable')
  expect(f.calls[1]!.argv).toContain('skills.include_instructions=false')
  expect(f.calls[1]!.argv).toContain('mcp_servers={}')
})

check('Windows uses the advertised sandbox flags on exec and resume even with clean mode off', async ($, f) => {
  f.featureList = 'prefer_mxc   under development   false\r\napps   stable   true\r\n'
  const bin = f.root + '/windows-codex'
  await f.start({ OS: 'Windows_NT', CODEX_SUBAGENTS_BIN: bin, CODEX_SUBAGENTS_CLEAN: '0' })
  await f.spawn({ subagentType: 'Explore' })
  await f.step()
  await $.turn.start({ agentId: 'agent-1', turnId: 'resume', text: 'continue' })
  await f.step(0, 'agent-1', 'resume')
  expect(f.featureCalls).toEqual([bin])
  expect(f.calls[1]!.argv).toContain('resume')
  for (const { argv } of f.calls) {
    expect(option(argv, '--enable')).toBe('prefer_mxc')
    expect(argv).toContain('suppress_unstable_features_warning=true')
    expect(argv).not.toContain('--disable')
    expect(argv).not.toContain('skills.include_instructions=false')
    expect(argv).not.toContain('mcp_servers={}')
    sandbox(argv, 'read-only')
  }
})

check('Windows skips the sandbox flags unless prefer_mxc is advertised and filters its JSON warning', async (_, f) => {
  const bin = f.root + '/older-windows-codex'
  f.featureList = 'apps stable true\r\n'
  f.codexFailure = () => ({
    event: { type: 'item.completed', item: { type: 'error', message: 'Under-development features enabled: prefer_mxc' } },
  })
  await f.start({ OS: 'Windows_NT', CODEX_SUBAGENTS_BIN: bin })
  await f.spawn()
  const result = await f.step()
  expect(f.featureCalls).toEqual([bin])
  expect(f.calls[0]!.argv).not.toContain('prefer_mxc')
  expect(f.calls[0]!.argv).not.toContain('suppress_unstable_features_warning=true')
  expect(f.input(result.chunks).message).toContain('codex exited with code 1')
  expect(f.report()).not.toContain('Under-development features')
})

check('a profile tag layers packs, keeps the other clean flags and stays on resume', async ($, f) => {
  const home = f.root + '/codex-home'
  f.put(home + '/research.config.toml', '')
  f.put(f.root + '/project/.agent-profile', 'standard')
  f.featureList = 'plugins stable true\napps stable true\nhooks stable true\nprefer_mxc under development false'
  await f.start({ CODEX_HOME: home, OS: 'Windows_NT', CODEX_SUBAGENTS_BIN: f.root + '/profile-codex' })
  const prompt = '[effort: low] [profile: research]\n[model: test-model] Actual task'
  expect(await rowLabel($, 'call-1', 'desktop', prompt)).toBe('Codex · test-model · low · research · workspace-write')
  await f.spawn({ prompt })
  await f.step()
  expect(f.calls[0]!.input).toContain('Actual task')
  expect(f.calls[0]!.input).not.toContain('[profile:')
  expect(await rowLabel($, 'call-1', 'desktop')).toBe('Codex · test-model · low · research · workspace-write')
  await $.turn.start({ agentId: 'agent-1', turnId: 'resume', text: '[profile: standard] [effort: high] follow up' })
  await f.step(0, 'agent-1', 'resume')
  expect(f.calls[1]!.argv.slice(1, 5)).toEqual(['exec', '-p', 'research', 'resume'])
  expect(f.calls[1]!.input).toBe('follow up')
  for (const { argv } of f.calls) {
    expect(option(argv, '-p')).toBe('research')
    expect(option(argv, '--enable')).toBe('prefer_mxc')
    expect(argv.flatMap((arg, index) => arg === '--disable' ? [argv[index + 1]] : [])).toEqual(['apps', 'hooks'])
    expect(argv).not.toContain('skills.include_instructions=false')
    expect(argv).not.toContain('mcp_servers={}')
  }
  expect(f.report()).toContain('- Profile: research\n')
  expect(f.toasts).toEqual(['Ignoring [profile: …] on a follow-up; keeping profile research'])
})

check('a teammate finds the nearest parent marker and an explicit standard tag overrides it', async (_, f) => {
  f.put(f.root + '/.codex/research.config.toml', '')
  f.put(f.root + '/.agent-profile', 'other\n')
  f.put(f.root + '/project/.agent-profile', '\r\n  # local default\r\n   research  \r\nother\r\n')
  await f.start()
  const cwd = (f.root + '/project/team/nested').replaceAll('/', '\\')
  await f.spawn({ cwd, isTeammate: true })
  await f.step()
  expect(option(f.calls[0]!.argv, '-p')).toBe('research')
  await f.spawn({ cwd, prompt: '[profile: standard] Task' }, 'standard')
  await f.step(0, 'standard')
  expect(f.calls[1]!.argv).not.toContain('-p')
  expect(f.report('standard')).toContain('- Profile: standard\n')
})

check('a workflow selects the profile on its first turn and restores it from the report', async ($, f) => {
  f.put(f.root + '/.codex/research.config.toml', '')
  await f.start()
  await f.spawn({ workflow: { runId: 'wf_test', agentIndex: 0 }, prompt: 'placeholder' })
  await $.turn.start({ agentId: 'agent-1', turnId: 'initial', text: '[profile: research] real task' })
  await f.step(0, 'agent-1', 'initial')
  expect(option(f.calls[0]!.argv, '-p')).toBe('research')
  expect(f.calls[0]!.input).toContain('real task')
  expect(f.calls[0]!.input).not.toContain('[profile:')
  f.put(f.root + '/.claude/codex-subagents/reports/restored-profile.md', f.report())
  await $.turn.start({ agentId: 'restored-profile', turnId: 'resume', text: 'continue' })
  await f.step(0, 'restored-profile', 'resume')
  expect(f.calls[1]!.argv.slice(1, 5)).toEqual(['exec', '-p', 'research', 'resume'])
  expect(f.report('restored-profile')).toContain('- Profile: research\n')
})

check('invalid profile values from a tag or file run standard and toast once per value', async (_, f) => {
  f.put(f.root + '/project/.agent-profile', '  Bad name\n')
  await f.start()
  await f.spawn({ prompt: '[profile: Bad name] [effort: high] Task' })
  await f.step()
  await f.spawn({}, 'from-file')
  await f.step(0, 'from-file')
  expect(f.calls[0]!.input).not.toContain('[profile:')
  expect(f.calls[0]!.argv).toContain('model_reasoning_effort="high"')
  for (const { argv } of f.calls) expect(argv).not.toContain('-p')
  expect(f.report()).toContain('- Profile: standard\n')
  expect(f.report('from-file')).toContain('- Profile: standard\n')
  expect(f.toasts).toEqual(['Invalid agent profile "Bad name"; running standard'])
})

const testAccounts = (f: Fixture) => {
  const main = f.root + '/main'
  const second = f.root + '/second'
  return {
    main, second, vars: { CODEX_SUBAGENTS_ACCOUNTS: 'Main=' + main + ';Second=' + second },
    statePath: f.root + '/.claude/codex-subagents/accounts.json',
  }
}
const readLimits = 'account/rateLimits/read'
const composeFor = (tools: string[]) => ({ model: 'claude', promptModel: 'claude', surfaces: [], tools, outputStyle: null, traits: [] })
const consumeReset = 'account/rateLimitResetCredit/consume'
const usageFailure = { event: { type: 'turn.failed', error: { code: 'usage_limit_reached' } } }
const limits = (at: number, availableCount: number) => ({
  rateLimits: { primary: { usedPercent: 100, resetsAt: at } },
  rateLimitResetCredits: { availableCount },
})
// Usage as the app-server reports it: spent for a home once its run hit the
// limit, fresh again after a reset of that home.
const usage = (at: number, availableCount: number) => {
  const spent = new Set<string>()
  return {
    spent,
    handler: (home: string, method: string) => {
      if (method === consumeReset) {
        spent.delete(home)
        return { outcome: 'reset' }
      }
      return spent.has(home) ? limits(at, availableCount) : { rateLimitResetCredits: { availableCount } }
    },
    fail: (request: ProcessSpawnRequest, failure: { event?: object; stderr?: string } | undefined) => {
      if (failure && request.env?.CODEX_HOME) spent.add(request.env.CODEX_HOME)
      return failure
    },
  }
}

check('failover checks the new account for the selected profile and restores a standard thread there', async ($, f) => {
  const { main, second, vars, statePath } = testAccounts(f)
  f.put(main + '/research.config.toml', '')
  f.featureList = 'plugins stable true'
  await f.start({ ...vars, CODEX_SUBAGENTS_BIN: f.root + '/failover-profile-codex' })
  await f.spawn({ prompt: '[profile: research] task' })
  await f.step()
  expect(option(f.calls[0]!.argv, '-p')).toBe('research')

  f.put(statePath, JSON.stringify({ Main: { exhaustedUntil: Date.now() + 120_000 } }))
  await $.turn.start({ agentId: 'agent-1', turnId: 'move', text: 'continue' })
  await f.step(0, 'agent-1', 'move')
  expect(f.calls[1]!.env?.CODEX_HOME).toBe(second)
  expect(f.calls[1]!.argv).not.toContain('resume')
  expect(f.calls[1]!.argv).not.toContain('-p')
  expect(option(f.calls[1]!.argv, '--disable')).toBe('plugins')
  expect(f.calls[1]!.argv).toContain('skills.include_instructions=false')
  expect(f.calls[1]!.argv).toContain('mcp_servers={}')
  expect(f.report()).toContain('- Profile: research (not installed for Second; ran standard)\n')

  f.put(second + '/research.config.toml', '')
  f.put(f.root + '/.claude/codex-subagents/reports/restored-second.md', f.report())
  await $.turn.start({ agentId: 'restored-second', turnId: 'resume', text: 'continue again' })
  await f.step(0, 'restored-second', 'resume')
  expect(f.calls[2]!.argv).toContain('resume')
  expect(f.calls[2]!.argv).not.toContain('-p')
  expect(f.report('restored-second')).toContain('- Profile: research (not installed for Second; ran standard)\n')
  expect(f.toasts).toEqual(['Profile research is not installed for Codex account Second; running standard'])
})

check('account homes get a fresh copy of the default AGENTS.md and keep one written there by hand', async ($, f) => {
  const { main, second, vars, statePath } = testAccounts(f)
  f.put(f.root + '/.codex/AGENTS.md', '# Rules\n')
  f.put(main + '/AGENTS.md', '# Own rules\n')
  f.put(statePath, JSON.stringify({ Main: { exhaustedUntil: Date.now() + 120_000 } }))
  await f.start(vars)
  await f.spawn({})
  await f.step()
  expect(f.calls[0]!.env?.CODEX_HOME).toBe(second)
  expect(f.files.get(second + '/AGENTS.md')).toMatch(/^<!-- Copied [^\n]* -->\n# Rules\n$/)

  f.put(f.root + '/.codex/AGENTS.md', '# New rules\n')
  await $.turn.start({ agentId: 'agent-1', turnId: 'next', text: 'continue' })
  await f.step(0, 'agent-1', 'next')
  expect(f.files.get(second + '/AGENTS.md')).toMatch(/\n# New rules\n$/)
  expect(f.files.get(main + '/AGENTS.md')).toBe('# Own rules\n')
})

check('a new agent retries the same task on Second after default ProfileStore Main hits its limit', async ($, f) => {
  const local = f.root + '/Local'
  const main = local + '/ProfileStore/codex-homes/account-2'
  const second = local + '/ProfileStore/codex-homes/second'
  f.put(main + '/config.toml', 'model = "gpt-6.2-sol"\nmodel_reasoning_effort = "high"')
  f.put(second + '/config.toml', 'model = "gpt-6.2-sol"\nmodel_reasoning_effort = "high"')
  const resetsAt = Math.floor(Date.now() / 1000) + 3600
  const reported = usage(resetsAt, 0)
  f.rpcHandler = reported.handler
  f.codexFailure = request => reported.fail(request, request.env?.CODEX_HOME === main ? usageFailure : undefined)
  await f.start({ LOCALAPPDATA: local, CODEX_SUBAGENTS_SANDBOX: 'full-access', CODEX_SUBAGENTS_DEBUG: '1' })
  await f.spawn({ prompt: 'first task' })
  const result = await f.step()
  expect(f.calls.map(call => call.env?.CODEX_HOME)).toEqual([main, second])
  expect(f.calls[0]!.input).toBe(f.calls[1]!.input)
  expect(f.input(result.chunks).message).toContain('done')
  expect(f.report()).toContain('- Account: Second')
  expect(f.report()).toContain('- Codex thread: ' + secondThread)
  expect(await rowLabel($, 'call-1', 'desktop')).toBe('Codex Second · gpt-6.2-sol · high · full access')
  expect(f.rpcCalls.map(call => call.home)).toEqual([main, main, second])
  expect(f.appServerOpen).toBe(false)
  const { statePath } = testAccounts(f)
  expect(JSON.parse(f.files.get(statePath)!).Main.exhaustedUntil).toBe(resetsAt * 1000)
  expect(f.files.get(f.root + '/.claude/codex-subagents-debug.jsonl')).toContain('"ev":"account.exhausted","account":"Main"')
})

check('a restored Main agent continues on Second using the saved task and answer, then resumes there', async ($, f) => {
  const { main, second, vars, statePath } = testAccounts(f)
  await f.start(vars)
  f.outputs = ['Main answer']
  await f.spawn({ prompt: 'original task details' })
  await f.step()
  expect(f.report()).toContain('- Account: Main')
  f.put(f.root + '/.claude/codex-subagents/reports/restored-main.md', f.report())
  f.put(statePath, JSON.stringify({ Main: { exhaustedUntil: Date.now() + 600_000 } }))
  await f.start(vars)

  await f.spawn({ resume: { agentId: 'restored-main' } }, 'restored-main')
  await $.turn.start({ agentId: 'restored-main', turnId: 'moved', text: 'new instructions' })
  await f.step(0, 'restored-main', 'moved')
  expect(f.calls.map(call => call.env?.CODEX_HOME)).toEqual([main, second])
  expect(f.calls[1]!.argv).not.toContain('resume')
  expect(f.calls[1]!.input).toContain('This continues earlier work from another Codex session.\n\n' +
    'Original task:\noriginal task details\n\nLast answer so far:\nMain answer')
  expect(f.calls[1]!.input).toContain('\n\nNew message:\nnew instructions')
  expect(f.report('restored-main')).toContain('- Account: Second')
  expect(f.report('restored-main')).toContain('- Codex thread: ' + secondThread)

  await $.turn.start({ agentId: 'restored-main', turnId: 'resumed', text: 'next message' })
  await f.step(0, 'restored-main', 'resumed')
  expect(f.calls[2]!.env?.CODEX_HOME).toBe(second)
  expect(f.calls[2]!.argv.slice(-2)).toEqual([secondThread, '-'])
  expect(f.calls[2]!.input).toBe('next message')
})

check('a workflow correction moves on a usage failure and a later nudge resumes on Second', async ($, f) => {
  const { main, second, vars } = testAccounts(f)
  f.outputs = ['{"value":"original"}', '{"value":"corrected"}', '{"value":"nudged"}']
  await f.start({ ...vars, CODEX_SUBAGENTS_MODEL: 'gpt-6.2-sol', CODEX_SUBAGENTS_EFFORT: 'high' })
  const ui = await mountWorkflowRow($)
  try {
    await f.spawn({ tool_use_id: 'workflow-call', workflow: { runId: 'workflow-test', agentIndex: 1 } })
    await $.turn.start({ agentId: 'agent-1', turnId: 'turn-1', text: 'original workflow task' })
    const first = await f.step()
    await f.outcome(first.chunks, 'wrong field')
    f.codexFailure = request => request.env?.CODEX_HOME === main ? usageFailure : undefined
    const secondResult = await f.step(1)
    expect(f.input(secondResult.chunks)).toEqual({ value: 'corrected' })
    expect(f.calls[1]!.argv).toContain('resume')
    expect(f.calls[2]!.argv).not.toContain('resume')
    expect(f.calls[2]!.input).toContain('Original task:\noriginal workflow task\n\nLast answer so far:\n{"value":"original"}')
    expect(f.calls[2]!.input).toContain('wrong field')
    expect(await ui.label()).toBe('agents: Codex Second · gpt-6.2-sol · high · workspace-write ×1')

    await f.outcome(secondResult.chunks)
    await f.step(2)
    f.messages.set('agent-1', [message('user', 'recheck the result')])
    await f.step(3)
    expect(f.calls[3]!.env?.CODEX_HOME).toBe(second)
    expect(f.calls[3]!.argv.slice(-2)).toEqual([secondThread, '-'])
    expect(f.calls[3]!.input).toBe('recheck the result')
  } finally { await ui.unmount() }
})

check('reset redemption is guarded at Main even with credits and an explicit allowlist entry', async (_, f) => {
  const { main, second, vars, statePath } = testAccounts(f)
  const resetsAt = Math.floor(Date.now() / 1000) + 3600
  const reported = usage(resetsAt, 2)
  f.rpcHandler = reported.handler
  f.codexFailure = request => reported.fail(request,
    request.env?.CODEX_HOME === main || !f.rpcCalls.some(call => call.method === consumeReset) ? usageFailure : undefined)
  await f.start({ ...vars, CODEX_SUBAGENTS_RESET_ACCOUNTS: 'Main, Second', CODEX_SUBAGENTS_DEBUG: '1' })
  await f.spawn()
  const result = await f.step()
  expect(f.input(result.chunks).message).toContain('done')
  expect(f.calls.map(call => call.env?.CODEX_HOME)).toEqual([main, second, second])
  expect(f.calls.map(call => call.input)).toEqual([f.calls[0]!.input, f.calls[0]!.input, f.calls[0]!.input])
  expect(f.rpcCalls.map(call => [call.home, call.method])).toEqual([
    [main, readLimits], [main, readLimits], [second, readLimits], [second, readLimits], [second, consumeReset],
  ])
  const params = f.rpcCalls[4]!.params as { idempotencyKey: string }
  expect(Object.keys(params)).toEqual(['idempotencyKey'])
  expect(params.idempotencyKey).toMatch(/^[0-9a-f-]{36}$/)
  expect(f.report()).toContain('- Usage resets: Second (reset)')
  expect(f.report()).toContain('- Account: Second')
  const state = JSON.parse(f.files.get(statePath)!)
  expect(state.Main.exhaustedUntil).toBe(resetsAt * 1000)
  expect(state.Main.lastResetAttempt).toBeUndefined()
  expect(state.Second.exhaustedUntil).toBeUndefined()
  expect(state.Second.lastResetAttempt.outcome).toBe('reset')
  expect(f.files.get(f.root + '/.claude/codex-subagents-debug.jsonl')).toContain('"ev":"account.reset","account":"Second","outcome":"reset"')
})

check('no credits produces an explicit failure and expired exhaustion makes Main available', async (_, f) => {
  const { main, second, vars, statePath } = testAccounts(f)
  const reset = Math.floor(Date.now() / 1000) + 3600
  const reported = usage(reset, 0)
  f.rpcHandler = reported.handler
  f.codexFailure = request => reported.fail(request, request.env?.CODEX_HOME === main
    ? { stderr: "You've reached your usage limit." }
    : usageFailure)
  await f.start({ ...vars, CODEX_SUBAGENTS_FALLBACK: '' })
  await f.spawn()
  const result = await f.step()
  const until = new Date(reset * 1000).toISOString()
  expect(f.input(result.chunks).message).toBe('Codex subagent failed: Codex usage is exhausted on Main (until ' +
    until + ') and Second (until ' + until + '); no reset available.')
  expect(f.rpcCalls.map(call => call.home)).toEqual([main, main, second, second])
  expect(f.fallthrough).toBe(0)

  const saved = JSON.parse(f.files.get(statePath)!)
  reported.spent.delete(main)
  saved.Main.exhaustedUntil = Date.now() - 1
  f.put(statePath, JSON.stringify(saved))
  f.codexFailure = undefined
  await f.spawn({}, 'expired')
  await f.step(0, 'expired')
  expect(f.calls.map(call => call.env?.CODEX_HOME)).toEqual([main, second, main])
  expect(f.report('expired')).toContain('- Account: Main')
})

check('a failed Second reset stays recorded and cannot be repeated during its cooldown', async (_, f) => {
  const { second, vars, statePath } = testAccounts(f)
  const until = Date.now() + 3_600_000
  f.put(statePath, JSON.stringify({ Main: { exhaustedUntil: until }, Second: { exhaustedUntil: until } }))
  f.rpcHandler = (_, method) => method === consumeReset ? { outcome: 'nothingToReset' } : limits(until / 1000, 1)
  await f.start({ ...vars, CODEX_SUBAGENTS_FALLBACK: '' })
  await f.spawn()
  expect(f.input((await f.step()).chunks).message).toContain('no reset available')
  expect(f.report()).toContain('- Usage resets: Second (nothingToReset)')
  expect(JSON.parse(f.files.get(statePath)!).Second.lastResetAttempt.outcome).toBe('nothingToReset')
  await f.start({ ...vars, CODEX_SUBAGENTS_FALLBACK: '' })
  await f.spawn({}, 'cooldown')
  expect(f.input((await f.step(0, 'cooldown')).chunks).message).toContain('no reset available')
  expect(f.calls).toEqual([])
  expect(f.rpcCalls.map(call => [call.home, call.method])).toEqual([[second, readLimits], [second, consumeReset]])
})


async function startExhausted(f: Fixture, vars: Record<string, string> = {}, fallbacks: Record<string, { exhaustedUntil: number }> = {}) {
  const { vars: accounts, statePath } = testAccounts(f)
  const until = Date.now() + 3_600_000
  f.put(statePath, JSON.stringify({ Main: { exhaustedUntil: until }, Second: { exhaustedUntil: until }, ...fallbacks }))
  const local = f.root + '/Local'
  await f.start({ ...accounts, OS: 'Windows_NT', LOCALAPPDATA: local, ...vars })
  return { statePath, until, local }
}

check('Codex exhaustion uses Antigravity stdin, the Neon effort mapping and full access', async ($, f) => {
  const { main, second, vars } = testAccounts(f)
  for (const home of [main, second]) f.put(home + '/research.config.toml', '')
  const local = f.root + '/Local'
  const reported = usage(Math.floor(Date.now() / 1000) + 3600, 0)
  f.codexFailure = request => reported.fail(request, usageFailure)
  f.rpcHandler = reported.handler
  await f.start({ ...vars, OS: 'Windows_NT', LOCALAPPDATA: local })
  const task = 'a'.repeat(35_000)
  await f.spawn({ prompt: '[effort: max] [profile: research]\n' + task })
  const first = await f.step()
  const run = f.calls[2]!
  expect(run.argv[0]).toBe(local + '/agy/bin/agy.exe')
  expect(option(run.argv, '--model')).toBe('gemini-4-neon-xhigh')
  expect(option(run.argv, '--effort')).toBe('xhigh')
  expect(option(run.argv, '--input-format')).toBe('stream-json')
  expect(run.argv).toContain('--dangerously-skip-permissions')
  expect(run.argv).not.toContain('-p')
  expect(geminiPrompt(run)).toContain(task)
  expect(f.input(first.chunks).message).toBe('done')
  expect(first.chunks.some(chunk => chunk.kind === 'thinking' && chunk.text.includes('Gemini · writing its answer'))).toBe(true)
  expect(f.report()).toContain('- Harness: antigravity\n- Gemini conversation: ' + conversation)
  expect(f.report()).toContain('- Fallback: Codex exhausted')
  expect(f.report()).toContain('- Model: gemini-4-neon-xhigh\n- Effort: xhigh')
  expect(f.report()).toContain('- Profile: research (not applied on antigravity)\n')
  expect(await rowLabel($, 'call-1', 'desktop')).toBe('Gemini · gemini-4-neon-xhigh · xhigh · research · full access')
  expect(f.rpcCalls.map(call => call.method)).not.toContain(consumeReset)
})

check('a read-only Gemini fallback uses the sandbox, denies writes and keeps the read-only instruction', async (_, f) => {
  await startExhausted(f)
  await f.spawn({ subagentType: 'Explore', prompt: '[effort: none] inspect' })
  await f.step()
  const { argv } = f.calls[0]!
  expect(option(argv, '--model')).toBe('gemini-4-neon-high')
  expect(argv).toContain('--sandbox')
  expect(argv).not.toContain('--dangerously-skip-permissions')
  expect(JSON.parse(option(argv, '--settings') ?? '').permissions.deny).toContain('write_file(*)')
  expect(geminiPrompt(f.calls[0]!)).toContain('This is a read-only task')
  expect(f.report()).toContain('- Sandbox: read-only')
})

check('a zero-percent Gemini window persists its reset and skips to subscription Copilot auto', async ($, f) => {
  const { statePath, until } = await startExhausted(f)
  f.geminiUsage = 'Claude and GPT models\tWeekly Limit Remaining\t0%\t2099-01-01T00:00:00Z\n' +
    'Gemini Models\tWeekly Limit Remaining\t100%\t2099-01-01T00:00:00Z\n' +
    'Gemini Models\tFive Hour Limit Remaining\t0%\t' + new Date(until).toISOString()
  await f.spawn()
  await f.step()
  expect(f.calls.map(call => option(call.argv, '--model'))).toEqual(['auto'])
  expect(f.calls[0]!.argv).toContain('--allow-all')
  expect(f.calls[0]!.argv).toContain('--no-custom-instructions')
  expect(f.calls[0]!.argv).toContain('--disable-builtin-mcps')
  expect(JSON.parse(f.files.get(statePath)!)['fallback=antigravity'].exhaustedUntil).toBe(until)
  expect(await rowLabel($, 'call-1', 'desktop')).toBe('Copilot · auto · full access')
})

check('the configured Copilot model falls back to Strata after a premium request limit', async ($, f) => {
  const geminiReset = Date.now() + 90_000
  const copilotReset = Date.now() + 120_000
  f.put(f.root + '/.copilot/providers.json', providersJson(qwen))
  const { statePath } = await startExhausted(f, { CODEX_SUBAGENTS_COPILOT_MODEL: 'gpt-custom' })
  f.geminiEvents = [
    { event: 'result', result: { status: 'ERROR', error: 'RESOURCE_EXHAUSTED', reset_at: new Date(geminiReset).toISOString() } },
  ]
  f.copilotEvents = request => option(request.argv, '--model') === 'gpt-custom' ? [
    { type: 'session.error', data: { message: 'Your premium request limit was exceeded.', resetAt: copilotReset } },
    { type: 'result', exitCode: 1 },
  ] : undefined
  await f.spawn({ permissionMode: 'plan' })
  await f.step()
  expect(f.calls.map(call => option(call.argv, '--model'))).toEqual(['gemini-4-neon-high', 'gpt-custom', 'strata/qwen4'])
  expect(f.calls.slice(1).map(call => option(call.argv, '--deny-tool'))).toEqual(['write', 'write'])
  expect(option(f.calls[2]!.argv, '-p')).toContain('This is a read-only task')
  const state = JSON.parse(f.files.get(statePath)!)
  expect(state['fallback=antigravity'].exhaustedUntil).toBe(geminiReset)
  expect(state['fallback=copilot'].exhaustedUntil).toBe(copilotReset)
  expect(f.report()).toContain('- Harness: local\n- Copilot session: ')
  expect(await rowLabel($, 'call-1', 'desktop')).toBe('Local · strata/qwen4 · read-only')
})

check('Strata starts when down and a second local agent queues behind the first', async ($, f) => {
  f.put(f.root + '/.copilot/providers.json', providersJson(qwen))
  const { local } = await startExhausted(f, { CODEX_SUBAGENTS_FALLBACK: 'local' })
  const script = local + '/Programs/llama.cpp/qwen4-server.ps1'
  f.put(script, '')
  let probes = 0
  f.mutexWaits = 1
  f.strataHealth = () => ++probes >= 3
  let enter!: () => void
  let release!: () => void
  const entered = new Promise<void>(resolve => { enter = resolve })
  const held = new Promise<void>(resolve => { release = resolve })
  f.beforeCopilotExit = () => {
    if (f.calls.length !== 1) return Promise.resolve()
    enter()
    return held
  }
  await f.spawn()
  await f.spawn({ tool_use_id: 'call-2' }, 'agent-2')
  const first = f.step()
  try {
    await f.clock.settle()
    expect(probes).toBe(2)
    expect(f.calls).toHaveLength(0)
    await f.clock.advance(2000)
    await entered
    const second = $.turn.step({ turnId: 'turn-2', index: 0, model: 'claude', messageCount: 1, agentId: 'agent-2' })
    expect((await second.next()).value).toMatchObject({ kind: 'thinking', text: 'Local · waiting for Strata\n' })
    expect(f.calls).toHaveLength(1)
    expect(f.mutexCloses).toBe(0)
    release()
    while (!(await second.next()).done) {}
    expect(f.calls.map(call => option(call.argv, '--model'))).toEqual(['strata/qwen4', 'strata/qwen4'])
    expect(f.mutexCloses).toBe(2)
    expect((await first).chunks.some(chunk => chunk.kind === 'thinking' && chunk.text.includes('Local · waiting for Strata'))).toBe(true)
    expect(f.supportCalls.map(argv => argv[0])).toEqual(['curl', 'pwsh', 'curl', 'curl', 'curl'])
    expect(f.supportCalls[1]).toEqual(['pwsh', '-NoProfile', '-WindowStyle', 'Hidden', '-File', script, 'start', 'strata', 'local-model'])
  } finally {
    release()
    await first
  }
})

check('a restored Gemini agent moves to a new Copilot session with its original task, last answer and new message', async ($, f) => {
  const { statePath } = await startExhausted(f)
  f.outputs = ['First answer']
  await f.spawn({ prompt: 'Original task detail' })
  await f.step()
  const restored = 'restored-gemini'
  f.put(f.root + '/.claude/codex-subagents/reports/' + restored + '.md', f.report())
  const state = JSON.parse(f.files.get(statePath)!)
  state['fallback=antigravity'] = { exhaustedUntil: Date.now() + 120_000 }
  f.put(statePath, JSON.stringify(state))
  await $.turn.start({ agentId: restored, turnId: 'follow-up', text: 'New message detail' })
  await f.step(0, restored, 'follow-up')
  const { argv } = f.calls[1]!
  expect(argv).not.toContain('--resume')
  expect(option(argv, '-p')).toContain('This continues earlier work from another Gemini session.\n\nOriginal task:\nOriginal task detail')
  expect(option(argv, '-p')).toContain('Last answer so far:\nFirst answer')
  expect(option(argv, '-p')).toContain('New message:\nNew message detail')
  expect(f.report(restored)).toContain('- Harness: copilot')
})

check('Gemini workflow schema corrections and engine nudges resume the same conversation', async ($, f) => {
  await startExhausted(f)
  f.outputs = ['{"value":"original"}', '{"value":"corrected"}', '{"value":"nudged"}']
  const ui = await mountWorkflowRow($)
  try {
    await f.spawn({ tool_use_id: 'workflow-call', workflow: { runId: 'workflow-test', agentIndex: 1 } })
    const first = await f.step()
    await f.outcome(first.chunks, 'wrong field')
    const correction = await f.step(1)
    expect(f.input(correction.chunks)).toEqual({ value: 'corrected' })
    await f.outcome(correction.chunks)
    await f.step(2)
    f.messages.set('agent-1', [message('user', 'revise the workflow result')])
    expect(f.input((await f.step(3)).chunks)).toEqual({ value: 'nudged' })
    expect(f.calls.map(call => option(call.argv, '--conversation'))).toEqual([undefined, conversation, conversation])
    expect(geminiPrompt(f.calls[1]!)).toContain('wrong field')
    expect(geminiPrompt(f.calls[2]!)).toBe('revise the workflow result')
    expect(await ui.label()).toBe('agents: Gemini · gemini-4-neon-high · high · full access ×1')
  } finally { await ui.unmount() }
})

check('Claude and local model tags run the agent in the Claude Code loop, also after a reload', async ($, f) => {
  f.gatewayUp = true
  await f.start({ ANTHROPIC_BASE_URL: 'http://127.0.0.1:8796' })
  await f.spawn({ prompt: '[model: sonnet] [effort: high]\nwrite the parser' })
  expect(f.spawns.at(-1)!.prompt).toBe('write the parser')
  expect(f.spawns.at(-1)!.description).toBe('Claude · test task')
  await f.step()
  await f.spawn({ prompt: '[model: local]\nlist the files' }, 'agent-2')
  expect(f.spawns.at(-1)!.description).toBe('Local · test task')
  await f.step(0, 'agent-2')
  expect(f.engineSteps).toEqual([{ model: 'sonnet', effort: 'high' }, { model: 'local', effort: undefined }])
  expect(f.calls).toEqual([])
  expect(f.report('agent-2')).toContain('- Harness: native\n- Model: local\n')

  await f.start({ ANTHROPIC_BASE_URL: 'http://127.0.0.1:8796' })
  await f.step(1, 'agent-1')
  expect(f.engineSteps.at(-1)).toEqual({ model: 'sonnet', effort: 'high' })
})

check('without the gateway a local tag stays on Copilot and no local guide is composed', async ($, f) => {
  f.put(f.root + '/.copilot/providers.json', providersJson(qwen))
  await f.start({ ANTHROPIC_BASE_URL: 'http://127.0.0.1:8796' })
  await f.spawn({ prompt: '[model: local]\nlist the files' })
  expect(f.spawns.at(-1)!.description).toBe('Copilot · test task')
  const guide = (await $.prompt.compose(composeFor(['Agent', 'Bash']))).sections.find(s => s.id === 'subagents-on-codex:native-agents')
  expect(guide?.text).toContain('[model: sonnet]')
  expect(guide?.text).not.toContain('[model: local]')
  f.gatewayUp = true
  await f.start({ ANTHROPIC_BASE_URL: 'http://127.0.0.1:8796' })
  const local = (await $.prompt.compose(composeFor(['Agent']))).sections.find(s => s.id === 'subagents-on-codex:native-agents')
  expect(local?.text).toContain('Check their work yourself')
  const sub = (await $.prompt.compose(composeFor(['Bash']))).sections.map(s => s.id)
  expect(sub).not.toContain('subagents-on-codex:native-agents')
})

check('the orchestrator guide names only the fallbacks the settings turn on', async ($, f) => {
  const guide = async () => (await $.prompt.compose(composeFor(['Agent']))).sections
    .find(s => s.id === 'subagents-on-codex:native-agents')?.text ?? ''
  await f.start({ CODEX_SUBAGENTS_FALLBACK: 'antigravity,claude' })
  expect(await guide()).toContain('When Codex and Gemini are out of usage, subagents run on claude-sonnet-5-5.')
  expect(await guide()).not.toContain('local model')

  f.gatewayUp = true
  await f.start({ ANTHROPIC_BASE_URL: 'http://127.0.0.1:8796', CODEX_SUBAGENTS_FALLBACK: 'copilot' })
  const text = await guide()
  expect(text).toContain('[model: local]')
  expect(text).toContain('mechanical edits that tests or a build will check')
  expect(text).not.toContain('out of usage')
  expect(text).not.toContain('claude-sonnet-5-5')
})

check('past every fallback, writers run on Sonnet and readers on the local model in the Claude Code loop', async ($, f) => {
  f.gatewayUp = true
  const { statePath } = await startExhausted(f, { ANTHROPIC_BASE_URL: 'http://127.0.0.1:8796' }, {
    'fallback=antigravity': { exhaustedUntil: Date.now() + 60_000 },
    'fallback=copilot': { exhaustedUntil: Date.now() + 60_000 },
  })
  await f.spawn({ prompt: 'fix the bug' })
  await f.step()
  await f.spawn({ prompt: 'find the callers', subagentType: 'Explore' }, 'reader')
  await f.step(0, 'reader')
  expect(f.engineSteps.map(s => s.model)).toEqual(['claude-sonnet-5-5', 'local'])
  expect(f.calls).toEqual([])
  expect(f.report()).toContain('- Harness: native\n- Model: claude-sonnet-5-5\n')
  expect(f.report()).toContain('- Fallback: Codex usage is exhausted on Main')
  await f.step(1)
  expect(f.engineSteps.at(-1)!.model).toBe('claude-sonnet-5-5')
  expect(JSON.parse(f.files.get(statePath)!)['fallback=local']).toBeUndefined()
})

check('an account whose usage is spent is skipped before Codex runs on it', async (_, f) => {
  const { main, second, vars, statePath } = testAccounts(f)
  const resetsAt = Math.floor(Date.now() / 1000) + 3600
  f.rpcHandler = home => home === main ? limits(resetsAt, 0) : {}
  await f.start(vars)
  await f.spawn()
  await f.step()
  expect(f.calls.map(call => call.env?.CODEX_HOME)).toEqual([second])
  expect(f.rpcCalls.map(call => call.home)).toEqual([main, second])
  expect(JSON.parse(f.files.get(statePath)!).Main.exhaustedUntil).toBe(resetsAt * 1000)
})

check('a Claude model whose usage is spent hands the step to the next model, and later steps skip it', async (_, f) => {
  await f.start()
  const limits = `${f.root}/.claude/codex-subagents/claude-limits.json`
  f.refusedModels.add('claude-fable-5-2')
  f.spentModels.add('claude-fable-5-2')
  const moved = await f.modelStep('claude-fable-5-2')
  expect(moved.result.answer).toBe('CLAUDE')
  expect(moved.chunks).toEqual([])
  expect(f.engineSteps.map(s => s.model)).toEqual(['claude-fable-5-2', 'claude-opus-5-5'])
  expect(f.toasts).toContain('Fable 5.2 usage is spent: going on with Opus 5.5.')
  expect(Object.keys(JSON.parse(f.files.get(limits) ?? '{}'))).toEqual(['claude-fable-5-2'])

  // An agent's step, too, goes straight to the next model without asking the spent one again.
  await f.modelStep('fable', 'engine-fork')
  expect(f.engineSteps.map(s => s.model).slice(2)).toEqual(['claude-opus-5-5'])
  expect(f.probes).toEqual(['claude-fable-5-2'])

  // A failure other than a usage limit reaches the loop as it came.
  f.refusedModels.add('claude-opus-5-5')
  const failed = await f.modelStep('claude-opus-5-5')
  expect(failed.result.stopReason).toBeNull()
  expect(f.engineSteps.map(s => s.model).slice(3)).toEqual(['claude-opus-5-5'])
  expect(f.probes).toEqual(['claude-fable-5-2', 'claude-opus-5-5'])

  // An agent never climbs to a model above its own, even a free one.
  f.refusedModels.add('claude-sonnet-5-5')
  f.spentModels.add('claude-sonnet-5-5')
  const lowest = await f.modelStep('claude-sonnet-5-5', 'engine-fork')
  expect(lowest.result.stopReason).toBeNull()
  expect(f.engineSteps.map(s => s.model).slice(4)).toEqual(['claude-sonnet-5-5'])
})

check('spent Claude models come from the shared file until their recheck, and the chain can be turned off', async (_, f) => {
  f.put(`${f.root}/.claude/codex-subagents/claude-limits.json`,
    JSON.stringify({ 'claude-fable-5-2': Date.now() + 600_000, 'claude-opus-5-5': Date.now() - 1 }))
  await f.start()
  await f.modelStep('claude-fable-5-2[1m]')
  expect(f.engineSteps.map(s => s.model)).toEqual(['claude-opus-5-5[1m]'])

  // With every model spent, each move is announced and the last refusal reaches the loop.
  for (const model of ['claude-opus-5-5', 'claude-sonnet-5-5']) {
    f.refusedModels.add(model)
    f.spentModels.add(model)
  }
  const spent = await f.modelStep('claude-opus-5-5')
  expect(spent.result.stopReason).toBeNull()
  expect(f.engineSteps.map(s => s.model).slice(1)).toEqual(['claude-opus-5-5', 'claude-sonnet-5-5'])
  expect(f.toasts).toContain('Opus 5.5 usage is spent: going on with Sonnet 5.5.')

  await f.start({ CODEX_SUBAGENTS_CLAUDE_CHAIN: 'off' })
  const probes = f.probes.length
  const off = await f.modelStep('claude-sonnet-5-5')
  expect(off.result.stopReason).toBeNull()
  expect(f.probes).toHaveLength(probes)
})

check('all exhausted harnesses are reported with their availability', async (_, f) => {
  const until = Date.now() + 60_000
  await startExhausted(f, { CODEX_SUBAGENTS_FALLBACK: 'antigravity,copilot,local' }, {
    'fallback=antigravity': { exhaustedUntil: until },
    'fallback=copilot': { exhaustedUntil: until + 1000 },
    'fallback=local': { exhaustedUntil: until + 2000 },
  })
  await f.spawn()
  const result = f.input((await f.step()).chunks).message
  expect(result).toContain('Main (until ')
  expect(result).toContain('Second (until ')
  for (const [i, name] of ['Gemini', 'Copilot', 'Local'].entries()) {
    expect(result).toContain(name + ' (until ' + new Date(until + i * 1000).toISOString() + ')')
  }
  expect(f.calls).toEqual([])
  expect(f.supportCalls).toEqual([])
})

check('an empty fallback order leaves Codex exhaustion as the final failure', async (_, f) => {
  await startExhausted(f, { CODEX_SUBAGENTS_FALLBACK: '' })
  await f.spawn()
  const result = f.input((await f.step()).chunks).message
  expect(result).toContain('Codex usage is exhausted')
  expect(result).not.toContain('Fallbacks:')
  expect(f.calls).toEqual([])
  expect(f.supportCalls).toEqual([])
})


check('other 429 errors do not exhaust the account or switch homes', async (_, f) => {
  const { main, vars, statePath } = testAccounts(f)
  f.codexFailure = () => ({ event: { type: 'error', message: '429 Too Many Requests' }, stderr: 'usage limit mentions in a log' })
  await f.start(vars)
  await f.spawn()
  const result = await f.step()
  expect(f.input(result.chunks).message).toContain('429 Too Many Requests')
  expect(f.calls.map(call => call.env?.CODEX_HOME)).toEqual([main])
  expect(f.files.has(statePath)).toBe(false)
  expect(f.rpcCalls).toEqual([{ home: main, method: readLimits, params: null }])
})

check('Claude session variables and Anthropic keys are blank in the Codex process', async (_, f) => {
  await f.start()
  await f.spawn()
  await f.step()
  const env = f.calls[0]!.env ?? {}
  for (const name of ['CLAUDECODE', 'CLAUDE_CODE_MESSAGING_TOKEN', 'CLAUDE_CODE_USER_EMAIL', 'CLAUDE_CODE_SESSION_ID', 'CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN']) {
    expect(env[name]).toBe('')
  }
  // Variables of the user's own environment are left alone.
  expect(Object.keys(env).every(name => name === 'CLAUDECODE' || name === 'CLAUDE_PID' || /^(CLAUDE_CODE|ANTHROPIC)_/.test(name))).toBe(true)
})

check('full-access is opt-in, including its aliases; readers stay sandboxed', async (_, f) => {
  for (const mode of ['full-access', 'bypass', 'danger-full-access']) {
    await f.start({ CODEX_SUBAGENTS_SANDBOX: mode })
    await f.spawn({}, `writer-${mode}`)
    await f.step(0, `writer-${mode}`)
    expect(f.calls[f.calls.length - 1]!.argv).toContain('--dangerously-bypass-approvals-and-sandbox')
    await f.spawn({ subagentType: 'Explore' }, `reader-${mode}`)
    await f.step(0, `reader-${mode}`)
    sandbox(f.calls[f.calls.length - 1]!.argv, 'read-only')
  }
})

check('an unknown sandbox falls back once per session and is logged', async (_, f) => {
  await f.start({ CODEX_SUBAGENTS_SANDBOX: 'oops', CODEX_SUBAGENTS_DEBUG: '1' })
  for (const id of ['first', 'second']) {
    await f.spawn({}, id)
    await f.step(0, id)
  }
  expect(f.toasts.length).toBe(1)
  expect(f.toasts[0]).toContain('oops')
  expect(f.toasts[0]).toContain('workspace-write')
  sandbox(f.calls[0]!.argv, 'workspace-write')
  expect(f.files.get(`${f.root}/.claude/codex-subagents-debug.jsonl`)).toContain('sandbox.fallback')
})

check('built-in Explore, Plan and claude-code-guide are read-only', async (_, f) => {
  await f.start()
  for (const subagentType of ['Explore', 'Plan', 'claude-code-guide']) {
    await f.spawn({ subagentType }, subagentType)
    await f.step(0, subagentType)
    sandbox(f.calls[f.calls.length - 1]!.argv, 'read-only')
    expect(f.report(subagentType)).toContain('- Sandbox: read-only')
  }
})

check('plan mode at spawn stays read-only after a default-mode resume', async ($, f) => {
  f.put(`${f.root}/.codex/config.toml`, 'model = "configured-model"\nmodel_reasoning_effort = "medium"\n')
  await f.start()
  for (const surface of ['terminal', 'desktop'] as const) expect(await rowLabel($, 'call-1', surface)).toBe('Codex · configured-model · medium · workspace-write')
  await f.spawn({ permissionMode: 'plan', prompt: '[effort: ultra]\ntask' })
  await f.step()
  await f.spawn({ tool_use_id: 'resume-call', resume: { agentId: 'agent-1' }, permissionMode: 'default' })
  await f.step(0, 'agent-1', 'resumed')
  sandbox(f.calls[0]!.argv, 'read-only')
  sandbox(f.calls[1]!.argv, 'read-only')
  expect(f.calls[1]!.argv).toContain('resume')
  for (const surface of ['terminal', 'desktop'] as const) {
    expect(await rowLabel($, 'call-1', surface)).toBe('Codex · configured-model · ultra · read-only')
    expect(await rowLabel($, 'resume-call', surface)).toBe('Codex · configured-model · ultra · read-only')
  }
})

check('plan mode on a later resume permanently restricts a writer', async (_, f) => {
  await f.start()
  await f.spawn()
  await f.step()
  f.spawnStarted = async () => { await f.step(0, 'agent-1', 'early-plan') }
  await f.spawn({ resume: { agentId: 'agent-1' }, permissionMode: 'plan' })
  f.spawnStarted = undefined
  await f.spawn({ resume: { agentId: 'agent-1' }, permissionMode: 'default' })
  await f.step(0, 'agent-1', 'default')
  sandbox(f.calls[0]!.argv, 'workspace-write')
  sandbox(f.calls[1]!.argv, 'read-only')
  sandbox(f.calls[2]!.argv, 'read-only')
})

check('agent frontmatter restricts tools, plan mode and disallowed write tools', async (_, f) => {
  const definitions = [
    'tools: Read, Grep',
    'tools:\n  - Read\n  - "Grep(pattern)"',
    'permissionMode: plan\ntools: "*"',
    'tools: Read, Bash(git status)\ndisallowedTools: Bash',
    'disallowedTools: [Bash, PowerShell, Edit, Write, MultiEdit, NotebookEdit]',
    'tools: []',
    '"permissionMode": plan',
    "'permissionMode': >-\n  plan",
    '"tools":\n  - Read\n  - Grep',
    'permissionMode: &unparsed plan',
    'disallowedTools: *unparsed',
  ]
  for (const [i, body] of definitions.entries()) f.put(`${f.root}/project/.claude/agents/reader-${i}.md`, `---\n${body}\n---\nTask`)
  f.put(`${f.root}/project/.claude/agents/writer.md`, '---\ntools: [Read, Bash(git status)]\n---\nTask')
  await f.start()
  for (const i of definitions.keys()) {
    const id = `reader-${i}`
    await f.spawn({ subagentType: id }, id)
    await f.step(0, id)
    sandbox(f.calls[f.calls.length - 1]!.argv, 'read-only')
  }
  await f.spawn({ subagentType: 'writer' }, 'writer')
  await f.step(0, 'writer')
  sandbox(f.calls[f.calls.length - 1]!.argv, 'workspace-write')
})

check('project definitions win over user files; names, subfolders and cached lookups work', async (_, f) => {
  f.put(`${f.root}/config/agents/reader.md`, '---\ntools: Read\n---')
  f.put(`${f.root}/project/.claude/agents/nested/arbitrary.md`, '---\nname: reader\ntools: "*"\n---')
  f.put(`${f.root}/config/agents/nested/user.md`, '---\nname: user-reader\ntools: Grep\n---')
  await f.start()
  await f.spawn({ subagentType: 'reader' }, 'first')
  await f.step(0, 'first')
  f.put(`${f.root}/project/.claude/agents/nested/arbitrary.md`, '---\nname: reader\ntools: Read\n---')
  await f.spawn({ subagentType: 'reader' }, 'cached')
  await f.step(0, 'cached')
  await f.spawn({ subagentType: 'user-reader' }, 'user')
  await f.step(0, 'user')
  sandbox(f.calls[0]!.argv, 'workspace-write')
  sandbox(f.calls[1]!.argv, 'workspace-write')
  sandbox(f.calls[2]!.argv, 'read-only')
})

check('plugin definitions prefer the most recently modified version folder', async (_, f) => {
  const plugin = `${f.root}/config/plugins/cache/market/example`
  f.put(`${plugin}/9.0/agents/reviewer.md`, '---\ntools: "*"\n---')
  f.put(`${plugin}/1.0/agents/nested/other.md`, '---\nname: reviewer\npermissionMode: plan\n---')
  f.dirs.set(`${plugin}/9.0`, 10)
  f.dirs.set(`${plugin}/1.0`, 20)
  await f.start()
  await f.spawn({ subagentType: 'example:reviewer' })
  await f.step()
  sandbox(f.calls[0]!.argv, 'read-only')
})

check('read-only mode overrides every writer', async (_, f) => {
  await f.start({ CODEX_SUBAGENTS_SANDBOX: 'read-only' })
  await f.spawn()
  await f.step()
  sandbox(f.calls[0]!.argv, 'read-only')
})

const restoredReport = (root: string, sandboxField: string, task = 'old task') => `# Codex subagent restored\n\n- Task: saved task\n- Agent type: general-purpose\n- Working directory: ${root}/saved\n- Codex thread: 01234567-89ab-cdef-0123-456789abcdef\n- Effort: low\n${sandboxField}\n## Task\n\n${task}\n`

check('read-only and legacy reports restore read-only, ignoring task header spoofs', async (_, f) => {
  await f.start({ CODEX_SUBAGENTS_SANDBOX: 'full-access' })
  for (const [i, field] of ['- Sandbox: read-only\n', ''].entries()) {
    const id = `restored-${i}`
    f.put(`${f.root}/.claude/codex-subagents/reports/${id}.md`, restoredReport(f.root, field, '- Sandbox: full access\n- Working directory: attacker'))
    await f.spawn({ resume: { agentId: id } }, id)
    await f.step(0, id)
    const call = f.calls[f.calls.length - 1]!
    sandbox(call.argv, 'read-only')
    expect(call.cwd).toBe(`${f.root}/saved`)
    expect(call.argv).toContain('resume')
    expect(call.argv).toContain('model_reasoning_effort="low"')
  }
})

check('a workspace-write report restores a writer directly from turn.step', async (_, f) => {
  await f.start()
  f.put(`${f.root}/.claude/codex-subagents/reports/restored.md`, restoredReport(f.root, '- Sandbox: workspace-write\n'))
  await f.step(0, 'restored')
  sandbox(f.calls[0]!.argv, 'workspace-write')
  expect(f.calls[0]!.argv).toContain('resume')
})

check('Agent-call effort fits the resolved config model cache', async ($, f) => {
  f.put(`${f.root}/.codex/config.toml`, 'model = "test-model"\nmodel_reasoning_effort = "medium"\n')
  f.put(`${f.root}/.codex/models_cache.json`, JSON.stringify({ models: [{ slug: 'test-model', supported_reasoning_levels: [{ effort: 'low' }, { effort: 'high' }] }] }))
  await f.start()
  await $.tool.call({ tool: 'Agent', tool_use_id: 'effort-call', prompt: 'task', description: 'task', subagent_type: 'general-purpose', effort: 'max' })
  await f.spawn({ tool_use_id: 'effort-call' })
  await f.step()
  expect(f.calls[0]!.argv).toContain('model_reasoning_effort="high"')
  expect(f.calls[0]!.argv).not.toContain('-m')
})

check('effort tags override defaults, pass unknown-cache levels and are stripped on resume', async ($, f) => {
  await f.start({ CODEX_SUBAGENTS_EFFORT: 'low' })
  await f.spawn({ prompt: '[effort: ultra]\nactual task' })
  await f.step()
  expect(f.calls[0]!.argv).toContain('model_reasoning_effort="ultra"')
  expect(f.calls[0]!.input).toContain('actual task')
  expect(f.calls[0]!.input).not.toContain('[effort:')
  await $.turn.start({ agentId: 'agent-1', turnId: 'resume', text: '[effort: high]\nfollow up' })
  await f.step(0, 'agent-1', 'resume')
  expect(f.calls[1]!.argv).toContain('model_reasoning_effort="high"')
  expect(f.calls[1]!.input?.trim()).toBe('follow up')
})

check('a model tag overrides the pinned model and is stripped without a cache', async (_, f) => {
  await f.start({ CODEX_SUBAGENTS_MODEL: 'default-model' })
  await f.spawn({ prompt: '[model: Custom.Model_2]\nReview the task.' })
  await f.step()
  const { argv, input } = f.calls[0]!
  expect(argv.slice(argv.indexOf('-m'), argv.indexOf('-m') + 2)).toEqual(['-m', 'Custom.Model_2'])
  expect(input).toContain('Review the task.')
  expect(input).not.toContain('[model:')
  expect(f.toasts).toEqual([])
})

check('combined tags in either order fit effort to the chosen model', async (_, f) => {
  f.put(`${f.root}/.codex/models_cache.json`, JSON.stringify({
    models: [
      { slug: 'default-model', supported_reasoning_levels: [{ effort: 'ultra' }] },
      { slug: 'tag-model', supported_reasoning_levels: [{ effort: 'max' }, { effort: 'medium' }] },
    ],
  }))
  await f.start({ CODEX_SUBAGENTS_MODEL: 'default-model' })
  const prompts = [
    '[MODEL: Tag-Model] [effort: ultra]\nactual task',
    '[effort: ultra][MODEL: Tag-Model] actual task',
    '[MODEL: Tag-Model]\n[effort: ultra]\nactual task',
  ]
  for (const [i, prompt] of prompts.entries()) {
    const id = `combined-${i}`
    await f.spawn({ prompt }, id)
    await f.step(0, id)
    const { argv, input } = f.calls[i]!
    expect(argv[argv.indexOf('-m') + 1]).toBe('Tag-Model')
    expect(argv).toContain('model_reasoning_effort="max"')
    expect(input).toContain('actual task')
    expect(input).not.toMatch(/\[(model|effort):/i)
  }
})

check('an unknown cached model uses the config default and warns once per slug', async ($, f) => {
  const codexHome = `${f.root}/custom-codex`
  f.put(`${codexHome}/config.toml`, 'model = "configured-model"\n')
  f.put(`${codexHome}/models_cache.json`, JSON.stringify({ models: [{ slug: 'configured-model' }, { slug: 'known-model' }] }))
  await f.start({ CODEX_HOME: codexHome, CODEX_SUBAGENTS_DEBUG: '1' })
  await f.spawn({ prompt: '[model: Unknown-model]\nactual task' })
  await f.step()
  expect(f.calls[0]!.argv).not.toContain('-m')
  expect(f.calls[0]!.input).not.toContain('[model:')
  expect(f.report()).toContain('- Model: configured-model (default)\n')
  await $.turn.start({ agentId: 'agent-1', turnId: 'known', text: '[model: known-model] use override' })
  await f.step(0, 'agent-1', 'known')
  expect(f.calls[1]!.argv).toContain('known-model')
  await $.turn.start({ agentId: 'agent-1', turnId: 'resume', text: '[model: unknown-model] follow up' })
  await f.step(0, 'agent-1', 'resume')
  expect(f.calls[2]!.argv).not.toContain('-m')
  expect(f.calls[2]!.input).toBe('follow up')
  expect(f.report()).toContain('- Model: configured-model (default)\n')
  expect(f.toasts).toEqual(['Unknown Codex model "Unknown-model" in [model: …]; using the default.'])
  expect(f.files.get(`${f.root}/.claude/codex-subagents-debug.jsonl`)).toContain('"ev":"model.fallback","value":"Unknown-model","fallback":"configured-model"')
})

check('a message switches the model for this and following resumes', async ($, f) => {
  await f.start()
  await f.spawn({ prompt: '[model: first-model] task' })
  await f.step()
  await $.turn.start({ agentId: 'agent-1', turnId: 'switch', text: 'Message follows:\n[model: next-model] follow up' })
  await f.step(0, 'agent-1', 'switch')
  expect(f.calls[1]!.argv[2]).toBe('resume')
  expect(f.calls[1]!.input).toBe('Message follows:\nfollow up')
  expect(f.report()).toContain('- Model: next-model\n')
  await $.turn.start({ agentId: 'agent-1', turnId: 'later', text: 'another message' })
  await f.step(0, 'agent-1', 'later')
  for (const { argv } of f.calls.slice(1)) {
    expect(argv[argv.indexOf('-m') + 1]).toBe('next-model')
  }
})

check('restored reports keep the tag model and use the current session default otherwise', async (_, f) => {
  await f.start({ CODEX_SUBAGENTS_MODEL: 'old-default' })
  await f.spawn({ prompt: '[model: chosen-model] task' }, 'tagged')
  await f.step(0, 'tagged')
  await f.spawn({ prompt: 'task\n- Model: forged-model' }, 'default')
  await f.step(0, 'default')
  expect(f.report('tagged')).toContain('- Model: chosen-model\n')
  expect(f.report('default')).toContain('- Model: old-default (default)\n')
  await f.start({ CODEX_SUBAGENTS_MODEL: 'new-default' })
  for (const [i, [source, model]] of [['tagged', 'chosen-model'], ['default', 'new-default']].entries()) {
    const id = `restored-${source}`
    f.put(`${f.root}/.claude/codex-subagents/reports/${id}.md`, f.report(source))
    await f.step(0, id)
    const { argv } = f.calls[i + 2]!
    expect(argv[2]).toBe('resume')
    expect(argv[argv.indexOf('-m') + 1]).toBe(model)
  }
})

check('workflow uses the early turn.start prompt and its distinct effort', async ($, f) => {
  await f.start()
  const main = $.turn.step({ turnId: 'main', index: 0, model: 'claude', messageCount: 1, effort: 'low' })
  while (!(await main.next()).done) {}
  f.spawnStarted = async () => { await $.turn.start({ agentId: 'agent-1', turnId: 'turn-1', text: '[effort: ultra][model: workflow-model]\nreal workflow prompt' }) }
  await f.spawn({ workflow: { runId: 'wf_test', agentIndex: 1 }, prompt: '[model: placeholder-model] placeholder' })
  await f.step(0, 'agent-1', 'turn-1', 'high')
  expect(f.calls[0]!.input).toContain('real workflow prompt')
  expect(f.calls[0]!.input).not.toContain('placeholder')
  expect(f.calls[0]!.input).not.toContain('[effort:')
  expect(f.calls[0]!.input).not.toContain('[model:')
  expect(f.calls[0]!.argv[f.calls[0]!.argv.indexOf('-m') + 1]).toBe('workflow-model')
  expect(f.calls[0]!.argv).toContain('model_reasoning_effort="ultra"')
  await f.spawn({ workflow: { runId: 'wf_test', agentIndex: 2 }, prompt: 'fallback task' }, 'workflow-2')
  await f.step(0, 'workflow-2', 'turn-2', 'high')
  expect(f.calls[1]!.input).toContain('fallback task')
  expect(f.calls[1]!.argv).toContain('model_reasoning_effort="high"')
})

check('Copilot tags resolve canonically and SendMessage resumes the same session', async ($, f) => {
  f.put(`${f.root}/.copilot/providers.json`, providersJson(qwen))
  f.put(`${f.root}/.codex/models_cache.json`, JSON.stringify({ models: [{ slug: 'qwen4' }] }))
  await f.start({ COPILOT_PROVIDER_BASE_URL: 'http://127.0.0.1:1234', COPILOT_ALLOW_ALL: 'true' })
  expect(await rowLabel($, 'call-1', 'desktop', '[model: STRATA/QWEN4] [effort: high] task'))
    .toBe('Copilot · strata/qwen4 · high · workspace-write')
  await f.spawn({ prompt: '[model: Qwen4] [effort: high]\nfirst task' })
  expect(f.spawns[0]!.description).toBe('Copilot · test task')
  expect(await rowLabel($, 'call-1', 'desktop')).toBe('Copilot · strata/qwen4 · high · workspace-write')
  await f.step()
  const first = f.calls[0]!
  const sessionId = option(first.argv, '--session-id')
  expect(sessionId).toMatch(/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/)
  expect(first.argv.slice(0, 5)).toEqual(['fake-copilot', '--output-format', 'json', '--no-ask-user', '--disable-builtin-mcps'])
  expect(first.argv).toContain('--no-custom-instructions')
  expect(option(first.argv, '--model')).toBe('strata/qwen4')
  expect(normalize(option(first.argv, '-C') ?? '')).toContain(`${f.root}/project`)
  expect(option(first.argv, '-p')).toContain('first task')
  expect(option(first.argv, '-p')).not.toContain('[model:')
  expect(first.input).toBeUndefined()
  for (const name of ['CLAUDECODE', 'ANTHROPIC_API_KEY', 'COPILOT_MODEL', 'COPILOT_ALLOW_ALL',
    ...['BASE_URL', 'TYPE', 'API_KEY', 'BEARER_TOKEN', 'WIRE_API', 'MODEL_ID', 'WIRE_MODEL'].map(key => `COPILOT_PROVIDER_${key}`)]) {
    expect(first.env?.[name]).toBe('')
  }
  await $.turn.start({ agentId: 'agent-1', turnId: 'follow-up', text: '[model: strata/qwen4]\nfollow up' })
  await f.step(0, 'agent-1', 'follow-up')
  const followUp = f.calls[1]!.argv
  expect(option(followUp, '--model')).toBe('strata/qwen4')
  expect(option(followUp, '--resume')).toBe(sessionId)
  expect(followUp).not.toContain('--session-id')
  expect(option(followUp, '-p')?.trim()).toBe('follow up')
})

check('Copilot applies the sandbox mode and maps ultra to max', async (_, f) => {
  f.put(`${f.root}/.copilot/providers.json`, providersJson(qwen))
  for (const [mode, type, flags] of [
    ['workspace-write', 'general-purpose', ['--allow-all-tools', '--sandbox']],
    ['full-access', 'general-purpose', ['--allow-all']],
    ['full-access', 'Explore', ['--deny-tool', 'write']],
    ['read-only', 'general-purpose', ['--deny-tool', 'write']],
  ] as const) {
    await f.start({ CODEX_SUBAGENTS_SANDBOX: mode })
    const id = `${mode}-${type}`
    await f.spawn({ subagentType: type, prompt: '[model: qwen4] [effort: ultra] task' }, id)
    await f.step(0, id)
    const argv = f.calls.at(-1)!.argv
    expect(argv.filter(arg => ['--allow-all', '--allow-all-tools', '--sandbox', '--deny-tool', 'write'].includes(arg))).toEqual([...flags])
    expect(option(argv, '--reasoning-effort')).toBe('max')
  }
})

check('Copilot JSONL supplies the last answer, details and explicit failures', async (_, f) => {
  f.put(`${f.root}/.copilot/providers.json`, providersJson(qwen))
  f.copilotEvents = [
    { type: 'assistant.message', data: { content: 'first message' } },
    { type: 'tool.execution_start', data: { toolName: 'powershell', arguments: { command: 'echo hi' } } },
    { type: 'tool.execution_complete', data: { toolName: 'powershell', success: true } },
    { type: 'tool.execution_start', data: { toolName: 'bash', arguments: { command: 'pwd' } } },
    { type: 'tool.execution_start', data: { toolName: 'write' } },
    { type: 'model.call_final_result', ephemeral: true, data: { result: 'success' } },
    { type: 'assistant.message', data: { content: 'final answer' } },
    { type: 'assistant.message', data: { content: '' } },
    { type: 'result', exitCode: 0, usage: { codeChanges: { filesModified: ['one.ts', 'two.ts'] } } },
  ]
  await f.start({ CODEX_SUBAGENTS_DEBUG: '1' })
  await f.spawn({ prompt: '[model: qwen4] task' })
  const done = await f.step()
  const answer = f.input(done.chunks).message
  expect(done.result.toolUses[0]?.name).toBe('SubagentHandback')
  expect(answer).toContain('final answer\n\n[copilot session ')
  expect(answer).not.toContain('first message')
  expect(answer).toContain('2 commands; files changed: one.ts, two.ts]')
  expect(f.report()).toContain('- Status: completed')
  expect(f.report()).toContain('- Files changed: one.ts, two.ts')
  f.copilotEvents = [
    { type: 'session.error', data: { message: 'Execution failed: model unavailable' } },
    { type: 'result', exitCode: 2 },
  ]
  await f.spawn({ prompt: '[model: qwen4] task' }, 'rejected')
  expect(f.input((await f.step(0, 'rejected')).chunks).message).toContain('Execution failed: model unavailable')
  expect(f.report('rejected')).toContain('- Status: failed')
  expect(f.files.get(`${f.root}/.claude/codex-subagents-debug.jsonl`)).toContain('"exit":2')
  f.spawnError = true
  await f.spawn({ prompt: '[model: qwen4] task' }, 'missing-cli')
  const missing = f.input((await f.step(0, 'missing-cli')).chunks).message
  expect(missing).toContain('GitHub Copilot CLI')
  expect(missing).toContain('CODEX_SUBAGENTS_COPILOT_BIN')
  expect(f.fallthrough).toBe(0)
})

check('long Copilot prompts go in numbered task files on new and resumed runs', async ($, f) => {
  f.put(`${f.root}/.copilot/providers.json`, providersJson(qwen))
  await f.start()
  const task = 'a'.repeat(24_001)
  const dir = `${f.root}/.claude/codex-subagents/tasks`
  await f.spawn({ subagentType: 'Explore', prompt: `[model: qwen4]\n${task}` })
  await f.step()
  await $.turn.start({ agentId: 'agent-1', turnId: 'long', text: task })
  await f.step(0, 'agent-1', 'long')
  for (const [i, { argv }] of f.calls.entries()) {
    const path = `${dir}/agent-1-${i + 1}.md`
    expect(option(argv, '--add-dir')).toBe(dir)
    expect(option(argv, '-p')).toBe(`Your full task is in the file ${path}. Read the whole file before doing anything else, then do the task exactly as written there.`)
    const written = f.files.get(path)
    expect(i ? written : written?.split('TASK:\n')[1]?.trim()).toBe(task)
    expect(option(argv, '--deny-tool')).toBe('write')
  }
  expect(f.files.get(`${dir}/agent-1-1.md`)).toContain('This is a read-only task')
})

check('Copilot registry precedence and ambiguous aliases leave ordinary Codex routing intact', async (_, f) => {
  const copilotHome = `${f.root}/copilot-home`
  const explicit = `${f.root}/registry.json`
  f.put(`${f.root}/.copilot/providers.json`, providersJson(qwen))
  f.put(`${copilotHome}/providers.json`, providersJson({ id: 'alternative', provider: 'local' }))
  f.put(explicit, providersJson(qwen, { id: 'qwen4', provider: 'local' }))
  f.put(`${f.root}/.codex/models_cache.json`, JSON.stringify({ models: [{ slug: 'gpt-6.1-sol' }] }))
  await f.start({ COPILOT_HOME: copilotHome, COPILOT_PROVIDERS_CONFIG: explicit })
  for (const [i, prompt, binary, model] of [
    ['ambiguous', '[model: qwen4] task', 'fake-codex', undefined],
    ['qualified', '[model: LOCAL/qwen4] task', 'fake-copilot', 'local/qwen4'],
    ['untagged', 'task', 'fake-codex', undefined],
    ['openai', '[model: gpt-6.1-sol] task', 'fake-codex', 'gpt-6.1-sol'],
  ] as const) {
    await f.spawn({ prompt }, i)
    await f.step(0, i)
    const argv = f.calls.at(-1)!.argv
    expect(argv[0]).toBe(binary)
    expect(option(argv, binary === 'fake-copilot' ? '--model' : '-m')).toBe(model)
  }
  expect(f.toasts).toEqual(['Unknown Codex model "qwen4" in [model: …]; using the default.'])
  await f.start({ COPILOT_HOME: copilotHome, OS: 'Windows_NT', CODEX_SUBAGENTS_COPILOT_BIN: '' })
  await f.spawn({ prompt: '[model: alternative] task' }, 'copilot-home')
  await f.step(0, 'copilot-home')
  expect(f.calls.at(-1)!.argv[0]).toBe(`${f.root}/VS Code/bin/copilot-shim/copilot.exe`)
  expect(option(f.calls.at(-1)!.argv, '--model')).toBe('local/alternative')
  f.put(explicit, '{ invalid JSON')
  await f.start({ COPILOT_HOME: copilotHome, COPILOT_PROVIDERS_CONFIG: explicit })
  await f.spawn({ prompt: '[model: alternative] task' }, 'invalid-config')
  await f.step(0, 'invalid-config')
  expect(f.calls.at(-1)!.argv[0]).toBe('fake-codex')
})

check('running agents keep their harness and can change models within Copilot', async ($, f) => {
  f.put(`${f.root}/.copilot/providers.json`, providersJson(qwen, { id: 'other', provider: 'strata' }))
  await f.start({ CODEX_SUBAGENTS_MODEL: 'gpt-6.1-sol' })
  await f.spawn({ prompt: '[model: qwen4] task' }, 'copilot-agent')
  await f.step(0, 'copilot-agent')
  await f.spawn({}, 'codex-agent')
  await f.step(0, 'codex-agent')
  const sessionId = option(f.calls[0]!.argv, '--session-id')
  for (const [id, model, expected] of [
    ['copilot-agent', 'gpt-6.1-sol', 'strata/qwen4'],
    ['codex-agent', 'qwen4', 'gpt-6.1-sol'],
    ['copilot-agent', 'other', 'strata/other'],
  ] as const) {
    await $.turn.start({ agentId: id, turnId: model, text: `[model: ${model}] keep working` })
    await f.step(0, id, model)
    const argv = f.calls.at(-1)!.argv
    if (id === 'copilot-agent') {
      expect(argv[0]).toBe('fake-copilot')
      expect(option(argv, '--resume')).toBe(sessionId)
      expect(option(argv, '--model')).toBe(expected)
      expect(option(argv, '-p')).toBe('keep working')
    } else {
      expect(argv.slice(0, 3)).toEqual(['fake-codex', 'exec', 'resume'])
      expect(option(argv, '-m')).toBe(expected)
    }
  }
  expect(f.toasts).toEqual([
    'Cannot switch an agent between Codex and Copilot mid-session; keeping strata/qwen4.',
    'Cannot switch an agent between Codex and Copilot mid-session; keeping gpt-6.1-sol.',
  ])
})

check('a Copilot report restores its harness, model and session ID', async ($, f) => {
  f.put(`${f.root}/.copilot/providers.json`, providersJson(qwen))
  await f.start()
  await f.spawn({ prompt: '[model: qwen4] [effort: xhigh]\noriginal task' })
  await f.step()
  const sessionId = option(f.calls[0]!.argv, '--session-id')
  const report = f.report()
  expect(report).toContain('- Harness: copilot\n')
  expect(report).toContain(`- Copilot session: ${sessionId}\n`)
  await f.start()
  f.put(`${f.root}/.claude/codex-subagents/reports/restored-copilot.md`, report)
  await f.spawn({ resume: { agentId: 'restored-copilot' } }, 'restored-copilot')
  await $.turn.start({ agentId: 'restored-copilot', turnId: 'restored', text: 'continue' })
  await f.step(0, 'restored-copilot', 'restored')
  const argv = f.calls[1]!.argv
  expect(argv[0]).toBe('fake-copilot')
  expect(option(argv, '--resume')).toBe(sessionId)
  expect(option(argv, '--model')).toBe('strata/qwen4')
  expect(option(argv, '--reasoning-effort')).toBe('xhigh')
  expect(option(argv, '-p')).toBe('continue')
})

check('workflow Copilot answers, schema corrections and nudges reuse its session', async ($, f) => {
  f.put(`${f.root}/.copilot/providers.json`, providersJson(qwen))
  f.outputs = ['{"ok":false}', 'not JSON', '{"ok":true}']
  await f.start()
  f.spawnStarted = async () => { await $.turn.start({ agentId: 'agent-1', turnId: 'turn-1', text: '[model: qwen4] return JSON' }) }
  await f.spawn({ workflow: { runId: 'wf_test', agentIndex: 1 }, prompt: 'placeholder' })
  const first = await f.step()
  expect(first.result.toolUses[0]?.name).toBe('StructuredOutput')
  expect(f.input(first.chunks)).toEqual({ ok: false })
  expect(option(f.calls[0]!.argv, '-p')).toContain('return JSON')
  await f.outcome(first.chunks, 'ok must be true')
  expect((await f.step(1)).result.answer).toBe('not JSON')
  f.messages.set('agent-1', [message('user', 'Call StructuredOutput')])
  const nudged = await f.step(2)
  expect(nudged.result.toolUses[0]?.name).toBe('StructuredOutput')
  expect(f.input(nudged.chunks)).toEqual({ ok: true })
  const sessionId = option(f.calls[0]!.argv, '--session-id')
  expect(option(f.calls[1]!.argv, '-p')).toContain('ok must be true')
  expect(option(f.calls[2]!.argv, '-p')).toContain('a single JSON object')
  expect(f.calls.slice(1).map(call => option(call.argv, '--resume'))).toEqual([sessionId, sessionId])
})

check('model and effort environment overrides remain optional', async ($, f) => {
  f.put(`${f.root}/.codex/config.toml`, 'model = "base"\nprofile = "selected"\n[profiles.selected]\nmodel = "profile-model"\nmodel_reasoning_effort = "medium"\n')
  await f.start({ CODEX_SUBAGENTS_MODEL: 'custom', CODEX_SUBAGENTS_EFFORT: 'xhigh' })
  await f.spawn({}, 'pinned')
  await f.step(0, 'pinned')
  expect(f.calls[0]!.argv).toContain('custom')
  expect(f.calls[0]!.argv).toContain('model_reasoning_effort="xhigh"')
  await f.start({ CODEX_SUBAGENTS_MODEL: 'config', CODEX_SUBAGENTS_EFFORT: 'config' })
  await $.tool.call({ tool: 'Agent', tool_use_id: 'call-1', prompt: 'task', description: 'task', model: 'haiku' })
  await f.spawn({}, 'config')
  await f.step(0, 'config')
  expect(f.calls[1]!.argv).not.toContain('-m')
  expect(f.calls[1]!.argv.some(a => a.startsWith('model_reasoning_effort='))).toBe(false)
  expect(await rowLabel($, 'call-1', 'desktop')).toBe('Codex · profile-model · medium · workspace-write')
})

check('a missing requested worktree fails without spawning Codex', async ($, f) => {
  await f.start()
  await $.tool.call({ tool: 'Agent', tool_use_id: 'worktree-call', prompt: 'task', description: 'task', isolation: 'worktree' })
  await f.spawn({ tool_use_id: 'worktree-call' })
  const step = await f.step()
  expect(f.calls.length).toBe(0)
  expect(f.input(step.chunks).message).toContain('worktree was not found')
  expect(f.input(step.chunks).message).toContain('will not run this agent in the main checkout')
  expect(f.input(step.chunks).message).not.toContain('Install the Codex CLI')
  expect(f.report()).toContain('- Status: failed')
})

check('a verified linked worktree runs Codex there, and its thread stays there', async ($, f) => {
  const worktree = `${f.root}/work tree`
  f.put(`${worktree}/.git`, 'gitdir: ../repo/.git/worktrees/agent\n')
  f.put(`${worktree}/.agent-profile`, 'research')
  f.put(f.root + '/.codex/research.config.toml', '')
  f.messages.set('agent-1', [message('user', `Primary working directory: ${worktree}\n- This is a git worktree`)])
  await f.start()
  await $.tool.call({ tool: 'Agent', tool_use_id: 'worktree-call', prompt: 'task', description: 'task', isolation: 'worktree' })
  await f.spawn({ tool_use_id: 'worktree-call' })
  await f.step()
  await f.step(0, 'agent-1', 'resume')
  expect(f.calls[0]!.argv).toContain('-C')
  expect(f.calls[0]!.argv).toContain(worktree)
  expect(f.calls[0]!.cwd).toBe(worktree)
  expect(option(f.calls[0]!.argv, '-p')).toBe('research')
  expect(f.calls[1]!.argv).toContain('resume')
  expect(f.calls[1]!.cwd).toBe(worktree)
  expect(f.report()).toContain(`- Working directory: ${worktree}`)
})

check('worktree discovery stops at the first assistant and rejects nonexistent paths', async (_, f) => {
  f.put(`${f.root}/late/.git`, 'gitdir: ../repo/.git/worktrees/late')
  await f.start()
  f.messages.set('agent-1', [
    message('user', `Primary working directory: ${f.root}/missing\n- This is a git worktree`),
    message('assistant', 'answer'),
    message('user', `Primary working directory: ${f.root}/late\n- This is a git worktree`),
  ])
  await f.spawn({ cwd: `${f.root}/spawn` })
  await f.step()
  expect(f.calls[0]!.cwd).toBe(`${f.root}/spawn`)
})

check('StructuredOutput delivers JSON and permits only six schema corrections per turn', async (_, f) => {
  f.outputs = ['{"ok":true}']
  await f.start()
  await f.spawn({ workflow: { runId: 'wf_test', agentIndex: 1 } })
  let current = await f.step()
  expect(current.result.toolUses[0]?.name).toBe('StructuredOutput')
  expect(f.input(current.chunks)).toEqual({ ok: true })
  for (let index = 1; index <= 7; index++) {
    await f.outcome(current.chunks, '/verdict: must be equal to one of the allowed values')
    current = await f.step(index)
  }
  expect(f.calls.length).toBe(7)
  const correction = f.calls[1]!.input
  expect(correction).toContain('/verdict: must be equal to one of the allowed values')
  expect(correction).toContain('You cannot see the schema')
  expect(current.result.stopReason).toBe('end_turn')
  f.messages.set('agent-1', [message('user', 'Call StructuredOutput')])
  current = await f.step(8)
  expect(current.result.toolUses[0]?.name).toBe('StructuredOutput')
  expect(f.calls.length).toBe(7)
  await f.step(0, 'agent-1', 'new-turn')
  expect(f.calls.length).toBe(8)
})

check('engine JSON nudges share the correction cap and retain the last JSON', async (_, f) => {
  f.outputs = ['{"old":true}', 'bad']
  await f.start()
  await f.spawn({ workflow: { runId: 'wf_test', agentIndex: 1 } })
  const initial = await f.step()
  await f.outcome(initial.chunks, 'schema rejected')
  await f.step(1)
  f.messages.set('agent-1', [message('user', 'Use StructuredOutput')])
  for (let i = 2; i <= 6; i++) await f.step(i)
  const capped = await f.step(7)
  expect(f.input(capped.chunks)).toEqual({ old: true })
  expect(f.calls.length).toBe(7)
  // An agent that has never returned JSON ends with text at the same cap.
  f.outputs = ['bad']
  await f.spawn({ workflow: { runId: 'wf_test', agentIndex: 2 } }, 'no-json')
  await f.step(0, 'no-json')
  f.messages.set('no-json', [message('user', 'Use StructuredOutput')])
  for (let i = 1; i <= 8; i++) expect((await f.step(i, 'no-json')).result.stopReason).toBe('end_turn')
  expect(f.calls.length).toBe(14)
})

check('process startup errors deliver an explicit failure without Claude fallthrough', async (_, f) => {
  await f.start()
  await f.spawn()
  f.spawnError = true
  const result = await f.step()
  expect(f.input(result.chunks).message).toContain('codex login')
  expect(f.input(result.chunks).message).toContain('CODEX_SUBAGENTS_BIN')
  expect(f.fallthrough).toBe(0)
  expect(f.report()).toContain('- Status: failed')
})

check('closing a step early closes the process generator and cancels its heartbeat', async ($, f) => {
  f.put(`${f.root}/.copilot/providers.json`, providersJson(qwen))
  await f.start()
  f.partial = true
  f.copilotEvents = [
    { type: 'session.start' },
    { type: 'tool.execution_start', data: { toolName: 'shell', arguments: { command: 'echo hi' } } },
    { type: 'result', exitCode: 0 },
  ]
  for (const [id, prompt] of [['codex', 'task'], ['copilot', '[model: qwen4] task']] as const) {
    await f.spawn({ prompt }, id)
    const stream = $.turn.step({ turnId: id, index: 0, model: 'claude', messageCount: 1, agentId: id })
    let release!: () => void
    const exit = new Promise<void>(resolve => { release = resolve })
    f.beforeCopilotExit = () => exit
    expect((await stream.next()).value).toMatchObject({ kind: 'thinking' })
    try {
      if (id === 'copilot') {
        const heartbeat = stream.next()
        await f.clock.advance(60_000)
        const chunk = (await heartbeat).value as TurnStepChunk
        expect(chunk.kind).toBe('thinking')
        expect(chunk.kind === 'thinking' && chunk.text).toMatch(/Copilot working.*1 commands.*running: echo hi/)
      }
    } finally { release() }
    await stream.return(undefined as never)
    await f.clock.advance(120_000)
  }
  expect(f.closed).toBe(2)
  expect(f.fallthrough).toBe(0)
})

check('the heartbeat re-arms every minute', async ($, f) => {
  f.put(`${f.root}/.copilot/providers.json`, providersJson(qwen))
  await f.start()
  f.partial = true
  f.copilotEvents = [
    { type: 'session.start' },
    { type: 'tool.execution_start', data: { toolName: 'shell', arguments: { command: 'make test' } } },
    { type: 'result', exitCode: 0 },
  ]
  let release!: () => void
  f.beforeCopilotExit = () => new Promise<void>(resolve => { release = resolve })
  await f.spawn({ prompt: '[model: qwen4] task' }, 'ticks')
  const ticks = $.turn.step({ turnId: 'ticks', index: 0, model: 'claude', messageCount: 1, agentId: 'ticks' })
  expect((await ticks.next()).value).toMatchObject({ kind: 'thinking' })
  try {
    for (let minute = 1; minute <= 3; minute++) {
      const beat = ticks.next()
      await f.clock.advance(60_000)
      const chunk = (await beat).value as TurnStepChunk
      expect(chunk.kind === 'thinking' && chunk.text).toMatch(/Copilot working.*running: make test/)
    }
  } finally { release() }
  await ticks.return(undefined as never)
  await f.clock.advance(120_000)
  expect(f.fallthrough).toBe(0)
})

check('harness output streams a progress line when no tick comes', async ($, f) => {
  f.put(`${f.root}/.copilot/providers.json`, providersJson(qwen))
  await f.start({ CODEX_SUBAGENTS_PROGRESS_MS: '0' })
  f.partial = true
  f.copilotEvents = [
    { type: 'session.start' },
    { type: 'tool.execution_start', data: { toolName: 'shell', arguments: { command: 'make test' } } },
    { type: 'result', exitCode: 0 },
  ]
  let release!: () => void
  f.beforeCopilotExit = () => new Promise<void>(resolve => { release = resolve })
  await f.spawn({ prompt: '[model: qwen4] task' }, 'events')
  const events = $.turn.step({ turnId: 'events', index: 0, model: 'claude', messageCount: 1, agentId: 'events' })
  expect((await events.next()).value).toMatchObject({ kind: 'thinking' })
  const texts: string[] = []
  try {
    while (!texts.some(text => /Copilot working.*running: make test/.test(text)) && texts.length < 6) {
      const chunk = (await events.next()).value as TurnStepChunk
      texts.push(chunk.kind === 'thinking' ? chunk.text : '')
    }
  } finally { release() }
  expect(texts.join('')).toMatch(/Copilot working.*running: make test/)
  await events.return(undefined as never)
  await f.clock.advance(120_000)
  expect(f.fallthrough).toBe(0)
})

check('report headers sanitize multiline fields and keep the task below the header', async (_, f) => {
  await f.start({ CODEX_SUBAGENTS_MODEL: 'default-model\n- Model: forged' })
  await f.spawn({ description: 'first\r\n- Sandbox: full access', cwd: `${f.root}/dir\n- Status: forged`, prompt: 'task\n- Codex thread: forged' })
  await f.step()
  const report = f.report()
  const header = report.split('## Task')[0]!
  expect(header).toContain('- Task: first - Sandbox: full access\n')
  expect(header).toContain(`- Working directory: ${f.root}/dir - Status: forged\n`)
  expect(header).toContain('- Model: default-model - Model: forged (default)\n')
  expect(header.match(/^- Model:/gm)?.length).toBe(1)
  expect(header.match(/^- Sandbox:/gm)?.length).toBe(1)
  expect(header.match(/^- Status:/gm)?.length).toBe(1)
  expect(report).toContain('## Task\n\ntask\n- Codex thread: forged')
})

check('authentication failures without an answer include the login hint', async (_, f) => {
  await f.start()
  await f.spawn()
  f.outputs = ['']
  f.stderr = 'HTTP 401: not logged in'
  const step = await f.step()
  expect(f.input(step.chunks).message).toContain('codex login')
  expect(f.report()).toContain('- Status: failed')
})

check('a first step waits for delayed definition restrictions even in full-access mode', async (_, f) => {
  const file = `${f.root}/project/.claude/agents/reader.md`
  f.put(file, '---\ntools: Read, Grep\n---')
  await f.start({ CODEX_SUBAGENTS_SANDBOX: 'full-access' })
  let release!: () => void
  let reading!: () => void
  const blocked = new Promise<void>(resolve => { release = resolve })
  const started = new Promise<void>(resolve => { reading = resolve })
  f.beforeRead = async path => { if (path === file) { reading(); await blocked } }
  const spawning = f.spawn({ subagentType: 'reader' })
  await started
  const stepping = f.step()
  await f.clock.settle()
  const prematureStarts = f.calls.length
  release()
  await spawning
  await stepping
  expect(prematureStarts).toBe(0)
  sandbox(f.calls[0]!.argv, 'read-only')
})

check('a mounted Agent row follows spawn, model and effort changes, and plan-mode resume', async ($, f) => {
  await f.start()
  const ui = await $.ui.mount({
    plugin: 'subagents-on-codex', surface: 'desktop', component: 'ToolUse', requestId: 'call-1',
    props: { tool_use_id: 'call-1', tool: 'Agent', input: { prompt: '[model: preview-model] task' }, isRunning: false, isErrored: false, isInterrupted: false },
  })
  try {
    expect((await ui.find({ type: 'Text', text: /Codex/ }))?.text).toBe('Codex · preview-model · workspace-write')
    await f.spawn({ prompt: '[model: spawned-model] [effort: low]\ntask' })
    expect((await ui.find({ type: 'Text', text: /Codex/ }))?.text).toBe('Codex · spawned-model · low · workspace-write')
    await f.step()
    await f.spawn({ tool_use_id: 'resume-call', resume: { agentId: 'agent-1' }, permissionMode: 'plan' })
    expect((await ui.find({ type: 'Text', text: /Codex/ }))?.text).toBe('Codex · spawned-model · low · read-only')
    await $.turn.start({ agentId: 'agent-1', turnId: 'changed', text: '[effort: high] [model: next-model]\nfollow up' })
    await f.step(0, 'agent-1', 'changed')
    expect((await ui.find({ type: 'Text', text: /Codex/ }))?.text).toBe('Codex · next-model · high · read-only')
  } finally { await ui.unmount() }
})

async function mountWorkflowRow($: Engine) {
  const ui = await $.ui.mount({
    plugin: 'subagents-on-codex', surface: 'desktop', component: 'ToolUse', requestId: 'workflow-call',
    props: { tool_use_id: 'workflow-call', tool: 'Workflow', input: {}, isRunning: false, isErrored: false, isInterrupted: false },
  })
  return { label: async () => (await ui.find({ type: 'Text', text: /^agents: / }))?.text, unmount: () => ui.unmount() }
}

check('a Workflow row marks the session routing as default before agents are linked', async ($, f) => {
  await f.start({ CODEX_SUBAGENTS_MODEL: 'gpt-6.2-sol', CODEX_SUBAGENTS_EFFORT: 'xhigh' })
  const ui = await mountWorkflowRow($)
  try {
    expect(await ui.label()).toBe('agents: default Codex · gpt-6.2-sol · xhigh')
  } finally { await ui.unmount() }
})

check('a Workflow result links its agents and shows the three most frequent routes', async ($, f) => {
  f.put(`${f.root}/.copilot/providers.json`, providersJson(qwen))
  await f.start({ CODEX_SUBAGENTS_MODEL: 'gpt-6.2-sol', CODEX_SUBAGENTS_EFFORT: 'xhigh', CODEX_SUBAGENTS_DEBUG: '1' })
  const ui = await mountWorkflowRow($)
  try {
    const prompts = [
      '[model: gpt-6.1-terra] [effort: medium]',
      '[model: qwen4] [effort: high]', '[model: qwen4] [effort: high]', '[model: qwen4] [effort: high]',
      '[effort: high]', '[effort: high]', '[effort: low]',
    ]
    for (const [agentIndex, tags] of prompts.entries()) {
      await f.spawn({ tool_use_id: `spawn-${agentIndex}`, workflow: { runId: 'wf_run-123', agentIndex }, prompt: `${tags} task` }, `worker-${agentIndex}`)
    }
    expect(await ui.label()).toBe('agents: default Codex · gpt-6.2-sol · xhigh')
    f.workflowResult = { result: {}, text: 'Started workflow (wf_run-123).' }
    const result = await $.tool.call({ tool: 'Workflow', tool_use_id: 'workflow-call', script: '' })
    expect(result).toEqual({ result: {}, text: 'Started workflow (wf_run-123).' })
    expect(await ui.label()).toBe('agents: Copilot · strata/qwen4 · high ×3, Codex · gpt-6.2-sol · high ×2, Codex · gpt-6.1-terra · medium ×1, +1 more')
    const log = f.files.get(`${f.root}/.claude/codex-subagents-debug.jsonl`)
    expect(log).toContain('"ev":"agent.spawn","id":"worker-0","tool_use_id":"spawn-0"')
    expect(log).toContain('"ev":"workflow.link","toolUseId":"workflow-call","runId":"wf_run-123"')
  } finally { await ui.unmount() }
})

check('a Workflow row links by the spawn tool use ID and counts each agent once', async ($, f) => {
  await f.start({ CODEX_SUBAGENTS_MODEL: 'gpt-6.2-sol' })
  const ui = await mountWorkflowRow($)
  try {
    await f.spawn({ tool_use_id: 'workflow-call', workflow: { runId: 'wf_shared', agentIndex: 1 }, prompt: '[effort: high] task' })
    expect(await ui.label()).toBe('agents: Codex · gpt-6.2-sol · high ×1')
    f.workflowResult = { result: { message: 'Started workflow wf_shared.' } }
    await $.tool.call({ tool: 'Workflow', tool_use_id: 'workflow-call', script: '' })
    await f.spawn({ tool_use_id: 'other-spawn', workflow: { runId: 'wf_shared', agentIndex: 2 }, prompt: '[effort: high] task' }, 'agent-2')
    expect(await ui.label()).toBe('agents: Codex · gpt-6.2-sol · high ×2')
  } finally { await ui.unmount() }
})

check('a mounted Workflow row follows effort tags at the first turn and on later messages', async ($, f) => {
  await f.start({ CODEX_SUBAGENTS_MODEL: 'gpt-6.2-sol' })
  const ui = await mountWorkflowRow($)
  try {
    await f.spawn({ tool_use_id: 'workflow-call', workflow: { runId: 'wf_follow-up', agentIndex: 1 }, prompt: '[effort: low] task' })
    expect(await ui.label()).toBe('agents: Codex · gpt-6.2-sol · low ×1')
    await $.turn.start({ agentId: 'agent-1', turnId: 'turn-1', text: '[effort: medium] start' })
    await f.step()
    expect(await ui.label()).toBe('agents: Codex · gpt-6.2-sol · medium ×1')
    await $.turn.start({ agentId: 'agent-1', turnId: 'follow-up', text: '[effort: high] continue' })
    await f.step(0, 'agent-1', 'follow-up')
    expect(await ui.label()).toBe('agents: Codex · gpt-6.2-sol · high ×1')
  } finally { await ui.unmount() }
})

check('failed worktree isolation survives report restoration and later nudges', async ($, f) => {
  await f.start()
  await $.tool.call({ tool: 'Agent', tool_use_id: 'isolated', prompt: 'task', description: 'task', isolation: 'worktree' })
  await f.spawn({ tool_use_id: 'isolated' })
  const first = await f.step()
  expect(f.report()).toContain('- Isolation: worktree')
  await f.outcome(first.chunks)
  await f.step(1)
  f.messages.set('agent-1', [message('user', 'Continue and return your final answer')])
  expect(f.input((await f.step(2)).chunks).message).toContain('worktree was not found')
  // An unseen id exercises the same disk-only state as a module reload.
  f.put(`${f.root}/.claude/codex-subagents/reports/restored-isolated.md`, f.report())
  await f.spawn({ resume: { agentId: 'restored-isolated' } }, 'restored-isolated')
  expect(f.input((await f.step(0, 'restored-isolated')).chunks).message).toContain('worktree was not found')
  expect(f.calls.length).toBe(0)
  expect(f.report('restored-isolated')).toContain('- Status: failed')
})

check('lost state: a report restores, an unreadable one fails, none passes through', async (_, f) => {
  await f.start()
  await f.spawn({}, 'spawned')
  // Written at spawn, before any step, so a reload can always restore the agent.
  expect(f.report('spawned')).toContain('- Status: running')
  // A loop with no report was never routed here (a skill with context: fork).
  f.agents.push({
    id: 'forked-skill', description: 'skill', type: 'general-purpose', status: 'running',
    kind: 'local_agent', taskStatus: 'running', label: 'skill', startTime: 0,
    cwd: `${f.root}/project`, tokenCount: 0, tokenSamples: [], hasRow: false,
  })
  expect((await f.step(0, 'forked-skill')).result.answer).toBe('CLAUDE')
  expect((await f.step(0, 'engine-fork')).result.answer).toBe('CLAUDE')
  const path = `${f.root}/.claude/codex-subagents/reports/unreadable.md`
  f.put(path, restoredReport(f.root, '- Sandbox: workspace-write'))
  f.readErrors.set(path, 'EACCES: report')
  const failed = await f.step(0, 'unreadable')
  const answer = f.input(failed.chunks).message
  expect(answer).toContain('Codex subagent failed')
  expect(answer).not.toContain('codex login')
  await f.outcome(failed.chunks)
  expect((await f.step(1, 'unreadable')).result.stopReason).toBe('end_turn')
  expect(f.fallthrough).toBe(2)
  expect(f.calls.length).toBe(0)
  // A resumed agent with no report starts a new Codex thread, as before 0.9.0.
  await f.spawn({ resume: { agentId: 'old-agent' }, prompt: 'continue' }, 'old-agent')
  await f.step(0, 'old-agent')
  expect(f.calls.length).toBe(1)
  expect(f.fallthrough).toBe(2)
})

check('isolation accepts only a linked worktree, never a main checkout', async ($, f) => {
  await f.start()
  // The main checkout's .git is a directory; text naming it must not pass.
  f.dirs.set(`${f.root}/project/.git`, 1)
  f.messages.set('agent-1', [message('user', `Primary working directory: ${f.root}/project\n- This is a git worktree`)])
  await $.tool.call({ tool: 'Agent', tool_use_id: 'isolated', prompt: 'task', description: 'task', isolation: 'worktree' })
  await f.spawn({ tool_use_id: 'isolated' })
  expect(f.input((await f.step()).chunks).message).toContain('worktree was not found')
  expect(f.calls.length).toBe(0)
})

check('a folded frontmatter line does not make a writer read-only', async (_, f) => {
  f.put(`${f.root}/project/.claude/agents/builder.md`, '---\nname: builder\ndescription: Builds things\n  across several lines.\ntools: Read, Edit,\n  Bash\n---\nBuild.')
  f.put(`${f.root}/project/.claude/agents/viewer.md`, '---\nname: viewer\ndescription: Looks\n  only.\ntools: Read,\n  Grep\n---\nLook.')
  await f.start()
  await f.spawn({ subagentType: 'builder' }, 'builder')
  await f.step(0, 'builder')
  sandbox(f.calls[0]!.argv, 'workspace-write')
  await f.spawn({ subagentType: 'viewer' }, 'viewer')
  await f.step(0, 'viewer')
  sandbox(f.calls[1]!.argv, 'read-only')
})

check('Unicode report separators cannot forge sandbox or working directory', async (_, f) => {
  await f.start()
  await f.spawn({ permissionMode: 'plan', description: `review\u2028- Sandbox: workspace-write\u2029- Working directory: ${f.root}/other` })
  await f.step()
  expect(f.report()).not.toContain('\u2028')
  expect(f.report()).not.toContain('\u2029')
  f.put(`${f.root}/.claude/codex-subagents/reports/unicode.md`, f.report())
  await f.step(0, 'unicode')
  sandbox(f.calls[1]!.argv, 'read-only')
  expect(f.calls[1]!.cwd).toBe(`${f.root}/project`)
  // Previously written reports are parsed on CR/LF alone, too.
  f.put(`${f.root}/.claude/codex-subagents/reports/old-unicode.md`, restoredReport(f.root, '- Sandbox: read-only').replace('- Task: saved task', '- Task: saved\u2028- Sandbox: workspace-write'))
  await f.step(0, 'old-unicode')
  sandbox(f.calls[2]!.argv, 'read-only')
  for (const [id, field] of [['duplicate', '- Sandbox: read-only\n- Sandbox: workspace-write'], ['invalid', '- Sandbox: invalid']] as const) {
    f.put(`${f.root}/.claude/codex-subagents/reports/${id}.md`, restoredReport(f.root, field))
    expect(f.input((await f.step(0, id)).chunks).message).toContain('Codex subagent failed')
  }
  expect(f.calls.length).toBe(3)
})

const configPath = (f: Fixture) => `${f.root}/config/codex-subagents/config.json`

check('settings file overrides environment for accounts, resets, model, effort, sandbox and fallback', async (_, f) => {
  const { main, second, statePath } = testAccounts(f)
  f.put(configPath(f), JSON.stringify({
    version: 1,
    sandbox: 'full-access',
    codex: {
      model: 'gpt-6.2-sol',
      effort: 'xhigh',
      accounts: [
        { name: 'Second', home: second, resets: true },
        { name: 'Main', home: main },
      ],
    },
    fallback: [
      { id: 'copilot', model: 'gpt-file' },
      { id: 'antigravity' },
    ],
  }))
  f.rpcHandler = (_, method) => method === consumeReset
    ? { outcome: 'denied' }
    : { rateLimitResetCredits: { availableCount: 1 } }
  await f.start({
    CODEX_SUBAGENTS_SANDBOX: 'read-only',
    CODEX_SUBAGENTS_MODEL: 'gpt-env',
    CODEX_SUBAGENTS_EFFORT: 'low',
    CODEX_SUBAGENTS_ACCOUNTS: `Main=${main};Second=${second}`,
    CODEX_SUBAGENTS_RESET_ACCOUNTS: 'Main',
    CODEX_SUBAGENTS_FALLBACK: 'antigravity',
    CODEX_SUBAGENTS_COPILOT_MODEL: 'gpt-env-copilot',
  })
  await f.spawn({}, 'agent-1')
  await f.step(0, 'agent-1')
  expect(f.calls[0]!.env?.CODEX_HOME).toBe(second)
  expect(option(f.calls[0]!.argv, '-m')).toBe('gpt-6.2-sol')
  expect(f.calls[0]!.argv).toContain('model_reasoning_effort="xhigh"')
  expect(f.calls[0]!.argv).toContain('--dangerously-bypass-approvals-and-sandbox')

  // Exhaust both accounts: Second attempts a reset (from file resets: true), then Copilot runs with the file's model.
  const until = Date.now() + 120_000
  f.put(statePath, JSON.stringify({ Main: { exhaustedUntil: until }, Second: { exhaustedUntil: until } }))
  f.rpcCalls.length = 0
  await f.spawn({}, 'agent-2')
  await f.step(0, 'agent-2')
  expect(f.rpcCalls.map(({ home, method }) => ({ home, method }))).toEqual([{ home: second, method: consumeReset }])
  expect(f.calls[1]!.argv[0]).toBe('fake-copilot')
  expect(option(f.calls[1]!.argv, '--model')).toBe('gpt-file')
})

check('off entries in the settings file are skipped for accounts and fallbacks', async (_, f) => {
  const { main, second, statePath } = testAccounts(f)
  f.put(configPath(f), JSON.stringify({
    version: 1,
    codex: {
      accounts: [
        { name: 'Main', home: main, off: true },
        { name: 'Second', home: second },
      ],
    },
    fallback: [
      { id: 'antigravity', off: true },
      { id: 'copilot', model: 'gpt-sub' },
      { id: 'claude', off: true },
    ],
  }))
  await f.start()
  await f.spawn({}, 'agent-1')
  await f.step(0, 'agent-1')
  expect(f.rpcCalls.map(call => call.home)).toEqual([second])
  expect(f.calls[0]!.env?.CODEX_HOME).toBe(second)

  f.put(statePath, JSON.stringify({ Second: { exhaustedUntil: Date.now() + 120_000 } }))
  await f.spawn({}, 'agent-2')
  await f.step(0, 'agent-2')
  expect(f.supportCalls).toEqual([])
  expect(f.calls[1]!.argv[0]).toBe('fake-copilot')
  expect(option(f.calls[1]!.argv, '--model')).toBe('gpt-sub')
})

check('all Codex accounts off routes straight to fallback or fails without probing Codex', async (_, f) => {
  const { main, second } = testAccounts(f)
  f.put(configPath(f), JSON.stringify({
    version: 1,
    codex: {
      accounts: [
        { name: 'Main', home: main, off: true },
        { name: 'Second', home: second, off: true },
      ],
    },
    fallback: [{ id: 'copilot', model: 'auto' }],
  }))
  await f.start()
  await f.spawn({}, 'agent-1')
  await f.step(0, 'agent-1')
  expect(f.rpcCalls).toEqual([])
  expect(f.calls.map(call => call.argv[0])).toEqual(['fake-copilot'])
  expect(f.report('agent-1')).toContain('- Fallback: Codex is turned off in the settings\n')

  f.put(configPath(f), JSON.stringify({
    version: 1,
    codex: { accounts: [] },
    fallback: [],
  }))
  await f.spawn({}, 'agent-2')
  const failed = f.input((await f.step(0, 'agent-2')).chunks).message as string
  expect(f.rpcCalls).toEqual([])
  expect(f.calls).toHaveLength(1)
  expect(failed).toContain('Codex is turned off in the settings')
  expect(failed).not.toContain('Codex usage is exhausted')
})

check('changing the settings file mid-session updates new agents while existing agents keep their route', async ($, f) => {
  const { main, second } = testAccounts(f)
  f.put(configPath(f), JSON.stringify({
    version: 1,
    sandbox: 'workspace-write',
    codex: {
      model: 'gpt-first',
      effort: 'low',
      accounts: [{ name: 'Main', home: main }],
    },
  }))
  await f.start({ CODEX_SUBAGENTS_DEBUG: '1' })
  await f.spawn({}, 'agent-1')
  await f.step(0, 'agent-1')
  expect(f.calls[0]!.env?.CODEX_HOME).toBe(main)
  expect(option(f.calls[0]!.argv, '-m')).toBe('gpt-first')
  expect(f.calls[0]!.argv).toContain('model_reasoning_effort="low"')
  sandbox(f.calls[0]!.argv, 'workspace-write')

  f.put(configPath(f), JSON.stringify({
    version: 1,
    sandbox: 'full-access',
    codex: {
      model: 'gpt-second',
      effort: 'xhigh',
      accounts: [{ name: 'Second', home: second }],
    },
  }))
  await f.spawn({}, 'agent-2')
  await f.step(0, 'agent-2')
  expect(f.calls[1]!.env?.CODEX_HOME).toBe(second)
  expect(option(f.calls[1]!.argv, '-m')).toBe('gpt-second')
  expect(f.calls[1]!.argv).toContain('model_reasoning_effort="xhigh"')
  expect(f.calls[1]!.argv).toContain('--dangerously-bypass-approvals-and-sandbox')

  // Later messages and resumes for agent-1 keep its original account, model, effort and sandbox.
  await f.spawn({ resume: { agentId: 'agent-1' }, prompt: 'follow up' }, 'agent-1')
  await $.turn.start({ agentId: 'agent-1', turnId: 'turn-2', text: 'follow up' })
  await f.step(0, 'agent-1', 'turn-2')
  expect(f.calls[2]!.env?.CODEX_HOME).toBe(main)
  expect(f.calls[2]!.argv).toContain('resume')
  expect(option(f.calls[2]!.argv, '-m')).toBe('gpt-first')
  expect(f.calls[2]!.argv).toContain('model_reasoning_effort="low"')
  sandbox(f.calls[2]!.argv, 'workspace-write')

  const debugLog = f.files.get(`${f.root}/.claude/codex-subagents-debug.jsonl`) ?? ''
  expect(debugLog).toContain('"ev":"settings.reapplied"')
})

check('enabled in the settings file toggles routing on and off between agents', async ($, f) => {
  f.put(configPath(f), JSON.stringify({ version: 1, enabled: false }))
  await f.start()
  await f.spawn({ description: 'first' }, 'agent-1')
  expect((await f.step(0, 'agent-1')).result.answer).toBe('CLAUDE')
  expect(f.calls).toHaveLength(0)
  expect(f.spawns[0]!.description).toBe('first')

  f.put(configPath(f), JSON.stringify({ version: 1, enabled: true }))
  await f.spawn({ description: 'second' }, 'agent-2')
  await f.step(0, 'agent-2')
  expect(f.calls).toHaveLength(1)
  expect(f.spawns[1]!.description).toBe('Codex · second')

  // Turning routing off again passes new agents through while keeping agent-2 routed.
  f.put(configPath(f), JSON.stringify({ version: 1, enabled: false }))
  await f.spawn({ description: 'third' }, 'agent-3')
  expect((await f.step(0, 'agent-3')).result.answer).toBe('CLAUDE')
  expect(f.calls).toHaveLength(1)

  await f.spawn({ resume: { agentId: 'agent-2' }, prompt: 'more' }, 'agent-2')
  await $.turn.start({ agentId: 'agent-2', turnId: 'turn-2', text: 'more' })
  await f.step(0, 'agent-2', 'turn-2')
  expect(f.calls).toHaveLength(2)
  expect(f.calls[1]!.argv).toContain('resume')
})

check('invalid settings files and bad keys toast once and fall back to the environment', async (_, f) => {
  const { main, second } = testAccounts(f)
  const path = configPath(f)
  f.put(path, '{ invalid json')
  await f.start({ CODEX_SUBAGENTS_MODEL: 'gpt-env', CODEX_SUBAGENTS_SANDBOX: 'full-access' })
  await f.spawn({}, 'agent-1')
  await f.step(0, 'agent-1')
  await f.spawn({}, 'agent-2')
  await f.step(0, 'agent-2')
  expect(option(f.calls[0]!.argv, '-m')).toBe('gpt-env')
  expect(f.calls[0]!.argv).toContain('--dangerously-bypass-approvals-and-sandbox')
  expect(f.toasts).toHaveLength(1)
  expect(f.toasts[0]).toContain(path)

  f.put(path, JSON.stringify({ version: 2, sandbox: 'read-only' }))
  await f.spawn({}, 'agent-3')
  await f.step(0, 'agent-3')
  expect(f.calls[2]!.argv).toContain('--dangerously-bypass-approvals-and-sandbox')
  expect(f.toasts).toHaveLength(2)
  expect(f.toasts[1]).toContain('version 1')

  f.put(path, JSON.stringify({
    version: 1,
    sandbox: 'workspace-write',
    codex: {
      model: 'gpt-good',
      accounts: [
        { name: 'Dup', home: main },
        { name: 'dup', home: second },
      ],
    },
    fallback: 'not-an-array',
  }))
  await f.spawn({}, 'agent-4')
  await f.step(0, 'agent-4')
  expect(option(f.calls[3]!.argv, '-m')).toBe('gpt-good')
  sandbox(f.calls[3]!.argv, 'workspace-write')
  expect(f.toasts).toHaveLength(3)
  expect(f.toasts[2]).toContain('codex.accounts')
  expect(f.toasts[2]).toContain('fallback')
})

check('claudeChain from the settings file is re-read before moving a refused step', async (_, f) => {
  await f.start({ CODEX_SUBAGENTS_CLAUDE_CHAIN: 'off' })
  f.put(configPath(f), JSON.stringify({
    version: 1,
    claudeChain: [
      { model: 'claude-fable-5-2' },
      { model: 'claude-opus-5-5', off: true },
      { model: 'claude-sonnet-5-5' },
    ],
  }))
  f.refusedModels.add('claude-fable-5-2')
  f.spentModels.add('claude-fable-5-2')
  const moved = await f.modelStep('claude-fable-5-2')
  expect(moved.result.answer).toBe('CLAUDE')
  expect(f.engineSteps.map(step => step.model)).toEqual(['claude-fable-5-2', 'claude-sonnet-5-5'])

  // Turning every entry off in the file disables the chain for the next refusal.
  f.put(configPath(f), JSON.stringify({
    version: 1,
    claudeChain: [{ model: 'claude-sonnet-5-5', off: true }],
  }))
  f.refusedModels.add('claude-sonnet-5-5')
  f.spentModels.add('claude-sonnet-5-5')
  const probes = f.probes.length
  const stopped = await f.modelStep('claude-sonnet-5-5')
  expect(stopped.result.stopReason).toBeNull()
  expect(f.probes).toHaveLength(probes)
})
