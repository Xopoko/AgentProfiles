import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createSessionDecoder } from '../core/session-decoder.mjs';

const T0 = Date.parse('2026-12-26T10:00:00.000Z');
const stamp = (seconds = 0) => new Date(T0 + seconds * 1000).toISOString();
const codex = () => {
  const decoder = createSessionDecoder('codex');
  const send = (type) => (payload, seconds) => decoder.decode({ timestamp: stamp(seconds), type, payload });
  return { decode: decoder.decode, event: send('event_msg'), response: send('response_item'), context: send('turn_context') };
};
const claude = () => {
  const { decode } = createSessionDecoder('claude');
  const send = (type) => (content, extra = {}, seconds = 0) =>
    decode({ type, timestamp: stamp(seconds), cwd: '/repo', message: { content }, ...extra });
  return { decode, assistant: send('assistant'), user: send('user') };
};
const use = (id, name, input) => [{ type: 'tool_use', id, name, input }];
const result = (id, content, is_error = false) => [{ type: 'tool_result', tool_use_id: id, content, is_error }];
const command = (id, script, extra = {}) => ({
  type: 'CommandExecution', id, command: ['/bin/zsh', '-lc', script], cwd: 'file:///repo', status: 'completed',
  aggregated_output: '', exit_code: 0, duration: { secs: 1, nanos: 500_000_000 }, ...extra,
});
/** One finished shell call, as current Codex logs it. */
const shell = (script, output = '', exit_code = 0) => codex().event({
  type: 'item_completed', item: command('exec-1', script, { aggregated_output: output, exit_code }),
})[0];
const bytes = (value) => Buffer.byteLength(value);

describe('codex items', () => {
  it('pairs item_started with item_completed', () => {
    const { event } = codex();
    const item = command('exec-1', 'npm test', { exit_code: undefined, duration: undefined, status: 'in_progress' });
    assert.deepEqual(event({ type: 'item_started', item }), [
      { id: 'exec-1', at: T0, kind: 'verify', title: 'npm test', command: 'npm test', pending: true, failed: false },
    ]);
    const done = { type: 'item_completed', item: command('exec-1', 'npm test', { aggregated_output: 'bad\n', exit_code: 1 }) };
    assert.deepEqual(event(done, 2), [{
      id: 'exec-1', at: T0, kind: 'verify', title: 'npm test', command: 'npm test', output: 'bad\n',
      durationMs: 1500, exitCode: 1, pending: false, failed: true,
    }]);
    assert.deepEqual(event({ type: 'item_started', item }, 3), []);
  });

  it('uses the start time of an item that has no start record', () => {
    const [read] = codex().event({
      type: 'item_completed', started_at_ms: T0 - 4000, completed_at_ms: T0 - 1000,
      item: command('exec-1', "sed -n '10,11p' src/A.swift", { aggregated_output: 'a\nb\n', duration: undefined }),
    });
    assert.deepEqual(read, {
      id: 'exec-1', at: T0 - 4000, kind: 'read', title: 'A.swift', path: '/repo/src/A.swift',
      command: "sed -n '10,11p' src/A.swift", lines: [{ number: 10, text: 'a' }, { number: 11, text: 'b' }],
      durationMs: 3000, exitCode: 0, pending: false, failed: false,
    });
  });

  it('returns one edit per changed file', () => {
    const { event } = codex();
    const edits = event({ type: 'item_completed', item: {
      type: 'FileChange', id: 'p1', status: 'completed', changes: {
        '/repo/b.js': { type: 'update', unified_diff: '@@ -1 +1 @@\n-a\n+b\n', move_path: '/repo/c.js' },
        '/repo/a.js': { type: 'add', content: 'x\ny\n' },
      },
    } });
    assert.deepEqual(edits.map((e) => [e.id, e.kind, e.title, e.path, e.output]), [
      ['p1', 'edit', 'a.js', '/repo/a.js', '@@ -0,0 +1,2 @@\n+x\n+y'],
      ['p1:1', 'edit', 'c.js', '/repo/c.js', '@@ -1 +1 @@\n-a\n+b\n'],
    ]);
  });

  it('describes MCP, web, image and sleep items', () => {
    const { event } = codex();
    const one = (item) => event({ type: 'item_completed', item })[0];
    const mcp = one({ type: 'McpToolCall', id: 'm1', server: 'xcode', tool: 'BuildProject', arguments: { tab: 1 }, status: 'completed',
      result: { content: [{ type: 'text', text: 'ok' }, { type: 'image', data: 'AAAA' }], isError: false }, duration: { secs: 0, nanos: 7e6 } });
    assert.deepEqual([mcp.kind, mcp.title, mcp.command, mcp.output, mcp.durationMs, mcp.failed],
      ['run', 'xcode.BuildProject', '{"tab":1}', 'ok', 7, false]);
    const broken = one({ type: 'McpToolCall', id: 'm2', server: 'x', tool: 'y', status: 'failed', error: { message: 'no' } });
    assert.deepEqual([broken.kind, broken.output, broken.failed], ['tool', 'no', true]);
    const web = one({ type: 'Extension', kind: 'web.search', id: 'w1', query: 'node test',
      action: { type: 'search', query: null }, results: [{ title: 'T', url: 'https://e.org', snippet: 'S' }, null] });
    assert.deepEqual([web.kind, web.title, web.output], ['search', 'node test', 'T\nhttps://e.org\nS']);
    const image = one({ type: 'ImageView', id: 'i1', path: '/tmp/a.png' });
    assert.deepEqual([image.kind, image.title, image.path], ['read', 'a.png', '/tmp/a.png']);
    const sleep = one({ type: 'Extension', kind: 'clock.sleep', id: 's1', durationMs: 22000 });
    assert.deepEqual([sleep.kind, sleep.title, sleep.durationMs], ['wait', 'clock.sleep', 22000]);
  });

  it('completes a pending tool call with its item and ignores the late response', () => {
    const { event, response } = codex();
    const [started] = response({ type: 'function_call', name: 'js', namespace: 'mcp__cua_repl', call_id: 'c1', arguments: '{"code":"1"}' });
    assert.deepEqual([started.id, started.kind, started.title, started.pending], ['c1', 'run', 'cua_repl.js', true]);
    const [done] = event({ type: 'item_completed', started_at_ms: T0 + 5, item: {
      type: 'McpToolCall', id: 'c1', server: 'cua_repl', tool: 'js', arguments: { code: '1' }, status: 'completed', result: { content: [] },
    } }, 1);
    assert.deepEqual([done.id, done.at, done.pending], ['c1', T0, false]);
    assert.deepEqual(response({ type: 'function_call_output', call_id: 'c1', output: 'Wall time: 1 s\nOutput:\n1' }, 2), []);
  });

  it('skips the exec wrapper, messages, reasoning and questions', () => {
    const { event, response, decode } = codex();
    const secret = 'SECRET';
    const records = [
      event({ type: 'item_completed', item: { type: 'AgentMessage', id: 'a', content: [{ text: secret }] } }),
      event({ type: 'item_completed', item: { type: 'Reasoning', id: 'r', summary: [secret] } }),
      event({ type: 'agent_message', message: secret }),
      event({ type: 'user_message', message: secret }),
      response({ type: 'message', call_id: 'x', role: 'user', content: [{ text: secret }] }),
      response({ type: 'custom_tool_call', name: 'exec', call_id: 'e', input: secret }),
      response({ type: 'custom_tool_call_output', call_id: 'e', output: [{ type: 'input_text', text: secret }] }),
      response({ type: 'function_call', name: 'request_user_input_async', call_id: 'q', arguments: JSON.stringify({ questions: [secret] }) }),
      response({ type: 'function_call_output', call_id: 'q', output: secret }),
      decode({ timestamp: stamp(), type: 'compacted', payload: { message: secret } }),
    ];
    assert.deepEqual(records.flat(), []);
  });

  it('shows only the status of tools that carry conversations', () => {
    const [event] = codex().event({ type: 'item_completed', item: {
      type: 'McpToolCall', id: 'm', server: 'codex_app', tool: 'read_thread', arguments: { q: 'SECRET' }, status: 'completed',
      result: { content: [{ type: 'text', text: 'SECRET' }] },
    } });
    assert.deepEqual(event, { id: 'm', at: T0, kind: 'tool', title: 'codex_app.read_thread', pending: false, failed: false });
  });

  it('reports a wait without the text it returned', () => {
    const { response } = codex();
    assert.equal(response({ type: 'function_call', name: 'wait', call_id: 'w', arguments: '{}' })[0].kind, 'wait');
    const [done] = response({ type: 'function_call_output', call_id: 'w', output: 'Script completed\nsecret' }, 3);
    assert.deepEqual(done, { id: 'w', at: T0, kind: 'wait', title: 'wait', durationMs: 3000, pending: false, failed: false });
  });
});

describe('older codex records', () => {
  const call = (id, name, args) => ({ type: 'function_call', name, call_id: id, arguments: JSON.stringify(args) });
  const output = (id, text) => ({ type: 'function_call_output', call_id: id, output: text });

  it('follows a process across write_stdin', () => {
    const { response, context } = codex();
    context({ cwd: '/work' });
    assert.equal(response(call('c1', 'exec_command', { cmd: 'npm run build' }))[0].pending, true);
    const [running] = response(output('c1', 'Chunk ID: 1\nWall time: 1.0 seconds\nProcess running with session ID 7\nOutput:\none\n'), 1);
    assert.deepEqual([running.pending, running.output], [true, 'one\n']);
    assert.deepEqual(response(call('c2', 'write_stdin', { session_id: 7, chars: '' }), 2), []);
    const [done] = response(output('c2', 'Chunk ID: 2\nWall time: 0.1 seconds\nProcess exited with code 2\nOutput:\ntwo\n'), 5);
    assert.deepEqual([done.id, done.at, done.output, done.exitCode, done.failed, done.pending, done.durationMs],
      ['c1', T0, 'one\ntwo\n', 2, true, false, 5000]);
  });

  it('reads JSON responses and resolves paths against the turn directory', () => {
    const { response, context } = codex();
    context({ cwd: '/work' });
    response(call('c1', 'shell', { command: ['bash', '-lc', 'cat a.txt'] }));
    const [done] = response(output('c1', JSON.stringify({ output: '\nx\n', metadata: { exit_code: 0, duration_seconds: 0.25 } })));
    assert.deepEqual([done.path, done.lines, done.durationMs], ['/work/a.txt', [{ number: 1, text: '' }, { number: 2, text: 'x' }], 250]);
  });

  it('decodes legacy events until their modern twins appear', () => {
    const { event, response } = codex();
    response(call('c1', 'exec_command', { cmd: 'ls' }));
    const end = { type: 'exec_command_end', call_id: 'c1', command: ['/bin/zsh', '-lc', 'ls'], stdout: 'a', stderr: 'b', exit_code: 0 };
    assert.deepEqual(event(end).map((e) => [e.id, e.kind, e.output, e.pending]), [['c1', 'read', 'a\nb', false]]);
    assert.deepEqual(response(output('c1', 'late')), []);
    const mcp = event({ type: 'mcp_tool_call_end', call_id: 'm', invocation: { server: 's', tool: 't', arguments: {} }, result: { Err: 'bad' } });
    assert.deepEqual([mcp[0].title, mcp[0].output, mcp[0].failed], ['s.t', 'bad', true]);
    event({ type: 'item_completed', item: command('exec-9', 'ls') });
    assert.deepEqual(event({ ...end, call_id: 'c2' }), []);
  });

  it('keeps one id for a patch from call to result', () => {
    const { event, response } = codex();
    const input = '*** Begin Patch\n*** Update File: src/a.js\n@@\n-a\n+b\n*** End Patch';
    const [started] = response({ type: 'custom_tool_call', name: 'apply_patch', call_id: 'p', input });
    assert.deepEqual([started.id, started.kind, started.title, started.pending], ['p', 'edit', 'a.js', true]);
    const [done] = event({ type: 'patch_apply_end', call_id: 'p', success: false, stderr: 'conflict', changes: { '/r/src/a.js': { update: { unified_diff: '-a' } } } });
    assert.deepEqual([done.id, done.path, done.output, done.failed, done.pending], ['p', '/r/src/a.js', 'conflict\n-a', true, false]);
  });
});

describe('unfinished and refused codex calls', () => {
  const SECRET = 'SECRET';
  const patch = '*** Begin Patch\n*** Update File: /r/user.js\n+a\n*** End Patch';
  const brief = (events) => events.map((e) => [e.id, e.pending, e.failed, e.output]);
  const call = (name, args, extra) => ({ type: 'function_call', name, call_id: 'c', arguments: JSON.stringify(args), ...extra });
  const output = (text, type = 'function_call_output') => ({ type, call_id: 'c', output: text });

  it('ends every pending edit when the result lists no files', () => {
    const { event } = codex();
    const changes = { '/r/a': { type: 'add', content: 'x' }, '/r/b': { type: 'add', content: 'y' } };
    event({ type: 'item_started', item: { type: 'FileChange', id: 'p', changes } });
    const done = event({ type: 'item_completed', item: { type: 'FileChange', id: 'p', status: 'failed', stderr: 'conflict', changes: {} } }, 1);
    assert.deepEqual(brief(done), [['p', false, true, 'conflict'], ['p:1', false, true, undefined]]);
  });

  it('ends a pending apply_patch once', () => {
    for (const [end, shown] of [
      [{ type: 'patch_apply_end', success: false, stderr: 'conflict', changes: {} }, 'conflict'],
      [{ type: 'item_completed', item: { type: 'FileChange', id: 'c', status: 'declined', stderr: SECRET, changes: {} } }, undefined],
    ]) {
      const { event, response } = codex();
      response({ type: 'custom_tool_call', name: 'apply_patch', call_id: 'c', input: patch });
      const done = event({ call_id: 'c', ...end });
      assert.deepEqual([...brief(done), done[0].path], [['c', false, true, shown], '/r/user.js']);
      assert.deepEqual(response(output('late', 'custom_tool_call_output')), []);
    }
  });

  it('keeps only a capped patch', () => {
    const { response } = codex();
    response({ type: 'custom_tool_call', name: 'apply_patch', call_id: 'c', input: patch + '\n+line'.repeat(100_000) });
    const [done] = response(output('Exit code: 0\nWall time: 1 seconds\nOutput:\nok', 'custom_tool_call_output'));
    assert.ok(done.output.startsWith(patch) && done.truncated && bytes(done.output) <= 12 * 1024);
  });

  it('hides refusal text but keeps ordinary output', () => {
    for (const status of ['declined', 'aborted']) {
      const { event } = codex();
      const item = command('x', 'ls', { status, exit_code: undefined, aggregated_output: SECRET });
      assert.deepEqual(brief(event({ type: 'item_completed', item })), [['x', false, true, undefined]]);
      const mcp = { type: 'McpToolCall', id: 'm', server: 's', tool: 't', status, error: { message: SECRET } };
      assert.deepEqual(brief(event({ type: 'item_completed', item: mcp })), [['m', false, true, undefined]]);
    }
    for (const text of [`aborted by user after 2.0s: ${SECRET}`, `Wall time: 2.0 seconds\naborted by user\n${SECRET}`, `exec command rejected by user: ${SECRET}`]) {
      const { response } = codex();
      response(call('shell', { command: 'ls' }));
      assert.deepEqual(brief(response(output(text))), [['c', false, true, undefined]], text);
    }
    assert.equal(shell('node a', 'aborted by user\n', 1).output, 'aborted by user\n');
    const { event } = codex();
    const failed = { type: 'McpToolCall', id: 'm', server: 's', tool: 't', status: 'failed', error: { message: 'user denied by policy' } };
    assert.equal(event({ type: 'item_completed', item: failed })[0].output, 'user denied by policy');
  });

  it('ends a started item that was interrupted', () => {
    const { event, response } = codex();
    event({ type: 'item_started', item: command('c', 'npm test', { exit_code: undefined }) });
    assert.deepEqual(brief(response(output(`aborted by user after 2s ${SECRET}`), 2)), [['c', false, true, undefined]]);
  });

  it('checks the namespace before treating a call as a known tool', () => {
    for (const name of ['send', 'shell', 'exec_command', 'apply_patch', 'view_image', 'wait']) {
      const { response } = codex();
      const args = { command: SECRET, cmd: SECRET, path: SECRET, input: SECRET };
      assert.deepEqual([...response(call(name, args, { namespace: 'collaboration' })), ...response(output(SECRET))], [], name);
      const mcp = [...response(call(name, args, { namespace: 'mcp__chat' })), ...response(output(SECRET))];
      assert.ok(mcp.length === 2 && !JSON.stringify(mcp).includes(SECRET), name);
    }
    for (const namespace of ['clock', 'mcp__pool']) {
      const { response } = codex();
      const events = [...response(call('wait', { x: SECRET }, { namespace })), ...response(output(SECRET))];
      assert.ok(events.length === 2 && !JSON.stringify(events).includes(SECRET), namespace);
    }
    const { response } = codex();
    response(call('lookup', {}, { namespace: 'web' }));
    assert.equal(response(output('plain'))[0].output, 'plain');
  });
});

describe('shell commands', () => {
  it('takes line numbers only from plain reads', () => {
    for (const [script, first] of [
      ['cat src/A.swift', 1], ['/bin/cat -- src/A.swift', 1], ["cat 'src/A.swift' 2>/dev/null", 1],
      ['head -n 20 src/A.swift', 1], ['head -5 "src/A.swift"', 1], ['tail -n +7 src/A.swift', 7],
      ['sed -n -e 10,11p src/A.swift', 10], ['sed -n "10,\\$p" src/A.swift', 10],
      ["cat src/A.swift | sed -n '10,20p' | tail -n +3 | head -2", 12],
    ]) {
      const event = shell(script, '  a\t\n\n');
      assert.deepEqual([event.kind, event.title, event.path], ['read', 'A.swift', '/repo/src/A.swift'], script);
      assert.deepEqual(event.lines, [{ number: first, text: '  a\t' }, { number: first + 1, text: '' }], script);
    }
    assert.deepEqual(shell("nl -ba A | sed -n '10,11p'", '    10\t\tx\n    11\t\n').lines, [{ number: 10, text: '\tx' }, { number: 11, text: '' }]);
    assert.deepEqual(shell("sed -n '10,11p' A | nl -ba", '     1\tx\n     2\t\n').lines, [{ number: 10, text: 'x' }, { number: 11, text: '' }]);
  });

  it('gives no line numbers when the output may be something else', () => {
    for (const [script, output, exit = 0] of [
      ['cat a', 'cat: a: No such file or directory\n', 1], ['cat a | head -5', 'cat: a: No such file or directory\n'],
      ["sed -n '3,4p' a", '1\n2\n3\n'], ["nl -ba a | sed -n '10,11p'", '    12\tx\n'], ['cat a', 'x\n…120 tokens truncated…\ny\n'],
      ['cat a b', 'x\n'], ['cat *.txt', 'x\n'], ['cat $F', 'x\n'], ['cat a; cat b', 'x\n'], ['cat "a', 'x\n'], ['tail -n 5 a', 'x\n'],
      ["sed -n '/x/p' a", 'x\n'], ["sed -n '0,5p' a", 'x\n'], ['cat a | sort', 'x\n'], ['cat -', 'x\n'],
    ]) assert.equal(shell(script, output, exit).lines, undefined, script);
  });

  it('classifies commands', () => {
    for (const [script, kind] of [
      ["rg -n 'a|b' src", 'search'], ['find . \\( -name a -o -name b \\)', 'search'], ['cat a | grep b', 'search'],
      ["cat a; rg 'rm x' b", 'search'], ['curl https://e.org', 'search'], ['find . -name a -delete', 'run'],
      ['pwd; cat README.md && ls -la', 'read'], ['git log -3', 'read'], ["sed -i '' s/a/b/ f", 'edit'], ['mkdir a', 'edit'],
      ['echo x > a && node b.js', 'run'], ['swift build', 'run'], ['cd app && npm test', 'verify'], ['npm test 2>&1 | tail -5', 'verify'],
      ['git status', 'verify'], ['sleep 5', 'wait'], ['tail -f build.log', 'wait'], ['./games list', 'run'],
    ]) assert.equal(shell(script, 'x').kind, kind, script);
  });

  it('shows a literal here-document as an edit', () => {
    const write = shell("cat > 'App/S.swift' <<'END'\nlet a = \"$1\"\nEND\n");
    assert.deepEqual([write.kind, write.path, write.output], ['edit', '/repo/App/S.swift', '+let a = "$1"']);
    assert.notEqual(shell("cat > a <<'END'\nx\nEND\nls").output, '+x');
  });

  it('does not treat a search without matches as a failure', () => {
    assert.equal(shell('rg a', '', 1).failed, false);
    assert.equal(shell('rg a', '', 2).failed, true);
    assert.equal(shell('find a', '', 1).failed, true);
  });
});

describe('claude', () => {
  it('pairs Bash calls with their results', () => {
    const { assistant, user } = claude();
    const [started] = assistant(use('t1', 'Bash', { command: 'npm test' }));
    assert.deepEqual(started, { id: 't1', at: T0, kind: 'verify', title: 'npm test', command: 'npm test', pending: true, failed: false });
    assert.deepEqual(assistant(use('t1', 'Bash', { command: 'npm test' })), []);
    const [done] = user(result('t1', 'Exit code 1\nboom', true), { toolUseResult: 'Error: Exit code 1' }, 2);
    assert.deepEqual([done.id, done.at, done.exitCode, done.output, done.failed, done.pending, done.durationMs], ['t1', T0, 1, 'boom', true, false, 2000]);
    assert.deepEqual(user(result('t1', 'again')), []);
  });

  it('uses stdout for lines and keeps notes out of them', () => {
    const { assistant, user } = claude();
    assistant([...use('a', 'Bash', { command: 'cat x.js' }), ...use('b', 'Bash', { command: 'sleep 9' })]);
    const [read] = user(result('a', 'x'), { toolUseResult: { stdout: '\nx', stderr: '' } });
    assert.deepEqual([read.path, read.exitCode, read.lines], ['/repo/x.js', 0, [{ number: 1, text: '' }, { number: 2, text: 'x' }]]);
    const [background] = user(result('b', 'Command running in background'), { toolUseResult: { stdout: '', backgroundTaskId: 'z' } });
    assert.deepEqual([background.exitCode, background.output], [undefined, 'Command running in background']);
  });

  it('reads numbered lines, metadata and skips images', () => {
    const { assistant, user } = claude();
    const read = (id, content, toolUseResult) => {
      assistant(use(id, 'Read', { file_path: '/repo/src/a.js' }));
      return user(result(id, content), { toolUseResult })[0];
    };
    const numbered = read('r1', '     7→a\n     8\tb\n\n<system-reminder>\nnote\n</system-reminder>');
    assert.deepEqual([numbered.kind, numbered.title, numbered.path], ['read', 'a.js', '/repo/src/a.js']);
    assert.deepEqual(numbered.lines, [{ number: 7, text: 'a' }, { number: 8, text: 'b' }]);
    const meta = read('r2', 'x', { type: 'text', file: { filePath: '/repo/src/a.js', content: 'p\nq\n', startLine: 3, numLines: 1 } });
    assert.deepEqual(meta.lines, [{ number: 3, text: 'p' }]);
    const image = read('r3', [{ type: 'image', source: { data: 'AAAA' } }], { type: 'image', file: { base64: 'AAAA' } });
    assert.deepEqual([image.output, image.lines], [undefined, undefined]);
  });

  it('shows the diff of an edit and replaces it with the applied patch', () => {
    const { assistant, user } = claude();
    const [started] = assistant(use('e', 'Edit', { file_path: 'a.js', old_string: 'x', new_string: 'y' }));
    assert.deepEqual([started.kind, started.path, started.output], ['edit', '/repo/a.js', '-x\n+y']);
    const patch = [{ oldStart: 4, oldLines: 1, newStart: 4, newLines: 1, lines: ['-x', '+y'] }];
    assert.equal(user(result('e', 'ok'), { toolUseResult: { filePath: 'a.js', structuredPatch: patch } })[0].output, '@@ -4,1 +4,1 @@\n-x\n+y');
  });

  it('covers search and MCP tools', () => {
    const { assistant } = claude();
    const one = (id, name, input) => { const [e] = assistant(use(id, name, input)); return [e.kind, e.title]; };
    assert.deepEqual(one('1', 'Grep', { pattern: 'a.b', path: 'src' }), ['search', 'a.b']);
    assert.deepEqual(one('2', 'WebFetch', { url: 'https://e.org', prompt: 'p' }), ['search', 'https://e.org']);
    assert.deepEqual(one('3', 'mcp__cove__cove_act', { x: 1 }), ['tool', 'cove.cove_act']);
  });

  it('never returns messages, thinking or conversations', () => {
    const { assistant, user } = claude();
    const s = 'SECRET';
    const events = [
      assistant([{ type: 'text', text: s }, { type: 'thinking', thinking: s }, ...use('a', 'Agent', { description: s, prompt: s })]),
      user([{ type: 'text', text: s }, ...result('a', s)], { toolUseResult: { content: s } }),
      user(s),
      user(result('orphan', s), { toolUseResult: { content: [{ type: 'text', text: s }] } }),
      assistant(use('b', 'Bash', { command: 'ls' })),
      user(result('b', `The user doesn't want to proceed with this tool use. The user said:\n${s}`, true)),
    ].flat();
    assert.deepEqual(events.map((e) => [e.id, e.pending, e.failed]), [['a', true, false], ['a', false, false], ['b', true, false], ['b', false, true]]);
    assert.ok(!JSON.stringify(events).includes(s));
  });

  it('describes a result whose call was not decoded', () => {
    const [edit] = claude().user(result('x', 'ok'), { toolUseResult: { filePath: '/repo/a.js', structuredPatch: [{ lines: ['+a'] }] } });
    assert.deepEqual([edit.kind, edit.title, edit.output, edit.pending], ['edit', 'a.js', '+a', false]);
  });
});

describe('limits', () => {
  it('caps output, commands, titles and lines', () => {
    const big = shell(`node -e '${'я'.repeat(9000)}'`, `first\n${'строка 😀\n'.repeat(20_000)}last\n`);
    assert.ok(big.truncated && bytes(big.output) <= 12 * 1024 && bytes(big.command) <= 4096 && big.title.length <= 161);
    assert.ok(big.output.startsWith('first\n') && big.output.endsWith('last\n') && !big.output.includes('\uFFFD'));
    const many = shell('cat a', 'x\n'.repeat(50_000));
    assert.ok(many.truncated && many.lines.length === 400 && many.lines.at(-1).number === 400);
    const wide = shell('cat a', `${'y'.repeat(5000)}\n`.repeat(5));
    assert.ok(wide.truncated && wide.lines.every((l) => l.text.length <= 1000));
    assert.equal(shell('node a', `data:image/png;base64,${'A'.repeat(5000)}`).output, '[base64]');
    assert.equal(shell('node a', '\x1b[31mred\x1b[0m').output, 'red');
  });

  it('forgets the oldest open calls', () => {
    const { assistant, user } = claude();
    for (let i = 0; i < 300; i++) assistant(use(`t${i}`, 'Bash', { command: 'ls' }));
    assert.deepEqual(user(result('t0', 'x')), []);
    assert.equal(user(result('t299', 'x')).length, 1);
  });

  it('survives malformed records', () => {
    const junk = [undefined, null, 0, '', 'x', NaN, true, [], [null], {}, { a: 1 }, { type: 'text', text: 5 }, -1];
    const types = ['CommandExecution', 'FileChange', 'McpToolCall', 'Extension', 'ImageView', 'WebSearch', 'constructor'];
    const keys = ['command', 'changes', 'result', 'error', 'action', 'results', 'duration', 'path', 'arguments', 'cwd', 'exit_code', 'tool', 'savedPath'];
    const good = { command: ['ls'], tool: 't', path: 'p', changes: { a: { type: 'add', content: 1 }, b: null } };
    for (const value of junk) {
      const a = codex();
      const b = claude();
      a.decode(value);
      b.decode(value);
      a.decode({ timestamp: value, type: 'event_msg', payload: value });
      a.event({ type: value, item: value });
      a.context({ cwd: value });
      for (const key of keys) {
        for (const type of types) a.event({ type: 'item_completed', started_at_ms: value, item: { ...good, type, id: `${type}${key}`, [key]: value } });
      }
      for (const name of ['shell', 'write_stdin', 'apply_patch', 'view_image', 'other', value]) {
        a.response({ type: 'function_call', name, namespace: value, call_id: `f${name}`, arguments: value, input: value });
        a.response({ type: 'function_call_output', call_id: `f${name}`, output: value });
      }
      for (const name of ['Bash', 'Read', 'Edit', 'Grep', 'Other', 'mcp__a__b', value]) {
        const input = { command: value, file_path: value, edits: value, pattern: value, url: value };
        b.assistant([value, ...use(`${name}`, name, input), ...use(`${name}2`, name, value)], { cwd: value });
        b.user(result(`${name}`, value), { toolUseResult: value });
        b.user(result(`${name}2`, 'x'), { toolUseResult: { file: value, structuredPatch: [value, { lines: value }], type: value, stdout: value } });
      }
      b.decode({ type: 'user', message: value });
    }
    assert.throws(() => createSessionDecoder('other'), TypeError);
  });
});
