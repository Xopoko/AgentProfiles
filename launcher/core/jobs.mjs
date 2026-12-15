import { EFFORT_LEVELS } from './route.mjs';

const fields = {
  task: { type: 'string', minLength: 1 },
  effort: { type: 'string', enum: EFFORT_LEVELS },
  model: { type: 'string', minLength: 1 },
  allow_model_fallback: { type: 'boolean' },
  matched_tags: { type: 'array', items: { type: 'string' }, maxItems: 8 },
  selection_reason: { type: 'string', maxLength: 180 },
  name: { type: 'string' },
  read_only: { type: 'boolean' },
  apple_build: { type: 'boolean' },
};
const maxJobs = 32;
export const defaultJobWait = 300;

// Keep a flat root schema for MCP clients that cannot represent a union of
// argument objects. The server enforces the two forms before launching.
export function describeJobs(tool) {
  const schema = tool.inputSchema;
  const properties = Object.fromEntries(Object.entries(fields)
    .filter(([key]) => Object.hasOwn(schema.properties, key)));
  schema.properties.jobs = {
    type: 'array', minItems: 1, maxItems: maxJobs,
    description: 'Instead of task+effort, run independent jobs in parallel. Only cwd and wait_sec shared. Results in order. Model allows fallback unless false.',
    items: { type: 'object', properties, required: ['task', 'effort'], additionalProperties: false },
  };
  delete schema.required;
  schema.properties.wait_sec ??= { type: 'number', minimum: 0, maximum: 3000 };
  schema.properties.wait_sec.description = `Wait inline. Jobs default to ${defaultJobWait}s, 0 returns IDs.`;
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
    throw new Error('Use jobs only with cwd and wait_sec. Follow-ups use a separate call.');
  }
  if (cwd !== undefined && (typeof cwd !== 'string' || !cwd.trim())) throw new Error('Invalid cwd.');
  if (!Array.isArray(jobs) || !jobs.length || jobs.length > maxJobs) {
    throw new Error('Supply 1–32 independent jobs.');
  }
  const reader = name === 'agent_read';
  return jobs.map((job, index) => {
    const fail = key => { throw new Error(`Invalid jobs[${index}].${key}`); };
    if (!job || typeof job !== 'object' || Array.isArray(job)) fail('task');
    for (const key of ['task', 'effort']) if (!Object.hasOwn(job, key)) fail(key);
    for (const [key, value] of Object.entries(job)) {
      if (!Object.hasOwn(fields, key) || !validValue(fields[key], value)) fail(key);
    }
    if (reader && job.read_only === false) fail('read_only');
    if ((reader || job.read_only) && job.apple_build !== undefined) fail('apple_build');
    return {
      ...job, cwd, read_only: reader || job.read_only === true,
      allow_model_fallback: job.allow_model_fallback ?? (job.model ? true : undefined),
    };
  });
}
