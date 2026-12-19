import { createHash, randomInt } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { mapLimit, writeFileAtomic } from './paths.mjs';
import { withLock } from './scheme.mjs';

// No text boxes or caller-supplied run metadata. A missing dimension is unknown.
const scales = {
  correctness: ['correct', 'partial', 'incorrect'],
  usefulness: ['high', 'some', 'none'],
  rework: ['none', 'minor', 'major', 'redo'],
};
const fields = {
  ...scales,
  verification: ['checks', 'inspection', 'unverified'],
  task_type: ['implementation', 'review', 'research', 'testing', 'other'],
};
const refPattern = /^\d{8}\.[a-f0-9]{8}\.[1-9]\d{0,8}$/;
const maxBatch = 64;

export const feedbackEnabled = scheme => scheme?.subagents?.feedback === true &&
  scheme.disabled !== true && scheme.subagents.enabled !== false;

export const feedbackTool = {
  name: 'agent_feedback',
  description: 'After checking replies marked feedback_requested, batch optional ratings once. Copy each marker to ref. Omit unknown dimensions. Rate the delivered work, including useful negative findings. Skip if unsure. Local statistics only.',
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  inputSchema: {
    type: 'object', additionalProperties: false, required: ['reviews'],
    properties: {
      reviews: {
        type: 'array', minItems: 1, maxItems: maxBatch,
        items: {
          type: 'object', additionalProperties: false, required: ['ref'],
          description: 'Include at least one of correctness, usefulness or rework. Verification describes your evidence.',
          properties: {
            ref: { type: 'string', pattern: refPattern.source },
            ...Object.fromEntries(Object.entries(fields).map(([k, values]) => [k, { type: 'string', enum: values }])),
          },
        },
      },
    },
  },
};

const directory = ctx => path.join(ctx.orchestrationHome, 'feedback');
const dayOf = time => new Date(time).toISOString().slice(0, 10).replaceAll('-', '');

// One small ledger per UTC day and parent thread. A token from another chat
// cannot read or rate a request here, even after a server restart.
function ledger({ ctx, teamId }, day) {
  const scope = createHash('sha256').update(teamId).digest('hex').slice(0, 24);
  return path.join(directory(ctx), day + '-' + scope + '.json');
}

async function edit(manager, day, create, apply) {
  const file = ledger(manager, day);
  return withLock(file + '.lock', manager.ctx, async () => {
    let rows;
    try {
      rows = JSON.parse(await fs.readFile(file, 'utf8'));
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      if (!create) return 0;
      rows = {};
    }
    const changed = apply(rows);
    if (changed) await writeFileAtomic(file, JSON.stringify(rows));
    return changed;
  });
}

// Capture synchronously before wait releases its receipt. A follow-up can
// change the route and append a new turn while the receipt is going to disk.
export function deliveredTurn(agent) {
  const turn = agent.effortTurns.at(-1);
  // Smart deliberately omits duration after a migration between models.
  const elapsed = turn.status ? turn.ms : Date.parse(agent.finishedAt) - Date.parse(turn.at);
  return {
    id: agent.id, turn: agent.effortTurns.length, model: agent.route.model,
    cli: agent.route.agent, effort: turn.applied ?? null, readOnly: agent.readOnly,
    phase: turn.phase, checksPassed: turn.checksPassed,
    ms: Number.isFinite(elapsed) && elapsed >= 0 ? elapsed : undefined,
  };
}

export async function requestFeedback(manager, scheme, deliveries, sample = () => randomInt(5) === 0) {
  if (!feedbackEnabled(scheme) || !deliveries.size) return;
  const candidates = [...deliveries.values()].filter(() => sample());
  if (!candidates.length) return;
  const requestedAt = manager.ctx.now();
  const day = dayOf(requestedAt);
  const primary = scheme.orchestrators?.find(o => o.agent === 'codex' && !o.off);
  const configuredPrimary = primary?.models?.find(m => !m.off)?.model;
  const added = new Map();
  await edit(manager, day, true, rows => {
    for (const turn of candidates) {
      const ref = [day, turn.id, turn.turn].join('.');
      if (Object.hasOwn(rows, ref)) continue;
      rows[ref] = { ...turn, requestedAt, configuredPrimary };
      added.set(turn.id, ref);
    }
    return added.size;
  });
  // Only advertise requests that made it to disk.
  return added;
}

function validate(args) {
  const reviews = args?.reviews;
  if (!Array.isArray(reviews) || !reviews.length || reviews.length > maxBatch || Object.keys(args).length !== 1) {
    throw new Error('Supply 1–64 reviews.');
  }
  const seen = new Set();
  for (const r of reviews) {
    if (typeof r?.ref !== 'string' || !refPattern.test(r.ref) || seen.has(r.ref) ||
        !Object.keys(scales).some(k => Object.hasOwn(r, k)) ||
        Object.keys(r).some(k => k !== 'ref' && (!Object.hasOwn(fields, k) || !fields[k].includes(r[k])))) {
      throw new Error('Use unique feedback_requested refs and valid ratings. Omit unknown fields.');
    }
    seen.add(r.ref);
  }
  return reviews;
}

export async function saveFeedback(manager, args) {
  if (!feedbackEnabled(await manager._currentScheme())) throw new Error('Subagent feedback is off.');
  const reviews = validate(args);
  let saved = 0;
  for (const [day, batch] of Object.entries(Object.groupBy(reviews, r => r.ref.slice(0, 8)))) {
    saved += await edit(manager, day, false, rows => {
      let count = 0;
      for (const { ref, ...ratings } of batch) {
        const row = rows[ref];
        if (!row || row.ratings) continue;
        row.ratings = ratings;
        row.ratedAt = manager.ctx.now();
        count++;
      }
      return count;
    });
  }
  return saved === reviews.length ? { saved } : { saved, ignored: reviews.length - saved };
}

function summarize(rows) {
  const rated = rows.filter(r => r.ratings);
  const fraction = (key, value) => ({
    n: rated.filter(r => r.ratings[key] === value).length,
    total: rated.filter(r => scales[key].includes(r.ratings[key])).length,
  });
  const times = rated.map(r => r.ms).filter(Number.isFinite).sort((a, b) => a - b);
  const mid = Math.floor(times.length / 2);
  const median = times.length % 2 ? times[mid] : times.length ? (times[mid - 1] + times[mid]) / 2 : null;
  return {
    model: rows[0].model, cli: rows[0].cli, effort: rows[0].effort,
    requested: rows.length, reviewed: rated.length,
    correct: fraction('correctness', 'correct'), useful: fraction('usefulness', 'high'),
    noRework: fraction('rework', 'none'), medianSec: median == null ? null : Math.round(median / 1000),
  };
}

// Desktop History only. Reports, model profiles and the routing engine never
// consume these records. Group by delivery date, even if the review came later.
export async function feedbackHistory(ctx, cutoff, now) {
  const dir = directory(ctx);
  const first = cutoff == null ? '' : dayOf(cutoff);
  const last = dayOf(now);
  const files = (await fs.readdir(dir).catch(() => [])).filter(name =>
    /^\d{8}-[a-f0-9]{24}\.json$/.test(name) && name.slice(0, 8) >= first && name.slice(0, 8) <= last);
  const entries = await mapLimit(files, 6, async file => {
    try {
      const ledger = JSON.parse(await fs.readFile(path.join(dir, file), 'utf8'));
      return Object.values(ledger).filter(r => typeof r?.model === 'string' &&
        Number.isFinite(r.requestedAt) && r.requestedAt >= cutoff && r.requestedAt <= now);
    } catch {
      return [];
    }
  });
  const all = entries.flat();
  if (!all.length) return;
  const groups = Object.groupBy(all, r => JSON.stringify([r.model, r.cli, r.effort]));
  const rows = Object.values(groups).map(summarize).sort((a, b) =>
    a.model.localeCompare(b.model) || String(a.cli).localeCompare(String(b.cli)) ||
    String(a.effort).localeCompare(String(b.effort)));
  return { requested: all.length, reviewed: rows.reduce((n, r) => n + r.reviewed, 0), rows };
}
