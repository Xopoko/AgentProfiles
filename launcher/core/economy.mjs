import { MAX_PARALLEL } from './parallel.mjs';

// Keep the ordinary schemas as the source of constraints and read-only hints.
export function economyTools(tools, mode) {
  const descriptions = {
    agent_models: 'Optional refresh after settings changes or on catalog overflow. Skip for normal launches.',
    agent_read: 'Inspect only. Pass id to continue a reader.',
    agent_start: 'Delegate across phases. Prefer jobs with existing IDs. Same name + new phase can reuse its owner.',
    agent_message: 'Send only changes to an existing session. Queues if busy.',
    agent_wait: 'Wait for pending ids (all/any). Omit for pending results, [] for none. full gives complete finished answers. Optional reviews for sampled replies.',
    agent_list: 'Running and unread. Search history by ids, query (name/task/file) or status. 5 per page, use next_offset. checkpoint_only restores guidance, context adds team details and open batches, batch checks each of its jobs. Use revision then since_revision for changes.',
    agent_stop: 'Cancel and discard queued messages.',
  };
  if (mode === 'smart') {
    descriptions.agent_start = 'Delegate bounded tasks. Reuse the owner by id for follow-ups.';
    descriptions.agent_models = 'Live refresh or detailed evidence by tag and effort. Skip normal lookups.';
  }
  for (const tool of tools) {
    tool.description = descriptions[tool.name];
    const props = tool.inputSchema.properties;
    for (const [name, prop] of Object.entries(props)) {
      if (!['effort', 'read_dirs', 'apple_build', 'checkpoint', 'skip_if_running'].includes(name)) delete prop.description;
    }
    if (tool.name === 'agent_read' || tool.name === 'agent_start') {
      if (mode !== 'lead' && mode !== 'smart') {
        delete props.matched_tags;
        delete props.selection_reason;
        delete props.alternative_models;
      }
      props.parts = {
        type: 'array', items: { type: 'string', minLength: 1 }, minItems: 1, maxItems: MAX_PARALLEL,
        description: 'Parallel tasks. Each suffix follows shared task. Results in order.',
      };
      props.extended = { type: 'boolean', description: 'Need Claude skills or MCP. Permissions still apply.' };
    }
    if (['agent_read', 'agent_start', 'agent_message'].includes(tool.name)) {
      props.wait_sec = { type: 'number', minimum: 0, maximum: 3000, description: 'Wait inline for results.' };
    }
  }
}

function preview(text, limit) {
  if (text.length <= limit) return text;
  // A code point takes at most two UTF-16 units. Bound the work even for
  // multi-megabyte answers and never split an emoji between surrogate halves.
  const head = Array.from(text.slice(0, 2 * limit));
  if (text.length <= 2 * limit && head.length <= limit) return text;
  const tail = Math.floor(limit / 3);
  const end = tail ? Array.from(text.slice(-2 * tail)).slice(-tail).join('') : '';
  return head.slice(0, limit - tail).join('') + ' … ' + end;
}

// A caller waiting for full answers still only needs live status on unfinished jobs.
export function trimRunning(result) {
  return { ...result, agents: result.agents.map(item => {
    if (item.status !== 'running') return item;
    const { id, status, progress, phase, turns, elapsed_sec, queued_messages, notice, error, duplicate_of } = item;
    return { id, status, progress, phase, turns, elapsed_sec, queued_messages, notice, error, duplicate_of };
  }) };
}

export function compactResult(result, { list = false, jobs = false } = {}) {
  const count = result.agents?.filter(a => a.answer).length || 1;
  // Let two or three independent reports use the existing batch budget
  // instead of forcing a second round trip to retrieve their missing tails.
  const perReport = jobs && count > 1 ? 2500 : 1000;
  const limit = Math.min(perReport, Math.floor(5000 / count));
  function compact(item) {
    const { id, status, model, effort, substituted, queued, queued_messages, resumed, fallback, notice, error } = item;
    const out = { id, status, model, effort, substituted, queued, queued_messages, resumed, fallback, notice, error };
    if (list) out.name = preview(item.name, 64);
    if (item.phase) out.phase = item.phase;
    if (item.duplicate_of) out.duplicate_of = item.duplicate_of;
    if (item.turns > 1) out.turns = item.turns;
    if (item.progress) out.progress = preview(item.progress, 120);
    if (id && error) {
      out.error = preview(error, 420);
      if (out.error !== error) out.truncated = true;
    }
    if (item.answer && item.answer !== error) {
      out.answer = preview(item.answer, limit);
      if (out.answer !== item.answer) out.truncated = true;
    }
    return out;
  }
  return result.agents ? { ...result, agents: result.agents.map(compact) } : compact(result);
}
