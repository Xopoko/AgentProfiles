import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { activity, createHistoryReader, history, parseReportHeader } from '../core/history.mjs';

const selection = {
  mode: 'lead',
  requestedModel: 'gpt-6.1-terra',
  tags: ['review'],
  reason: 'Compare the existing changes with the specification.',
};
const events = [
  {
    at: '2026-12-11T11:00:00.000Z',
    kind: 'skipped',
    executor: 'codex-second',
    source: 'openai-second',
    model: 'gpt-6.1-terra',
    reason: 'source-exhausted',
    estimated: true,
    resetsAt: '2026-12-11T11:55:00.000Z',
  },
  {
    at: '2026-12-11T11:00:00.000Z',
    kind: 'assigned',
    executor: 'codex-main',
    source: 'openai-main',
    model: 'gpt-6.1-terra',
    reason: null,
    resetsAt: null,
  },
];

describe('history aggregation over sample reports', () => {
  it('shares reads with the activity panel and sees changed, added and deleted reports on the next poll', async t => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'orch-activity-'));
    t.after(() => fs.rm(home, { recursive: true, force: true }));
    const ctx = { home, env: {} };
    const dir = path.join(home, '.orchestration', 'reports');
    await fs.mkdir(dir, { recursive: true });
    const write = (id, age, status) => fs.writeFile(path.join(dir, id + '.md'), [
      '- Status: ' + status, '- Task: ' + id, '- Model: local',
      '- Started: ' + new Date(Date.now() - age * 3600000).toISOString(),
      '- Usage resets: Main (reset), Second (unknown)',
      '- Routing: ' + JSON.stringify({ selection, events }),
      '## Task', 'details', '## Report', 'Long result',
    ].join('\n'));
    await write('today', 2, 'running');
    await write('older', 72, 'completed');
    const open = t.mock.method(fs, 'open');
    const [feed, stats] = await Promise.all([activity(ctx), history({}, ctx)]);
    assert.equal(open.mock.calls.filter(({ arguments: [file] }) => file.endsWith('.md')).length, 2);
    assert.deepEqual(feed.recentRuns.map(r => [r.id, r.events?.length]), [['today', 2], ['older', undefined]]);
    assert.deepEqual(feed.resets.events.map(e => e.id), ['today']);
    assert.ok(!JSON.stringify(feed).includes('Long result'));
    assert.equal(stats.recentRuns[1].summary, 'Long result');
    feed.recentRuns[1].selection.reason = 'edited';
    open.mock.resetCalls();
    assert.equal((await activity(ctx)).recentRuns[1].selection.reason, selection.reason);
    assert.equal(open.mock.callCount(), 0);

    await write('today', 2, 'completed');
    await fs.unlink(path.join(dir, 'older.md'));
    await write('new', 1, 'running');
    assert.deepEqual((await activity(ctx)).recentRuns.map(r => [r.id, r.status]), [['new', 'running'], ['today', 'completed']]);
    assert.equal(open.mock.callCount(), 2);
    await fs.writeFile(path.join(dir, 'fallback.md'), '- Status: completed\n- Executor: worker\n- Fallback: timeout');
    const fallback = (await activity(ctx)).recentRuns.find(run => run.id === 'fallback');
    assert.equal(fallback.executor, 'worker');
    assert.equal(fallback.fallback, 'timeout');
  });

  it('compares the original model family and ignores broken or misplaced predictions', () => {
    const requestedModel = 'gemini-4-neon-high';
    const prediction = { version: 1, model: 'gemini-4-neon-medium', defaulted: false };
    const parse = (value, mode = 'smart') => parseReportHeader([
      '- Model: local', '- Routing: ' + JSON.stringify({ selection: { mode, requestedModel } }),
      '- Comparison: ' + JSON.stringify(value), '## Task', '- Comparison: ' + JSON.stringify(prediction),
    ].join('\n'), { id: 'check', defaultOrch: 'codex' }).comparison;
    assert.equal(parse(prediction).outcome, 'match');
    assert.equal(parse({ ...prediction, model: {} }), undefined);
    assert.equal(parse({ ...prediction, version: 2 }), undefined);
    assert.equal(parse(prediction, 'explicit'), undefined);
  });

  it('keeps only complete Smart pairs in the common sample, including non-default abstentions', async t => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'orch-compare-'));
    t.after(() => fs.rm(home, { recursive: true, force: true }));
    const dir = path.join(home, '.orchestration', 'reports');
    await fs.mkdir(dir, { recursive: true });
    const v1 = { version: 1, defaulted: false, model: selection.requestedModel };
    const v2 = { version: 2, defaulted: false, model: null, reason: 'unsupported', fallback: 'other', signals: ['translation'] };
    const routing = { selection: { ...selection, mode: 'smart' } };
    const cases = [[v1], [v1, v2], [v1, { ...v2, version: 3 }], [v1, { ...v2, reason: 'error' }], [null, v2]];
    for (const [i, [one, two]] of cases.entries()) {
      await fs.writeFile(path.join(dir, i + '.md'), [
        '- Status: completed', '- Routing: ' + JSON.stringify(routing),
        one && '- Comparison: ' + JSON.stringify(one), two && '- Comparison v2: ' + JSON.stringify(two),
        '## Task', '- Comparison v2: ' + JSON.stringify(v2),
      ].filter(Boolean).join('\n'));
    }
    const data = await history({}, { home, env: { USERPROFILE: home } });
    assert.equal(data.total, 5);
    assert.equal(data.comparisons.matched, 4);
    assert.equal(data.pairedComparisons.v1.matched, 1);
    assert.equal(data.pairedComparisons.v2.nonDefault.abstained, 1);
    assert.equal(data.recentRuns.find(r => r.id === '3').comparisonV2.outcome, 'error');
    assert.deepEqual(data.recentRuns.find(r => r.id === '4').comparisonV2.signals, ['translation']);
  });

  it('uses the final answer or report after any task template', async (t) => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'orch-excerpt-'));
    t.after(() => fs.rm(home, { recursive: true, force: true }));
    const core = path.join(home, '.orchestration', 'reports');
    const mod = path.join(home, '.claude', 'codex-subagents', 'reports');
    await fs.mkdir(core, { recursive: true });
    await fs.mkdir(mod, { recursive: true });
    const template = 'Use this format:\n## Report\n\n<result>';
    for (const [id, task] of [['normal', 'Check'], ['short', template], ['long', template + 'x'.repeat(270000)]]) {
      await fs.writeFile(path.join(core, id + '.md'), [
        '- Status: completed', '', '## Task', '', task, '', '## Answer', '', 'Done',
      ].join('\n'));
    }
    await fs.writeFile(path.join(mod, 'failed.md'), [
      '- Status: failed', '', '## Task', '', template, '', '## Report', '', 'Timed out',
    ].join('\r\n'));

    const { recentRuns } = await history({}, { home, env: { USERPROFILE: home } });
    const runs = Object.fromEntries(recentRuns.map((run) => [run.id, run]));
    assert.equal(runs.normal.summary, 'Done');
    assert.equal(runs.short.summary, 'Done');
    assert.equal(runs.long.summary, 'Done');
    assert.equal(runs.failed.error, 'Timed out');
  });

  it('reads a long turn history without treating task text as metadata or counting more runs', async t => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'orch-turns-'));
    t.after(() => fs.rm(home, { recursive: true, force: true }));
    const reports = path.join(home, '.orchestration', 'reports');
    await fs.mkdir(reports, { recursive: true });
    const at = new Date().toISOString();
    const turns = Array.from({ length: 180 }, (_, i) => ({
      at, requested: i % 2 ? 'low' : 'high', applied: null, model: 'local',
    }));
    const file = path.join(reports, 'many.md');
    const load = () => history({}, { home, env: { USERPROFILE: home } });
    await fs.writeFile(file, [
      '- Status: running', '- Updated: ' + at, '- Effort turns: ' + JSON.stringify(turns),
      '- Source: local', '', '## Task', '- Effort turns: []',
    ].join('\n'));
    const result = await load();
    assert.equal(result.total, 1);
    assert.equal(result.recentRuns[0].source, 'local');
    assert.deepEqual(result.recentRuns[0].effortTurns, turns);
    await fs.writeFile(file, '- Status: completed\n- Effort: medium\n- Effort turns: [broken\n## Task\n');
    const [run] = (await load()).recentRuns;
    assert.equal(run.effort, 'medium');
    assert.equal(run.effortTurns, undefined);
  });

  it('separates explicit legacy blockers from resolved issues and partial answers', async t => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'orch-blocked-'));
    t.after(() => fs.rm(home, { recursive: true, force: true }));
    const dir = path.join(home, '.orchestration', 'reports');
    await fs.mkdir(dir, { recursive: true });
    for (const [id, answer] of [['one', '**Blocker:** No access to app.\nChecked the repo.'],
      ['two', 'Blocked: none'], ['three', 'Found a blocked request and verified the fix.'],
      ['four', '**BLOCKED:** Нет блокера.\n13 проверок прошли.'], ['five', 'Blocker: no blockers']]) {
      await fs.writeFile(path.join(dir, id + '.md'), '- Status: completed\n## Task\nInspect\n## Answer\n' + answer);
    }
    const result = await history({}, { home, env: { USERPROFILE: home } });
    assert.equal(result.byStatus.blocked, 1);
    assert.equal(result.byStatus.completed, 4);
    const run = result.recentRuns.find(r => r.status === 'blocked');
    assert.equal(run.error, 'No access to app.');
    assert.equal(run.summary, 'Checked the repo.');
  });

  it('filters a whole period without rescanning or mixing pages from a newer report set', async t => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'orch-pages-'));
    t.after(() => fs.rm(home, { recursive: true, force: true }));
    const dir = path.join(home, '.orchestration', 'reports');
    await fs.mkdir(dir, { recursive: true });
    const read = createHistoryReader({ home, env: { USERPROFILE: home } });
    const base = Date.now();
    const add = (id, seconds, status) => fs.writeFile(path.join(dir, id + '.md'), [
      '- Status: ' + status, '- Started: ' + new Date(base - seconds * 1000).toISOString(),
      '- Task: Проверка таблицы', '- Source: primary', '- Model: m1', '## Answer', 'private answer',
    ].join('\n'));
    await Promise.all([add('a1', 1, 'running'), add('b2', 2, 'completed'), add('c3', 3, 'failed'), add('old', 8 * 86400, 'blocked')]);
    const { snapshot, total, recentRuns } = await read({ days: 7, limit: 1 });
    assert.equal(total, 3);
    assert.deepEqual(recentRuns.map(run => run.id), ['a1']);
    await add('new', 0, 'failed');
    const scan = t.mock.method(fs, 'readdir');
    const filter = { query: 'demo SOL ТАБЛИЦЫ', liveIds: ['a1'], sources: { primary: 'Demo' }, models: { m1: 'Sol' } };
    const results = await read({ snapshot, limit: 1, offset: 1, filter });
    assert.deepEqual(results.counts, { all: 2, issues: 1 });
    assert.deepEqual(results.recentRuns.map(run => run.id), ['c3']);
    assert.equal(results.byDay, undefined);
    const issues = await read({ snapshot, filter: { ...filter, issues: true, query: 'C3' } });
    assert.equal(issues.total, 1);
    assert.equal((await read({ snapshot, filter: { query: 'private answer' } })).total, 0);
    // Without a matching live row, a running report is stale in the renderer.
    assert.equal((await read({ snapshot, filter: { query: 'running' } })).total, 0);
    assert.equal((await read({ snapshot, filter: { query: 'stale' } })).total, 1);
    assert.equal(scan.mock.callCount(), 0);
    assert.equal((await read({ days: 7 })).total, 4);
    assert.equal((await read({ days: 30, snapshot })).total, 5);
  });

  it('pages runs, refreshes changed reports and ages cached running entries', async (t) => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'orch-page-'));
    t.after(() => fs.rm(dir, { recursive: true, force: true }));
    const reports = path.join(dir, '.orchestration', 'reports');
    await fs.mkdir(reports, { recursive: true });
    const base = Date.now();
    let now = base + 6 * 3600_000;
    const ctx = { home: dir, env: { USERPROFILE: dir }, now: () => now };
    const file = path.join(reports, 'a.md');
    await fs.writeFile(file, '- Status: running\n- Updated: ' + new Date(base).toISOString());
    await fs.writeFile(path.join(reports, 'b.md'), [
      '- Status: failed', '- Started: ' + new Date(base + 1000).toISOString(),
      '## Task', 'x'.repeat(9000), '## Answer', 'a'.repeat(700),
    ].join('\n'));
    const first = await history({ limit: 1 }, ctx);
    assert.deepEqual([first.total, first.runsOffset, first.runsLimit], [2, 0, 1]);
    assert.equal(first.recentRuns[0].summary, 'a'.repeat(600));
    assert.equal(first.recentRuns[0].error, 'a'.repeat(400));
    assert.equal(first.byStatus.running, 1);
    assert.deepEqual(first.activeIds, ['a']);
    now++;
    const second = await history({ limit: 1, offset: 1 }, ctx);
    assert.equal(second.recentRuns[0].status, 'abandoned');
    assert.equal(second.byStatus.abandoned, 1);
    assert.deepEqual(second.activeIds, []);
    await fs.writeFile(file, '- Status: completed\n## Report\nDone');
    assert.equal((await history({}, ctx)).recentRuns.find((r) => r.id === 'a').summary, 'Done');
  });

  it('aggregates counts per day, executor, agent, model, statuses, durations, fallbacks, and resets', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'orch-hist-'));
    const now = Date.parse('2026-12-11T12:00:00.000Z');
    try {
      const claudeReports = path.join(dir, '.claude', 'codex-subagents', 'reports');
      const orchReports = path.join(dir, '.orchestration', 'reports');
      await Promise.all([
        fs.mkdir(claudeReports, { recursive: true }),
        fs.mkdir(orchReports, { recursive: true }),
      ]);

      // 1. Completed Codex report with reset (day 2026-12-10, duration 60s)
      const r1 = path.join(claudeReports, 'r1.md');
      await fs.writeFile(
        r1,
        [
          '# Codex subagent r1',
          '',
          '- Task: Build core',
          '- Status: completed',
          '- Started: 2026-12-10T10:00:00.000Z',
          '- Updated: 2026-12-10T10:01:00.000Z',
          '- Harness: codex',
          '- Model: gpt-6.2-sol (default)',
          '- Account: Second',
          '- Usage resets: Second (reset)',
          '',
          '## Task',
          'Prompt...',
        ].join('\n'),
        'utf8',
      );

      // 2. Completed fallback report on Antigravity (day 2026-12-11, duration 120s)
      const r2 = path.join(claudeReports, 'r2.md');
      await fs.writeFile(
        r2,
        [
          '# Gemini subagent r2',
          '',
          '- Task: Mod task',
          '- Status: completed',
          '- Started: 2026-12-11T09:00:00.000Z',
          '- Updated: 2026-12-11T09:02:00.000Z',
          '- Harness: antigravity',
          '- Model: gemini-4-neon-high',
          '- Fallback: Codex exhausted',
        ].join('\n'),
        'utf8',
      );

      // 3. Failed report from Codex orchestrator folder (day 2026-12-11, duration 30s)
      const r3 = path.join(orchReports, 'r3.md');
      await fs.writeFile(
        r3,
        [
          '# Codex subagent r3',
          '',
          '- Task: Failing test',
          '- Status: failed',
          '- Orchestrator: codex',
          '- Executor: codex-main',
          '- Started: 2026-12-11T11:00:00.000Z',
          '- Updated: 2026-12-11T11:00:30.000Z',
          '- Harness: codex',
          '- Model: gpt-6.1-terra',
          '- Source: openai-main',
          '- Read only: true',
          '- Finished: 2026-12-11T11:00:30.000Z',
          '- Working directory: D:\\Project',
          `- Routing: ${JSON.stringify({ selection, events })}`,
          '',
          '## Task',
          '',
          '- Source: do-not-read',
          '- Routing: {"selection":{"mode":"local"}}',
        ].join('\n'),
        'utf8',
      );

      // 4. Old report outside 7-day window -> excluded when days=7
      const rOld = path.join(claudeReports, 'rOld.md');
      await fs.writeFile(
        rOld,
        [
          '# Codex subagent rOld',
          '',
          '- Task: Very old',
          '- Status: completed',
          '- Updated: 2026-11-01T00:00:00.000Z',
        ].join('\n'),
        'utf8',
      );
      const oldDate = new Date('2026-11-01T00:00:00.000Z');
      await fs.utimes(rOld, oldDate, oldDate);

      const stats = await history({ days: 7 }, {
        home: dir,
        env: { USERPROFILE: dir },
        now: () => now,
      });

      assert.equal(stats.total, 3);
      assert.equal(stats.byStatus.completed, 2);
      assert.equal(stats.byStatus.failed, 1);

      // Durations: [30000, 60000, 120000] -> avg 70000, median 60000
      assert.equal(stats.duration.count, 3);
      assert.equal(stats.duration.avgMs, 70_000);
      assert.equal(stats.duration.medianMs, 60_000);

      assert.equal(stats.fallbacks.total, 1);
      assert.equal(stats.fallbacks.byReason['Codex exhausted'], 1);

      assert.equal(stats.resets.total, 1);
      assert.equal(stats.resets.byAccount.Second, 1);

      assert.deepEqual(
        stats.byDay.map((d) => [d.date, d.total, d.completed, d.failed, d.fallbacks, d.resets]),
        [
          ['2026-12-10', 1, 1, 0, 0, 1],
          ['2026-12-11', 2, 1, 1, 1, 0],
        ],
      );

      assert.equal(stats.byExecutor['codex-second'].completed, 1);
      assert.equal(stats.byExecutor['codex-main'].failed, 1);
      assert.equal(stats.byExecutor.agy.fallbacks, 1);
      assert.equal(stats.byAgent.codex.total, 2);
      assert.equal(stats.byModel['gpt-6.2-sol'].total, 1);
      assert.equal(stats.byModel['gpt-6.1-terra'].failed, 1);

      assert.deepEqual(stats.recentRuns.map(({ id }) => id), ['r3', 'r2', 'r1']);
      assert.deepEqual(stats.recentRuns[0], {
        id: 'r3',
        task: 'Failing test',
        orchestrator: 'codex',
        executor: 'codex-main',
        agent: 'codex',
        model: 'gpt-6.1-terra',
        source: 'openai-main',
        account: null,
        startedAt: '2026-12-11T11:00:00.000Z',
        finishedAt: '2026-12-11T11:00:30.000Z',
        updatedAt: '2026-12-11T11:00:30.000Z',
        durationMs: 30_000,
        cwd: 'D:\\Project',
        status: 'failed',
        readOnly: true,
        selection,
        events,
        fallback: null,
      });
      assert.equal(stats.recentRuns[1].fallback, 'Codex exhausted');
      assert.deepEqual(stats.recentRuns[1].events, []);
      assert.equal(stats.recentRuns[1].selection, null);
      assert.equal(stats.recentRuns[1].readOnly, null);
      assert.equal(stats.recentRuns[2].finishedAt, '2026-12-10T10:01:00.000Z');
      assert.equal(stats.recentRuns[2].source, null);
      assert.equal(stats.recentRuns[2].account, 'Second');

      // All-time (days: null) includes the old legacy report too
      const allStats = await history({ days: null }, {
        home: dir,
        env: { USERPROFILE: dir },
        now: () => now,
      });
      assert.equal(allStats.total, 4);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('counts refusal before assignment and structured fallback without misattributing a run', async (t) => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'orch-hist-'));
    t.after(() => fs.rm(dir, { recursive: true, force: true }));
    const reports = path.join(dir, '.claude', 'codex-subagents', 'reports');
    await fs.mkdir(reports, { recursive: true });

    const routingOptions = ['- Started: 2026-12-11T11:00:00.000Z',
      '- Updated: 2026-12-11T11:00:30.000Z', '- Orchestrator: claude'];
    const failed = { kind: 'failed', at: events[0].at, reason: 'no-available-executor' };
    const fallback = { ...events[0], kind: 'fallback' };
    await Promise.all([
      fs.writeFile(path.join(reports, 'pending.md'), [
        '# Routing subagent pending', '- Task: No eligible executor', '- Status: failed',
        ...routingOptions, `- Routing: ${JSON.stringify({ selection, events: [events[0], failed] })}`,
        '', '## Task', '- Executor: belongs to the task text',
      ].join('\n')),
      fs.writeFile(path.join(reports, 'assigned.md'), [
        '# Codex subagent assigned', '- Task: Try Main', '- Status: completed',
        ...routingOptions, '- Harness: codex', '- Model: gpt-6.1-terra', '- Executor: codex-main',
        `- Routing: ${JSON.stringify({ selection, events: [fallback, events[1]] })}`,
      ].join('\n')),
    ]);

    const stats = await history({ days: null }, { home: dir, env: { USERPROFILE: dir } });
    const unassigned = stats.recentRuns.find((run) => run.id === 'pending');
    assert.deepEqual([unassigned.agent, unassigned.executor, unassigned.model], [null, null, null]);
    assert.equal(unassigned.events.at(-1).reason, 'no-available-executor');
    assert.equal(stats.byStatus.failed, 1);
    assert.equal(stats.byAgent.codex.total, 1);
    assert.deepEqual(Object.keys(stats.byExecutor), ['codex-main']);
    assert.deepEqual(stats.fallbacks, { total: 1, byReason: { 'source-exhausted': 1 } });
    assert.equal(stats.byDay[0].fallbacks, 1);
    assert.equal(stats.byDay[0].total, 2);
    assert.deepEqual(stats.byDay[0].byExecutor, { unassigned: 1, 'codex-main': 1 });
    assert.equal(stats.byExecutor['codex-main'].fallbacks, 1);
  });
});

describe('days and resets as the window shows them', () => {
  it('groups by the local date and counts only confirmed resets', async (t) => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'orch-hist-'));
    t.after(() => fs.rm(dir, { recursive: true, force: true }));
    const reports = path.join(dir, '.claude', 'codex-subagents', 'reports');
    await fs.mkdir(reports, { recursive: true });
    const started = new Date(2026, 11, 13, 0, 10).toISOString();
    await fs.writeFile(path.join(reports, 'midnight.md'), [
      '# Codex subagent midnight', '- Status: completed', `- Started: ${started}`, `- Updated: ${started}`,
      '- Harness: codex', '- Model: gpt-6.1-terra', '- Executor: codex-main',
      '- Usage resets: Second (unknown), Third (alreadyRedeemed), Fourth (reset)',
    ].join('\n'));

    const stats = await history({ days: null }, { home: dir, env: { USERPROFILE: dir } });
    assert.deepEqual(stats.byDay.map((d) => [d.date, d.resets]), [['2026-12-13', 1]]);
    assert.deepEqual(stats.resets.byAccount, { Fourth: 1 });
    assert.deepEqual(stats.resets.events.map((e) => e.detail), ['Fourth (reset)']);
  });
});

describe('routing metadata for unfinished reports', () => {
  const meta = {
    id: 'run',
    defaultOrch: 'claude',
    birthtimeMs: 0,
    mtimeMs: Date.parse('2026-12-11T11:01:00.000Z'),
  };

  it('keeps valid metadata and observes the effective read-only sandbox', () => {
    const raw = JSON.stringify({
      selection: { ...selection, tags: [' review ', 'review', false, null] },
      events: [{ ...events[0], estimated: false }, { ...events[1], kind: 'unknown' }, { ...events[1], at: 'invalid' }],
    });
    const report = parseReportHeader([
      '# Claude subagent run',
      '- Status: running',
      '- Read only: false',
      '- Sandbox: read-only',
      `- Routing: ${raw}`,
    ].join('\r\n'), meta);
    assert.equal(report.status, 'running');
    assert.equal(report.readOnly, true);
    assert.equal(parseReportHeader('- Sandbox: full access', meta).fullAccess, true);
    assert.equal(report.finishedMs, null);
    assert.deepEqual(report.selection, selection);
    const exact = { ...events[0] };
    delete exact.estimated;
    assert.deepEqual(report.events, [exact]);
  });

  it('treats a truncated routing line as missing metadata', () => {
    const report = parseReportHeader('- Status: running\n- Routing: {"selection":', meta);
    assert.equal(report.selection, null);
    assert.deepEqual(report.events, []);
  });
});
