import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PassThrough, Writable } from 'node:stream';
import { describe, it } from 'node:test';
import { claudeLimitKey } from '../core/route.mjs';
import {
  cachedProbe,
  clearStatusCache,
  exhaustionLifted,
  liftStaleCodexMarks,
  mapCodexRateLimits,
  parseAgyUsage,
  parseCopilotUserQuota,
  status,
} from '../core/status.mjs';

function makeFakeJwt(claims) {
  const header = Buffer.from(JSON.stringify({ alg: 'none' })).toString('base64url');
  const body = Buffer.from(JSON.stringify(claims)).toString('base64url');
  return `${header}.${body}.sig`;
}

function makeFakeCodexRpcProcess(rpcResponse, seenMethods) {
  const proc = new EventEmitter();
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  proc.stdin = stdin;
  proc.stdout = stdout;
  proc.stderr = stderr;
  proc.kill = () => {
    proc.emit('exit', 0);
  };

  let buf = '';
  stdin.on('data', (chunk) => {
    buf += chunk.toString('utf8');
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      seenMethods.push(msg.method);
      if (msg.method === 'initialize') {
        stdout.write(JSON.stringify({ id: msg.id, result: { ok: true } }) + '\n');
      } else if (msg.method === 'account/rateLimits/read') {
        stdout.write(JSON.stringify({ id: msg.id, result: rpcResponse }) + '\n');
      }
    }
  });
  return proc;
}

describe('status probes, mapping, and running agents', () => {
  it('parses agy usage (including Claude and GPT models group) and copilot user quota', () => {
    const agyOut = [
      'Gemini Models\tWeekly Limit Remaining\t77%\t2026-12-14T22:37:51Z',
      'Gemini Models\tFive Hour Limit Remaining\t92%\t2026-12-11T16:28:18Z',
      'Claude and GPT models\tWeekly Limit Remaining\t100%\t',
      'Claude and GPT models\tFive Hour Limit Remaining\t80%\t2026-12-11T17:00:00Z',
    ].join('\n');

    const google = parseAgyUsage(agyOut);
    assert.equal(google.ok, true);
    assert.deepEqual(google.windows, [
      { name: '5h', usedPercent: 8, resetsAt: '2026-12-11T16:28:18Z' },
      { name: 'week', usedPercent: 23, resetsAt: '2026-12-14T22:37:51Z' },
      { name: '5h', group: 'Claude and GPT models', usedPercent: 20, resetsAt: '2026-12-11T17:00:00Z' },
      { name: 'week', group: 'Claude and GPT models', usedPercent: 0, resetsAt: null },
    ]);

    const ghFull = parseCopilotUserQuota({
      copilot_plan: 'pro',
      quota_reset_date_utc: '2027-01-01T00:00:00.000Z',
      quota_snapshots: {
        premium_interactions: { percent_remaining: 65.5, entitlement: 300, remaining: 196 },
      },
    });
    assert.equal(ghFull.ok, true);
    assert.equal(ghFull.plan, 'Pro');
    assert.equal(ghFull.windows[0].name, 'month');
    assert.equal(ghFull.windows[0].usedPercent, 34.5);
    assert.equal(ghFull.windows[0].resetsAt, '2027-01-01T00:00:00.000Z');

    // Missing quota_snapshots tolerated
    const ghPartial = parseCopilotUserQuota({ copilot_plan: 'individual' });
    assert.equal(ghPartial.ok, true);
    assert.deepEqual(ghPartial.windows, []);

    // Codex window duration mapping
    const codexMapped = mapCodexRateLimits(
      {
        rateLimits: {
          primary: { usedPercent: 40, windowDurationMins: 300, resetsAt: 1797100000 },
          secondary: { usedPercent: 99, windowDurationMins: 10080, resetsAt: 1797515176 },
          planType: 'plus',
        },
        rateLimitResetCredits: { availableCount: 2 },
      },
      { now: 1797090000000 },
    );
    assert.equal(codexMapped.plan, 'Plus');
    assert.equal(codexMapped.resetCredits, 2);
    assert.deepEqual(
      codexMapped.windows.map((w) => [w.name, w.usedPercent]),
      [
        ['5h', 40],
        ['week', 99],
      ],
    );
  });

  it('probes all sources in parallel, maps legacy exhaustion, and filters stale running reports', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'orch-status-'));
    const now = Date.parse('2026-12-11T12:00:00.000Z');
    try {
      const secondHome = path.join(dir, 'codex-second');
      const claudeReports = path.join(dir, '.claude', 'codex-subagents', 'reports');
      const orchReports = path.join(dir, '.orchestration', 'reports');
      await Promise.all([
        fs.mkdir(secondHome, { recursive: true }),
        fs.mkdir(claudeReports, { recursive: true }),
        fs.mkdir(orchReports, { recursive: true }),
      ]);

      await fs.writeFile(
        path.join(secondHome, 'auth.json'),
        JSON.stringify({
          tokens: {
            id_token: makeFakeJwt({ 'https://api.openai.com/auth': { chatgpt_plan_type: 'plus' } }),
          },
        }),
        'utf8',
      );

      // Legacy accounts.json + claude-limits.json
      await fs.writeFile(
        path.join(dir, '.claude', 'codex-subagents', 'accounts.json'),
        JSON.stringify({
          Second: { exhaustedUntil: now + 3_600_000 },
          'fallback=antigravity': { exhaustedUntil: now - 1000 }, // already expired -> null
        }),
        'utf8',
      );
      await fs.writeFile(
        path.join(dir, '.claude', 'codex-subagents', 'claude-limits.json'),
        JSON.stringify({ 'claude-opus-5-6': now + 600_000 }),
        'utf8',
      );

      // Quiet running report in claude reports (one hour ago)
      const freshPath = path.join(claudeReports, 'fresh1.md');
      await fs.writeFile(
        freshPath,
        [
          '# Codex subagent fresh1',
          '',
          '- Task: Active task',
          '- Status: running',
          '- Updated: 2026-12-11T11:00:00.000Z',
          '- Started: 2026-12-11T10:45:00.000Z',
          '- Working directory: D:\\Repo',
          '- Harness: codex',
          '- Model: gpt-6.2-sol (default)',
          '- Account: Second',
          '',
          '## Task',
          'Do stuff.',
        ].join('\n'),
        'utf8',
      );
      await fs.utimes(freshPath, new Date(now - 600_000), new Date(now - 600_000));

      // Stale running report (over 2 hours ago) -> must be excluded
      const stalePath = path.join(claudeReports, 'stale1.md');
      await fs.writeFile(
        stalePath,
        '# Codex subagent stale1\n\n- Task: Old\n- Status: running\n- Updated: 2026-12-11T09:59:59.000Z\n',
        'utf8',
      );
      await fs.utimes(stalePath, new Date(now - 7_200_000), new Date(now - 7_200_000));

      // Fresh running report from Codex orchestrator folder
      const codexRunPath = path.join(orchReports, 'codex1.md');
      await fs.writeFile(
        codexRunPath,
        [
          '# Gemini subagent codex1',
          '',
          '- Task: From codex orch',
          '- Status: running',
          '- Orchestrator: codex',
          '- Executor: agy',
          '- Updated: 2026-12-11T11:58:00.000Z',
          '- Started: 2026-12-11T11:55:00.000Z',
          '- Working directory: D:\\Repo2',
          '- Harness: antigravity',
          '- Model: gemini-4-neon-high',
          '- Source: google',
          '- Sandbox: read-only',
          '- Routing: {"selection":{"mode":"lead","tags":["поиск"]},"events":[{"kind":"assigned","at":"2026-12-11T11:55:00.000Z","executor":"agy","source":"google"}]}',
        ].join('\n'),
        'utf8',
      );
      await fs.utimes(codexRunPath, new Date(now - 120_000), new Date(now - 120_000));

      const seenRpcMethods = [];
      const fakeSpawn = () =>
        makeFakeCodexRpcProcess(
          {
            rateLimits: {
              primary: { usedPercent: 99, windowDurationMins: 10080, resetsAt: Math.floor((now + 86_400_000) / 1000) },
              secondary: null,
            },
            rateLimitResetCredits: { availableCount: 0 },
          },
          seenRpcMethods,
        );

      const fakeRunCommand = async (cmd, args) => {
        if (cmd === 'where.exe') {
          if (args[0] === 'codex') return { stdout: 'C:\\tools\\codex.exe\n', stderr: '', exitCode: 0 };
          if (args[0] === 'agy') return { stdout: 'C:\\tools\\agy.exe\n', stderr: '', exitCode: 0 };
        }
        if (cmd.includes('agy') && args[0] === 'usage') {
          return {
            stdout: 'Gemini Models\tFive Hour Limit Remaining\t95%\t2026-12-11T15:00:00Z\n',
            stderr: '',
            exitCode: 0,
          };
        }
        if (cmd === 'gh' && args[0] === 'api') {
          return {
            stdout: JSON.stringify({
              copilot_plan: 'individual',
              quota_reset_date_utc: '2027-01-01T00:00:00Z',
              quota_snapshots: { premium_interactions: { percent_remaining: 80 } },
            }),
            stderr: '',
            exitCode: 0,
          };
        }
        return { stdout: '', stderr: 'not found', exitCode: 1 };
      };

      const fakeFetch = async (url) => {
        if (url === 'http://127.0.0.1:8081/local/health') {
          return { ok: true, json: async () => ({ status: 'ok', model: 'custom-model-35b', family: 'qwen4', loaded: true }) };
        }
        if (url === 'http://127.0.0.1:8796/gateway/health') {
          return {
            ok: true,
            json: async () => ({ ok: true, requests: { anthropic: 10, moved: 1, local: 2 }, local: { running: false } }),
          };
        }
        throw new Error(`Unexpected fetch ${url}`);
      };

      const scheme = {
        version: 2,
        sources: [
          { id: 'openai-second', kind: 'subscription', vendor: 'openai', name: 'Second', home: secondHome, resets: true },
          { id: 'google', kind: 'subscription', vendor: 'google', name: 'Google AI' },
          { id: 'github', kind: 'subscription', vendor: 'github', name: 'Copilot' },
          { id: 'anthropic', kind: 'subscription', vendor: 'anthropic', name: 'Claude' },
          { id: 'strata', kind: 'local', vendor: 'strata', name: 'Strata', url: 'http://127.0.0.1:8081/local/v1/' },
        ],
      };

      const st = await status({
        home: dir,
        platform: 'win32',
        env: { USERPROFILE: dir },
        userEnv: {},
        now: () => now,
        spawn: fakeSpawn,
        runCommand: fakeRunCommand,
        fetch: fakeFetch,
        scheme,
      });

      assert.equal(st.at, '2026-12-11T12:00:00.000Z');
      // Only read-only RPC methods sent
      assert.deepEqual(seenRpcMethods, ['initialize', 'initialized', 'account/rateLimits/read']);

      assert.equal(st.sources['openai-second'].ok, true);
      assert.equal(st.sources['openai-second'].plan, 'Plus');
      assert.equal(st.sources['openai-second'].windows[0].name, 'week');
      assert.equal(st.sources['openai-second'].windows[0].usedPercent, 99);
      assert.equal(st.sources['openai-second'].exhaustedUntil, new Date(now + 3_600_000).toISOString());
      // The token carries no account id, so the login is unknown and auto reset stays locked in the window.
      assert.equal(st.sources['openai-second'].accountUnknown, true);
      assert.equal(st.sources.google.accountUnknown, undefined);

      assert.equal(st.sources.google.ok, true);
      assert.equal(st.sources.google.windows[0].usedPercent, 5);
      assert.equal(st.sources.google.exhaustedUntil, null);

      assert.equal(st.sources.github.ok, true);
      assert.equal(st.sources.github.windows[0].usedPercent, 20);

      assert.equal(st.sources.anthropic.ok, false);
      assert.equal(st.sources.anthropic.error, 'нет данных');
      assert.ok(st.sources.anthropic.models['claude-opus-5-6']);

      assert.equal(st.sources.strata.ok, true);
      assert.equal(st.sources.strata.model, 'custom-model-35b');

      assert.equal(st.services.gateway.up, true);
      assert.equal(st.services.gateway.requests.anthropic, 10);
      assert.equal(st.services.strata.up, true);

      // Running agents: only the two fresh ones, sorted newest first
      assert.equal(st.running.length, 2);
      assert.equal(st.running[0].id, 'codex1');
      assert.equal(st.running[0].orchestrator, 'codex');
      assert.equal(st.running[0].executor, 'agy');
      assert.equal(st.running[0].source, 'google');
      assert.equal(st.running[0].status, 'running');
      assert.equal(st.running[0].readOnly, true);
      assert.equal(st.running[0].finishedAt, null);
      assert.deepEqual(st.running[0].selection.tags, ['поиск']);
      assert.deepEqual(st.running[0].events.map(({ kind }) => kind), ['assigned']);
      assert.equal(st.running[1].quietMs, 3_600_000);
      assert.equal(st.running[1].id, 'fresh1');
      assert.equal(st.running[1].orchestrator, 'claude');
      assert.equal(st.running[1].executor, 'codex-second');
      assert.equal(st.running[1].model, 'gpt-6.2-sol');
      assert.equal(st.running[1].source, null);
      assert.equal(st.running[1].account, 'Second');
      assert.equal(st.running[1].selection, null);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('reads the mod and lead bridge from their configured homes and distinguishes missing data', async (t) => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'orch-leads-'));
    t.after(() => fs.rm(home, { recursive: true, force: true }));
    const plugin = 'subagents-on-codex@local';
    const lead = path.join(home, 'lead');
    await fs.mkdir(lead);
    await fs.mkdir(path.join(home, 'plugins'));
    await fs.writeFile(path.join(home, 'plugins', 'installed_plugins.json'),
      JSON.stringify({ plugins: { [plugin]: [{ version: '1.2' }] } }));
    await fs.writeFile(path.join(home, 'settings.json'), JSON.stringify({ enabledPlugins: { [plugin]: true } }));
    await fs.writeFile(path.join(lead, 'config.toml'), '[mcp_servers.orchestration]\ncommand = "node"\n');
    const opts = {
      home, env: { CLAUDE_CONFIG_DIR: home }, userEnv: {}, fetch: async () => ({ ok: false }),
      resolveAgentBinary: () => null,
      scheme: {
        orchestrators: [{ agent: 'codex', source: 'lead' }],
        sources: [
          { id: 'lead', home: lead, vendor: 'openai', kind: 'subscription' },
          { id: 'claude', vendor: 'anthropic', kind: 'subscription' },
          { id: 'key', vendor: 'anthropic', kind: 'api', keyEnv: 'TEST_KEY' },
        ],
      },
    };
    const { services, sources } = await status(opts);
    assert.deepEqual(services.claudeMod, { installed: true, enabled: true, version: '1.2' });
    assert.equal(services.codexBridge.configured, true);
    assert.equal(sources.claude.problem, 'no-usage-yet');
    assert.equal(sources.key.problem, 'key-missing');
    await fs.writeFile(path.join(home, 'settings.json'), '{}');
    await fs.writeFile(path.join(lead, 'config.toml'), '# [mcp_servers.orchestration]\n');
    const disabled = await status(opts);
    assert.equal(disabled.services.claudeMod.enabled, false);
    assert.equal(disabled.services.codexBridge.configured, false);
  });

  it('prefers an active normalized Claude limit, then the latest alias with its estimate', async (t) => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'orch-model-'));
    t.after(() => fs.rm(home, { recursive: true, force: true }));
    const at = (minute) => Date.UTC(2026, 11, 12, 13, minute);
    const key = claudeLimitKey('sonnet');
    const models = {
      [key]: { exhaustedUntil: at(5) },
      Sonnet: { exhaustedUntil: at(15) },
      'sonnet[1m]': { exhaustedUntil: at(20), estimated: true },
    };
    await fs.writeFile(path.join(home, 'usage.json'), JSON.stringify({ models }));
    const limit = async (minute) => {
      const { sources } = await status({
        home, env: { ORCHESTRATION_HOME: home }, userEnv: {}, now: () => at(minute),
        scheme: { sources: [{ id: 'anthropic', kind: 'subscription', vendor: 'anthropic' }] },
        resolveAgentBinary: () => null, fetch: async () => ({ ok: false }),
      });
      return sources.anthropic.models[key];
    };
    assert.deepEqual(await limit(0), { exhaustedUntil: new Date(at(5)).toISOString() });
    assert.deepEqual(await limit(10), { exhaustedUntil: new Date(at(20)).toISOString(), estimated: true });
  });

  it('reports active local limits and drops expired estimates for reachable servers', async (t) => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'orch-local-'));
    t.after(() => fs.rm(home, { recursive: true, force: true }));
    const until = Date.now() + 1_800_000;
    const vendors = ['strata', 'ollama'];
    const marks = Object.fromEntries(vendors.map((id) => [id, { exhaustedUntil: until, estimated: true }]));
    await fs.writeFile(path.join(home, 'usage.json'), JSON.stringify({ sources: marks }));
    const probe = (now) => status({
      home, env: { ORCHESTRATION_HOME: home }, userEnv: {}, now: () => now,
      scheme: { sources: vendors.map((vendor) => ({ id: vendor, kind: 'local', vendor })) },
      resolveAgentBinary: () => null,
      fetch: async () => ({ ok: true, json: async () => ({ loaded: true, models: [] }) }),
    });
    const active = await probe(until - 1_800_000);
    const expired = await probe(until + 1);
    for (const id of vendors) {
      assert.equal(active.sources[id].ok, true);
      assert.equal(active.sources[id].exhaustedUntil, new Date(until).toISOString());
      assert.equal(active.sources[id].exhaustedEstimated, true);
      assert.equal(expired.sources[id].exhaustedUntil, null);
      assert.equal(expired.sources[id].exhaustedEstimated, undefined);
    }
  });

  it('distinguishes gh quota errors from a missing Copilot CLI', async (t) => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'orch-copilot-'));
    t.after(() => fs.rm(home, { recursive: true, force: true }));
    const probe = async (runCommand) => {
      const { sources, missingAgents } = await status({
        home, env: {}, userEnv: {}, runCommand, fetch: async () => ({ ok: false }),
        resolveAgentBinary: (_, agent) => agent === 'copilot' ? 'copilot.exe' : null,
        scheme: {
          sources: [{ id: 'github', kind: 'subscription', vendor: 'github' }],
          subagents: { levels: [{ executors: [{ agent: 'copilot', source: 'github' }] }] },
        },
      });
      assert.equal(missingAgents.includes('copilot'), false);
      assert.equal(sources.github.ok, false);
      return sources.github;
    };

    for (const err of [new Error('spawn gh ENOENT'), Object.assign(new Error('missing'), { code: 'ENOENT' })]) {
      const missing = await probe(async () => { throw err; });
      assert.equal(missing.problem, 'usage-not-reported');
      assert.match(missing.error, /gh.*не установлен/);
    }
    const failed = (stderr) => probe(async () => ({ exitCode: 1, stderr, stdout: '' }));
    for (const stderr of ['HTTP 401', 'HTTP 401: Bad credentials', 'Bad credentials', 'not logged in', 'authentication required', 'gh auth login']) {
      const loggedOut = await failed(stderr);
      assert.equal(loggedOut.problem, 'usage-not-reported');
      assert.match(loggedOut.error, /gh auth login/);
    }
    for (const stderr of ['HTTP 500', 'failed after 401 bytes']) {
      const unavailable = await failed(stderr);
      assert.equal(unavailable.problem, undefined);
      assert.equal(unavailable.error, stderr);
    }

    const stdout = ' '.repeat(400) + '{!';
    const broken = await probe(async () => ({ exitCode: 0, stdout, stderr: '' }));
    assert.match(broken.error, /position 401/);
    assert.doesNotMatch(broken.error, /gh auth login/);
    assert.equal(broken.problem, undefined);
  });

  it('reads claude-usage.json and usage.json overrides, and isolates failed probes', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'orch-status-claude-'));
    const now = Date.parse('2026-12-11T12:00:00.000Z');
    try {
      const orchDir = path.join(dir, '.orchestration');
      await fs.mkdir(orchDir, { recursive: true });
      await fs.writeFile(
        path.join(orchDir, 'claude-usage.json'),
        JSON.stringify({ windows: [{ name: '5h', usedPercent: 12, resetsAt: '2026-12-11T15:00:00Z' }] }),
        'utf8',
      );
      await fs.writeFile(
        path.join(orchDir, 'usage.json'),
        JSON.stringify({
          sources: { google: { exhaustedUntil: now + 900_000 }, anthropic: { exhaustedUntil: now + 60_000, estimated: true } },
          models: { 'claude-fable-5-2[1m]': { exhaustedUntil: now + 1_200_000 } },
        }),
        'utf8',
      );

      const st = await status({
        home: dir,
        platform: 'win32',
        env: { USERPROFILE: dir },
        userEnv: {},
        now: () => now,
        runCommand: async () => ({ stdout: '', stderr: 'cli failed', exitCode: 1 }),
        fetch: async () => {
          throw new Error('ECONNREFUSED');
        },
        scheme: {
          version: 2,
          sources: [
            { id: 'anthropic', kind: 'subscription', vendor: 'anthropic', name: 'Claude' },
            { id: 'google', kind: 'subscription', vendor: 'google', name: 'Google AI' },
            { id: 'strata', kind: 'local', vendor: 'strata', name: 'Strata', url: 'http://127.0.0.1:8081' },
          ],
        },
      });

      assert.equal(st.sources.anthropic.ok, true);
      assert.equal(st.sources.anthropic.exhaustedEstimated, true);
      assert.equal(st.sources.anthropic.problem, 'stale');
      assert.equal(st.sources.google.problem, 'not-installed');
      assert.equal(st.sources.anthropic.exhaustedUntil, new Date(now + 60_000).toISOString());
      assert.equal(st.sources.anthropic.windows[0].usedPercent, 12);
      assert.ok(st.sources.anthropic.models['claude-fable-5-2']);
      assert.equal(st.sources.google.ok, false);
      assert.equal(st.sources.google.exhaustedUntil, new Date(now + 900_000).toISOString());
      assert.equal(st.sources.strata.ok, false);
      assert.equal(st.sources.strata.problem, undefined);
      assert.equal(st.services.gateway.up, false);
      assert.equal(st.services.strata.up, false);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});

describe('exhaustion marks after an early reset', () => {
  const now = Date.parse('2026-12-12T08:00:00.000Z');
  const day = 86_400_000;
  const at = (ms) => new Date(ms).toISOString();

  it('a mark is lifted only when every window has room and none ends at the mark', () => {
    assert.equal(exhaustionLifted(now + 5 * day, [{ usedPercent: 0, resetsAt: at(now + 7 * day) }]), true);
    assert.equal(exhaustionLifted(now + 5 * day, [{ usedPercent: 0, resetsAt: at(now + 5 * day) }]), false);
    assert.equal(exhaustionLifted(now + 5 * day, [{ usedPercent: 95, resetsAt: at(now + 7 * day) }]), false);
    assert.equal(exhaustionLifted(now + 5 * day, []), false);
  });

  it('status and the bridge drop lifted marks from usage.json and keep the rest', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'orch-lift-'));
    try {
      const homes = { second: path.join(dir, 'second'), main: path.join(dir, 'main') };
      await Promise.all(Object.values(homes).map((h) => fs.mkdir(h, { recursive: true })));
      await fs.mkdir(path.join(dir, '.orchestration'), { recursive: true });
      const usagePath = path.join(dir, '.orchestration', 'usage.json');
      const attempt = { at: now - day, outcome: 'reset' };
      const writeUsage = () =>
        fs.writeFile(
          usagePath,
          JSON.stringify({
            sources: {
              'openai-second': { exhaustedUntil: now + 5 * day, lastResetAttempt: attempt },
              'openai-main': { exhaustedUntil: now + 7 * day },
            },
            models: {},
          }),
          'utf8',
        );
      const opts = {
        home: dir,
        platform: 'win32',
        env: { USERPROFILE: dir },
        userEnv: {},
        now: () => now,
        spawn: () =>
          makeFakeCodexRpcProcess(
            { rateLimits: { primary: { usedPercent: 0, windowDurationMins: 10080, resetsAt: (now + 7 * day) / 1000 } } },
            [],
          ),
        runCommand: async (cmd, args) =>
          cmd === 'where.exe' && args[0] === 'codex'
            ? { stdout: 'C:\\tools\\codex.exe\n', stderr: '', exitCode: 0 }
            : { stdout: '', stderr: '', exitCode: 1 },
        fetch: async () => {
          throw new Error('ECONNREFUSED');
        },
        scheme: {
          version: 2,
          sources: [
            { id: 'openai-second', kind: 'subscription', vendor: 'openai', name: 'Second', home: homes.second },
            { id: 'openai-main', kind: 'subscription', vendor: 'openai', name: 'Main', home: homes.main },
          ],
        },
      };
      const expected = {
        'openai-second': { lastResetAttempt: attempt },
        'openai-main': { exhaustedUntil: now + 7 * day },
      };

      await writeUsage();
      const st = await status(opts);
      assert.equal(st.sources['openai-second'].exhaustedUntil, null);
      assert.equal(st.sources['openai-main'].exhaustedUntil, at(now + 7 * day));
      assert.deepEqual(JSON.parse(await fs.readFile(usagePath, 'utf8')).sources, expected);

      await writeUsage();
      await liftStaleCodexMarks(opts);
      assert.deepEqual(JSON.parse(await fs.readFile(usagePath, 'utf8')).sources, expected);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});

describe('codex limits probe', () => {
  it('reports a closed app-server pipe as a source error', async (t) => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'orch-status-epipe-'));
    t.after(() => fs.rm(dir, { recursive: true, force: true }));
    const home = path.join(dir, 'second');
    await fs.mkdir(home, { recursive: true });
    const spawn = () => {
      const proc = new EventEmitter();
      proc.stdin = new Writable({
        write(_chunk, _enc, done) {
          done(Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }));
        },
      });
      proc.stdout = new PassThrough();
      proc.stderr = new PassThrough();
      proc.kill = () => {};
      return proc;
    };
    const st = await status({
      home: dir,
      platform: 'win32',
      env: { USERPROFILE: dir },
      userEnv: {},
      now: () => Date.parse('2026-12-11T12:00:00.000Z'),
      spawn,
      runCommand: async (cmd, args) =>
        cmd === 'where.exe' && args[0] === 'codex'
          ? { stdout: 'C:\\tools\\codex.exe\n', stderr: '', exitCode: 0 }
          : { stdout: '', stderr: '', exitCode: 1 },
      fetch: async () => {
        throw new Error('ECONNREFUSED');
      },
      scheme: { version: 2, sources: [{ id: 'openai-second', kind: 'subscription', vendor: 'openai', name: 'Second', home }] },
    });
    assert.equal(st.sources['openai-second'].ok, false);
    assert.match(st.sources['openai-second'].error, /EPIPE/);
  });
});

describe('shared probe cache', () => {
  const cacheCtx = (extra = {}) => ({ isCustom: false, bypassCache: false, now: () => 1_000, ...extra });

  it('shares one in-flight probe, drops failures and ignores results from before a clear', async (t) => {
    clearStatusCache();
    t.after(clearStatusCache);
    const ctx = cacheCtx();
    let calls = 0;

    const first = Promise.withResolvers();
    const slow = () => { calls++; return first.promise; };
    const joined = [cachedProbe(ctx, 'k', slow), cachedProbe(ctx, 'k', slow)];
    assert.equal(calls, 1);
    first.resolve('one');
    assert.deepEqual(await Promise.all(joined), ['one', 'one']);
    assert.equal(await cachedProbe(ctx, 'k', slow), 'one');
    assert.equal(calls, 1);

    // A failed probe rejects every waiter and is not cached.
    const failing = Promise.withResolvers();
    const fail = () => { calls++; return failing.promise; };
    const rejected = [cachedProbe(ctx, 'bad', fail), cachedProbe(ctx, 'bad', fail)];
    failing.reject(new Error('boom'));
    for (const p of rejected) await assert.rejects(p, /boom/);
    assert.equal(await cachedProbe(ctx, 'bad', async () => { calls++; return 'ok'; }), 'ok');
    assert.equal(calls, 3);

    // A probe started before clearStatusCache cannot overwrite the newer result.
    clearStatusCache();
    const old = Promise.withResolvers();
    const oldRead = cachedProbe(ctx, 'k', () => old.promise);
    clearStatusCache();
    assert.equal(await cachedProbe(ctx, 'k', async () => 'new'), 'new');
    old.resolve('old');
    assert.equal(await oldRead, 'old');
    assert.equal(await cachedProbe(ctx, 'k', async () => 'unexpected'), 'new');
  });

  it('keeps bypass and custom contexts out of the shared cache and honors validity', async (t) => {
    clearStatusCache();
    t.after(clearStatusCache);
    const ctx = cacheCtx();
    const pending = Promise.withResolvers();
    const shared = cachedProbe(ctx, 'q', () => pending.promise);
    assert.equal(await cachedProbe(cacheCtx({ bypassCache: true }), 'q', async () => 'bypass'), 'bypass');
    assert.equal(await cachedProbe(cacheCtx({ isCustom: true }), 'q', async () => 'custom'), 'custom');
    pending.resolve('cached');
    assert.equal(await shared, 'cached');
    assert.equal(await cachedProbe(ctx, 'q', async () => 'again'), 'cached');

    // A cached value that is no longer valid (for example a quota window reset) is probed again.
    const invalid = () => false;
    assert.equal(await cachedProbe(ctx, 'q', async () => 'renewed', invalid), 'renewed');
    assert.equal(await cachedProbe(ctx, 'q', async () => 'later'), 'renewed');
  });
});
