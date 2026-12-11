import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { history } from '../core/index.mjs';

describe('history aggregation over sample reports', () => {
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
});
