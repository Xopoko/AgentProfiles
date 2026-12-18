import { watch } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { ACCESS_WINDOW, MODEL, accessEvent, decide, snapshot, summarize } from './core/decisions.mjs';
import { parseReportHeader } from './core/history.mjs';
import { createContext, writeFileAtomic } from './core/paths.mjs';

const reportName = /^[a-f0-9]{8}\.md$/;
const recordName = /^[a-f0-9]{8}-\d+\.json$/;
const json = value => JSON.stringify(value, null, 2) + '\n';
const directory = ctx => path.join(ctx.orchestrationHome, 'decisions');

async function readReport(file, id) {
  const fh = await fs.open(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const stat = await fh.stat();
    if (!stat.isFile() || (process.getuid && stat.uid !== process.getuid())) return;
    const buf = Buffer.alloc(Math.min(stat.size, 128 * 1024));
    const { bytesRead } = await fh.read(buf);
    const text = buf.toString('utf8', 0, bytesRead).replaceAll('\r\n', '\n');
    const marker = '\n## Task\n';
    const boundary = text.indexOf(marker);
    if (boundary < 0 || !text.startsWith('# ') || !text.split('\n', 1)[0].endsWith(' subagent ' + id)) return;
    const head = text.slice(0, boundary);
    const rec = parseReportHeader(head, { id });
    if (rec.id !== id || !rec.startedMs) return;
    const assignment = text.slice(boundary + marker.length).split('\n## Answer\n', 1)[0].trim().slice(0, 6000);
    return { rec, assignment };
  } finally {
    await fh.close();
  }
}

async function records(dir, since) {
  const result = new Map();
  for (const name of await fs.readdir(dir)) {
    if (!recordName.test(name)) continue;
    const raw = await fs.readFile(path.join(dir, name), 'utf8');
    try {
      const row = JSON.parse(raw);
      if (row.decision.status !== 'pending' || !since || row.startedMs >= since) {
        result.set(name, row);
        continue;
      }
    } catch { /* An interrupted exclusive create can leave an empty or partial claim. */ }
    result.set(name, { decision: { status: 'interrupted' } });
  }
  return result;
}

function report(stats) {
  const ratio = (count, total) => total ? count + '/' + total : '—';
  const line = (label, row) => [
    label, ratio(row.matches, stats.compared), ratio(row.matches, row.calls), row.abstained,
    ratio(row.nonDefaultMatches, stats.nonDefault), ratio(row.switches, stats.default),
  ].join(' | ');
  const paired = row => ratio(row.matches, row.bothChose);
  return [
    '# Smart · ' + stats.model, '',
    stats.updated + ' · ' + stats.compared + ' of ' + stats.observed + ' jobs compared · ' +
      stats.primaryUnavailable + ' primary choices unavailable at observation', '',
    'Classifier | Matches / all | Matches / picks | Abstained | Non-default matches | Suggested switches from default',
    '--- | ---: | ---: | ---: | ---: | ---:',
    line('v1', stats.v1), line('v2', stats.v2), line('Decisions', stats.decisions),
    line('Decisions ≥ ' + stats.threshold, stats.confident), '',
    'Decisions agreed with v1 on ' + paired(stats.decisionsVsV1) + ' and v2 on ' +
      paired(stats.decisionsVsV2) + ' when both chose a model.', '',
    'API latency in ms · p50 ' + (stats.latencyMs.p50 ?? '—') + ' · p95 ' + (stats.latencyMs.p95 ?? '—') +
      ' · ' + stats.tokens.input + ' input tokens', '',
    'Agreement measures how often the classifier repeated the primary choice. Execution quality is unmeasured.', '',
  ].join('\n');
}

// Run separately from the launcher. No primary decision, routes, account names,
// agent output or report metadata are passed to the remote classifier.
export async function observer(ctx, key, getSnapshot = snapshot) {
  const since = ctx.now();
  const dir = directory(ctx);
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  const results = await records(dir, since);
  const pending = new Map(), events = new Map(), seen = new Map();
  const queue = [], workers = new Set();
  let writing = Promise.resolve();
  let errors = 0;
  const noteError = () => { errors++; };
  function publish() {
    writing = writing.then(async () => {
      const stats = {
        watchingSince: new Date(since).toISOString(), updated: new Date(ctx.now()).toISOString(),
        observerErrors: errors, ...summarize([...results.values()]),
      };
      await writeFileAtomic(path.join(dir, 'summary.json'), json(stats));
      await writeFileAtomic(path.join(dir, 'summary.md'), report(stats));
    }).catch(noteError);
    return writing;
  }
  await publish();

  function dispatch() {
    while (queue.length && workers.size < 3) {
      const job = queue.shift()().catch(noteError).finally(() => {
        workers.delete(job);
        dispatch();
      });
      workers.add(job);
    }
  }

  async function observe({ rec, assignment }) {
    if (rec.startedMs < since || rec.startedMs > ctx.now() || rec.orchestrator !== 'codex' ||
        rec.selection?.mode !== 'smart' || !rec.selection.requestedModel ||
        typeof rec.readOnly !== 'boolean' || !assignment) return;
    const name = rec.id + '-' + rec.startedMs + '.json';
    if (results.has(name)) return;
    if (!pending.has(name)) {
      const at = ctx.now();
      const state = at - rec.startedMs > 60_000
        ? { status: 'late' }
        : await getSnapshot(ctx, rec, [...events.values()]).catch(() => ({ status: 'snapshot-error' }));
      pending.set(name, { at, ...state });
    }
    const { comparison: v1, comparisonV2: v2 } = rec;
    if (!v1 || !v2) return;
    const { at, profiles = [], excluded = [], status } = pending.get(name);
    pending.delete(name);
    const record = {
      id: rec.id, startedMs: rec.startedMs, snapshotMs: at, readOnly: rec.readOnly,
      primary: v2.primary, defaulted: v2.defaulted, nonDefault: v2.nonDefault,
      v1: v1.model, v2: v2.model, available: profiles.map(p => p.model), excluded,
      classifier: MODEL, decision: { status: 'pending' },
    };
    const file = path.join(dir, name);
    // Claim before POST. Never replay a possibly billed call after a crash.
    try {
      await fs.writeFile(file, json(record), { flag: 'wx', mode: 0o600 });
    } catch (err) {
      if (err.code === 'EEXIST') return;
      throw err;
    }
    results.set(name, record);
    queue.push(async () => {
      const invalid = v1.defaulted !== v2.defaulted || [v1, v2].some(v => v.outcome === 'error');
      const skip = invalid ? 'local-error' : status;
      record.decision = skip ? { status: skip } : await decide(ctx, key, assignment, rec.readOnly, profiles);
      await writeFileAtomic(file, json(record));
      await publish();
    });
    dispatch();
  }

  async function scan(names) {
    const cutoff = ctx.now() - ACCESS_WINDOW;
    const fresh = [];
    for (const name of names ?? await fs.readdir(ctx.orchestrationReportsDir)) {
      if (!reportName.test(name)) continue;
      const file = path.join(ctx.orchestrationReportsDir, name);
      try {
        const stat = await fs.lstat(file);
        const revision = [stat.ino, stat.mtimeMs, stat.size].join('/');
        if (!stat.isFile() || stat.mtimeMs < cutoff || seen.get(name) === revision) continue;
        const item = await readReport(file, name.slice(0, 8));
        if (!item) continue;
        seen.set(name, revision);
        const event = accessEvent(item.rec);
        if (event) events.set(name, event);
        if (item.rec.startedMs >= since) fresh.push(item);
      } catch (err) {
        if (err.code !== 'ENOENT') noteError();
      }
    }
    for (const [id, event] of events) if (event.at < cutoff) events.delete(id);
    for (const [name, entry] of pending) if (ctx.now() - entry.at > 3_600_000) pending.delete(name);
    await Promise.all(fresh.map(item => observe(item).catch(noteError)));
  }
  return { scan, async drain() { while (workers.size) await Promise.all(workers); } };
}

async function run(ctx) {
  const input = [];
  for await (const chunk of process.stdin) input.push(chunk);
  const key = Buffer.concat(input).toString().trim();
  if (!/^sk-[\w-]{20,}$/.test(key) || key.startsWith('sk-admin-')) throw new Error('Missing API key');
  const monitor = await observer(ctx, key);
  let scanning = Promise.resolve();
  const schedule = names => {
    scanning = scanning.then(() => monitor.scan(names)).catch(() => {
      console.error('Cannot scan Decisions reports. Retrying on next update.');
    });
  };
  const changed = new Set();
  let timer;
  watch(ctx.orchestrationReportsDir, (_, name) => {
    if (!name || !reportName.test(name)) return;
    changed.add(name);
    timer ??= setTimeout(() => {
      timer = null;
      schedule([...changed]);
      changed.clear();
    }, 40);
  });
  schedule();
  setInterval(() => schedule(), 60_000);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const ctx = createContext();
  if (process.argv[2] === '--watch') {
    await run(ctx).catch(() => {
      console.error('Cannot start Decisions. Check the key on stdin and the reports directory.');
      process.exitCode = 1;
    });
  } else if (process.argv[2] === '--summary') {
    console.log(json(summarize([...(await records(directory(ctx))).values()])));
  } else {
    console.error('Use --watch with an OpenAI API key on stdin, or --summary for local statistics.');
    process.exitCode = 1;
  }
}
