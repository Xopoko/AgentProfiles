import { classifyCommand } from './command-checks.mjs';

const kinds = ['build', 'test'];
const outcomes = ['passed', 'failed', 'unknown'];

function add(counts, kind, result, n = 1) {
  if (!kinds.includes(kind) || !outcomes.includes(result) || !Number.isSafeInteger(n) || n <= 0) return;
  const group = counts[kind] ??= {};
  group[result] = (group[result] ?? 0) + n;
}

// Keep command outcomes independent of the legacy project-check flag used by
// Smart. Even a successful Git inspection isn't a test. No command text here.
export function recordCommandCheck(turn, { commandCheck, check }) {
  const counts = turn.validation ??= {};
  if (commandCheck) add(counts, commandCheck.kind, commandCheck.result);
  if (check) {
    const code = check.exitCode;
    add(counts, classifyCommand(check.command),
      !Number.isInteger(code) || code < 0 ? 'unknown' : code === 0 ? 'passed' : 'failed');
  }
}

function merge(into, counts) {
  for (const kind of kinds) {
    for (const outcome of outcomes) add(into, kind, outcome, counts?.[kind]?.[outcome] ?? 0);
  }
  return into;
}

export function parseValidation(value) {
  if (value && typeof value === 'object' && !Array.isArray(value)) return merge({}, value);
}

// Historical entries belong to their original report. Multiple commands by
// the same model in one session contribute only once to session coverage.
export function validationStats(records, recovered, modelOf) {
  const models = new Map();
  for (const record of records) {
    const observed = new Set();
    function rowFor(model) {
      const key = modelOf(model || record.model);
      if (!models.has(key)) models.set(key, {
        model: key, observed: 0, recovered: 0, duplicates: 0, build: {}, test: {},
      });
      return models.get(key);
    }
    for (const turn of record.effortTurns) {
      const row = rowFor(turn.model);
      if (turn.duplicate) row.duplicates++;
      if (turn.validation?.build || turn.validation?.test) {
        merge(row, turn.validation);
        observed.add(row);
      }
    }
    const archive = recovered.get(record);
    if (archive?.length) {
      const row = rowFor(record.model);
      row.recovered++;
      for (const item of archive) add(row, item.kind, item.result);
      observed.add(row);
    }
    for (const row of observed) row.observed++;
  }
  return [...models.values()].filter(r => r.observed || r.duplicates).sort((a, b) => b.observed - a.observed);
}
