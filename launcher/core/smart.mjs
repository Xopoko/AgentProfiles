import fs from 'node:fs/promises';
import path from 'node:path';
import { EFFORT_LEVELS } from './route.mjs';
import { parseReportHeader, readReportHeader, reportRun, REPORT_HEADER_BYTES } from './history.mjs';
import { benchmarks, benchmarkHint, family, levels } from './benchmarks.mjs';
import { publicSummary } from './benchmark-profile.mjs';

const MAX_REPORTS = 200;
const DAYS = 30;

function observations(record, cutoff) {
  const r = reportRun(record);
  if (typeof r.readOnly !== 'boolean') return [];
  const turns = r.effortTurns ?? [];
  const rows = [];
  function add(turn, first) {
    const { model, agent, source, status, applied, reused, ms, checksPassed } = turn;
    if (!model || !agent || !source || !['completed', 'blocked', 'failed'].includes(status)) return;
    const requested = r.selection?.requestedModel;
    const alias = model === 'local' && agent === 'claude-code' && /^(strata\/)?qwen4$/i.test(requested);
    const original = first && !r.fallback && (alias || family(requested, agent) === family(model, agent));
    rows.push({
      model: family(model, agent), agent, source, readOnly: r.readOnly, status,
      effort: EFFORT_LEVELS.includes(applied) ? applied : 'default',
      reused: !!reused, ms, checksPassed, tags: original ? r.selection.tags ?? [] : [],
    });
  }
  if (turns.some(t => t.status)) {
    turns.forEach((t, i) => {
      if (Date.parse(t.at) >= cutoff) add(t, i === 0);
    });
  } else if (record.timestampMs >= cutoff && ['completed', 'failed', 'blocked'].includes(r.status)) {
    // Older reports only record the final status. Follow-up idle time and
    // earlier outcomes cannot be inferred from that record.
    const last = turns.at(-1);
    add({ ...r, applied: last?.applied ?? r.effort, reused: last?.reused,
      ms: turns.length <= 1 && !r.fallback ? r.durationMs : null }, turns.length <= 1);
  }
  return rows;
}

async function readObservations(ctx) {
  const dir = ctx.orchestrationReportsDir;
  const cutoff = ctx.now() - DAYS * 86400000;
  const names = (await fs.readdir(dir)).filter(n => /^[0-9a-f]{8}\.md$/i.test(n));
  const files = [];
  for (let i = 0; i < names.length; i += 32) {
    await Promise.all(names.slice(i, i + 32).map(async name => {
      const file = path.join(dir, name);
      const st = await fs.lstat(file).catch(() => null);
      if (st?.isFile() && st.mtimeMs >= cutoff) files.push({ file, st });
    }));
  }
  files.sort((a, b) => b.st.mtimeMs - a.st.mtimeMs || a.file.localeCompare(b.file));
  let index = 0;
  const rows = [];
  async function worker() {
    const buf = Buffer.alloc(REPORT_HEADER_BYTES);
    while (index < Math.min(files.length, MAX_REPORTS)) {
      const { file, st } = files[index++];
      let fh;
      try {
        fh = await fs.open(file, 'r');
        const { headerText, bytesRead } = await readReportHeader(fh, buf, 128 * 1024);
        if (bytesRead < st.size && headerText.includes('- Effort turns:') && !headerText.includes('\n## Task')) continue;
        const record = parseReportHeader(headerText, { defaultOrch: 'codex', mtimeMs: st.mtimeMs, birthtimeMs: st.birthtimeMs });
        if (record.orchestrator === 'codex') rows.push(...observations(record, cutoff));
      } catch {
        // A report may be rotated while the catalog is being built.
      } finally {
        await fh?.close().catch(() => {});
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(8, files.length) }, worker));
  return rows;
}

// Optional private calibration. Only numeric observations for the exact
// configured route are ever exposed, never file contents or free-form labels.
async function readCalibration(ctx) {
  const file = path.join(ctx.orchestrationHome, 'benchmarks.json');
  const stat = await fs.lstat(file);
  if (!stat.isFile() || stat.size > 65536) return [];
  const data = JSON.parse(await fs.readFile(file, 'utf8'));
  return Array.isArray(data) ? data : [];
}

export async function smartSnapshot(ctx, scheme) {
  const [rows, calibration] = await Promise.all([
    readObservations(ctx).catch(() => []), readCalibration(ctx).catch(() => []),
  ]);
  const matching = calibration.filter(v => {
    const source = scheme.sources?.find(s => s.id === v?.source);
    return source && (v.url ?? '') === (source.url ?? '');
  });
  return { rows, calibration: matching };
}

function summary(rows) {
  const times = rows.filter(r => r.status === 'completed' && Number.isFinite(r.ms)).map(r => r.ms).sort((a, b) => a - b);
  const n = times.length;
  const p50s = n && Math.round((times[Math.floor(n / 2)] + times[Math.floor((n - 1) / 2)]) / 200) / 10;
  const checks = rows.filter(r => typeof r.checksPassed === 'boolean');
  return {
    n: rows.length,
    blocked: rows.filter(r => r.status === 'blocked').length,
    failed: rows.filter(r => r.status === 'failed').length,
    ...(n && { p50s, timed: n }),
    ...(checks.length && { checked: checks.length, checksFailed: checks.filter(r => !r.checksPassed).length }),
  };
}

function details(rows, tags) {
  function group(keys, matches) {
    return Object.fromEntries(keys.flatMap(k => {
      const selected = rows.filter(r => matches(r, k));
      return selected.length ? [[k, summary(selected)]] : [];
    }));
  }
  return {
    ...summary(rows),
    effort: group([...EFFORT_LEVELS, 'default'], (r, k) => r.effort === k),
    tags: group(tags, (r, k) => r.tags.includes(k)),
    session: group(['new', 'reused'], (r, k) => r.reused === (k === 'reused')),
  };
}

function calibrationFor(calibration, route) {
  const { agent, source, model } = route;
  const valid = x => Number.isFinite(x) && x > 0 && x <= 86400;
  const row = calibration.find(v => v?.agent === agent && v.source === source && v.model === model &&
    valid(v.testSeconds) && valid(v.editSeconds) &&
    levels.concat('default').includes(v.effort));
  if (row) return { testSeconds: row.testSeconds, editSeconds: row.editSeconds, effort: row.effort };
}

export function routeEvidence(snapshot, route, tags = []) {
  const { agent, source, model } = route;
  const rows = snapshot.rows.filter(r => r.agent === agent && r.source === source && r.model === family(model, agent));
  return {
    benchmarks: benchmarks(model, agent),
    calibration: calibrationFor(snapshot.calibration, route),
    read: details(rows.filter(r => r.readOnly), tags),
    write: details(rows.filter(r => !r.readOnly), tags),
  };
}

export function smartProfiles(profiles, snapshot, readOnly, full = false) {
  return profiles.map(({ routes, ...profile }) => {
    const evidence = routes.map(route => routeEvidence(snapshot, route, profile.tags));
    // One model can have several routes. Do not mix harnesses or accounts.
    const e = evidence[0];
    if (!e) return profile;
    const stats = readOnly ? e.read : e.write;
    if (full) return { ...profile, publicBenchmarks: publicSummary(profile.model, routes), routes: evidence.map((item, i) => ({
      agent: routes[i].agent, source: routes[i].source,
      benchmarks: item.benchmarks, calibration: item.calibration, recent: readOnly ? item.read : item.write,
    })) };
    const { effort, session, timed, tags, ...recent } = stats;
    // Zero failures/blocks are implicit in the compact MCP profile. Keep full
    // counters for the inspector and agent_models.
    for (const field of ['failed', 'blocked', 'checksFailed']) if (recent[field] === 0) delete recent[field];
    if (timed && timed < stats.n - stats.failed - stats.blocked) recent.timed = timed;
    if (session.reused) recent.reused = session.reused.n;
    const outcomes = Object.entries(effort).filter(([level, r]) => level !== 'default' && r.n >= 3)
      .map(([level, r]) => `${level} ${r.n - r.failed - r.blocked}/${r.n}`);
    if (outcomes.length) recent.done = outcomes.join(', ');
    // Point out recurrent friction on a specific task type without replaying labels from reports.
    const trouble = Object.entries(tags).filter(([, r]) => r.blocked + r.failed >= 2)
      .sort((a, b) => (b[1].blocked + b[1].failed) / b[1].n - (a[1].blocked + a[1].failed) / a[1].n)[0];
    if (trouble) recent.disrupted = `${trouble[0]} ${trouble[1].blocked + trouble[1].failed}/${trouble[1].n}`;
    const trial = !readOnly && e.calibration;
    return {
      ...profile, bench: benchmarkHint(e.benchmarks, readOnly),
      ...(trial && { trial: `tests×3/edit×1 ${trial.effort} ${trial.testSeconds}/${trial.editSeconds}s` }),
      ...(stats.n && { recent }),
      ...(evidence.length > 1 && { firstRoute: routes[0].agent }),
    };
  });
}
