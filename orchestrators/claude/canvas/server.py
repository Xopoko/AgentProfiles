"""Orchestration canvas: serves the scheme page and reads and writes the subagents-on-codex settings file.

python server.py [--port 8797] [--exit-idle SECONDS]
"""
import argparse
import base64
import hashlib
import http.server
import json
import os
import pathlib
import re
import socketserver
import sys
import threading
import time

PORT = 8797
HERE = pathlib.Path(__file__).resolve().parent
STATIC = {
    '/': ('index.html', 'text/html; charset=utf-8'),
    '/app.js': ('app.js', 'text/javascript; charset=utf-8'),
    '/app.css': ('app.css', 'text/css; charset=utf-8'),
    '/icon.svg': ('icon.svg', 'image/svg+xml'),
}

FALLBACKS = ['antigravity', 'copilot', 'local', 'claude']
CLAUDE_MODELS = ['claude-fable-5-2', 'claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5']
DEFAULT_CHAIN = CLAUDE_MODELS[:3]
DEFAULT_CLAUDE_MODEL = 'claude-sonnet-5-5'
SANDBOXES = ['workspace-write', 'full-access', 'read-only']
EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra']
NAME = re.compile(r'^[^=;\r\n]+$')
HOME = re.compile(r'^[^;\r\n]+$')
CLAUDE_ID = re.compile(r'^claude-[a-z0-9.-]+$')


def read_user_env():
    """The Windows user environment as it is now; a running process may hold an older copy."""
    try:
        import winreg
    except ImportError:
        return {}
    values = {}
    try:
        with winreg.OpenKey(winreg.HKEY_CURRENT_USER, 'Environment') as key:
            index = 0
            while True:
                try:
                    name, value, kind = winreg.EnumValue(key, index)
                except OSError:
                    break
                index += 1
                if isinstance(value, str):
                    values[name] = os.path.expandvars(value) if kind == winreg.REG_EXPAND_SZ else value
    except OSError:
        pass
    return values


def read_json(path):
    try:
        return json.loads(pathlib.Path(path).read_text(encoding='utf-8'))
    except (OSError, ValueError):
        return None


class Machine:
    """Where this user's settings live. Tests point it at a temporary home and environment."""

    def __init__(self, home=None, env=None, user_env=None):
        self.env = dict(os.environ if env is None else env)
        self.home = pathlib.Path(home or self.env.get('USERPROFILE') or self.env.get('HOME') or pathlib.Path.home())
        self.user_env = read_user_env() if user_env is None else dict(user_env)
        self.config_dir = pathlib.Path(self.env.get('CLAUDE_CONFIG_DIR') or self.home / '.claude')
        self.local_app_data = pathlib.Path(self.env.get('LOCALAPPDATA') or self.home / 'AppData' / 'Local')
        self.codex_home = pathlib.Path(self.env.get('CODEX_HOME') or self.home / '.codex')

    @property
    def scheme_path(self):
        return self.config_dir / 'codex-subagents' / 'config.json'

    @property
    def homes_root(self):
        return self.local_app_data / 'ProfileStore' / 'codex-homes'

    def setting(self, name):
        """What the mod reads for `name` without the file: Claude's settings.json env, then the user environment."""
        settings = read_json(self.config_dir / 'settings.json')
        env = settings.get('env') if isinstance(settings, dict) else None
        if isinstance(env, dict) and isinstance(env.get(name), str):
            return env[name]
        if name in self.user_env:
            return self.user_env[name]
        return self.env.get(name)


def entries(names, chosen, key):
    """Chosen names in their order, then the rest switched off, so the page can show every option."""
    listed = [name for name in dict.fromkeys(chosen) if name in names or key == 'model']
    return [{key: name} for name in listed] + [{key: name, 'off': True} for name in names if name not in listed]


def seed(machine):
    """The scheme the mod runs today from environment variables and defaults."""
    get = machine.setting
    mode = (get('CODEX_SUBAGENTS_SANDBOX') or '').strip()
    sandbox = 'full-access' if mode in ('full-access', 'bypass', 'danger-full-access') else 'read-only' if mode == 'read-only' else 'workspace-write'

    accounts = []
    configured = get('CODEX_SUBAGENTS_ACCOUNTS')
    if configured is not None:
        for item in configured.split(';'):
            name, _, home = item.strip().partition('=')
            if name.strip() and home.strip():
                accounts.append({'name': name.strip(), 'home': home.strip()})
    else:
        homes = [('Main', machine.homes_root / 'account-2'), ('Second', machine.homes_root / 'second')]
        if all(path.is_dir() for _, path in homes):
            accounts = [{'name': name, 'home': str(path)} for name, path in homes]
        else:
            # The mod then runs Codex in its default home.
            accounts = [{'name': 'Codex', 'home': str(machine.codex_home)}]
    resets = {name.strip() for name in (get('CODEX_SUBAGENTS_RESET_ACCOUNTS') or 'Second').split(',') if name.strip()}
    for account in accounts:
        if account['name'] in resets:
            account['resets'] = True

    order = get('CODEX_SUBAGENTS_FALLBACK')
    chosen = FALLBACKS if order is None else [name.strip().lower() for name in order.split(',') if name.strip()]
    fallback = entries(FALLBACKS, chosen, 'id')
    for entry in fallback:
        if entry['id'] == 'copilot':
            entry['model'] = (get('CODEX_SUBAGENTS_COPILOT_MODEL') or '').strip() or 'auto'
        if entry['id'] == 'claude':
            entry['model'] = (get('CODEX_SUBAGENTS_CLAUDE_MODEL') or '').strip() or DEFAULT_CLAUDE_MODEL

    chain = (get('CODEX_SUBAGENTS_CLAUDE_CHAIN') or '').strip()
    chosen_chain = [] if chain.lower() == 'off' else [m.strip() for m in chain.split(',') if m.strip()] if chain else DEFAULT_CHAIN

    return {
        'version': 1,
        'enabled': get('CODEX_SUBAGENTS') != 'off',
        'sandbox': sandbox,
        'codex': {
            'model': (get('CODEX_SUBAGENTS_MODEL') or '').strip() or 'config',
            'effort': (get('CODEX_SUBAGENTS_EFFORT') or '').strip() or 'config',
            'clean': get('CODEX_SUBAGENTS_CLEAN') != '0',
            'accounts': accounts,
        },
        'fallback': fallback,
        'claudeChain': entries(CLAUDE_MODELS, chosen_chain, 'model'),
    }


def complete(scheme, machine):
    """Add what the scheme does not mention as switched-off entries: account homes, fallbacks, Claude models."""
    names = {account['name'].lower() for account in scheme['codex']['accounts']}
    homes = {os.path.normcase(os.path.normpath(account['home'])) for account in scheme['codex']['accounts']}
    if machine.homes_root.is_dir():
        for path in sorted(machine.homes_root.iterdir()):
            if not path.is_dir() or os.path.normcase(os.path.normpath(str(path))) in homes:
                continue
            name = {'account-2': 'Main', 'second': 'Second'}.get(path.name, path.name)
            if name.lower() in names:
                name = path.name
            scheme['codex']['accounts'].append({'name': name, 'home': str(path), 'off': True})
            names.add(name.lower())
    have = {entry['id'] for entry in scheme['fallback']}
    defaults = {'copilot': 'auto', 'claude': DEFAULT_CLAUDE_MODEL}
    for name in FALLBACKS:
        if name not in have:
            scheme['fallback'].append({'id': name, **({'model': defaults[name]} if name in defaults else {}), 'off': True})
    for entry in scheme['fallback']:
        if entry['id'] in defaults and not entry.get('model'):
            entry['model'] = defaults[entry['id']]
    models = {entry['model'] for entry in scheme['claudeChain']}
    scheme['claudeChain'] += [{'model': model, 'off': True} for model in CLAUDE_MODELS if model not in models]
    return scheme


def problems(scheme):
    """Russian descriptions of what is wrong with a scheme; empty when it can be written."""
    found = []
    if not isinstance(scheme, dict) or scheme.get('version') != 1:
        return ['Схема должна быть объектом с version = 1.']
    if not isinstance(scheme.get('enabled'), bool):
        found.append('enabled должен быть true или false.')
    if scheme.get('sandbox') not in SANDBOXES:
        found.append('Неизвестный режим доступа.')
    codex = scheme.get('codex')
    if not isinstance(codex, dict):
        return found + ['Нет раздела codex.']
    if not isinstance(codex.get('model'), str) or not codex['model'].strip():
        found.append('Не задана модель Codex.')
    if codex.get('effort') not in EFFORTS + ['config']:
        found.append('Неизвестный effort.')
    if not isinstance(codex.get('clean'), bool):
        found.append('clean должен быть true или false.')
    accounts = codex.get('accounts')
    if not isinstance(accounts, list):
        found.append('accounts должен быть списком.')
    else:
        names = [a.get('name') for a in accounts if isinstance(a, dict)]
        if len(names) != len(accounts) or not all(isinstance(n, str) and NAME.match(n.strip()) for n in names):
            found.append('У аккаунта нет имени, или в нём есть = или ;.')
        elif len({n.strip().lower() for n in names}) != len(names):
            found.append('Имена аккаунтов повторяются.')
        if not all(isinstance(a, dict) and isinstance(a.get('home'), str) and HOME.match(a['home'].strip()) for a in accounts):
            found.append('У аккаунта нет папки или в ней есть ;.')
    fallback = scheme.get('fallback')
    if not isinstance(fallback, list) or not all(isinstance(e, dict) and e.get('id') in FALLBACKS for e in fallback):
        found.append('Неизвестный запасной вариант.')
    elif len({e['id'] for e in fallback}) != len(fallback):
        found.append('Запасные варианты повторяются.')
    elif not all(isinstance(e.get('model', ''), str) for e in fallback):
        found.append('Модель запасного варианта должна быть строкой.')
    chain = scheme.get('claudeChain')
    if not isinstance(chain, list) or not all(isinstance(e, dict) and isinstance(e.get('model'), str) and CLAUDE_ID.match(e['model']) for e in chain):
        found.append('Цепочка Claude: неизвестная модель.')
    elif len({e['model'] for e in chain}) != len(chain):
        found.append('Цепочка Claude: модели повторяются.')
    for item in (accounts if isinstance(accounts, list) else []) + (fallback if isinstance(fallback, list) else []) + (chain if isinstance(chain, list) else []):
        if isinstance(item, dict) and not isinstance(item.get('off', False), bool) or isinstance(item, dict) and not isinstance(item.get('resets', False), bool):
            found.append('off и resets должны быть true или false.')
            break
    return found


def clean(scheme):
    """The scheme as it is written: known keys only, no empty flags."""
    flag = lambda item, key: {key: True} if item.get(key) else {}
    return {
        'version': 1,
        'enabled': scheme['enabled'],
        'sandbox': scheme['sandbox'],
        'codex': {
            'model': scheme['codex']['model'].strip(),
            'effort': scheme['codex']['effort'],
            'clean': scheme['codex']['clean'],
            'accounts': [{'name': a['name'].strip(), 'home': a['home'].strip(), **flag(a, 'resets'), **flag(a, 'off')} for a in scheme['codex']['accounts']],
        },
        'fallback': [{'id': e['id'], **({'model': e['model'].strip()} if e['id'] in ('copilot', 'claude') and e.get('model', '').strip() else {}), **flag(e, 'off')} for e in scheme['fallback']],
        'claudeChain': [{'model': e['model'], **flag(e, 'off')} for e in scheme['claudeChain']],
    }


def tag_of(text):
    return hashlib.sha1(text.encode('utf-8')).hexdigest() if text is not None else 'none'


def read_file(machine):
    try:
        return machine.scheme_path.read_text(encoding='utf-8')
    except FileNotFoundError:
        return None


def load(machine):
    """The scheme the mod runs: the file over environment variables over defaults."""
    text = read_file(machine)
    scheme, problem, source = seed(machine), None, 'env'
    if text is not None:
        try:
            saved = json.loads(text)
        except ValueError as error:
            saved, problem = None, f'Файл не читается как JSON: {error}.'
        if saved is not None and (not isinstance(saved, dict) or saved.get('version') != 1):
            saved, problem = None, 'В файле нет version = 1.'
        if saved is not None:
            source, skipped = 'file', []
            codex = saved.get('codex') if isinstance(saved.get('codex'), dict) else {}
            if 'codex' in saved and not isinstance(saved['codex'], dict):
                skipped.append('codex')
            keys = [(key, None) for key in ('enabled', 'sandbox', 'fallback', 'claudeChain') if key in saved]
            keys += [('codex', key) for key in ('model', 'effort', 'clean', 'accounts') if key in codex]
            # Like the mod, apply the file key by key and leave out a key it would ignore.
            for key, sub in keys:
                trial = json.loads(json.dumps(scheme))
                if sub:
                    trial['codex'][sub] = codex[sub]
                else:
                    trial[key] = saved[key]
                if len(problems(trial)) > len(problems(scheme)):
                    skipped.append(f'{key}.{sub}' if sub else key)
                else:
                    scheme = trial
            if skipped:
                problem = 'Мод не возьмёт из файла: ' + ', '.join(skipped) + '. Для них действуют переменные окружения.'
    return {'scheme': complete(scheme, machine), 'source': source, 'problem': problem, 'etag': tag_of(text)}


def save(machine, scheme, etag):
    """Write the scheme if the file is still the one the page loaded. Unknown keys in the file stay."""
    found = problems(scheme)
    if found:
        return 400, {'error': ' '.join(found)}
    text = read_file(machine)
    if etag != tag_of(text):
        return 409, {'error': 'Файл настроек изменился снаружи. Показываю новый.', **load(machine)}
    try:
        current = json.loads(text) if text is not None else {}
    except ValueError:
        current = {}
    merged = {**(current if isinstance(current, dict) else {}), **clean(scheme)}
    data = json.dumps(merged, ensure_ascii=False, indent=2) + '\n'
    path = machine.scheme_path
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_name(path.name + '.tmp')
    temporary.write_text(data, encoding='utf-8')
    os.replace(temporary, path)
    return 200, load(machine)


def plan_of(home):
    """The ChatGPT plan of a Codex home, read from the claims of its sign-in, without the tokens."""
    auth = read_json(pathlib.Path(home) / 'auth.json')
    token = ((auth or {}).get('tokens') or {}).get('id_token')
    if not isinstance(token, str) or token.count('.') < 2:
        return None
    try:
        part = token.split('.')[1]
        claims = json.loads(base64.urlsafe_b64decode(part + '=' * (-len(part) % 4)))
        plan = claims.get('https://api.openai.com/auth', {}).get('chatgpt_plan_type')
    except (ValueError, AttributeError):
        return None
    return plan.capitalize() if isinstance(plan, str) and plan else None


def codex_models(machine):
    cache = read_json(machine.codex_home / 'models_cache.json')
    models = []
    for entry in (cache or {}).get('models') or []:
        if not isinstance(entry, dict) or not isinstance(entry.get('slug'), str):
            continue
        levels = [level.get('effort') for level in entry.get('supported_reasoning_levels') or [] if isinstance(level, dict)]
        models.append({
            'id': entry['slug'],
            'label': entry.get('display_name') or entry['slug'],
            'efforts': [effort for effort in EFFORTS if effort in levels],
            'hidden': entry.get('visibility') not in (None, 'list'),
        })
    return models


def short_name(slug):
    if re.match(r'^[a-z]+\d+$', slug):
        letters, digits = re.match(r'^([a-z]+)(\d+)$', slug).groups()
        return f'{letters.capitalize()} {digits}'
    return slug.rsplit('-', 1)[-1].capitalize()


def model_rules(machine):
    """How the orchestrator picks a subagent model: the model bullets of the «Сабагенты» section of CLAUDE.md."""
    try:
        text = (machine.config_dir / 'CLAUDE.md').read_text(encoding='utf-8')
    except OSError:
        return []
    section = re.search(r'^# Сабагенты\s*$(.*?)(?=^# |\Z)', text, re.M | re.S)
    rules = []
    for match in re.finditer(r'^\s*- `([^`]+)` — (.+)$', section.group(1) if section else '', re.M):
        slug, full = match.group(1), match.group(2).replace('`', '').strip()
        cut = min([i for i in (full.find(':'), full.find('. '), full.find(' (')) if i > 0] or [len(full)])
        summary = full[:cut].rstrip('.,;')
        if len(summary) > 44:
            summary = summary[:44].rsplit(' ', 1)[0].rstrip(',;') + '…'
        rules.append({'model': slug, 'name': short_name(slug), 'summary': summary, 'text': full})
    return rules


def info(machine, scheme):
    return {
        'path': str(machine.scheme_path),
        'accounts': {a['name']: {'plan': plan_of(a['home']), 'exists': pathlib.Path(a['home']).is_dir()} for a in scheme['codex']['accounts']},
        'models': codex_models(machine),
        'rules': model_rules(machine),
    }


class Handler(http.server.BaseHTTPRequestHandler):
    machine = None
    port = PORT
    touched = time.monotonic()

    def log_message(self, *args):
        pass

    def allowed(self):
        """Only this page: the right Host against DNS rebinding, the same Origin for writes."""
        type(self).touched = time.monotonic()
        host = self.headers.get('host', '')
        if host not in (f'127.0.0.1:{self.port}', f'localhost:{self.port}'):
            self.reply(403, {'error': 'host'})
            return False
        origin = self.headers.get('origin')
        if origin is not None and origin not in (f'http://127.0.0.1:{self.port}', f'http://localhost:{self.port}'):
            self.reply(403, {'error': 'origin'})
            return False
        return True

    def reply(self, status, body, kind='application/json; charset=utf-8'):
        data = body if isinstance(body, bytes) else json.dumps(body, ensure_ascii=False).encode('utf-8')
        self.send_response(status)
        self.send_header('content-type', kind)
        self.send_header('content-length', str(len(data)))
        self.send_header('cache-control', 'no-store')
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        if not self.allowed():
            return
        path = self.path.split('?')[0]
        if path in STATIC:
            name, kind = STATIC[path]
            return self.reply(200, (HERE / name).read_bytes(), kind)
        if path == '/api/health':
            return self.reply(200, {'ok': True, 'app': 'orchestration-canvas'})
        if path == '/api/scheme':
            state = load(self.machine)
            return self.reply(200, {**state, 'info': info(self.machine, state['scheme'])})
        self.reply(404, {'error': 'not found'})

    def do_PUT(self):
        if not self.allowed():
            return
        if self.path != '/api/scheme' or not self.headers.get('content-type', '').startswith('application/json'):
            return self.reply(400, {'error': 'Нужен JSON на /api/scheme.'})
        try:
            body = json.loads(self.rfile.read(int(self.headers.get('content-length') or 0)))
        except ValueError:
            return self.reply(400, {'error': 'Тело запроса — не JSON.'})
        status, result = save(self.machine, body.get('scheme') if isinstance(body, dict) else None, body.get('etag') if isinstance(body, dict) else None)
        self.reply(status, result)


class Server(socketserver.ThreadingMixIn, http.server.HTTPServer):
    daemon_threads = True


def serve(machine, port=PORT, exit_idle=None):
    handler = type('BoundHandler', (Handler,), {'machine': machine, 'port': port})
    server = Server(('127.0.0.1', port), handler)
    if exit_idle:
        def watch():
            while True:
                time.sleep(min(5, exit_idle))
                if time.monotonic() - handler.touched > exit_idle:
                    server.shutdown()
                    return
        threading.Thread(target=watch, daemon=True).start()
    return server


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--port', type=int, default=PORT)
    parser.add_argument('--exit-idle', type=float, help='stop after this many seconds without a request from the page')
    args = parser.parse_args()
    server = serve(Machine(), args.port, args.exit_idle)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    return 0


if __name__ == '__main__':
    sys.exit(main())
