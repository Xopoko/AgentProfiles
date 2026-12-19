import { assignedGuidance, orchestrationDisabled, ORCHESTRATION_DISABLED_MESSAGE, parallelLimits } from './route.mjs';
import { watchSchemeFile } from './watch-scheme.cjs';
import { feedbackEnabled } from './feedback.mjs';

// Only compare what a primary agent can see. Account data, quotas, running
// agents and recent decisions must never invalidate a cached prompt.
function project(scheme, sandbox) {
  if (orchestrationDisabled(scheme) || scheme.subagents?.enabled === false) {
    return { mode: 'off', instructions: ORCHESTRATION_DISABLED_MESSAGE };
  }
  const { instructions, choices } = assignedGuidance(scheme, sandbox);
  // Large limit tables are omitted from the instructions. Changes still
  // matter, since the primary must refresh the table before the next batch.
  return {
    mode: scheme.rules?.selection?.mode ?? 'legacy', instructions, choices,
    economy: scheme.subagents?.economy === true,
    limits: parallelLimits(scheme),
  };
}

// Keep the ordered catalogs, but never dump an unbounded set of model notes.
// One profile can be shared by both launch tools.
function catalogs(choices) {
  const { agent_start, agent_read } = choices;
  const profiles = [...new Map([...agent_start, ...(agent_read ?? [])].map(p => [p.model, p])).values()];
  const models = {
    agent_start: agent_start.map(p => p.model),
    ...(agent_read && { agent_read: agent_read.map(p => p.model) }),
  };
  if (JSON.stringify({ ...models, profiles }).length <= 3200) return { ...models, profiles };
  // Public benchmarks must never displace user-supplied notes.
  const manual = profiles.map(({ publicBenchmarks, ...profile }) => profile);
  if (JSON.stringify({ ...models, profiles: manual }).length <= 3200) return { ...models, profiles: manual };
  const lookup = 'Use agent_models for the full catalog and notes.';
  const tags = profiles.map(({ model, tags }) => ({ model, tags }));
  if (JSON.stringify({ ...models, tags }).length <= 3200) return { ...models, profiles: tags, lookup };
  return JSON.stringify(models).length <= 3200 ? { ...models, lookup } : { lookup };
}

// A tools/list notification can refresh discovery, but initialize.instructions
// may remain cached for the lifetime of the client. Acknowledgment therefore
// belongs to a chat, never to the connection or a shared discovery request.
export function guidanceUpdates(manager, onChange) {
  let initial;
  let announced;
  const seen = new Map();
  let cached;
  let stop;
  let timer;
  let closed = false;

  function snapshot(scheme, sandbox) {
    const raw = JSON.stringify(scheme);
    if (cached?.raw !== raw || cached.sandbox !== sandbox) {
      const data = structuredClone(project(scheme, sandbox));
      cached = { raw, sandbox, version: { ...data, key: JSON.stringify(data) } };
    }
    return cached.version;
  }

  // Feedback changes discovery only. Toggling it must not invalidate an
  // otherwise valid assignment or ask the caller to repeat a launch.
  function discoveryKey(scheme) {
    return snapshot(scheme).key + feedbackEnabled(scheme);
  }

  function initialize(scheme, sandbox) {
    if (closed) return;
    initial = snapshot(scheme, sandbox);
    seen.clear();
    announced = discoveryKey(scheme);
    if (stop || manager.opts.scheme) return;
    stop = watchSchemeFile(manager.ctx.schemePath, schedule);
  }

  function schedule() {
    clearTimeout(timer);
    timer = setTimeout(async () => {
      try {
        const version = discoveryKey(await manager._currentScheme());
        if (closed || version === announced) return;
        announced = version;
        onChange();
      } catch {
        // A subsequent file event or tool call retries against the live file.
      }
    }, 150).unref();
  }

  function last(thread) {
    return seen.get(thread) ?? initial;
  }

  function take(thread, scheme, sandbox, { before = last(thread), recover } = {}) {
    if (!initial) return;
    const current = snapshot(scheme, sandbox);
    const replay = recover === 'instructions' || (recover && current.key !== initial.key);
    if (before.key === current.key && !replay) return;
    // Two calls from the same model response can arrive together. Hold
    // every stale launch but include the catalog only in the first reply.
    if (!replay && last(thread).key === current.key) return { already_delivered: true };
    seen.set(thread, current);
    const changedRules = replay || before.instructions !== current.instructions ||
      JSON.stringify(before.limits) !== JSON.stringify(current.limits);
    const changedChoices = replay || JSON.stringify(before.choices) !== JSON.stringify(current.choices);
    return {
      mode: current.mode,
      ...(before.economy !== current.economy && current.mode !== 'off' && { economy: current.economy }),
      ...(changedRules && { instructions: current.instructions }),
      ...(changedChoices && { choices: current.choices ? catalogs(current.choices) : {} }),
    };
  }

  function close() {
    closed = true;
    clearTimeout(timer);
    stop?.();
  }

  return { initialize, last, take, close };
}
