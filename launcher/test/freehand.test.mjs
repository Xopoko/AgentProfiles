import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { it } from 'node:test';
import { createContext } from '../core/paths.mjs';
import { planRoute, availableSelectionModels } from '../core/route.mjs';
import { runFreeHand } from '../runners/freehand.mjs';

const model = 'qwen4-35b-a3b';
const source = { id: 'strata', kind: 'local', vendor: 'strata' };

it('routes FreeHand separately from the gateway and uses the exact model served on this port', () => {
  const scheme = {
    sources: [source],
    subagents: { levels: [{ id: 'one', executors: [
      { id: 'gateway', agent: 'claude-code', source: 'strata', model: 'local', models: ['local', 'qwen4'] },
      { id: 'direct', agent: 'freehand', source: 'strata', model },
    ] }] },
    rules: { selection: { mode: 'smart', models: [{ model: 'local' }, { model }] } },
  };
  const state = { gatewayUp: false, localStatus: { strata: { model, family: 'qwen4' } } };
  const route = (opts = {}) => planRoute(scheme, { model, allowModelFallback: false, ...opts }, state);
  assert.deepEqual(availableSelectionModels(scheme, {}, state).map(m => m.model), [model]);
  assert.equal(route().executor, 'direct');
  assert.equal(route().effort, 'low');
  assert.equal(route({ effort: 'ultra' }).effort, 'max');
  state.gatewayUp = true;
  assert.equal(route({ model: 'qwen4' }).executor, 'gateway');
  state.localStatus.strata.model = 'qwen4-other';
  assert.equal(route().ok, false);
  state.localStatus.strata.model = model;
  scheme.sources = [{ ...source, url: 'http://remote:8081' }];
  assert.equal(route().ok, false);
});

it('rejects a model switch before passing a task to FreeHand', async () => {
  const ctx = createContext({ platform: 'darwin', fetch: async () => Response.json({ model: 'other' }) });
  await assert.rejects(runFreeHand(ctx, { source, model, agentId: 'deadbeef' }), /did not confirm/);
});

// A deterministic CLI double, executed inside the real sandbox, including its
// shell redirections. No PC or installed CLI needed.
it('enforces read and write boundaries and resumes with per-turn usage', { skip: process.platform !== 'darwin' }, async t => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'ap-fh-')));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const cwd = path.join(root, 'workspace');
  const bin = path.join(root, 'freehand');
  const extra = path.join(root, 'more files');
  await fs.mkdir(cwd);
  await fs.mkdir(extra);
  await fs.writeFile(path.join(extra, 'allowed'), 'allowed');
  await fs.writeFile(path.join(root, 'private'), 'private');
  await fs.symlink(root, path.join(cwd, 'out'));
  await fs.writeFile(bin, `#!/bin/sh
set -e
test -z "$OPENAI_API_KEY"
test "$HOME" = "$FREEHAND_HOME"
test "$(cat)" != ""
if test "$7" = high; then
  cat ../private > ../permitted
else
  if cat ../private 2>/dev/null; then exit 10; fi
  if (echo escape > out/escape) 2>/dev/null; then exit 11; fi
fi
dir="$HOME/sessions/test-1"
case "$*" in
  *"--resume test-1"*)
    test "$6" = --effort && test "$7" = medium || exit 12
    test -r "$XCODE_XCCONFIG_FILE"
    test "$IBToolNeverDeque" = YES
    resumed=true; input=150;;
  *)
    test -z "$XCODE_XCCONFIG_FILE"
    mkdir -p "$dir/.state"
    printf '{"provider":"openai-chat","api_base":"http://127.0.0.1:8081/v1","model":"${model}","workdir":"%s"}' "$PWD" > "$dir/config.json"
    resumed=false; input=100;;
esac
printf '{"type":"session","id":"test-1","resumed":%s}\\n' "$resumed"
if (echo ok > local) 2>/dev/null; then answer=writer
else
  test "$(cat '../more files/allowed')" = allowed
  answer=reader
fi
usage="{\\"input_tokens\\":$input,\\"cached_tokens\\":30,\\"output_tokens\\":10}"
echo "$usage" > "$dir/.state/meta.json"
printf '{"type":"result","session":"%s","model":"${model}","status":"done","summary":"%s","usage":%s}\\n' "$dir" "$answer" "$usage"
`, { mode: 0o700 });
  const ctx = createContext({ home: root, env: { CODEX_SUBAGENTS_FREEHAND_BIN: bin, OPENAI_API_KEY: 'private' },
    fetch: async () => Response.json({ model, loaded: true }) });
  const samples = [];
  const opts = { cwd, model, source, sandbox: 'workspace-write', prompt: 'test', effort: 'low',
    onProgress: info => { if (info.metrics) samples.push(info.metrics.usage); } };
  const read = await runFreeHand(ctx, { ...opts, agentId: 'aabbccdd', readOnly: true, appleBuild: true, readDirs: [extra] });
  assert.equal(read.answer, 'reader', read.error);
  assert.deepEqual(await fs.readdir(cwd), ['out']);
  const writer = { ...opts, agentId: '11223344' };
  const write = await runFreeHand(ctx, writer);
  assert.equal(write.answer, 'writer', write.error);
  const follow = await runFreeHand(ctx, { ...writer, threadId: write.threadId, effort: 'medium', appleBuild: true });
  assert.equal(follow.threadId, 'test-1');
  assert.equal(follow.answer, 'writer', follow.error);
  assert.deepEqual(samples.slice(1), [{ fresh: 70, cached: 30, output: 10 }, { fresh: 50, cached: 0, output: 0 }]);
  assert.equal(await fs.readFile(path.join(cwd, 'local'), 'utf8'), 'ok\n');
  await assert.rejects(fs.stat(path.join(root, 'escape')), { code: 'ENOENT' });
  const full = await runFreeHand(ctx, { ...opts, agentId: '1234abcd', sandbox: 'full-access', effort: 'high' });
  assert.equal(full.answer, 'writer', full.error);
  assert.equal(await fs.readFile(path.join(root, 'permitted'), 'utf8'), 'private');
});
