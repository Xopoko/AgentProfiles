import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { catalog, createContext, humanModelName, resolveAgentBinary } from '../core/index.mjs';

describe('catalog and humanModelName', () => {
  it('finds agent CLIs in macOS install locations when a desktop app has a minimal PATH', async (t) => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'orch-native-'));
    t.after(() => fs.rm(home, { recursive: true, force: true }));
    const systemRoot = path.join(home, 'root');
    const context = (extra) => Object.assign(
      createContext({ home, platform: 'darwin', env: {}, runCommand: async () => ({ exitCode: 1 }) }),
      extra,
    );
    for (const [agent, name] of [['codex', 'codex'], ['claude-code', 'claude'], ['antigravity', 'agy'], ['copilot', 'copilot']]) {
      const candidates = [
        path.join(home, '.local', 'bin', name),
        path.join(systemRoot, 'opt', 'homebrew', 'bin', name),
        path.join(systemRoot, 'usr', 'local', 'bin', name),
      ];
      if (agent === 'codex') candidates.push(path.join(systemRoot, 'Applications', 'Codex.app', 'Contents', 'Resources', name));
      // A fake context without its own root never reaches this machine's binaries.
      assert.equal(await resolveAgentBinary(context(), agent), null);
      // Add the locations from last to first: each one must win over those after it.
      let previous = null;
      for (const cli of candidates.reverse()) {
        await fs.mkdir(path.dirname(cli), { recursive: true });
        await fs.writeFile(cli, '', { mode: 0o644 });
        if (process.platform !== 'win32') {
          assert.equal(await resolveAgentBinary(context({ systemRoot }), agent), previous, 'skips a non-executable file');
        }
        await fs.chmod(cli, 0o755);
        assert.equal(await resolveAgentBinary(context({ systemRoot }), agent), cli);
        previous = cli;
      }
      const runCommand = async () => ({ exitCode: 0, stdout: `/opt/bin/${name}\n` });
      assert.equal(await resolveAgentBinary(context({ systemRoot, runCommand }), agent), `/opt/bin/${name}`);
    }
    const env = { CODEX_SUBAGENTS_BIN: '/custom/codex' };
    assert.equal(await resolveAgentBinary(context({ systemRoot, env }), 'codex'), '/custom/codex');
  });

  it('formats human model names cleanly', () => {
    assert.equal(humanModelName('gpt-6.2-sol'), 'Sol 6.2');
    assert.equal(humanModelName('gpt-6.2-astra'), 'Astra 6.2');
    assert.equal(humanModelName('gpt-6-luna'), 'Luna 6');
    assert.equal(humanModelName('claude-fable-5-2'), 'Fable 5.2');
    assert.equal(humanModelName('claude-sonnet-5-5'), 'Sonnet 5.5');
    assert.equal(humanModelName('qwen4'), 'Qwen 4');
    assert.equal(humanModelName('strata/qwen4'), 'Qwen 4');
    assert.equal(humanModelName('auto'), 'Auto');
  });

  it('discovers agents, models from caches/providers/health/ollama HTTP, and NEVER invokes ollama CLI', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'orch-cat-'));
    try {
      const localAppData = path.join(dir, 'AppData', 'Local');
      const secondHome = path.join(dir, 'profiles', 'second');
      const agyExe = path.join(localAppData, 'agy', 'bin', 'agy.exe');
      const copilotDir = path.join(dir, '.copilot');

      await Promise.all([
        fs.mkdir(secondHome, { recursive: true }),
        fs.mkdir(path.dirname(agyExe), { recursive: true }),
        fs.mkdir(copilotDir, { recursive: true }),
      ]);
      await fs.writeFile(agyExe, 'fake-exe', 'utf8');

      await fs.writeFile(
        path.join(secondHome, 'models_cache.json'),
        JSON.stringify({
          models: [
            {
              slug: 'gpt-6.2-sol',
              display_name: 'GPT-6.2-Sol',
              visibility: 'list',
              supported_reasoning_levels: [{ effort: 'medium' }, { effort: 'xhigh' }],
            },
            {
              slug: 'gpt-hidden',
              display_name: 'GPT-Hidden',
              visibility: 'hide',
              supported_reasoning_levels: [{ effort: 'low' }],
            },
          ],
        }),
        'utf8',
      );

      await fs.writeFile(
        path.join(copilotDir, 'providers.json'),
        JSON.stringify({
          providers: [{ name: 'strata', baseUrl: 'http://127.0.0.1:8081/v1', type: 'openai' }],
          models: [{ id: 'qwen4', provider: 'strata', wireModel: 'custom-model-35b' }],
        }),
        'utf8',
      );

      const commandsRun = [];
      const runCommand = async (cmd, args) => {
        commandsRun.push([cmd, ...args]);
        if (cmd.toLowerCase().includes('ollama') || args.some((a) => a.toLowerCase().includes('ollama'))) {
          throw new Error('MUST NEVER RUN OLLAMA CLI');
        }
        if (cmd === 'where.exe') {
          const map = {
            codex: 'C:\\tools\\codex.exe\r\n',
            claude: 'C:\\tools\\claude.cmd\r\n',
            copilot: 'C:\\tools\\copilot.exe\r\n',
            opencode: 'C:\\tools\\opencode.cmd\r\n',
          };
          const out = map[args[0]];
          return out ? { stdout: out, stderr: '', exitCode: 0 } : { stdout: '', stderr: 'not found', exitCode: 1 };
        }
        if (args[0] === '--version') {
          const binary = path.win32.basename(cmd);
          if (binary.includes('codex')) return { stdout: 'codex-cli 0.174.0\n', stderr: '', exitCode: 0 };
          if (binary.includes('claude')) return { stdout: '2.1.314 (Claude Code)\n', stderr: '', exitCode: 0 };
          if (binary.includes('copilot')) return { stdout: 'GitHub Copilot CLI 1.0.124.\nRun update.\n', stderr: '', exitCode: 0 };
          if (binary.includes('opencode')) return { stdout: 'opencode v2.5.1\n', stderr: '', exitCode: 0 };
          if (binary.includes('agy')) return { stdout: '1.5.29\n', stderr: '', exitCode: 0 };
        }
        if (cmd === agyExe && args[0] === 'models') {
          return {
            stdout: 'gemini-4-neon-high\tGemini 4 Neon (High)\nclaude-sonnet-5-5-high\tClaude Sonnet 5.5 (High)\n',
            stderr: 'Fetching available models...\n',
            exitCode: 0,
          };
        }
        return { stdout: '', stderr: '', exitCode: 1 };
      };

      const fakeFetch = async (url) => {
        if (url === 'http://127.0.0.1:8081/health') {
          return {
            ok: true,
            json: async () => ({ status: 'ok', model: 'custom-model-35b', family: 'qwen4', loaded: true }),
          };
        }
        if (url === 'http://127.0.0.1:11434/api/tags') {
          return {
            ok: true,
            json: async () => ({ models: [{ name: 'qwen3:32b' }] }),
          };
        }
        throw new Error(`Unexpected fetch ${url}`);
      };

      const cat = await catalog({
        home: dir,
        platform: 'win32',
        env: { USERPROFILE: dir, LOCALAPPDATA: localAppData, AGENTPROFILES_CODEX_HOMES: path.join(dir, 'profiles') },
        userEnv: {},
        runCommand,
        fetch: fakeFetch,
      });

      assert.equal(cat.agents.codex.installed, true);
      assert.equal(cat.agents.codex.version, 'codex-cli 0.174.0');
      assert.equal(cat.agents.antigravity.installed, true);
      assert.equal(cat.agents.antigravity.path, agyExe);
      assert.equal(cat.agents.antigravity.version, '1.5.29');
      assert.equal(cat.agents.qwen.installed, false);

      assert.equal(cat.models.codex['openai-second'].length, 2);
      assert.equal(cat.models.codex['openai-second'][0].name, 'Sol 6.2');
      assert.deepEqual(cat.models.codex['openai-second'][0].efforts, ['medium', 'xhigh']);
      assert.equal(cat.models.codex['openai-second'][1].hidden, true);

      assert.equal(cat.models['claude-code'].anthropic.length, 4);
      assert.equal(cat.models['claude-code'].anthropic[0].name, 'Fable 5.2');
      const opus = cat.models['claude-code'].anthropic.filter(({ id }) => id.startsWith('claude-opus-'));
      assert.deepEqual(opus, [{ id: 'claude-opus-5-6', name: 'Opus 5.6' }]);
      assert.equal(cat.models['claude-code'].strata[0].wireModel, 'custom-model-35b');

      assert.equal(cat.models.antigravity.google.length, 2);
      assert.equal(cat.models.antigravity.google[0].id, 'gemini-4-neon-high');

      assert.equal(cat.models.copilot.strata[0].canonical, 'strata/qwen4');
      assert.equal(cat.models.opencode.ollama[0].id, 'qwen3:32b');
      assert.ok(cat.sources.some((s) => s.id === 'ollama' && s.up === true));
      assert.ok(!commandsRun.some((c) => c.join(' ').toLowerCase().includes('ollama')));
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});

describe('catalog with the scheme', () => {
  it('lists the models of every Codex home in the scheme under the scheme source id', async (t) => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'orch-cat-scheme-'));
    t.after(() => fs.rm(dir, { recursive: true, force: true }));
    const localAppData = path.join(dir, 'AppData', 'Local');
    const secondHome = path.join(dir, 'profiles', 'second');
    const customHome = path.join(dir, 'custom-codex');
    const cache = JSON.stringify({ models: [{ slug: 'gpt-6.2-astra', visibility: 'list' }] });
    for (const home of [secondHome, customHome]) {
      await fs.mkdir(home, { recursive: true });
      await fs.writeFile(path.join(home, 'models_cache.json'), cache);
    }
    const cat = await catalog({
      home: dir,
      platform: 'win32',
      env: { USERPROFILE: dir, LOCALAPPDATA: localAppData, AGENTPROFILES_CODEX_HOMES: path.join(dir, 'profiles') },
      userEnv: {},
      runCommand: async () => ({ stdout: '', stderr: '', exitCode: 1 }),
      fetch: async () => {
        throw new Error('offline');
      },
      scheme: {
        sources: [
          { id: 'work', vendor: 'openai', home: customHome },
          { id: 'renamed-second', vendor: 'openai', home: secondHome.toUpperCase() },
        ],
      },
    });
    assert.equal(cat.models.codex.work[0].id, 'gpt-6.2-astra');
    assert.equal(cat.models.codex['renamed-second'][0].id, 'gpt-6.2-astra');
  });

  it('keeps the models of each Codex account apart when ids collide or a home is missing', async (t) => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'orch-cat-isolation-'));
    t.after(() => fs.rm(dir, { recursive: true, force: true }));
    const localAppData = path.join(dir, 'AppData', 'Local');
    const secondHome = path.join(dir, 'profiles', 'second');
    const customHome = path.join(dir, 'custom-codex');
    const emptyHome = path.join(dir, 'fresh-codex');
    const missingHome = path.join(dir, 'gone');
    const ownHome = path.join(dir, '.codex');
    for (const [home, slug] of [[secondHome, 'gpt-second'], [customHome, 'gpt-custom'], [ownHome, 'gpt-own'], [emptyHome, null]]) {
      await fs.mkdir(home, { recursive: true });
      if (slug) await fs.writeFile(path.join(home, 'models_cache.json'), JSON.stringify({ models: [{ slug }] }));
    }
    const modelsFor = async (sources) => {
      const { models } = await catalog({
        home: dir,
        platform: 'win32',
        env: { USERPROFILE: dir, LOCALAPPDATA: localAppData, AGENTPROFILES_CODEX_HOMES: path.join(dir, 'profiles') },
        userEnv: {},
        runCommand: async () => ({ stdout: '', stderr: '', exitCode: 1 }),
        fetch: async () => {
          throw new Error('offline');
        },
        scheme: { sources: sources.map((source) => ({ vendor: 'openai', ...source })) },
      });
      return (id) => models.codex[id]?.map((model) => model.id);
    };

    // Without a scheme source of that id the discovered home keeps it.
    assert.deepEqual((await modelsFor([]))('openai-second'), ['gpt-second']);

    // The scheme gives the discovered id to another home, and the discovered home to another id.
    const swapped = await modelsFor([
      { id: 'openai-second', home: customHome },
      { id: 'renamed', home: `${secondHome.toUpperCase()}${path.sep}` },
      { id: 'own' },
    ]);
    assert.deepEqual(swapped('openai-second'), ['gpt-custom']);
    assert.deepEqual(swapped('renamed'), ['gpt-second']);
    assert.deepEqual(swapped('own'), ['gpt-own']);

    // Neither a missing home nor one without a cache inherits the discovered list.
    for (const home of [missingHome, emptyHome]) {
      const models = await modelsFor([{ id: 'openai-second', home }, { id: 'renamed', home: secondHome }]);
      assert.deepEqual(models('openai-second'), []);
      assert.deepEqual(models('renamed'), ['gpt-second']);
    }
  });
});
