"""Canvas server behaviour on a temporary home: python -m unittest test_server."""
import base64
import http.client
import json
import pathlib
import tempfile
import threading
import unittest

import server


def token(claims):
    part = base64.urlsafe_b64encode(json.dumps(claims).encode()).decode().rstrip('=')
    return f'header.{part}.signature'


class Home:
    """A temporary user home with Claude's config dir and ProfileStore account homes."""

    def __init__(self, test):
        folder = tempfile.TemporaryDirectory()
        test.addCleanup(folder.cleanup)
        self.root = pathlib.Path(folder.name)
        self.claude = self.root / '.claude'
        self.claude.mkdir()
        self.homes = self.root / 'AppData' / 'Local' / 'ProfileStore' / 'codex-homes'
        for name, plan in (('account-2', 'pro'), ('second', 'plus')):
            (self.homes / name).mkdir(parents=True)
            auth = {'tokens': {'id_token': token({'https://api.openai.com/auth': {'chatgpt_plan_type': plan}})}}
            (self.homes / name / 'auth.json').write_text(json.dumps(auth), encoding='utf-8')

    def machine(self, settings_env=None, user_env=None):
        if settings_env is not None:
            (self.claude / 'settings.json').write_text(json.dumps({'env': settings_env}), encoding='utf-8')
        return server.Machine(self.root, env={'USERPROFILE': str(self.root), 'LOCALAPPDATA': str(self.root / 'AppData' / 'Local')}, user_env=user_env or {})

    def write(self, scheme):
        path = self.claude / 'codex-subagents' / 'config.json'
        path.parent.mkdir(exist_ok=True)
        path.write_text(scheme if isinstance(scheme, str) else json.dumps(scheme), encoding='utf-8')
        return path


class SchemeTest(unittest.TestCase):
    def test_seed_reads_what_the_mod_reads_today(self):
        home = Home(self)
        second, main = home.homes / 'second', home.homes / 'account-2'
        machine = home.machine(
            settings_env={'CODEX_SUBAGENTS_SANDBOX': 'bypass', 'CODEX_SUBAGENTS_MODEL': 'gpt-6.2-sol', 'CODEX_SUBAGENTS_FALLBACK': 'local,claude'},
            user_env={'CODEX_SUBAGENTS_ACCOUNTS': f'Second={second};Main={main}', 'CODEX_SUBAGENTS_MODEL': 'ignored'})
        state = server.load(machine)
        scheme = state['scheme']
        self.assertEqual((state['source'], state['etag'], state['problem']), ('env', 'none', None))
        self.assertEqual((scheme['sandbox'], scheme['codex']['model'], scheme['codex']['effort']), ('full-access', 'gpt-6.2-sol', 'config'))
        self.assertEqual(scheme['codex']['accounts'], [
            {'name': 'Second', 'home': str(second), 'resets': True}, {'name': 'Main', 'home': str(main)}])
        self.assertEqual([(e['id'], e.get('off', False)) for e in scheme['fallback']],
                         [('local', False), ('claude', False), ('antigravity', True), ('copilot', True)])
        self.assertEqual([(e['model'], e.get('off', False)) for e in scheme['claudeChain']],
                         [('claude-fable-5-2', False), ('claude-opus-5-5', False), ('claude-sonnet-5-5', False), ('claude-haiku-5-5', True)])
        self.assertEqual(server.info(machine, scheme)['accounts'], {'Second': {'plan': 'Plus', 'exists': True}, 'Main': {'plan': 'Pro', 'exists': True}})

    def test_new_account_homes_show_up_switched_off(self):
        home = Home(self)
        (home.homes / 'third').mkdir()
        names = [(a['name'], a.get('off', False)) for a in server.load(home.machine())['scheme']['codex']['accounts']]
        self.assertEqual(names, [('Main', False), ('Second', False), ('third', True)])

    def test_file_wins_key_by_key_and_a_bad_key_is_left_out(self):
        home = Home(self)
        home.write({'version': 1, 'sandbox': 'read-only', 'fallback': 'claude', 'codex': {'effort': 'max', 'accounts': [{'name': 'Main'}]}})
        state = server.load(home.machine(settings_env={'CODEX_SUBAGENTS_SANDBOX': 'full-access', 'CODEX_SUBAGENTS_EFFORT': 'low'}))
        self.assertEqual(state['source'], 'file')
        self.assertEqual((state['scheme']['sandbox'], state['scheme']['codex']['effort']), ('read-only', 'max'))
        self.assertEqual(state['scheme']['fallback'][0]['id'], 'antigravity')
        self.assertIn('fallback', state['problem'])
        self.assertIn('codex.accounts', state['problem'])

    def test_unreadable_file_falls_back_to_the_environment(self):
        home = Home(self)
        home.write('{"version": 1,')
        state = server.load(home.machine(settings_env={'CODEX_SUBAGENTS_SANDBOX': 'read-only'}))
        self.assertEqual((state['source'], state['scheme']['sandbox']), ('env', 'read-only'))
        self.assertIn('JSON', state['problem'])

    def test_save_checks_the_version_keeps_unknown_keys_and_writes_whole(self):
        home = Home(self)
        machine = home.machine()
        state = server.load(machine)
        scheme = state['scheme']
        scheme['fallback'][1]['off'] = True
        status, saved = server.save(machine, scheme, state['etag'])
        self.assertEqual((status, saved['source']), (200, 'file'))
        path = machine.scheme_path
        written = json.loads(path.read_text(encoding='utf-8'))
        self.assertEqual(written['fallback'][1], {'id': 'copilot', 'model': 'auto', 'off': True})
        self.assertEqual(list(path.parent.iterdir()), [path])

        written['note'] = 'kept'
        home.write(written)
        status, conflict = server.save(machine, scheme, saved['etag'])
        self.assertEqual(status, 409)
        scheme['enabled'] = False
        status, saved = server.save(machine, scheme, conflict['etag'])
        self.assertEqual(status, 200)
        self.assertEqual(json.loads(path.read_text(encoding='utf-8'))['note'], 'kept')
        self.assertFalse(saved['scheme']['enabled'])

    def test_save_refuses_a_broken_scheme(self):
        home = Home(self)
        machine = home.machine()
        state = server.load(machine)
        for change in (lambda s: s['codex']['accounts'].append(dict(s['codex']['accounts'][0])),
                       lambda s: s['fallback'].append({'id': 'mystery'}),
                       lambda s: s.update(sandbox='open')):
            scheme = json.loads(json.dumps(state['scheme']))
            change(scheme)
            status, body = server.save(machine, scheme, state['etag'])
            self.assertEqual(status, 400, body)
        self.assertFalse(machine.scheme_path.exists())

    def test_model_rules_come_from_the_subagents_section(self):
        home = Home(self)
        (home.claude / 'CLAUDE.md').write_text(
            '# Как работать\n\n- `gpt-x` — не отсюда.\n\n# Сабагенты\n\n'
            '  - `gpt-6.1-terra` — по умолчанию для всего, что только читает: поиск.\n'
            '  - `qwen4` — локальная Qwen 4 на этой машине (сервер Strata), бесплатная.\n\n# Дальше\n', encoding='utf-8')
        rules = server.model_rules(home.machine())
        self.assertEqual([(r['name'], r['summary']) for r in rules],
                         [('Terra', 'по умолчанию для всего, что только читает'), ('Qwen 4', 'локальная Qwen 4 на этой машине')])


class HttpTest(unittest.TestCase):
    def setUp(self):
        self.home = Home(self)
        self.server = server.serve(self.home.machine(), port=0)
        self.port = self.server.server_address[1]
        self.server.RequestHandlerClass.port = self.port
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        self.addCleanup(self.server.server_close)
        self.addCleanup(self.server.shutdown)

    def request(self, method, path, body=None, headers=None):
        connection = http.client.HTTPConnection('127.0.0.1', self.port, timeout=5)
        connection.request(method, path, body=body, headers={'host': f'127.0.0.1:{self.port}', **(headers or {})})
        response = connection.getresponse()
        data = response.read()
        connection.close()
        return response.status, data

    def test_page_and_scheme_round_trip(self):
        status, page = self.request('GET', '/')
        self.assertEqual(status, 200)
        self.assertIn(b'/app.js', page)
        status, data = self.request('GET', '/api/scheme')
        state = json.loads(data)
        self.assertEqual(state['info']['path'], str(self.home.claude / 'codex-subagents' / 'config.json'))
        body = json.dumps({'scheme': state['scheme'], 'etag': state['etag']})
        status, _ = self.request('PUT', '/api/scheme', body, {'content-type': 'application/json', 'origin': f'http://127.0.0.1:{self.port}'})
        self.assertEqual(status, 200)

    def test_other_sites_cannot_read_or_write(self):
        self.assertEqual(self.request('GET', '/api/scheme', headers={'host': 'evil.example'})[0], 403)
        body = json.dumps({'scheme': {}, 'etag': 'none'})
        self.assertEqual(self.request('PUT', '/api/scheme', body, {'content-type': 'application/json', 'origin': 'https://evil.example'})[0], 403)
        self.assertEqual(self.request('PUT', '/api/scheme', body, {'content-type': 'text/plain'})[0], 400)
        self.assertFalse((self.home.claude / 'codex-subagents').exists())


if __name__ == '__main__':
    unittest.main()
