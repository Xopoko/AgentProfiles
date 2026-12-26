import { blockedReason, checkWriterScope, effectiveSandbox, readDirectories } from '../core/task-access.mjs';
import crypto from 'node:crypto';
import path from 'node:path';
import { BatchLedger } from '../core/batches.mjs';
import { reserveAgent, startsLocal, ensureLocal } from '../core/local-agents.mjs';
import { createContext } from '../core/paths.mjs';
import { appendMetrics } from '../core/team-metrics.mjs';
import { bindSession, parentId, sessionIdentity, snapshot, TeamStore } from '../core/team-store.mjs';
import {
  ORCHESTRATION_DISABLED_MESSAGE,
  agentPool,
  assignedSelectionModels,
  assignedGuidance,
  launchAccess,
  parallelLimits,
  primaryChooses,
  buildOrchestratorGuidance,
  loadRoutingModelData,
  offeredModelsForExecutor,
  orchestrationDisabled,
  readRoutingTags,
  readSelectionCatalog,
  resolveModelAlias,
  resumeCandidate,
  routeNext,
  routeTask,
  withTaskEffort,
} from '../core/route.mjs';
import { loadScheme, updateUsage } from '../core/scheme.mjs';
import { liftStaleCodexMarks, refreshReserveSnapshot } from '../core/status.mjs';
import { antigravityQuotaGroup, readReserveSnapshot, sourceReserve } from '../core/reserve.mjs';
import { antigravityLimit, runAntigravity } from './antigravity.mjs';
import { runClaudeCode } from './claude-code.mjs';
import { checkCodexPreRun, runCodex } from './codex.mjs';
import {
  EXHAUSTION_FALLBACK_MS,
  LaunchFailed,
  agentDisplayName,
  continuationPrompt,
  saveOrchestrationReport,
} from './common.mjs';
import { runFreeHand } from './freehand.mjs';
import { runCopilot } from './copilot.mjs';
import { classifyTaskV1 } from '../core/classifier.mjs';
import { classifyTaskV2 } from '../core/classifier-v2.mjs';
import { parallelKey } from '../core/parallel.mjs';
import { pendingResult, selectAgents, validateWaitIds } from '../core/agent-list.mjs';
import { recordCommandCheck } from '../core/validation.mjs';
import { withProjectChecks } from './project-checks.mjs';

export {
  EXHAUSTION_FALLBACK_MS,
  LaunchFailed,
  agentDisplayName,
  continuationPrompt,
  saveOrchestrationReport,
} from './common.mjs';
export { checkCodexPreRun, clearCodexFeatureCache, probeCodexRateLimits, runCodex } from './codex.mjs';
export { probeAntigravityExhaustion, runAntigravity } from './antigravity.mjs';
export { COPILOT_PROMPT_LIMIT, runCopilot } from './copilot.mjs';
export { runFreeHand } from './freehand.mjs';
export { runClaudeCode } from './claude-code.mjs';

/**
 * Dispatch a single turn to the runner corresponding to `route.agent`.
 */
export async function runAgentTurn(ctx, route, opts) {
  const runnerOpts = {
    source: route.sourceConfig,
    executor: route.executorConfig,
    model: route.model,
    cliModel: route.cliModel,
    effort: route.effort,
    economy: opts.economy,
    extended: opts.extended,
    profile: opts.profile,
    sandbox: opts.sandbox,
    readOnly: opts.readOnly,
    readDirs: opts.readDirs,
    appleBuild: opts.appleBuild,
    cwd: opts.cwd,
    prompt: opts.prompt,
    threadId: opts.threadId,
    agyTotals: opts.agyTotals,
    isFollowUp: opts.isFollowUp,
    role: opts.role,
    agentId: opts.agentId,
    skipUsageWatch: opts.skipUsageWatch,
    signal: opts.signal,
    onProgress: opts.onProgress,
  };

  if (typeof opts.customRunner === 'function') {
    return await opts.customRunner(route, runnerOpts, ctx);
  }

  switch (route.agent) {
    case 'codex':
      return await runCodex(ctx, runnerOpts);
    case 'antigravity':
      return await withProjectChecks(ctx, runnerOpts, runAntigravity);
    case 'freehand':
      return await withProjectChecks(ctx, runnerOpts, runFreeHand, { readerShell: true });
    case 'copilot':
      return await runCopilot(ctx, runnerOpts);
    case 'claude-code':
      return await withProjectChecks(ctx, runnerOpts, runClaudeCode);
    default:
      throw new LaunchFailed(`Unsupported agent: ${route.agent}`);
  }
}

// Claude subscription limits and Antigravity quota pools apply to one model (pool), not the whole source.
function exhaustionReason(route) {
  return route.agent === 'antigravity' || (route.agent === 'claude-code' && route.sourceConfig?.vendor === 'anthropic')
    ? 'model-exhausted'
    : 'source-exhausted';
}

/**
 * Record source, Claude model or quota pool exhaustion in `~/.orchestration/usage.json`.
 * NEVER consumes any reset credit.
 */
export async function markSourceExhausted(ctx, route, untilMs) {
  return writeExhaustion(ctx, route, exhaustionTime(untilMs, ctx.now()));
}

function exhaustionTime(untilMs, now) {
  const estimated = !(Number.isFinite(untilMs) && untilMs > now && untilMs <= 8.64e15);
  return { until: estimated ? now + EXHAUSTION_FALLBACK_MS : Math.round(untilMs), estimated };
}

async function writeExhaustion(ctx, route, { until: safeUntil, estimated }) {
  await updateUsage((u) => {
    let marks = u.sources;
    let key = route.source;
    if (route.agent === 'antigravity' && route.sourceConfig?.vendor === 'google') {
      marks = u.models;
      key = 'antigravity:' + antigravityQuotaGroup(route.model);
    } else if (route.agent === 'claude-code' && route.sourceConfig?.vendor === 'anthropic' && route.model) {
      marks = u.models;
      key = resolveModelAlias(route.model.toLowerCase().replace(/\[[^\]]*\]$/, '')).toLowerCase();
    }
    const previous = marks[key];
    const until = typeof previous === 'number' ? previous : previous?.exhaustedUntil;
    if (until > safeUntil || (until === safeUntil && estimated)) return u;
    const mark = { ...previous, exhaustedUntil: safeUntil };
    if (estimated) mark.estimated = true;
    else delete mark.estimated;
    marks[key] = mark;
    return u;
  }, ctx);

  return safeUntil;
}

async function checkPreRunExhaustion(ctx, route, scheme, opts) {
  if (opts.skipPreRunProbe || opts.customRunner) return { exhausted: false };
  if (scheme.sources?.some((source) => source.reservePercent > 0) && route.sourceConfig.kind === 'subscription') {
    const cached = opts.reserveSnapshot ?? await readReserveSnapshot(ctx, scheme);
    const policy = sourceReserve(route.sourceConfig, cached, ctx.now(), route.model);
    if (policy.percent > 0) {
      const current = opts.reserveSnapshot ?? await refreshReserveSnapshot(ctx, scheme, {
        sourceIds: [route.source], force: true,
      }).catch(() => null);
      const reserve = current ? sourceReserve(route.sourceConfig, current, ctx.now(), route.model) : null;
      if (reserve && !reserve.blocked && reserve.percent > 0) return { exhausted: false };
      const exhaustion = route.agent === 'antigravity' ? 'model-exhausted' : 'source-exhausted';
      return {
        exhausted: true,
        exhaustedUntil: reserve?.resetsAt,
        reason: reserve?.reason === 'exhausted' ? exhaustion :
          reserve?.reason === 'threshold' ? 'reserve-threshold' : 'reserve-unknown',
      };
    }
  }
  if (route.agent === 'codex') {
    return await checkCodexPreRun(ctx, route.sourceConfig);
  }
  if (route.agent === 'antigravity') {
    const limit = await antigravityLimit(ctx, undefined, route.model);
    return limit ? { exhausted: true, exhaustedUntil: limit.estimated ? undefined : limit.until, reason: 'model-exhausted' } : { exhausted: false };
  }
  return { exhausted: false };
}

function routeEvent(kind, at, item, reason = item.reason, resetsAt = item.resetsAt) {
  const validTime = typeof resetsAt === 'string' ? Date.parse(resetsAt) : resetsAt;
  return {
    at,
    kind,
    ...Object.fromEntries(['executor', 'source', 'model'].filter((key) => item[key]).map((key) => [key, String(item[key]).slice(0, 100)])),
    ...(reason ? { reason } : {}),
    ...(Number.isFinite(validTime) && validTime > 0 && validTime <= 8.64e15
      ? { resetsAt: new Date(validTime).toISOString(), ...(item.estimated === true && { estimated: true }) }
      : {}),
  };
}

function assignmentEvents(route, at) {
  return [
    ...(route.routingSkipped ?? []).map((item) => routeEvent('skipped', at, item)),
    ...(route.substituted && route.selectionPlan?.metadata?.requestedModel
      ? [routeEvent('fallback', at, { model: route.selectionPlan.metadata.requestedModel }, 'model-unavailable')]
      : []),
    routeEvent('assigned', at, route),
  ].slice(-8);
}

function effortTurn(at, requested, route, phase, reused) {
  return { at, requested: requested || null, applied: route.effort || null, model: route.model,
    ...(phase && { phase }), ...(reused !== undefined && { reused }), validation: {} };
}

// Apply the same aliases and effort suffixes as routing. A Qwen card runs
// as "local" in Claude Code and an AGY session may have changed effort.
function sameModel(route, requested) {
  if (!requested || resolveModelAlias(requested) === resolveModelAlias(route.model)) return true;
  if (!route.executorConfig) return false;
  const match = offeredModelsForExecutor(route.executorConfig, route.sourceConfig).match(requested);
  return match && withTaskEffort({ ...route, model: match.model }, route.effort).model === route.model;
}

// Concurrency is checked again on resume and does not change session identity.
function sessionSettings({ modelLimits, localLimit, ...settings } = {}) {
  return JSON.stringify(settings);
}

// Only prior, checked work on the same team, access level and provider route.
// The observer never loads a transcript, probes a server or starts a model.
function priorChecks(agents, current, route) {
  const counts = { passed: 0, failed: 0 };
  const key = model => parallelKey(model, resolveModelAlias);
  for (const other of agents.values()) {
    if (!other.finishedAt || other.finishedAt >= current.startedAt ||
        other.parentThreadId !== current.parentThreadId || other.sandbox !== current.sandbox) continue;
    for (const turn of other.effortTurns ?? []) {
      if (turn.agent !== route.agent || turn.source !== route.source || key(turn.model) !== key(route.model)) continue;
      if (typeof turn.checksPassed === 'boolean') counts[turn.checksPassed ? 'passed' : 'failed']++;
    }
  }
  return counts;
}

function compareChoices(agent, available, agents) {
  const defaulted = !agent.routingTask.model;
  const readOnly = agent.sandbox === 'read-only';
  const measure = (version, predict) => {
    try {
      return { version, defaulted, ...predict() };
    } catch {
      return { version, defaulted, model: null, reason: 'error' };
    }
  };
  let assigned;
  const profiles = () => assigned ??= assignedSelectionModels(agent.schemeSnapshot, agent.routingTask);
  agent.comparison = measure(1, () => classifyTaskV1(agent.task, profiles()));
  agent.comparisonV2 = measure(2, () => {
    const active = new Map(available().map(profile => [profile.model, profile.routes[0]]));
    const prediction = classifyTaskV2(agent.task, profiles(), {
      readOnly, available: active, checks: model => priorChecks(agents, agent, active.get(model)),
    });
    return { ...prediction, fallback: agent.schemeSnapshot.rules.selection.fallback };
  });
}

function formatProgressNote(agent, nowMs) {
  const startedMs = Date.parse(agent.startedAt);
  const mins = Number.isFinite(startedMs) ? Math.max(0, Math.floor((nowMs - startedMs) / 60_000)) : 0;
  const name = agentDisplayName(agent.route.agent);
  const parts = [
    `${name} (${agent.route.executor}) working`,
    `${mins} min`,
    `${agent.commands} commands`,
    `${agent.files.length} files`,
    agent.activity || 'running',
  ];
  if (agent.queue.length > 0) {
    parts.push(`${agent.queue.length} queued`);
  }
  return parts.join(' · ');
}

/**
 * Manages background subagents, routing, mid-run exhaustion migration,
 * follow-up message queues, reports, and wait notifications.
 */
export class AgentManager {
  /**
   * @param {import('../core/paths.mjs').CoreContextOptions & {
   *   orchestrator?: string,
   *   defaultCwd?: string,
   *   scheme?: object,
   *   gatewayUp?: boolean,
   *   codexModelsByHome?: any,
   *   copilotProviders?: any,
   *   agyModels?: any,
   *   skipPreRunProbe?: boolean,
   *   customRunner?: Function,
   *   automaticWriters?: boolean,
   * }} [opts]
   */
  constructor(opts = {}) {
    this.opts = opts;
    this.ctx = createContext(opts);
    this.orchestrator = opts.orchestrator || 'codex';
    this.defaultCwd = opts.defaultCwd || process.cwd();
    this.teamId = crypto.randomUUID();
    /** @type {Map<string, any>} */
    this.agents = new Map();
    /** @type {Set<() => void>} */
    this.waiters = new Set();
    this.batches = new BatchLedger(this);
  }

  async connect(parent) {
    this.store = await TeamStore.open(this.ctx, parent, this.defaultCwd);
    const { checkpoint, agents } = await this.store.restore(await this._currentScheme());
    this.teamId = parent;
    this.checkpoint = checkpoint;
    for (const agent of agents) this.agents.set(agent.id, agent);
    return this;
  }

  async setCheckpoint(text) {
    await this.store?.saveCheckpoint(text);
    this.checkpoint = text;
  }

  _notifyWaiters() {
    for (const fn of [...this.waiters]) {
      try {
        fn();
      } catch {}
    }
  }

  _routeOpts(schemeOverride) {
    return {
      ...this.opts,
      ...(schemeOverride ? { scheme: schemeOverride } : {}),
    };
  }

  async _currentScheme() {
    return this.opts.scheme ?? (await loadScheme(this.ctx)).scheme;
  }

  // Whether the user has turned orchestration off since this server started. Checked before
  // anything new is launched; a scheme that cannot be read keeps the earlier behaviour.
  async _disabledNow() {
    try {
      return orchestrationDisabled(await this._currentScheme());
    } catch {
      return false;
    }
  }

  /**
   * Load the latest scheme + model data and build orchestrator guidance.
   */
  async loadGuidance({ includeChoices = false, callerSandbox } = {}) {
    const scheme = await this._currentScheme();
    if (orchestrationDisabled(scheme)) {
      return { scheme, modelData: {}, ...buildOrchestratorGuidance(scheme) };
    }
    // Keep the tool prefix stable across turns. agent_models fetches fresh evidence.
    if (includeChoices && primaryChooses(scheme.rules?.selection?.mode) && scheme.subagents?.enabled !== false) {
      return assignedGuidance(scheme, callerSandbox);
    }
    const modelData = await loadRoutingModelData(scheme, this.ctx, {
      ...this.opts,
      skipGatewayProbe: this.opts.gatewayUp === undefined,
    });
    return {
      scheme,
      modelData,
      ...buildOrchestratorGuidance(scheme, modelData, callerSandbox),
    };
  }

  async selectionCatalog(params = {}, { signal, callerSandbox } = {}) {
    const scheme = await this._currentScheme();
    const opts = { ...this._routeOpts(scheme), signal };
    if (scheme.rules?.selection && !orchestrationDisabled(scheme) && !opts.skipPreRunProbe && !opts.customRunner) {
      await liftStaleCodexMarks(opts).catch(() => {});
    }
    signal?.throwIfAborted();
    const readOnly = params?.read_only === true;
    const excludeFullAccess = readOnly && launchAccess(scheme, callerSandbox).mixedAccess;
    const catalog = await readSelectionCatalog({ readOnly, excludeFullAccess }, opts);
    return catalog.enabled ? { ...catalog, parallel_limits: parallelLimits(scheme) } : catalog;
  }

  /**
   * Start a subagent in the background and return routing metadata immediately.
   *
   * @param {{
   *   task: string,
   *   name?: string,
   *   model?: string,
   *   effort?: string,
   *   allow_model_fallback?: boolean,
   *   matched_tags?: string[],
   *   selection_reason?: string,
   *   alternative_models?: string[],
   *   profile?: string,
   *   read_only?: boolean,
   *   readOnly?: boolean,
   *   cwd?: string,
   * }} params
   */
  async start(params, { signal, callerSandbox, parentThreadId, autoReuse = true, planning = {}, batchRef } = {}) {
    if (!params || typeof params.task !== 'string' || !params.task.trim()) {
      throw new Error('Parameter "task" is required and must be a non-empty string.');
    }

    if (params.skip_if_running !== undefined && typeof params.skip_if_running !== 'boolean') {
      throw new Error('skip_if_running must be a boolean.');
    }
    const tagged = readRoutingTags(params.task);
    const taskText = tagged.text.trim() || params.task.trim();
    const paramModel = typeof params.model === 'string' ? params.model.trim() : '';
    const requestedEffort =
      typeof params.effort === 'string' && params.effort.trim()
        ? params.effort.trim().toLowerCase()
        : tagged.effort;
    const profile =
      typeof params.profile === 'string' && params.profile.trim()
        ? params.profile.trim()
        : tagged.profile;
    const wantsReadOnly = Boolean(params.read_only ?? params.readOnly);
    const cwd =
      typeof params.cwd === 'string' && params.cwd.trim()
        ? path.resolve(this.defaultCwd, params.cwd.trim())
        : this.defaultCwd;

    // One initial snapshot per MCP call. Each job still checks its own access,
    // reserves a slot against live limits and rechecks grants before dispatch.
    const scheme = await (planning.scheme ??= this._currentScheme());
    if (orchestrationDisabled(scheme)) throw new Error(ORCHESTRATION_DISABLED_MESSAGE);
    // Codex can reveal a read-only turn only after caching a single launch
    // tool. Restrict new tasks before routing so writer-only cards stay out.
    const readOnly = wantsReadOnly || scheme.subagents?.sandbox === 'read-only' ||
      (callerSandbox === 'read-only' && launchAccess(scheme).unifiedLaunch);
    const access = readOnly && callerSandbox !== undefined ? launchAccess(scheme, callerSandbox) : null;
    const excludeFullAccess = access?.mixedAccess === true;
    if (!readOnly && callerSandbox !== undefined) {
      await checkWriterScope(callerSandbox, scheme, this.defaultCwd, cwd, this.opts.automaticWriters);
    }
    const readDirs = await readDirectories(params.read_dirs, readOnly);
    if (readOnly && params.apple_build) throw new Error('apple_build requires a writer.');
    const taggedChoice = scheme.rules?.selection && tagged.model;
    // A cached lead recommendation must not turn into an explicit model pin
    // after switching to queue order or local selection.
    const staleRecommendation = !primaryChooses(scheme.rules?.selection?.mode)
      && params.allow_model_fallback === true && (params.matched_tags || params.selection_reason);
    const requestedModel = taggedChoice || (staleRecommendation ? undefined : paramModel) || tagged.model;
    const parent = this.store?.parent ?? parentId(parentThreadId) ?? parentId(this.ctx.env.CODEX_THREAD_ID);
    const owner = typeof params.name === 'string' ? params.name.trim() : '';
    // A named follow-up is an explicit ownership signal. Never guess from
    // similar task prose, or repurpose a writer for an independent review.
    if (autoReuse && owner && ['integrate', 'test', 'fix', 'verify'].includes(params.phase) && !readDirs?.length) {
      const settings = sessionSettings(scheme.subagents);
      const matches = [...this.agents.values()].filter(a =>
        a.owner === owner && a.cwd === cwd && a.readOnly === readOnly && a.parentThreadId === parent &&
        (!excludeFullAccess || a.routingTask.excludeFullAccess) &&
        a.sandbox === effectiveSandbox(scheme, a.route.executorConfig, readOnly, callerSandbox) &&
        a.requestedProfile === profile && a.extended === (params.extended === true) &&
        !a.readDirs?.length && !a.hadReadDirs && sessionSettings(a.schemeSnapshot.subagents) === settings &&
        sameModel(a.route, requestedModel));
      const match = matches[0];
      if (matches.length === 1 && match.threadId && !match.resumeError && match.status === 'completed') {
        return this.message({ id: match.id, message: taskText, effort: requestedEffort, phase: params.phase,
          apple_build: params.apple_build, requireReadOnly: readOnly }, { signal, callerSandbox, parentThreadId, batchRef });
      }
    }
    const routingTask = {
      text: taskText,
      model: requestedModel,
      effort: requestedEffort,
      readOnly,
      excludeFullAccess,
      // A model tag is an explicit choice, even if a caller also passed a recommendation.
      allowModelFallback: taggedChoice ? false
        : typeof params.allow_model_fallback === 'boolean' ? params.allow_model_fallback : undefined,
      matchedTags: params.matched_tags,
      selectionReason: params.selection_reason,
      alternativeModels: params.alternative_models,
    };
    signal?.throwIfAborted();
    if (!this.opts.skipPreRunProbe && !this.opts.customRunner) {
      await (planning.probe ??= liftStaleCodexMarks(this._routeOpts(scheme)).catch(() => {}));
    }
    let availableProfiles;
    const route = await routeTask(routingTask, {
      ...this._routeOpts(scheme), signal, planning, observeSmart: read => { availableProfiles = read; },
    });
    signal?.throwIfAborted();

    if (!route.ok) {
      if (requestedModel && access?.fullAccessModels.includes(resolveModelAlias(requestedModel))) {
        throw new Error('This model has Full access. Use agent_start without read_only or choose another reader.');
      }
      throw new Error(route.error || 'Could not route task to any executor.');
    }

    const id = crypto.randomBytes(4).toString('hex');
    const startedAt = new Date(this.ctx.now()).toISOString();
    const name =
      typeof params.name === 'string' && params.name.trim()
        ? params.name.trim()
        : taskText.split(/\r?\n/)[0].trim().slice(0, 80);

    const agent = {
      id,
      identity: sessionIdentity(this.ctx, route.executorConfig, route.sourceConfig),
      name,
      owner,
      parentThreadId: parent,
      requestedProfile: profile,
      task: taskText,
      cwd,
      readOnly,
      routingTask,
      profile,
      profileMissingFor: undefined,
      schemeSnapshot: scheme,
      extended: params.extended === true,
      readDirs,
      appleBuild: params.apple_build === true,
      sandbox: effectiveSandbox(scheme, route.executorConfig, readOnly, callerSandbox),
      callerSandbox,
      route,
      status: 'running',
      startedAt,
      updatedAt: startedAt,
      finishedAt: null,
      threadId: null,
      lastAnswer: '',
      error: null,
      files: [],
      commands: 0,
      activity: 'starting',
      fallbackReason: route.substituted
        ? `model ${route.requestedModel || requestedModel} unavailable; substituted with ${route.executor}`
        : null,
      routingSelection: route.selectionPlan?.metadata,
      availableProfiles,
      routingEvents: assignmentEvents(route, startedAt),
      effortTurns: [effortTurn(startedAt, requestedEffort, route, params.phase)],
      // Saved with the agent before its CLI starts. Proves that this batch job was launched.
      batchRefs: batchRef && [{ ...batchRef, turn: 1 }],
      queue: [],
      abortController: null,
      turnPromise: null,
      stoppedByUser: false,
      delivered: false,
      notice: null,
      reportPath: path.join(this.ctx.orchestrationReportsDir, `${id}.md`),
    };

    // Same active assignment, not just the same owner or wording in another
    // project. Never silently merge independent runs or re-deliver an answer.
    const activeCopy = () => {
      for (const other of this.agents.values()) {
        if (other.status !== 'running' || other.effortTurns.length !== 1 || other.parentThreadId !== parent ||
            other.cwd !== cwd || other.task !== taskText || other.readOnly !== readOnly ||
            other.sandbox !== agent.sandbox || other.identity !== agent.identity ||
            other.route.model !== route.model || other.route.effort !== route.effort ||
            other.effortTurns[0].phase !== params.phase || other.profile !== profile ||
            other.appleBuild !== agent.appleBuild || other.extended !== agent.extended ||
            JSON.stringify(other.readDirs) !== JSON.stringify(readDirs)) continue;
        return other.id;
      }
    };
    const skip = id => ({ status: 'skipped', duplicate_of: id });
    const existing = params.skip_if_running === true && activeCopy();
    if (existing) return skip(existing);
    // Recheck after the asynchronous reservation. Another batch member may
    // have published an identical job while we waited for the same pool.
    try {
      await this._reserveSlot(agent, route, signal);
    } catch (error) {
      // An identical sibling may have just acquired the last slot.
      if (error.code === 'AGENT_LIMIT' && params.skip_if_running && !signal?.aborted) {
        const winner = activeCopy();
        if (winner) return skip(winner);
      }
      throw error;
    }
    const duplicate = activeCopy();
    if (duplicate && params.skip_if_running === true) {
      await this._releaseSlot(agent);
      return skip(duplicate);
    }
    if (duplicate) agent.effortTurns[0].duplicateOf = duplicate;
    agent.ordinal = this.agents.size;
    this.agents.set(id, agent);
    await this._startTurn(agent, taskText, false);

    return {
      id: agent.id,
      name: agent.name,
      phase: params.phase,
      ...(duplicate && { duplicate_of: duplicate }),
      executor: route.executor,
      agent: route.agent,
      source: route.source,
      model: route.model,
      effort: route.effort || undefined,
      level: route.level,
      ...(route.substituted ? { substituted: true } : {}),
      ...(agent.routingSelection ? { selection: agent.routingSelection } : {}),
    };
  }

  async _writeReport(agent, heartbeat = false) {
    agent.updatedAt = new Date(this.ctx.now()).toISOString();
    const record = heartbeat ? { ...agent.lastReport, updatedAt: agent.updatedAt } : {
      id: agent.id,
      orchestrator: this.orchestrator,
      name: agent.name,
      task: agent.task,
      cwd: agent.cwd,
      executor: agent.route.executor,
      source: agent.route.source,
      sourceName: agent.route.sourceConfig?.name,
      level: agent.route.level,
      agent: agent.route.agent,
      model: agent.route.model,
      effort: agent.route.effort,
      effortTurns: agent.effortTurns.map(t => ({ ...t, ...(t.validation && { validation: structuredClone(t.validation) }) })),
      parentThreadId: agent.parentThreadId,
      teamId: this.teamId,
      metrics: agent.metrics,
      checks: agent.checks?.slice(),
      profile: agent.profile,
      profileMissingFor: agent.profileMissingFor,
      sandbox: agent.sandbox,
      readOnly: agent.readOnly,
      status: agent.status,
      startedAt: agent.startedAt,
      updatedAt: agent.updatedAt,
      finishedAt: agent.finishedAt,
      routing: { selection: agent.routingSelection, events: [...agent.routingEvents] },
      comparison: agent.comparison,
      comparisonV2: agent.comparisonV2,
      threadId: agent.threadId,
      fallbackReason: agent.fallbackReason,
      files: [...agent.files],
      error: agent.error,
      answer: agent.lastAnswer,
    };
    agent.lastReport = record;
    // Progress and final status may be reported while an earlier write is pending.
    const state = this.store && !heartbeat && snapshot(agent);
    const write = (agent.reportWrite ?? Promise.resolve())
      .catch(() => {})
      .then(async () => {
        if (state) await this.store.save(agent.id, state);
        return saveOrchestrationReport(this.ctx, record);
      });
    agent.reportWrite = write;
    agent.reportPath = await write;
  }

  async _startTurn(agent, message, followUp) {
    const heartbeat = setInterval(() => {
      if (agent.status === 'running') void this._writeReport(agent, true).catch(() => {});
    }, 60_000);
    heartbeat.unref?.();
    const ready = this._writeReport(agent);
    agent.turnPromise = ready
      .then(() => this._runLoop(agent, message, followUp))
      .catch((err) => {
        agent.status = 'failed';
        agent.error = err instanceof Error ? err.message : String(err);
        agent.finishedAt = new Date(this.ctx.now()).toISOString();
        return this._writeReport(agent).catch(() => {});
      })
      .finally(async () => {
        clearInterval(heartbeat);
        await this._releaseSlot(agent);
        agent.turnPromise = null;
        this._notifyWaiters();
      });
    await ready;
  }

  async _reserveSlot(agent, route, signal) {
    // Read under the shared lock, after quota probes and any earlier launches.
    agent.releaseSlot = await reserveAgent(this.ctx, agentPool(route), async () => {
      const current = await this._currentScheme();
      signal?.throwIfAborted();
      if (orchestrationDisabled(current)) throw new Error(ORCHESTRATION_DISABLED_MESSAGE);
      return current.subagents;
    });
    if (signal?.aborted) {
      await this._releaseSlot(agent);
      signal.throwIfAborted();
    }
  }

  async _releaseSlot(agent) {
    const release = agent.releaseSlot;
    agent.releaseSlot = null;
    if (release) await release().catch(() => {});
  }

  _nextMessage(agent) {
    const { text, effort, readDirs, appleBuild, phase, callerSandbox, batchRef } = agent.queue.shift();
    agent.callerSandbox = callerSandbox;
    if (readDirs !== undefined) agent.readDirs = readDirs;
    agent.appleBuild = appleBuild;
    if (effort) {
      agent.routingTask.effort = effort;
      agent.route = withTaskEffort(agent.route, effort);
    }
    agent.effortTurns.push(effortTurn(new Date(this.ctx.now()).toISOString(), effort, agent.route, phase, Boolean(agent.threadId)));
    if (batchRef) (agent.batchRefs ??= []).push({ ...batchRef, turn: agent.effortTurns.length });
    return text;
  }

  async _runLoop(agent, firstMessage, firstIsFollowUp) {
    let currentMessage = firstMessage;
    let isFollowUp = firstIsFollowUp;

    while (true) {
      if (agent.stoppedByUser) {
        agent.status = 'cut off';
        agent.finishedAt = new Date(this.ctx.now()).toISOString();
        await this._writeReport(agent);
        return;
      }

      const turn = agent.effortTurns.at(-1);
      const checksBefore = agent.checks?.length ?? 0;
      const outcome = await this._runTurnWithMigration(agent, currentMessage, isFollowUp);
      if (agent.schemeSnapshot.rules?.selection?.mode === 'smart' && !agent.stoppedByUser && !outcome.cutOff) {
        const applied = agent.effortTurns.at(-1);
        const checks = agent.checks?.slice(checksBefore) ?? [];
        // Migration replaces the turn. Do not charge time or checks from
        // the first attempt to the model that took over.
        agent.effortTurns[agent.effortTurns.length - 1] = {
          ...applied, agent: agent.route.agent, source: agent.route.source,
          status: outcome.unavailable ? 'unavailable' : outcome.ok ? 'completed' : outcome.blocked ? 'blocked' : 'failed',
          ...(turn === applied && { ms: this.ctx.now() - Date.parse(turn.at) }),
          ...(turn === applied && checks.length && { checksPassed: checks.every(c => c.exitCode === 0) }),
        };
      }

      if (agent.stoppedByUser) {
        agent.status = 'cut off';
        agent.finishedAt = new Date(this.ctx.now()).toISOString();
        await this._writeReport(agent);
        return;
      }

      if (!outcome.ok) {
        agent.status = outcome.cutOff ? 'cut off' : outcome.blocked ? 'blocked' : 'failed';
        agent.error = outcome.error || null;
        agent.finishedAt = new Date(this.ctx.now()).toISOString();
        if (!outcome.cutOff && !outcome.blocked && agent.routingEvents.at(-1)?.kind !== 'failed') {
          agent.routingEvents.push(routeEvent('failed', agent.finishedAt, agent.route, 'execution-failed'));
        }
        await this._writeReport(agent);
        return;
      }

      // Check for queued follow-up messages before completing. While orchestration is off they
      // are dropped: the current turn finishes, but no continuation starts.
      if (agent.queue.length > 0) {
        const disabled = await this._disabledNow();
        if (agent.stoppedByUser) continue;
        if (!disabled) {
          currentMessage = this._nextMessage(agent);
          isFollowUp = true;
          agent.activity = 'continuing with queued message';
          await this._writeReport(agent);
          this._notifyWaiters();
          continue;
        }
        agent.notice = `${agent.queue.length} queued message(s) were not sent. ${ORCHESTRATION_DISABLED_MESSAGE}`;
        agent.queue.length = 0;
      }

      agent.status = 'completed';
      agent.error = null;
      agent.finishedAt = new Date(this.ctx.now()).toISOString();
      await this._writeReport(agent);
      return;
    }
  }

  async _runTurnWithMigration(agent, message, isFollowUp) {
    agent.onFollowUp = isFollowUp;
    agent.triedExecutors = new Set([agent.route.executor]);
    let promptForTurn = message;
    let turnIsFollowUp = isFollowUp;
    // The earlier answer is context for a migration; the result is this turn's own answer.
    let previousAnswer = agent.lastAnswer;
    let previousAgent = agent.route.agent;
    agent.lastAnswer = '';

    while (true) {
      if (agent.stoppedByUser) {
        return { ok: false, cutOff: true };
      }

      const controller = new AbortController();
      agent.abortController = controller;
      agent.activity = 'starting';

      try {
        // Pre-run exhaustion check (e.g. Codex account already at 100% window)
        const preCheck = await checkPreRunExhaustion(
          this.ctx,
          agent.route,
          agent.schemeSnapshot,
          this.opts,
        );
        if (agent.stoppedByUser || controller.signal.aborted) {
          return { ok: false, cutOff: true };
        }
        if (preCheck.exhausted) {
          const migrated = await this._handleExhaustion(
            agent,
            preCheck.exhaustedUntil,
            previousAnswer,
            message,
            previousAgent,
            preCheck.reason,
          );
          if (!migrated.ok) return migrated;
          promptForTurn = migrated.prompt;
          turnIsFollowUp = false;
          previousAgent = agent.route.agent;
          continue;
        }

        if (agentPool(agent.route) === null) {
          const live = await this._currentScheme();
          if (startsLocal(live, agent.route.sourceConfig)) {
            agent.activity = 'Starting the local Strata server';
            await ensureLocal(this.ctx, controller.signal);
          }
          controller.signal.throwIfAborted();
        }
        // Recheck grants immediately before spawning, including after slow
        // model startup, queueing, or migration to another card.
        if (!agent.readOnly) {
          const live = await this._currentScheme();
          const card = resumeCandidate(live, agent.route.executor, false);
          const allowed = effectiveSandbox(live, card?.executor, false, agent.callerSandbox);
          if (allowed === 'read-only' || (agent.sandbox === 'full-access' &&
              (allowed !== 'full-access' || !card || sessionIdentity(this.ctx, card.executor, card.source) !== agent.identity))) {
            return { ok: false, blocked: true, error: 'Writer permissions changed. Start a new agent.' };
          }
        }
        const expectedSession = this.store && agent.threadId;
        let wrongSession = false;
        const running = runAgentTurn(this.ctx, agent.route, {
          prompt: promptForTurn,
          threadId: agent.threadId,
          agyTotals: agent.agyTotals,
          isFollowUp: turnIsFollowUp,
          economy: agent.schemeSnapshot.subagents?.economy === true,
          extended: agent.extended,
          readDirs: agent.readDirs,
          appleBuild: agent.appleBuild,
          profile: agent.profile,
          sandbox: agent.sandbox,
          readOnly: agent.readOnly,
          cwd: agent.cwd,
          agentId: agent.id,
          role: agent.readOnly ? 'Explore' : 'general-purpose',
          signal: controller.signal,
          customRunner: this.opts.customRunner,
          onProgress: (info) => {
            if (expectedSession && info.threadId && info.threadId !== expectedSession) wrongSession = true;
            if (wrongSession) return;
            if ('agyTotals' in info) agent.agyTotals = info.agyTotals;
            // Final counters can arrive after cancellation while the CLI drains stdout.
            if (info.metrics) agent.metrics = appendMetrics(agent.metrics, agent.route.model, info.metrics);
            if (controller.signal.aborted) return;
            if (info.activity) agent.activity = info.activity;
            if (info.check) (agent.checks ??= []).push(info.check);
            if (info.commandCheck || info.check) recordCommandCheck(agent.effortTurns.at(-1), info);
            if (typeof info.commands === 'number') agent.commands = info.commands;
            if (Array.isArray(info.files)) {
              for (const f of info.files) {
                if (!agent.files.includes(f)) agent.files.push(f);
              }
            }
            if ((this.store && info.runnerPid) || (info.threadId && agent.threadId !== info.threadId)) {
              if (info.runnerPid) agent.runnerPid = info.runnerPid;
              if (info.threadId) agent.threadId = info.threadId;
              void this._writeReport(agent).catch(() => {});
            }
          },
        });
        const choice = agent.routingSelection;
        if (!isFollowUp && agent.availableProfiles && choice?.mode === 'smart' && choice.requestedModel) {
          // Consume once after dispatch, including on retries and migrations.
          const available = agent.availableProfiles;
          queueMicrotask(() => compareChoices(agent, available, this.agents));
        }
        agent.availableProfiles = undefined;
        const result = await running;

        if (agent.stoppedByUser || controller.signal.aborted) {
          return { ok: false, cutOff: true };
        }

        if (wrongSession || (expectedSession && result.threadId && expectedSession !== result.threadId)) {
          return { ok: false, error: 'CLI returned a different session ID. The original session was kept.' };
        }
        if (result.threadId) agent.threadId = result.threadId;
        if (result.profile) agent.profile = result.profile;
        if (result.profileMissingFor) agent.profileMissingFor = result.profileMissingFor;
        if (typeof result.commands === 'number') agent.commands = result.commands;
        if (Array.isArray(result.files)) {
          for (const f of result.files) {
            if (!agent.files.includes(f)) agent.files.push(f);
          }
        }
        if (result.answer) {
          agent.lastAnswer = result.answer;
          previousAnswer = result.answer;
        }

        const blocked = blockedReason(result.answer) || result.blocked;
        if (blocked && !result.exhausted) {
          return { ok: false, blocked: true, error: blocked };
        }
        // A finished turn is done even if a limit error was reported on the way.
        if (result.isComplete && !result.error) {
          return { ok: true };
        }

        if (result.exhausted) {
          const prevAgentBeforeMove = agent.route.agent;
          const migrated = await this._handleExhaustion(
            agent,
            result.resetAt,
            previousAnswer,
            message,
            prevAgentBeforeMove,
            exhaustionReason(agent.route),
            result.error,
          );
          if (!migrated.ok) return migrated;
          promptForTurn = migrated.prompt;
          turnIsFollowUp = false;
          previousAgent = agent.route.agent;
          continue;
        }

        if (!result.isComplete && result.answer) {
          return {
            ok: false,
            cutOff: true,
            error: result.error || `${agentDisplayName(agent.route.agent)} was cut off before finishing.`,
          };
        }

        return {
          ok: false,
          cutOff: false,
          error:
            result.error ||
            `${agentDisplayName(agent.route.agent)} subagent failed to produce an answer.`,
        };
      } catch (err) {
        if (agent.stoppedByUser || controller.signal.aborted) {
          return { ok: false, cutOff: true };
        }
        const msg = err instanceof Error ? err.message : String(err);
        if (err instanceof LaunchFailed && /\bCLI(?: \([^)]+\))? not found\b/i.test(msg)) {
          const migrated = await this._handleExhaustion(
            agent, undefined, previousAnswer, message, previousAgent, 'agent-missing', msg,
          );
          if (!migrated.ok) return migrated;
          promptForTurn = migrated.prompt;
          turnIsFollowUp = false;
          previousAgent = agent.route.agent;
          continue;
        }
        return {
          ok: false,
          cutOff: false,
          error: `${agentDisplayName(agent.route.agent)} subagent failed: ${msg}`,
        };
      } finally {
        agent.runnerPid = undefined;
        if (agent.abortController === controller) {
          agent.abortController = null;
        }
      }
    }
  }

  async _handleExhaustion(agent, resetAt, previousAnswer, message, previousAgent, reason = 'source-exhausted', error) {
    const failedExecutor = agent.route.executor;
    const failedSource = agent.route.source;
    const limit = reason === 'source-exhausted' || reason === 'model-exhausted'
      ? exhaustionTime(resetAt, this.ctx.now())
      : undefined;
    let markError;
    if (limit) {
      try {
        await writeExhaustion(this.ctx, agent.route, limit);
      } catch (err) {
        markError = String(err.message ?? err).slice(0, 240);
      }
    }
    const at = new Date(this.ctx.now()).toISOString();
    const previous = agent.route;
    const attempt = {
      ...routeEvent('skipped', at, previous, reason, limit?.until ?? resetAt),
      ...(error ? { error: String(error).slice(0, 400) } : {}),
      ...(markError ? { markError } : {}),
      ...(limit?.estimated ? { estimated: true } : {}),
    };
    const findNext = (currentExecutorId) => routeNext(
      agent.routingTask,
      {
        currentExecutorId,
        triedExecutorIds: agent.triedExecutors,
        substituted: agent.route.substituted,
        selectionPlan: agent.route.selectionPlan,
      },
      { ...this._routeOpts(agent.schemeSnapshot), signal: agent.abortController?.signal },
    );
    // Moving the work to another card launches a new run, which is not allowed while orchestration is off.
    const disabled = await this._disabledNow();
    let next = disabled ? { ok: false, reason: 'disabled' } : await findNext(failedExecutor);
    // A follow-up may start on a later card after a previous migration.
    if (!next.ok && !disabled && agent.onFollowUp && !agent.stoppedByUser) next = await findNext();

    if (!next.ok) {
      agent.routingEvents.push(
        attempt,
        ...(next.routingSkipped ?? []).map((item) => routeEvent('skipped', at, item)),
        routeEvent('failed', at, previous, next.reason),
      );
      return {
        ok: false,
        cutOff: false, unavailable: true,
        error: disabled
          ? [error, ORCHESTRATION_DISABLED_MESSAGE].filter(Boolean).join(' ')
          : error || next.error || `Source ${failedSource} exhausted and no fallback executors remain.`,
      };
    }

    agent.triedExecutors.add(next.executor);
    const hadSessionOrWork = Boolean(agent.threadId || previousAnswer);
    agent.routingEvents.push(
      { ...attempt, kind: reason === 'agent-missing' ? 'skipped' : 'fallback' },
      ...assignmentEvents({ ...next, substituted: false }, new Date(this.ctx.now()).toISOString()),
    );
    agent.routingEvents = agent.routingEvents.slice(-8);
    if (agentPool(next) !== agentPool(agent.route)) {
      await this._releaseSlot(agent);
      await this._reserveSlot(agent, next, agent.abortController?.signal);
    }
    agent.route = next;
    agent.sandbox = effectiveSandbox(agent.schemeSnapshot, next.executorConfig, agent.readOnly, agent.callerSandbox);
    agent.identity = sessionIdentity(this.ctx, next.executorConfig, next.sourceConfig);
    agent.agyTotals = undefined;
    // A fallback continues the same request, possibly at a different supported level.
    const turn = agent.effortTurns.at(-1);
    agent.effortTurns[agent.effortTurns.length - 1] = {
      ...effortTurn(turn.at, turn.requested, next, turn.phase, false),
      ...(turn.duplicateOf && { duplicateOf: turn.duplicateOf }),
    };
    agent.threadId = null;
    agent.fallbackReason = reason === 'source-exhausted' ? `${failedExecutor} exhausted` : `${failedExecutor}: ${reason}`;
    agent.activity = `migrating to ${next.executor}`;
    await this._writeReport(agent);
    this._notifyWaiters();

    const prompt = hadSessionOrWork
      ? continuationPrompt({
          originalTask: agent.task,
          previousAnswer,
          message,
          previousAgent,
        })
      : message;

    return { ok: true, prompt };
  }

  /**
   * Send a follow-up message to a finished or running agent (queued if running).
   * Returns immediately.
   */
  async message({ id, message, effort, phase, cwd, read_dirs, apple_build, requireReadOnly = false },
    { signal, callerSandbox, parentThreadId, batchRef } = {}) {
    const agent = this.agents.get(id);
    if (!agent) {
      throw new Error(`Unknown agent id: ${id}`);
    }
    if (requireReadOnly && !agent.readOnly) {
      throw new Error('agent_read can only continue a read-only agent.');
    }
    if (cwd !== undefined && (typeof cwd !== 'string' || path.resolve(this.defaultCwd, cwd.trim()) !== agent.cwd)) {
      throw new Error('Cannot resume an agent from a different cwd.');
    }
    if (parentId(parentThreadId) && agent.parentThreadId && parentId(parentThreadId) !== agent.parentThreadId) {
      throw new Error('Cannot resume a different Codex thread.');
    }
    if (typeof message !== 'string' || !message.trim()) {
      throw new Error('Parameter "message" is required and must be a non-empty string.');
    }

    const scheme = await this._currentScheme();
    if (this.store && agent.status !== 'running') {
      agent.resumeError = bindSession(this.ctx, agent, scheme);
      if (agent.resumeError) throw new Error(agent.resumeError);
    }
    if (!agent.readOnly) {
      if (callerSandbox !== undefined) {
        await checkWriterScope(callerSandbox, scheme, this.defaultCwd, agent.cwd, this.opts.automaticWriters);
      }
      const card = resumeCandidate(scheme, agent.route.executor, false);
      if (agent.sandbox !== effectiveSandbox(scheme, card?.executor, false, callerSandbox)) {
        throw new Error('Writer sandbox changed. Start a new agent.');
      }
    }
    if (agent.readOnly && apple_build) throw new Error('apple_build requires a writer.');
    const readDirs = await readDirectories(read_dirs, agent.readOnly);
    const text = message.trim();
    // Checked before settling the turn below, so no await sits between that and the status check.
    if (await this._disabledNow()) throw new Error(ORCHESTRATION_DISABLED_MESSAGE);
    // A cut-off turn is visible immediately, but it still owns the runner until
    // cancellation and the final report have settled.
    while (agent.status !== 'running' && (agent.turnPromise || agent.admission)) {
      await (agent.turnPromise || agent.admission);
    }
    signal?.throwIfAborted();
    if (agent.status === 'running') {
      agent.queue.push({ text, effort, phase, readDirs, callerSandbox, batchRef, appleBuild: apple_build === true });
      this._notifyWaiters();
      return {
        id: agent.id,
        status: 'queued',
        queued: agent.queue.length,
        executor: agent.route.executor,
        agent: agent.route.agent,
        model: agent.route.model,
      };
    }

    // Leave a completed session and its answer intact if capacity is exhausted.
    // Concurrent messages for this ID wait for admission, then queue normally.
    agent.admission = this._reserveSlot(agent, agent.route, signal);
    try {
      await agent.admission;
    } finally {
      agent.admission = null;
    }
    agent.status = 'running';
    agent.error = null;
    agent.finishedAt = null;
    agent.stoppedByUser = false;
    agent.delivered = false;
    agent.notice = null;
    agent.activity = 'resuming';
    // Messages queued before a failed turn still run first, in the order they were sent.
    agent.queue.push({ text, effort, phase, readDirs, callerSandbox, batchRef, appleBuild: apple_build === true });
    await this._startTurn(agent, this._nextMessage(agent), true);

    return {
      id: agent.id,
      status: 'running',
      ...(agent.queue.length > 0 ? { queued: agent.queue.length } : {}),
      resumed: Boolean(agent.threadId),
      effort: agent.route.effort || undefined,
      executor: agent.route.executor,
      agent: agent.route.agent,
      model: agent.route.model,
      thread_id: agent.threadId,
    };
  }

  /**
   * Wait for target agents to finish (`mode: 'all' | 'any'`, `timeout_sec` default 600, max 3000).
   */
  async wait({ ids, mode = 'all', timeout_sec = 600, signal, onDelivery } = {}) {
    const waitMode = mode === 'any' ? 'any' : 'all';
    const rawTimeout = typeof timeout_sec === 'number' && Number.isFinite(timeout_sec) ? timeout_sec : 600;
    const clampedSec = Math.max(0, Math.min(3000, rawTimeout));
    const timeoutMs = clampedSec * 1000;

    const unknownIds = [];
    /** @type {any[]} */
    let targets;

    if (ids !== undefined) {
      validateWaitIds(ids);
      targets = [];
      for (const id of new Set(ids)) {
        const found = this.agents.get(id);
        if (found) targets.push(found);
        else unknownIds.push(id);
      }
    } else {
      targets = [...this.agents.values()].filter(pendingResult);
    }

    // A completed result means its slot can be reused. Cancellation is visible
    // immediately even if the runner has not finished shutting down yet.
    const settled = a => a.status === 'cut off' || (a.status !== 'running' && !a.turnPromise);
    const isSatisfied = () => !targets.length ||
      (waitMode === 'any' ? targets.some(settled) : targets.every(settled));

    let timedOut = false;

    if (!isSatisfied() && timeoutMs > 0) {
      await new Promise((resolve) => {
        let done = false;
        let timer = null;

        const finish = () => {
          if (done) return;
          done = true;
          if (timer) clearTimeout(timer);
          this.waiters.delete(check);
          signal?.removeEventListener('abort', onAbort);
          resolve();
        };

        const check = () => {
          if (isSatisfied()) finish();
        };

        const onAbort = () => finish();

        this.waiters.add(check);
        if (signal) {
          if (signal.aborted) {
            finish();
            return;
          }
          signal.addEventListener('abort', onAbort, { once: true });
        }

        timer = setTimeout(() => {
          timedOut = !isSatisfied();
          finish();
        }, timeoutMs);
        timer.unref?.();

        check();
      });
    } else if (!isSatisfied()) {
      timedOut = true;
    }

    // A cancelled wait cannot acknowledge the completed part of a batch.
    signal?.throwIfAborted();
    const nowMs = this.ctx.now();
    const receipts = [];
    const results = targets.map((a) => {
      if (a.status !== 'running' && !a.delivered) {
        if (onDelivery && a.status === 'completed' && a.effortTurns?.length &&
            typeof a.lastAnswer === 'string' && a.lastAnswer.trim()) onDelivery(a);
        a.delivered = true;
        if (this.store) {
          // Delivery receipts are best effort. A disk failure must not hide
          // the answers of a whole batch from the caller.
          a.reportWrite = Promise.resolve(a.reportWrite).then(() => this.store.markDelivered(a.id)).catch(() => {});
          receipts.push(a.reportWrite);
        }
      }
      return this._formatWaitItem(a, nowMs);
    });
    await Promise.all(receipts);

    return {
      mode: waitMode,
      timed_out: timedOut,
      agents: results,
      ...(unknownIds.length > 0 ? { unknown_ids: unknownIds } : {}),
    };
  }

  _formatWaitItem(agent, nowMs) {
    const startedMs = Date.parse(agent.startedAt);
    const endMs = agent.finishedAt ? Date.parse(agent.finishedAt) : nowMs;
    const elapsedSec =
      Number.isFinite(startedMs) && Number.isFinite(endMs)
        ? Math.max(0, Math.round((endMs - startedMs) / 1000))
        : 0;

    const base = {
      id: agent.id,
      name: agent.name,
      status: agent.status,
      executor: agent.route.executor,
      agent: agent.route.agent,
      source: agent.route.source,
      model: agent.route.model,
      effort: agent.route.effort || undefined,
      level: agent.route.level,
      thread_id: agent.threadId,
      elapsed_sec: elapsedSec,
      phase: agent.effortTurns.at(-1)?.phase,
      turns: agent.effortTurns.length,
      ...(agent.effortTurns.at(-1)?.duplicateOf && { duplicate_of: agent.effortTurns.at(-1).duplicateOf }),
      report: agent.reportPath,
      ...(agent.queue.length > 0 ? { queued_messages: agent.queue.length } : {}),
      ...(agent.routingSelection ? { selection: agent.routingSelection } : {}),
    };

    if (agent.status === 'running') {
      return {
        ...base,
        progress: formatProgressNote(agent, nowMs),
      };
    }

    return {
      ...base,
      answer: agent.lastAnswer,
      ...(agent.error ? { error: agent.error } : {}),
      ...(agent.files.length > 0 ? { files: [...agent.files] } : {}),
      commands: agent.commands,
      ...(agent.fallbackReason ? { fallback: agent.fallbackReason } : {}),
      ...(agent.notice ? { notice: agent.notice } : {}),
    };
  }

  // One reminder per batch. Never dispatch work merely because a phase ended.
  nextStep(items) {
    if (items.some(x => x.status === 'running' ||
        this.agents.get(x.id)?.schemeSnapshot.rules?.selection?.mode === 'smart')) return;
    const ready = items.filter(x => x.status === 'completed' && this.agents.get(x.id)?.threadId);
    if (!ready.length || (this.agents.size < 2 && !ready.some(x => x.phase))) return;
    const phase = ready.at(-1).phase;
    if (phase === 'verify') return;
    if (phase === 'review' || phase === 'test') return 'Send failures to owner IDs for fixes, then reuse reviewers or testers to verify.';
    if (phase === 'fix') return 'Reuse existing tester IDs for targeted verification.';
    return 'If work remains, delegate integration, independent review and tests in parallel. Reuse jobs with {id,task,effort,phase}.';
  }

  teamContext(agents) {
    const short = (s, n) => s?.replace(/\s+/g, ' ').trim().slice(0, n) || undefined;
    const budget = Math.max(48, Math.min(180, Math.floor(2400 / Math.max(1, agents.length))));
    return { checkpoint: this.checkpoint, agents: agents.map(a => ({
      id: a.id, name: short(a.name, 64), model: a.route.model, status: a.status,
      ...(a.effortTurns.at(-1)?.duplicateOf && { duplicate_of: a.effortTurns.at(-1).duplicateOf }),
      ...(a.status !== 'running' && !a.delivered && { unread: true }),
      access: a.readOnly ? 'read' : a.sandbox === 'full-access' ? 'full-access' : 'write',
      phase: a.effortTurns.at(-1)?.phase,
      turns: a.effortTurns.length, reusable: Boolean(a.threadId) && !a.resumeError,
      ...(a.resumeError && { notice: a.resumeError }),
      ...(!a.files.length && a.owner && { task: short(a.task, Math.min(100, budget)) }),
      ...(a.cwd !== this.defaultCwd && { cwd: a.cwd }),
      files: a.files.filter(f => !f.split(/[\\/]/).includes('.build')).slice(0, 3)
        .map(f => short(path.isAbsolute(f) ? path.relative(a.cwd, f) : f, 100)),
      checks: a.checks?.slice(-2).map(c => [short(c.command, 80), c.exitCode]),
      result: short(a.error || a.lastAnswer, budget),
    })) };
  }

  list(options = {}) {
    const { agents, ...page } = selectAgents(this.agents, options);
    if (options.context === true) return { ...page, ...this.teamContext(agents) };
    const nowMs = this.ctx.now();
    return {
      ...page,
      agents: agents.map((a) => {
        const startedMs = Date.parse(a.startedAt);
        const endMs = a.finishedAt ? Date.parse(a.finishedAt) : nowMs;
        const elapsedSec =
          Number.isFinite(startedMs) && Number.isFinite(endMs)
            ? Math.max(0, Math.round((endMs - startedMs) / 1000))
            : 0;
        return {
          id: a.id,
          name: a.name,
          status: a.status,
          ...(a.effortTurns.at(-1)?.duplicateOf && { duplicate_of: a.effortTurns.at(-1).duplicateOf }),
          executor: a.route.executor,
          agent: a.route.agent,
          source: a.route.source,
          model: a.route.model,
          effort: a.route.effort || undefined,
          level: a.route.level,
          thread_id: a.threadId,
          elapsed_sec: elapsedSec,
          ...(a.status === 'running' ? { progress: formatProgressNote(a, nowMs) } : {}),
          ...(a.queue.length > 0 ? { queued_messages: a.queue.length } : {}),
          ...(a.status === 'blocked' && { error: a.error }),
          ...(a.notice ? { notice: a.notice } : {}),
          report: a.reportPath,
        };
      }),
    };
  }

  /**
   * Stop a running agent and mark its report cut off.
   */
  async stop(id) {
    const agent = this.agents.get(id);
    if (!agent) {
      throw new Error(`Unknown agent id: ${id}`);
    }
    agent.queue.length = 0;
    if (agent.status !== 'running') {
      return { id: agent.id, status: agent.status, stopped: false };
    }
    agent.stoppedByUser = true;
    agent.status = 'cut off';
    agent.finishedAt = new Date(this.ctx.now()).toISOString();
    agent.abortController?.abort();
    await this._writeReport(agent);
    this._notifyWaiters();
    return { id: agent.id, status: 'cut off', stopped: true };
  }

  /**
   * Stop all running agents (e.g. on MCP server shutdown).
   */
  async stopAll() {
    const running = [...this.agents.values()].filter((a) => a.status === 'running');
    await Promise.all(running.map((a) => this.stop(a.id).catch(() => {})));
    // Signal-driven MCP shutdown exits the process as soon as stopAll resolves.
    const turns = [...this.agents.values()].map((a) => a.turnPromise).filter(Boolean);
    if (turns.length) {
      let timer;
      await Promise.race([
        Promise.allSettled(turns),
        new Promise((resolve) => { timer = setTimeout(resolve, 2500); }),
      ]);
      clearTimeout(timer);
    }
  }

  /**
   * Convenience for `cli.mjs run`: start one agent and wait for completion.
   */
  async runOnce(params, timeoutSec = 1800) {
    const started = await this.start(params);
    const waited = await this.wait({ ids: [started.id], mode: 'all', timeout_sec: timeoutSec });
    return waited.agents[0];
  }
}
