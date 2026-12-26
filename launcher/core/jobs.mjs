import { MAX_PARALLEL } from './parallel.mjs';
import { EFFORT_LEVELS, parallelPermission } from './route.mjs';

export const PHASES = ['develop', 'integrate', 'review', 'test', 'fix', 'verify'];

const fields = {
  id: { type: 'string', minLength: 1 },
  phase: { type: 'string', enum: PHASES },
  task: { type: 'string', minLength: 1 },
  effort: { type: 'string', enum: EFFORT_LEVELS },
  model: { type: 'string', minLength: 1 },
  allow_model_fallback: { type: 'boolean' },
  matched_tags: { type: 'array', items: { type: 'string' }, maxItems: 8 },
  selection_reason: { type: 'string', maxLength: 180 },
  name: { type: 'string' },
  read_only: { type: 'boolean' },
  apple_build: { type: 'boolean' },
  skip_if_running: { type: 'boolean' },
};
const resumeFields = ['id', 'task', 'effort', 'phase', 'apple_build'];
export const defaultJobWait = 300;

// Keep a flat root schema for MCP clients that cannot represent a union of
// argument objects. The server enforces the two forms before launching.
export function describeJobs(tool, scheme) {
  const schema = tool.inputSchema;
  const properties = Object.fromEntries(Object.entries(fields)
    .filter(([key]) => key === 'id' || key === 'phase' || Object.hasOwn(schema.properties, key)));
  const allowed = resumeFields.filter(key => key !== 'id' && Object.hasOwn(properties, key));
  properties.id = { ...fields.id, description: `Continue a session. Only with ${allowed.join(', ')}.` };
  schema.properties.jobs = {
    type: 'array', minItems: 1, maxItems: MAX_PARALLEL,
    description: `Up to ${MAX_PARALLEL} independent jobs per batch. Share cwd, wait_sec and checkpoint. Ordered results. Fallback unless false. ${parallelPermission(scheme)}`,
    items: { type: 'object', properties, required: ['task', 'effort'], additionalProperties: false },
  };
  delete schema.required;
  schema.properties.wait_sec ??= { type: 'number', minimum: 0, maximum: 3000 };
  schema.properties.wait_sec.description = `Wait inline. Jobs default to ${defaultJobWait}s, 0 returns IDs.`;
  schema.properties.retry_batch = { type: 'string', minLength: 1,
    description: 'batch.id. Launch only its jobs that never started because of a limit or interruption. Add only cwd, wait_sec, slot_wait_sec or checkpoint.' };
  schema.properties.slot_wait_sec = { type: 'number', minimum: 0, maximum: 3000,
    description: 'Batches only. Keep this call open up to N seconds to start limit-refused jobs as slots free up. Counts toward wait_sec. Default 0.' };
  tool.description += ' Use task + effort or jobs.';
}

function validValue(spec, value) {
  if (spec.type === 'array') {
    return Array.isArray(value) && value.length <= spec.maxItems &&
      value.every(item => typeof item === 'string' && item.trim());
  }
  if (typeof value !== spec.type) return false;
  if (spec.enum) return spec.enum.includes(value);
  if (spec.minLength && !value.trim()) return false;
  return !spec.maxLength || value.length <= spec.maxLength;
}

// Validate the entire envelope first. Access, availability and slot checks
// still belong to the manager and may fail independently for each job.
export function parseJobs(name, args) {
  const { jobs, cwd } = args;
  if (name === 'agent_message' || Object.keys(args).some(k => !['jobs', 'cwd', 'wait_sec'].includes(k))) {
    throw new Error('Use jobs only with cwd, wait_sec and checkpoint. To continue a session, set id in its job.');
  }
  if (cwd !== undefined && (typeof cwd !== 'string' || !cwd.trim())) throw new Error('Invalid cwd.');
  if (!Array.isArray(jobs) || !jobs.length || jobs.length > MAX_PARALLEL) {
    throw new Error(`Supply 1–${MAX_PARALLEL} independent jobs.`);
  }
  const reader = name === 'agent_read';
  const ids = new Set();
  return jobs.map((job, index) => {
    const fail = (key, hint = '') => { throw new Error(`Invalid jobs[${index}].${key}${hint}`); };
    if (!job || typeof job !== 'object' || Array.isArray(job)) fail('task');
    for (const key of ['task', 'effort']) if (!Object.hasOwn(job, key)) fail(key);
    for (const [key, value] of Object.entries(job)) {
      if (!Object.hasOwn(fields, key) || !validValue(fields[key], value)) fail(key);
    }
    if (reader && job.read_only === false) fail('read_only');
    if ((reader || job.read_only) && job.apple_build !== undefined) fail('apple_build');
    if (Object.hasOwn(job, 'id')) {
      const extra = Object.keys(job).find(key => !resumeFields.includes(key));
      if (extra) fail(extra, ': not allowed with id');
      if (ids.has(job.id)) fail('id', ': duplicate session');
      ids.add(job.id);
      // The caller checks the session's access and cwd, then sends a follow-up.
      return { ...job };
    }
    return {
      ...job, cwd, read_only: reader || job.read_only === true,
      allow_model_fallback: job.allow_model_fallback ?? (job.model ? true : undefined),
    };
  });
}
