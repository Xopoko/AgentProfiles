import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { catalog } from '../core/catalog.mjs';

const BIN = '/fake/bin/freehand';
const LOCAL = {
  provider: 'openai-chat',
  api_base: 'http://127.0.0.1:8081/v1',
  model: 'qwen4-35b-a3b',
  api_key: 'secret-key',
};

async function freehandCatalog(t, config, env = { CODEX_SUBAGENTS_FREEHAND_BIN: BIN }) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'orch-freehand-'));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  if (config) {
    await fs.mkdir(path.join(home, '.freehand'));
    await fs.writeFile(path.join(home, '.freehand', 'config.json'), JSON.stringify(config));
  }
  return catalog({
    home,
    platform: 'darwin',
    env,
    userEnv: {},
    runCommand: async (cmd, args) => (cmd === BIN && args[0] === '--version'
      ? { stdout: 'freehand 1.0.0\n', stderr: '', exitCode: 0 }
      : { stdout: '', stderr: '', exitCode: 1 }),
    fetch: async () => ({ ok: false }),
  });
}

describe('freehand catalog', () => {
  it('detects the CLI through CODEX_SUBAGENTS_FREEHAND_BIN', async (t) => {
    const found = await freehandCatalog(t, null);
    assert.deepEqual(found.agents.freehand, {
      id: 'freehand', cli: 'freehand', installed: true, path: BIN, version: 'freehand 1.0.0',
    });
    assert.equal(found.models.freehand, undefined);
    assert.equal((await freehandCatalog(t, null, {})).agents.freehand.installed, false);
  });

  it('lists only the public id and name of a local Strata model', async (t) => {
    for (const api_base of [LOCAL.api_base, 'http://localhost:8081/v1']) {
      const { models } = await freehandCatalog(t, { ...LOCAL, api_base });
      assert.deepEqual(models.freehand, { strata: [{ id: 'qwen4-35b-a3b', name: 'Qwen 4 35B A3B' }] });
    }
    const other = await freehandCatalog(t, { ...LOCAL, model: 'custom-model-35b' });
    assert.equal(other.models.freehand.strata[0].id, 'custom-model-35b');
    assert.ok(!JSON.stringify(other).includes('secret-key'));
    assert.ok(!JSON.stringify(other).includes('.freehand'));
  });

  it('ignores other providers, remote or lookalike URLs and unsafe model ids', async (t) => {
    for (const change of [
      { provider: 'anthropic' },
      { api_base: 'https://api.example.com/v1' },
      { api_base: 'http://localhost:8081.example.com/v1' },
      { api_base: 'http://user:pass@127.0.0.1:8081/v1' },
      { api_base: 'http://127.0.0.1:11434/v1' },
      { model: '/Users/me/models/qwen' },
      { model: 'C:/qwen' },
      { model: 'http://127.0.0.1/model' },
      { model: '' },
      { model: undefined },
    ]) {
      const { models } = await freehandCatalog(t, { ...LOCAL, ...change });
      assert.equal(models.freehand, undefined, JSON.stringify(change));
    }
  });
});
