"""Gateway behaviour against fake Anthropic and local servers: python -m unittest test_gateway."""
import http.client
import http.server
import json
import os
import pathlib
import socketserver
import tempfile
import threading
import time
import unittest
from unittest.mock import patch


class Fake(http.server.BaseHTTPRequestHandler):
    """Answers /v1/messages: 429 for models in `limited`, otherwise an SSE stream naming the model."""
    limited = set()
    seen = []

    def log_message(self, *args):
        pass

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers['content-length'])))
        type(self).seen.append(body)
        if body.get('model') in type(self).limited:
            data = json.dumps({'type': 'error', 'error': {'type': 'rate_limit_error', 'message': 'usage limit'}}).encode()
            self.send_response(429)
            self.send_header('content-type', 'application/json')
            self.send_header('anthropic-ratelimit-unified-reset', str(int(time.time()) + 3600))
            self.send_header('content-length', str(len(data)))
            self.end_headers()
            self.wfile.write(data)
            return
        data = f'event: message_start\ndata: {{"model": "{body.get("model")}"}}\n\n'.encode()
        self.send_response(200)
        self.send_header('content-type', 'text/event-stream')
        # A cut stream promises more than it sends before the connection closes.
        self.send_header('content-length', str(len(data) * (10 if body.get('model') == 'cut' else 1)))
        self.end_headers()
        self.wfile.write(data)

    do_PUT = do_POST


def serve(handler):
    server = socketserver.ThreadingTCPServer(('127.0.0.1', 0), handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    return server


class LocalFake(Fake):
    seen = []
    limited = set()


ANTHROPIC = serve(Fake)
LOCAL = serve(LocalFake)
CONFIG = pathlib.Path(tempfile.mkdtemp()) / 'config.json'
CONFIG.write_text(json.dumps({
    'listen': '127.0.0.1:0',
    'upstream': f'http://127.0.0.1:{ANTHROPIC.server_address[1]}',
    'claudeChain': ['claude-fable-5-2', 'claude-opus-5-5', 'claude-sonnet-5-5'],
    'localFallback': True,
    'log': str(CONFIG.parent / 'gateway.log'),
}), encoding='utf-8')
os.environ['LIMIT_GATEWAY_CONFIG'] = str(CONFIG)

import gateway  # noqa: E402
import localmodel  # noqa: E402

real_ensure = localmodel.ensure
localmodel.ensure = lambda: {'port': LOCAL.server_address[1], 'alias': 'qwen4-test', 'maxTokens': 1000}
GATEWAY = gateway.Server(('127.0.0.1', 0), gateway.Handler)
threading.Thread(target=GATEWAY.serve_forever, daemon=True).start()


def post(model, **extra):
    conn = http.client.HTTPConnection('127.0.0.1', GATEWAY.server_address[1], timeout=10)
    body = json.dumps({'model': model, 'max_tokens': 64000, 'stream': True,
                       'messages': [{'role': 'user', 'content': 'hi'}], **extra})
    conn.request('POST', '/v1/messages?beta=true', body=body,
                 headers={'content-type': 'application/json', 'authorization': 'Bearer t'})
    resp = conn.getresponse()
    result = resp.status, resp.read().decode()
    conn.close()
    return result


class GatewayTest(unittest.TestCase):
    def setUp(self):
        env = patch.dict(os.environ, ORCHESTRATION_HOME=str(CONFIG.parent))
        env.start()
        self.addCleanup(env.stop)
        Fake.limited.clear()
        Fake.seen.clear()
        LocalFake.seen.clear()
        gateway.EXHAUSTION.until.clear()

    def test_passes_requests_through_unchanged(self):
        status, text = post('claude-fable-5-2')
        self.assertEqual(status, 200)
        self.assertIn('"model": "claude-fable-5-2"', text)
        self.assertEqual(Fake.seen[0]['max_tokens'], 64000)
        self.assertEqual(LocalFake.seen, [])

    def test_default_does_not_switch_models_or_cache_a_refusal(self):
        model = 'chosen-by-client'
        Fake.limited.add(model)
        with patch.dict(gateway.CONFIG, claudeChain=gateway.DEFAULTS['claudeChain'], localFallback=gateway.DEFAULTS['localFallback']):
            self.assertEqual(post(model)[0], 429)
            Fake.limited.clear()
            self.assertEqual(post(model)[0], 200)
        self.assertEqual([b['model'] for b in Fake.seen], [model, model])
        self.assertEqual(LocalFake.seen, [])

    def test_moves_to_next_claude_model_and_remembers_the_limit(self):
        Fake.limited.add('claude-fable-5-2')
        status, text = post('claude-fable-5-2')
        self.assertEqual(status, 200)
        self.assertIn('claude-opus-5-5', text)
        post('claude-fable-5-2')
        self.assertEqual([b['model'] for b in Fake.seen], ['claude-fable-5-2', 'claude-opus-5-5', 'claude-opus-5-5'])

    def test_codex_lead_ignores_cached_limits_for_existing_terminals_but_keeps_local(self):
        scheme = CONFIG.parent / 'scheme.json'
        self.addCleanup(scheme.unlink, missing_ok=True)
        scheme.write_text('{"orchestrators":[{"agent":"codex"},{"agent":"claude-code","off":true}]}', encoding='utf-8')
        model = 'claude-fable-5-2'
        gateway.EXHAUSTION.mark(model, {})
        self.assertIn(model, post(model)[1])
        Fake.limited.add(model)
        self.assertEqual(post(model)[0], 429)
        self.assertEqual(post('local')[0], 200)
        self.assertEqual([req['model'] for req in Fake.seen], [model, model])
        self.assertEqual([req['model'] for req in LocalFake.seen], ['qwen4-test'])

    def test_existing_session_bypasses_routing_while_disabled(self):
        scheme = CONFIG.parent / 'scheme.json'
        self.addCleanup(scheme.unlink, missing_ok=True)
        model = 'claude-fable-5-2'
        Fake.limited.add(model)
        scheme.write_text('{"disabled":true}', encoding='utf-8')
        self.assertEqual(post(model)[0], 429)
        self.assertEqual([req['model'] for req in Fake.seen], [model])
        self.assertEqual(LocalFake.seen, [])
        self.assertEqual(gateway.EXHAUSTION.until, {})
        scheme.write_text('{}', encoding='utf-8')
        self.assertIn('claude-opus-5-5', post(model)[1])

    def test_scheme_integration_can_be_switched_off(self):
        scheme = CONFIG.parent / 'scheme.json'
        self.addCleanup(scheme.unlink, missing_ok=True)
        scheme.write_text('{"disabled":true}', encoding='utf-8')
        self.assertTrue(gateway.bypass_claude_routing())
        with patch.dict(gateway.CONFIG, orchestrationScheme=None):
            self.assertFalse(gateway.bypass_claude_routing())
        other = CONFIG.parent / 'other-scheme.json'
        self.addCleanup(other.unlink, missing_ok=True)
        other.write_text('{}', encoding='utf-8')
        with patch.dict(gateway.CONFIG, orchestrationScheme=str(other)):
            self.assertFalse(gateway.bypass_claude_routing())

    def test_goes_local_when_every_claude_model_is_out(self):
        Fake.limited.update({'claude-fable-5-2', 'claude-opus-5-5', 'claude-sonnet-5-5'})
        thinking = {'role': 'assistant', 'content': [{'type': 'thinking', 'thinking': 'x', 'signature': 's'},
                                                     {'type': 'text', 'text': 'done'}]}
        status, text = post('claude-opus-5-5', thinking={'type': 'enabled', 'budget_tokens': 10},
                            messages=[{'role': 'user', 'content': 'hi'}, thinking],
                            tools=[{'name': 'Bash', 'input_schema': {'type': 'object'}},
                                   {'type': 'web_search_20250305', 'name': 'web_search'}])
        self.assertEqual(status, 200)
        sent = LocalFake.seen[0]
        self.assertEqual((sent['model'], sent['max_tokens']), ('qwen4-test', 1000))
        self.assertNotIn('thinking', sent)
        self.assertEqual(sent['messages'][1]['content'], [{'type': 'text', 'text': 'done'}])
        self.assertEqual([t['name'] for t in sent['tools']], ['Bash'])
        self.assertEqual([b['model'] for b in Fake.seen], ['claude-opus-5-5', 'claude-sonnet-5-5'])

    def test_explicit_local_only_returns_limits_even_when_already_exhausted(self):
        chain = ['claude-fable-5-2', 'claude-opus-5-5']
        Fake.limited.update(chain)
        with patch.dict(gateway.CONFIG, claudeChain=chain, localFallback=False):
            for _ in range(2):
                status, body = post(chain[0])
                self.assertEqual((status, json.loads(body)['error']['type']), (429, 'rate_limit_error'))
            self.assertEqual([req['model'] for req in Fake.seen], chain)
            self.assertEqual(LocalFake.seen, [])
            self.assertEqual(post('local')[0], 200)

    def test_external_server_must_keep_serving_the_pinned_model(self):
        with patch.dict(localmodel.settings, requiredAlias='pinned'), patch.dict(localmodel.state), \
                patch.object(localmodel, 'served_alias', side_effect=['pinned', 'other', None]):
            self.assertEqual(real_ensure()['alias'], 'pinned')
            for _ in range(2):
                with self.assertRaisesRegex(RuntimeError, 'expected pinned'):
                    real_ensure()

    def test_local_model_requests_skip_anthropic(self):
        status, _ = post('local')
        self.assertEqual(status, 200)
        self.assertEqual(Fake.seen, [])
        self.assertEqual(LocalFake.seen[0]['model'], 'qwen4-test')

    def test_limit_on_a_request_without_a_model_reaches_claude_code(self):
        Fake.limited.add(None)
        conn = http.client.HTTPConnection('127.0.0.1', GATEWAY.server_address[1], timeout=10)
        conn.request('PUT', '/v1/files', body=b'{}', headers={'content-type': 'application/json'})
        resp = conn.getresponse()
        self.assertEqual((resp.status, json.loads(resp.read())['error']['type']), (429, 'rate_limit_error'))
        conn.close()

    def test_cut_stream_closes_the_connection(self):
        conn = http.client.HTTPConnection('127.0.0.1', GATEWAY.server_address[1], timeout=5)
        conn.request('POST', '/v1/messages', body=json.dumps({'model': 'cut', 'messages': []}),
                     headers={'content-type': 'application/json'})
        resp = conn.getresponse()
        self.assertEqual(resp.status, 200)
        with self.assertRaises(http.client.IncompleteRead):
            resp.read()
        conn.close()
        self.assertIn('stream cut', pathlib.Path(gateway.CONFIG['log']).read_text(encoding='utf-8'))

    def test_errors_other_than_limits_reach_claude_code(self):
        self.assertFalse(gateway.is_usage_limit(400, b'{"error": {"type": "invalid_request_error"}}'))
        self.assertTrue(gateway.is_usage_limit(429, b'{"error": {"type": "rate_limit_error"}}'))


class DefaultsTest(unittest.TestCase):
    """Defaults work on any machine and never start or probe anything."""

    def test_defaults_name_no_machine_specific_paths(self):
        text = json.dumps([gateway.DEFAULTS, localmodel.DEFAULTS])
        for marker in ('LOCALAPPDATA', '.lmstudio', '.exe', 'Unreal', 'D:\\\\', 'Python311'):
            self.assertNotIn(marker, text)
        self.assertFalse(gateway.DEFAULTS['localFallback'])
        self.assertFalse(localmodel.DEFAULTS['autoStart'])
        self.assertEqual((localmodel.DEFAULTS['catalog'], localmodel.DEFAULTS['gpuHeavy']), ([], []))

    def test_default_local_model_never_spawns_or_probes(self):
        with patch.dict(localmodel.settings, clear=True), patch.dict(localmodel.state), \
                patch.object(localmodel, 'health', return_value=False), \
                patch.object(localmodel.subprocess, 'run') as run, patch.object(localmodel.subprocess, 'Popen') as popen:
            localmodel.configure(None, lambda text: None)
            with self.assertRaisesRegex(RuntimeError, 'autoStart is off'):
                real_ensure()
            localmodel.configure({'autoStart': True}, lambda text: None)
            with self.assertRaisesRegex(RuntimeError, 'catalog is empty'):
                real_ensure()
        run.assert_not_called()
        popen.assert_not_called()

    def test_partial_reserve_override_keeps_the_other_value(self):
        with patch.dict(localmodel.settings, clear=True):
            localmodel.configure({'reserveMiB': {'busy': 4096}, 'log': '~/x.log'}, lambda text: None)
            self.assertEqual(localmodel.settings['reserveMiB'], {'busy': 4096, 'idle': 1024})
            self.assertFalse(localmodel.settings['log'].startswith('~'))

    def test_gateway_runs_without_a_config_file(self):
        with patch.dict(os.environ, LIMIT_GATEWAY_CONFIG=str(CONFIG.parent / 'missing.json')):
            config = gateway.load_config()
        self.assertEqual(config['upstream'], 'https://api.anthropic.com')
        self.assertFalse(config['localFallback'])


class ChooseTest(unittest.TestCase):
    def setUp(self):
        self.dir = pathlib.Path(tempfile.mkdtemp())
        for name in ('big.gguf', 'small.gguf'):
            (self.dir / name).write_bytes(b'')
        self.cfg = dict(localmodel.DEFAULTS, catalog=[
            {'alias': 'missing', 'sizeGiB': 1, 'args': ['-m', str(self.dir / 'none.gguf')]},
            {'alias': 'big', 'sizeGiB': 44, 'args': ['-m', str(self.dir / 'big.gguf')]},
            {'alias': 'small', 'sizeGiB': 20, 'args': ['-m', str(self.dir / 'small.gguf')]},
        ])

    def test_picks_first_present_model_that_fits(self):
        entry, reserve = localmodel.choose(self.cfg, ram_gib=60, vram_mib=20000, busy=False)
        self.assertEqual((entry['alias'], reserve), ('big', 1024))

    def test_gpu_heavy_program_raises_the_reserve_and_can_force_a_smaller_model(self):
        entry, reserve = localmodel.choose(self.cfg, ram_gib=30, vram_mib=20000, busy=True)
        self.assertEqual((entry['alias'], reserve), ('small', 8192))
        entry, _ = localmodel.choose(self.cfg, ram_gib=30, vram_mib=20000, busy=False)
        self.assertEqual(entry['alias'], 'big')

    def test_catalog_paths_may_start_with_home(self):
        cfg = dict(self.cfg, catalog=[{'alias': 'home', 'sizeGiB': 1, 'args': ['-m', '~/small.gguf']}])
        with patch.dict(os.environ, HOME=str(self.dir), USERPROFILE=str(self.dir)):
            self.assertEqual(localmodel.choose(cfg, ram_gib=4, vram_mib=0, busy=False)[0]['alias'], 'home')

    def test_reports_when_nothing_fits(self):
        with self.assertRaisesRegex(RuntimeError, 'no catalog model fits'):
            localmodel.choose(self.cfg, ram_gib=10, vram_mib=4000, busy=True)


if __name__ == '__main__':
    unittest.main()
