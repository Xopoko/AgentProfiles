#!/usr/bin/env node
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { EFFORT_LEVELS, ORCHESTRATION_DISABLED_MESSAGE, orchestrationDisabled } from './core/route.mjs';
import { compactResult, economyTools, trimRunning } from './core/economy.mjs';
import { guidanceUpdates } from './core/guidance-updates.mjs';
import { deliveredTurn, feedbackEnabled, feedbackTool, requestFeedback, saveFeedback } from './core/feedback.mjs';
import { listDelta, listProperties, validateWaitIds } from './core/agent-list.mjs';
import { MAX_SLOT_WAIT } from './core/batches.mjs';
import { MAX_PARALLEL } from './core/parallel.mjs';
import { defaultJobWait, describeJobs, parseJobs, PHASES } from './core/jobs.mjs';
import { AgentManager } from './runners/index.mjs';
import { parentId } from './core/team-store.mjs';

const SERVER_INFO = {
  name: 'orchestration',
  version: '0.1.0',
};

const SUPPORTED_PROTOCOL_VERSIONS = new Set([
  '2025-11-25',
  '2025-06-18',
  '2025-03-26',
  '2024-11-05',
]);
const DEFAULT_PROTOCOL_VERSION = '2025-06-18';
const RUNNING_AGENT_TOOLS = new Set(['agent_wait', 'agent_list', 'agent_stop']);

const effortField = {
  type: 'string',
  enum: EFFORT_LEVELS,
  description: 'low lookup, medium routine change, high multi-step reasoning, xhigh subtle bugs or high-risk design, max exceptional difficulty. Judge complexity independently of length or permissions.',
};

function buildToolDefinitions({ startToolDescription, unifiedLaunch, mixedAccess }) {
  const tools = [
    {
      name: 'agent_models',
      annotations: { readOnlyHint: true },
      description: 'Optional live refresh of model choices after settings changes or for a large catalog. Skip for normal launches.' +
        (unifiedLaunch ? '' : ' Use read_only: true for agent_read.'),
      inputSchema: {
        type: 'object',
        properties: unifiedLaunch ? {} : {
          read_only: {
            type: 'boolean',
            description: 'True for a read-only task, false for a task that may edit files.',
          },
        },
      },
    },
    {
      name: 'agent_start',
      description: startToolDescription,
      inputSchema: {
        type: 'object',
        properties: {
          task: {
            type: 'string',
            description: 'Full, self-contained instructions for the delegated subagent.',
          },
          name: {
            type: 'string',
            description: 'Optional short human-readable label for this subagent.',
          },
          model: {
            type: 'string',
            description:
              'Model ID or alias. Omit for automatic routing with the current settings.',
          },
          allow_model_fallback: {
            type: 'boolean',
            description: 'True for a suggested model that may be replaced. False to keep an explicitly requested model.',
          },
          matched_tags: {
            type: 'array',
            items: { type: 'string' },
            maxItems: 8,
            description: 'Up to 8 tags from the suggested model that match this task.',
          },
          selection_reason: {
            type: 'string',
            maxLength: 180,
            description: 'Short explanation for the user of why the suggested model fits the task.',
          },
          alternative_models: {
            type: 'array',
            items: { type: 'string' },
            maxItems: 8,
            description: 'Other suitable models in preference order, when suggesting a model that may be replaced.',
          },
          effort: effortField,
          profile: {
            type: 'string',
            description:
              'Optional Codex profile name (overrides .agent-profile; pass "standard" for a clean agent without profile skills).',
          },
          cwd: {
            type: 'string',
            description: 'Working directory for the subagent (defaults to the orchestrator cwd).',
          },
        },
        required: ['task', 'effort'],
      },
    },
    {
      name: 'agent_wait',
      annotations: { readOnlyHint: true },
      description:
        'Wait for all or any pending IDs. Prefer a blocking wait over polling. Full answers apply to finished jobs. Running jobs report progress.',
      inputSchema: {
        type: 'object',
        properties: {
          ids: {
            type: 'array',
            items: { type: 'string' },
            description:
              'Wait for these IDs only. Omit for active and undelivered agents. An empty list targets none.',
          },
          mode: {
            type: 'string',
            enum: ['all', 'any'],
            default: 'all',
            description: '"all" waits until every target finishes; "any" returns on the first finished target.',
          },
          timeout_sec: {
            type: 'number',
            default: 600,
            minimum: 0,
            maximum: 3000,
            description: 'Maximum seconds to wait (default 600, max 3000).',
          },
          full: { type: 'boolean', description: 'Return complete finished answers even in economy mode.' },
          reviews: {
            type: 'array', minItems: 1, maxItems: 64,
            items: { type: 'object', additionalProperties: true },
            description: 'Optional agent_feedback reviews for prior feedback_requested refs. Use ids:[] to submit only.',
          },
        },
      },
    },
    {
      name: 'agent_message',
      description:
        'Send a follow-up message to an existing subagent on its thread/session. Returns immediately; if the agent is still running, the message is queued and delivered right after the current turn.',
      inputSchema: {
        type: 'object',
        properties: {
          id: {
            type: 'string',
            description: 'Agent ID returned by agent_start.',
          },
          effort: effortField,
          message: {
            type: 'string',
            description: 'Follow-up instruction or question for the subagent.',
          },
        },
        required: ['id', 'message', 'effort'],
      },
    },
    {
      name: 'agent_list',
      annotations: { readOnlyHint: true },
      description:
        'Running and unread. Search history by ids, query or status. Page with next_offset. Use checkpoint_only to recover instructions without rows, revision then since_revision for changes. Answers via agent_wait(ids).',
      inputSchema: {
        type: 'object',
        properties: listProperties(),
      },
    },
    {
      name: 'agent_stop',
      description:
        'Stop a running subagent, clear any queued follow-up messages, and mark its report cut off.',
      inputSchema: {
        type: 'object',
        properties: {
          id: {
            type: 'string',
            description: 'Agent ID to stop.',
          },
        },
        required: ['id'],
      },
    },
  ];
  const start = tools.find(tool => tool.name === 'agent_start');
  start.inputSchema.properties.skip_if_running = {
    type: 'boolean', description: 'Skip a matching active assignment and return duplicate_of. Omit for independent work.',
  };
  // Only change discovery. A cached agent_read or explicit read_only request
  // must still reach the normal restricted launch path.
  if (!unifiedLaunch) {
    const properties = { ...start.inputSchema.properties };
    start.inputSchema.properties.read_only = {
      type: 'boolean',
      description: mixedAccess ? 'Select a reader from the agent_read catalog. Omit for Full access.' :
        'Set true for read-only tasks (exploration, search, code review, verification).',
    };
    properties.id = { type: 'string', description: 'Continue this read-only session.' };
    properties.read_dirs = {
      type: 'array', items: { type: 'string' }, maxItems: 8,
      description: 'Exact extra absolute directories to inspect, e.g. /Applications/Example.app. Reader only.',
    };
    tools.push({
      name: 'agent_read',
      annotations: { readOnlyHint: true },
      description: 'Start a read-only subagent for inspection, search or review. Use this in read-only sessions. Pass cwd and wait_sec for inline results. Cannot edit files.',
      inputSchema: { ...start.inputSchema, properties },
    });
  }
  start.inputSchema.properties.id = { type: 'string', description: 'Continue this session with its existing access and model.' };
  const appleBuild = {
    type: 'boolean',
    description: 'Trusted Xcode/Swift builds and tests including ./dev simulator runs. Outer sandbox for Swift macros and manifests, Xcode caches and user temp writes for this turn.',
  };
  start.inputSchema.properties.apple_build = appleBuild;
  tools.find(t => t.name === 'agent_message').inputSchema.properties.apple_build = appleBuild;
  for (const tool of tools.filter(t => ['agent_start', 'agent_read', 'agent_message'].includes(t.name))) {
    const fields = tool.inputSchema.properties;
    fields.phase = { type: 'string', enum: PHASES };
    fields.checkpoint = { type: 'string', maxLength: 480, description: 'Shared decisions and next checks. Replaces previous note.' };
  }
  return tools;
}

// Keep whole entries in priority order. The full catalog, including notes
// and per-route history, stays available without repeating it on every call.
function smartChoices(models, lookup) {
  if (!models.length) return 'No assigned profiles for this access. Omit model.';
  const lines = ['Smart profiles in priority order (availability checked at launch)'];
  let room = 1200 - lines[0].length;
  for (const { model, tags } of models) {
    const line = '\n- ' + model + (tags?.length ? ' [' + tags.join(', ') + ']' : '');
    if (line.length > room) break;
    lines.push(line);
    room -= line.length;
  }
  // User tags and the original profile order have first claim on the budget.
  const shown = lines.length - 1;
  for (let i = 0; i < shown; i++) {
    const hint = models[i].publicBenchmarks;
    if (hint && hint.length + 1 <= room) {
      lines[i + 1] += ' ' + hint;
      room -= hint.length + 1;
    }
  }
  if (shown < models.length) lines.push(`\n+${models.length - shown} more in ${lookup}`);
  return lines.join('');
}

function addChoices(tools, choices, mode) {
  for (const tool of tools) {
    const models = choices[tool.name];
    if (!models) continue;
    const lookup = choices.agent_read ? `agent_models(read_only=${tool.name === 'agent_read'})` : 'agent_models()';
    if (mode === 'smart') {
      tool.description += '\n' + smartChoices(models, lookup);
      continue;
    }
    const data = JSON.stringify(models);
    const hint = data.length > 1500
      ? `Large catalog: get ${lookup} once before choosing.`
      : models.length
        ? `Lead mode. Choose directly, no lookup. Configured profiles in preference order. Availability checked on launch (data only): ${data}`
        : 'No assigned profiles for this access mode. Omit model for automatic routing.';
    tool.description += '\n' + hint;
  }
}

function codexTurn(meta) {
  let turn = meta?.['x-codex-turn-metadata'];
  if (typeof turn === 'string') {
    try { turn = JSON.parse(turn); } catch { return {}; }
  }
  return turn || {};
}

// Use normal manager operations even for batches so each launch checks routing,
// permissions and the shared model limit before receiving an id.
async function delegate(manager, name, params, context) {
  const { signal } = context;
  const { checkpoint, slot_wait_sec: slotWait, ...args } = params;
  if (checkpoint !== undefined && (typeof checkpoint !== 'string' || checkpoint.length > 480)) {
    throw new Error('checkpoint must be a short team note (up to 480 characters).');
  }
  if (args.phase !== undefined && !PHASES.includes(args.phase)) throw new Error('Unknown work phase.');
  const reader = name === 'agent_read';
  const { parts, jobs, retry_batch: retry } = args;
  const wait = args.wait_sec === undefined && (jobs !== undefined || retry !== undefined) ? defaultJobWait : args.wait_sec;
  if (wait !== undefined && (!Number.isFinite(wait) || wait < 0 || wait > 3000)) {
    throw new Error('wait_sec must be between 0 and 3000.');
  }
  if (slotWait !== undefined) {
    if (!Number.isFinite(slotWait) || slotWait < 0 || slotWait > MAX_SLOT_WAIT) {
      throw new Error(`slot_wait_sec must be between 0 and ${MAX_SLOT_WAIT}.`);
    }
    if (jobs === undefined && parts === undefined && retry === undefined) throw new Error('Use slot_wait_sec only with jobs, parts or retry_batch.');
  }
  const startedAt = Date.now();
  const resume = (task, { cwd, requireReadOnly, batchRef }) => manager.message({
    id: task.id, effort: task.effort, phase: task.phase, read_dirs: task.read_dirs, apple_build: task.apple_build,
    message: name === 'agent_message' ? task.message : task.task, requireReadOnly, cwd,
  }, { ...context, batchRef });
  let batch;
  let run;
  let launches;
  if (retry !== undefined) {
    if (name === 'agent_message' || Object.keys(args).some(k => !['retry_batch', 'cwd', 'wait_sec'].includes(k))) {
      throw new Error('Use retry_batch only with cwd, wait_sec, slot_wait_sec and checkpoint.');
    }
    if (args.cwd !== undefined && (typeof args.cwd !== 'string' || !args.cwd.trim())) throw new Error('Invalid cwd.');
    run = await manager.batches.claim(retry, { tool: name, cwd: args.cwd && path.resolve(manager.defaultCwd, args.cwd.trim()) });
  } else if (jobs !== undefined) {
    batch = parseJobs(name, args);
  } else {
    if (!EFFORT_LEVELS.includes(args.effort)) {
      if (await manager._disabledNow()) throw new Error(ORCHESTRATION_DISABLED_MESSAGE);
      throw new Error('Choose effort for this task. ' + effortField.description);
    }
    if (!reader && args.read_dirs !== undefined) throw new Error('Use agent_read for read_dirs.');
    if (args.apple_build !== undefined && (reader || typeof args.apple_build !== 'boolean')) {
      throw new Error('apple_build is a boolean for writers only.');
    }
    if (name === 'agent_message' || args.id !== undefined) {
      if (parts !== undefined) throw new Error('Cannot batch a follow-up.');
      if (name !== 'agent_message' && ['model', 'name', 'read_only', 'profile', 'extended', 'matched_tags', 'skip_if_running',
        'alternative_models', 'selection_reason', 'allow_model_fallback'].some(key => args[key] !== undefined)) {
        throw new Error('A follow-up keeps its session settings. Omit routing, name and access overrides with id.');
      }
      launches = [await resume(args, { cwd: args.cwd, requireReadOnly: reader })];
    } else {
      const task = reader ? { ...args, read_only: true } : args;
      if (parts === undefined) {
        launches = [await manager.start(task, context)];
      } else {
        if (!Array.isArray(parts) || !parts.length || parts.length > MAX_PARALLEL ||
            parts.some(p => typeof p !== 'string' || !p.trim()) ||
            typeof task.task !== 'string' || !task.task.trim()) {
          throw new Error(`Supply a shared task and 1–${MAX_PARALLEL} nonempty parts.`);
        }
        batch = parts.map(part => ({ ...task, task: task.task + '\n' + part }));
      }
    }
  }
  if (batch) {
    // Never collapse independent jobs onto a single conversation. An explicit
    // id also reserves that owner even if a sibling happens to share its name.
    const named = batch.map(task => task.name?.trim() || manager.agents.get(task.id)?.owner);
    const sharedCwd = typeof args.cwd === 'string' && Boolean(args.cwd.trim());
    run = await manager.batches.create({
      tool: name, sharedCwd, cwd: path.resolve(manager.defaultCwd, sharedCwd ? args.cwd.trim() : '.'),
      jobs: batch.map(({ cwd, parts: _, wait_sec, ...job }) => ({
        job, autoReuse: parts === undefined && named.filter(n => n === job.name?.trim()).length === 1,
      })),
    });
  }
  if (run) {
    launches = await manager.batches.launch(run, ({ job, autoReuse }, planning, batchRef) => job.id
      ? resume(job, { cwd: run.sharedCwd ? run.cwd : undefined, requireReadOnly: run.tool === 'agent_read', batchRef })
      : manager.start({ ...job, cwd: run.cwd }, { ...context, autoReuse, planning, batchRef }),
    { slotWaitMs: (slotWait ?? 0) * 1000, signal, planning: context.planning });
  }

  const ids = launches.map(a => a.id).filter(Boolean);
  if (ids.length && checkpoint !== undefined) await manager.setCheckpoint(checkpoint.trim());
  const receipt = async () => ({ batch: await manager.batches.receipt(run, retry !== undefined) });
  if (wait && ids.length) {
    // One budget for both waits keeps the call within the client's tool timeout.
    const left = slotWait ? Math.max(0, wait - (Date.now() - startedAt) / 1000) : wait;
    const waited = await manager.wait({ ids, timeout_sec: left, signal, onDelivery: context.onDelivery });
    if (!run) return waited.agents[0];
    const byId = new Map(waited.agents.map(a => [a.id, a]));
    return { ...waited, ...await receipt(), agents: launches.map(a => byId.get(a.id) ?? a) };
  }
  return run ? { agents: launches, ...await receipt() } : launches[0];
}

function okToolResult(payload) {
  return {
    content: [
      {
        type: 'text',
        text: JSON.stringify(payload),
      },
    ],
  };
}

function errorToolResult(message) {
  return {
    content: [
      {
        type: 'text',
        text: String(message),
      },
    ],
    isError: true,
  };
}

/**
 * Create a stdio JSON-RPC 2.0 MCP server instance backed by AgentManager.
 *
 * @param {{
 *   input?: NodeJS.ReadableStream,
 *   output?: NodeJS.WritableStream,
 *   env?: Record<string, string | undefined>,
 *   workspaceWriters?: boolean,
 *   managerOpts?: ConstructorParameters<typeof AgentManager>[0],
 * }} [opts]
 */
export function createMcpServer(opts = {}) {
  const input = opts.input ?? process.stdin;
  const output = opts.output ?? process.stdout;
  const env = opts.env ?? process.env;
  const depth = Number.parseInt(String(env.ORCHESTRATION_DEPTH ?? '0'), 10) || 0;
  const recursionBlocked = depth >= 1;

  const makeManager = () => new AgentManager({
    orchestrator: 'codex',
    ...(opts.managerOpts ?? {}),
    automaticWriters: opts.workspaceWriters === true,
  });
  const manager = makeManager();
  const teams = new Map();
  const forThread = (parent) => {
    if (!parent) return manager;
    if (!teams.has(parent)) {
      teams.set(parent, makeManager().connect(parent).catch(err => {
        teams.delete(parent);
        throw err;
      }));
    }
    return teams.get(parent);
  };

  /** @type {Map<string | number, AbortController>} */
  const inFlightRequests = new Map();
  let closed = false;

  const send = (msg) => {
    if (closed) return;
    try {
      output.write(JSON.stringify(msg) + '\n');
    } catch {
      // Output stream already closed
    }
  };

  const sendResult = (id, result) => {
    send({ jsonrpc: '2.0', id, result });
  };

  const updates = guidanceUpdates(manager, () => {
    send({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' });
  });

  const sendError = (id, code, message, data) => {
    send({
      jsonrpc: '2.0',
      id,
      error: { code, message, ...(data !== undefined ? { data } : {}) },
    });
  };

  async function handleRequest(msg) {
    const { id, method, params } = msg;
    const isNotification = id === undefined || id === null;

    if (method === 'notifications/initialized' || method === 'notifications/roots/list_changed') {
      return;
    }

    if (method === 'notifications/cancelled') {
      const reqId = params?.requestId;
      if (reqId !== undefined && inFlightRequests.has(reqId)) {
        inFlightRequests.get(reqId).abort();
      }
      return;
    }

    if (isNotification) {
      return;
    }

    const controller = new AbortController();
    inFlightRequests.set(id, controller);

    try {
      if (method === 'initialize') {
        const clientVersion = typeof params?.protocolVersion === 'string' ? params.protocolVersion : '';
        const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.has(clientVersion)
          ? clientVersion
          : DEFAULT_PROTOCOL_VERSION;

        if (recursionBlocked) {
          sendResult(id, {
            protocolVersion,
            capabilities: { tools: {} },
            serverInfo: SERVER_INFO,
          });
          return;
        }

        const callerSandbox = codexTurn(params?._meta).sandbox_mode;
        const guidance = await manager.loadGuidance({ callerSandbox });
        updates.initialize(guidance.scheme, callerSandbox);
        sendResult(id, {
          protocolVersion,
          capabilities: { tools: { listChanged: true } },
          serverInfo: SERVER_INFO,
          instructions: orchestrationDisabled(guidance.scheme) ? guidance.instructions :
            guidance.instructions +
            (feedbackEnabled(guidance.scheme) ? '\nRate checked feedback_requested replies via agent_feedback or reviews on the next agent_wait. Skip unknowns. Never do extra work to rate a reply or use ratings to choose a model or effort.' : '') +
            '\nEach settings_changed field replaces that part of cached AgentProfiles guidance. Retry only unstarted work. If a required tool is missing, use built-in tools within the same permissions.',
        });
        return;
      }

      if (method === 'ping') {
        sendResult(id, {});
        return;
      }

      if (method === 'tools/list') {
        if (recursionBlocked) {
          sendResult(id, { tools: [] });
          return;
        }
        const guidance = await manager.loadGuidance({ includeChoices: true, callerSandbox: codexTurn(params?._meta).sandbox_mode });
        const tools = buildToolDefinitions(guidance);
        if (guidance.scheme.subagents?.economy === true) economyTools(tools, guidance.scheme.rules?.selection?.mode);
        for (const tool of tools) {
          if (tool.name !== 'agent_start' && tool.name !== 'agent_read') continue;
          if (guidance.scheme.rules?.selection?.mode === 'smart') {
            // describeJobs inherits these fields. The parser still accepts older clients.
            const props = tool.inputSchema.properties;
            delete props.matched_tags;
            delete props.selection_reason;
            delete props.alternative_models;
            props.model.description = 'Omit for default. Single calls pin unless allow_model_fallback=true. Jobs recommend unless false.';
          }
          describeJobs(tool, guidance.scheme);
        }
        if (guidance.choices) addChoices(tools, guidance.choices, guidance.scheme.rules.selection.mode);
        if (feedbackEnabled(guidance.scheme)) tools.push(feedbackTool);
        // While orchestration is off only the tools for subagents already running stay listed.
        sendResult(id, {
          tools: orchestrationDisabled(guidance.scheme)
            ? tools.filter((tool) => RUNNING_AGENT_TOOLS.has(tool.name))
            : tools,
        });
        return;
      }

      if (method === 'tools/call') {
        const toolName = params?.name;
        const args = params?.arguments && typeof params.arguments === 'object' ? params.arguments : {};

        if (recursionBlocked) {
          sendResult(
            id,
            errorToolResult(
              'Orchestration tools are disabled inside a subagent (ORCHESTRATION_DEPTH >= 1).',
            ),
          );
          return;
        }

        if (typeof toolName !== 'string' || !toolName) {
          sendError(id, -32602, 'Invalid params: tool name is required.');
          return;
        }

        const turn = codexTurn(params._meta);
        const sandbox = turn.sandbox_mode;
        const launching = toolName === 'agent_start' || toolName === 'agent_read';
        const parentThreadId = parentId(turn.thread_id ?? turn.threadId ?? params._meta?.['x-codex-thread-id']
          ?? (opts.env ?? opts.managerOpts?.env ?? process.env).CODEX_THREAD_ID);
        try {
          // Parallel launches were chosen using the same guidance, even if a
          // sibling response delivers an update during the first await.
          const before = updates.last(parentThreadId);
          const manager = await forThread(parentThreadId);
          if (closed) return;
          // Check once for the whole call, before even the first job can start.
          // A retry must never duplicate a sibling launch or a follow-up.
          const planning = {};
          if (launching && !args.id && (!Array.isArray(args.jobs) || args.jobs.some(job => !job?.id))) {
            const scheme = await manager._currentScheme();
            planning.scheme = scheme;
            if (!orchestrationDisabled(scheme) && scheme.subagents?.enabled !== false) {
              const changed = updates.take(parentThreadId, scheme, sandbox, { before });
              if (changed) {
                sendResult(id, okToolResult({
                  started: false,
                  settings_changed: changed,
                  next: 'No jobs started. Apply the latest settings_changed, check model and access, then resubmit this call. Keep explicit user choices.',
                }));
                return;
              }
            }
          }
          const deliveries = new Map();
          const onDelivery = agent => deliveries.set(agent.id, deliveredTurn(agent));
          // Collect changes even during a long wait. Never lose a completed
          // answer just because the settings file is temporarily unreadable.
          const reply = async (payload) => {
            let scheme = await manager._currentScheme().catch(() => null);
            // Record sampled requests before the last settings check. A failed
            // or slow write must not hide an answer or replay stale guidance.
            let requests;
            if (deliveries.size && feedbackEnabled(scheme)) {
              requests = await requestFeedback(manager, scheme, deliveries, opts.feedbackSample).catch(() => null);
              if (requests !== undefined) scheme = await manager._currentScheme().catch(() => null);
            }
            const compactable = launching || toolName === 'agent_message' || toolName === 'agent_wait';
            const full = toolName === 'agent_wait' && args.full === true;
            const compact = compactable && !full && scheme?.subagents?.economy === true;
            const result = compact ? compactResult(payload, { jobs: Array.isArray(args.jobs) })
              : toolName === 'agent_wait' ? trimRunning(payload) : payload;
            if (compactable) {
              const next = manager.nextStep(payload.agents ?? [payload]);
              if (next) result.next = next;
              if (requests?.size && feedbackEnabled(scheme)) {
                for (const item of result.agents ?? [result]) {
                  if (requests.has(item.id)) item.feedback_requested = requests.get(item.id);
                }
                result.feedback_hint = 'After verification use agent_feedback or agent_wait with ids:[] and reviews:[{ref,correctness}]. Copy feedback_requested to ref. Use correct, partial or incorrect. Skip unknowns.';
              }
              if (requests === null && feedbackEnabled(scheme)) result.feedback_unavailable = true;
            }
            const recover = toolName === 'agent_list' && (args.checkpoint_only === true ? 'instructions'
              : args.context === true && !args.since_revision);
            const changed = scheme && updates.take(parentThreadId, scheme, sandbox, { recover });
            if (changed) result.settings_changed = changed;
            sendResult(id, okToolResult(result));
          };
          if (toolName === 'agent_feedback') {
            await reply(await saveFeedback(manager, args));
            return;
          }
          if (toolName === 'agent_models') {
            const choices = await manager.selectionCatalog(args, {
              signal: controller.signal, callerSandbox: turn.sandbox_mode,
            });
            await reply(choices);
            return;
          }
          if (toolName === 'agent_list') {
            if (args.checkpoint_only === true) {
              await reply({ checkpoint: manager.checkpoint ?? null, ...await manager.batches.open() });
              return;
            }
            if (args.batch !== undefined) {
              if (Object.keys(args).some(k => !['batch', 'full'].includes(k))) throw new Error('Combine batch only with full.');
              await reply(await manager.batches.status(args.batch, args));
              return;
            }
            const page = { ...manager.list(args), ...(args.context === true && await manager.batches.open()) };
            const detailed = args.full === true || args.context === true;
            await reply(listDelta(manager, args, detailed ? page : compactResult(page, { list: true })));
            return;
          }
          if (launching || toolName === 'agent_message') {
            // Even after a tool approval the client sandbox remains an upper bound.
            const callerSandbox = turn.sandbox_mode ?? 'unknown';
            await reply(await delegate(manager, toolName, args, { signal: controller.signal, callerSandbox, parentThreadId, planning, onDelivery }));
            return;
          }
          if (toolName === 'agent_wait') {
            // A stable input on an existing tool survives cached tool lists. Never
            // acknowledge an outstanding answer as a side effect of rating it.
            if (args.reviews !== undefined) validateWaitIds(args.ids);
            const feedback = args.reviews !== undefined
              ? await saveFeedback(manager, { reviews: args.reviews }) : undefined;
            const waited = await manager.wait({
              onDelivery,
              ids: feedback && args.ids === undefined ? [] : args.ids,
              mode: args.mode,
              timeout_sec: args.timeout_sec,
              signal: controller.signal,
            });
            if (feedback) waited.feedback = feedback;
            await reply(waited);
            return;
          }
          if (toolName === 'agent_stop') {
            const res = await manager.stop(args.id);
            await reply(res);
            return;
          }

          sendError(id, -32602, `Unknown tool: ${toolName}`);
          return;
        } catch (err) {
          const result = errorToolResult(err instanceof Error ? err.message : String(err));
          const update = await manager._currentScheme()
            .then(scheme => updates.take(parentThreadId, scheme, sandbox)).catch(() => null);
          if (update) result.content.push({ type: 'text', text: JSON.stringify({ settings_changed: update }) });
          sendResult(id, result);
          return;
        }
      }

      // Optional standard MCP list endpoints return empty cleanly if queried
      if (method === 'resources/list') {
        sendResult(id, { resources: [] });
        return;
      }
      if (method === 'prompts/list') {
        sendResult(id, { prompts: [] });
        return;
      }

      sendError(id, -32601, `Method not found: ${method}`);
    } catch (err) {
      sendError(id, -32603, err instanceof Error ? err.message : String(err));
    } finally {
      inFlightRequests.delete(id);
    }
  }

  let buffer = '';

  const onData = (chunk) => {
    buffer += chunk.toString('utf8');
    let nl;
    while ((nl = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, nl).replace(/\r$/, '').trim();
      buffer = buffer.slice(nl + 1);
      if (!line) continue;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        sendError(null, -32700, 'Parse error');
        continue;
      }
      if (!msg || typeof msg !== 'object' || typeof msg.method !== 'string') {
        if (msg && msg.id !== undefined) {
          sendError(msg.id, -32600, 'Invalid Request');
        }
        continue;
      }
      void handleRequest(msg);
    }
  };

  let shutdownPromise = null;
  const shutdown = () => {
    if (shutdownPromise) return shutdownPromise;
    closed = true;
    updates.close();
    for (const ctrl of inFlightRequests.values()) ctrl.abort();
    inFlightRequests.clear();
    input.off?.('data', onData);
    shutdownPromise = Promise.allSettled([manager.stopAll(), ...[...teams.values()].map(t => t.then(m => m.stopAll()))]);
    return shutdownPromise;
  };

  const start = () => {
    output.on?.('error', () => {});
    // Let the stream preserve UTF-8 characters split across pipe chunks.
    input.setEncoding?.('utf8');
    input.on('data', onData);
    input.on('end', () => {
      void shutdown();
    });
    input.on('close', () => {
      void shutdown();
    });
  };

  return {
    manager,
    recursionBlocked,
    start,
    shutdown,
  };
}

// import.meta.main handles symlinked paths, including /var on macOS.
const isMain = import.meta.main ??
  (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url)));

if (isMain) {
  // Node mode is only for this process. Do not change how workers launch Electron apps.
  delete process.env.ELECTRON_RUN_AS_NODE;
  const args = process.argv.slice(2);
  const homeIndex = args.indexOf('--orchestration-home');
  if (homeIndex >= 0) {
    const home = args[homeIndex + 1];
    if (!home || !path.isAbsolute(home)) throw new Error('--orchestration-home requires an absolute path');
    process.env.ORCHESTRATION_HOME = home;
  }
  const server = createMcpServer({ workspaceWriters: args.includes('--workspace-writers') });
  server.start();

  const handleSignal = () => {
    void server.shutdown().finally(() => {
      process.exit(0);
    });
  };
  process.on('SIGINT', handleSignal);
  process.on('SIGTERM', handleSignal);
}
