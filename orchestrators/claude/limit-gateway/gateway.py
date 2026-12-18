"""Local gateway between Claude Code and the Anthropic API.

Requests go to Anthropic unchanged. When Anthropic refuses one on a usage limit, the same
request goes to the next Claude model in the chain and, once every Claude model is out, to a
local model served by llama-server, so the orchestrator keeps working in the same session.
A request that names a local model goes straight to it: this is how subagents run on the
local model inside Claude Code's own loop.

Standard library only, any OS. Configuration: `config.json` next to this file, overridden by
`LIMIT_GATEWAY_CONFIG` (a path). Defaults touch nothing but the log file: no local fallback, no
process starts. Optional integrations are enabled in the config.
"""
import http.client
import http.server
import json
import os
import pathlib
import re
import socketserver
import ssl
import sys
import threading
import time
import urllib.parse

import localmodel

HERE = pathlib.Path(__file__).resolve().parent
DEFAULTS = {
    'listen': '127.0.0.1:8796',
    'upstream': 'https://api.anthropic.com',
    # Tried in order after the requested Claude model runs out; models already out are skipped.
    'claudeChain': [],
    # Send a Claude request to the local model once every Claude model is out; off returns the 429.
    'localFallback': False,
    # Model names routed straight to the local model, besides anything starting with `local/`.
    'localAliases': ['local', 'qwen4'],
    'exhaustedMinutes': 30,
    'log': str(pathlib.Path(os.environ.get('CLAUDE_CONFIG_DIR') or pathlib.Path.home() / '.claude') / 'limit-gateway' / 'gateway.log'),
    # AgentProfiles scheme that can switch Claude routing off: "auto" reads
    # $ORCHESTRATION_HOME/scheme.json (default ~/.orchestration), a path reads that file,
    # null ignores it. A missing file changes nothing.
    'orchestrationScheme': 'auto',
    # Local model server settings, see `localmodel.DEFAULTS`.
    'local': {},
}
HOP = {'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailers',
       'transfer-encoding', 'upgrade', 'host', 'content-length', 'accept-encoding'}


def load_config():
    config = dict(DEFAULTS)
    path = os.path.expanduser(os.environ.get('LIMIT_GATEWAY_CONFIG') or str(HERE / 'config.json'))
    if os.path.exists(path):
        with open(path, encoding='utf-8-sig') as handle:
            config.update(json.load(handle))
    config['log'] = os.path.expanduser(config['log'])
    return config


def bypass_claude_routing():
    # Existing Claude processes retain their startup base URL after the user
    # disconnects the gateway. Forward their Claude calls without model routing.
    setting = CONFIG.get('orchestrationScheme')
    if not setting:
        return False
    if setting == 'auto':
        home = os.environ.get('ORCHESTRATION_HOME') or pathlib.Path.home() / '.orchestration'
        path = pathlib.Path(home) / 'scheme.json'
    else:
        path = pathlib.Path(os.path.expanduser(setting))
    try:
        scheme = json.loads(path.read_text(encoding='utf-8-sig'))
    except FileNotFoundError:
        return False
    except (OSError, ValueError):
        return True
    if not isinstance(scheme, dict) or scheme.get('disabled') is True:
        return True
    leads = scheme.get('orchestrators', [])
    if not isinstance(leads, list):
        return True
    active = {lead.get('agent') for lead in leads if isinstance(lead, dict)
              and isinstance(lead.get('agent'), str) and not lead.get('off')}
    return 'codex' in active or ('claude-code' not in active and any(
        isinstance(lead, dict) and lead.get('agent') == 'claude-code' for lead in leads))


CONFIG = load_config()
log_lock = threading.Lock()


def log(text):
    line = f'{time.strftime("%Y-%m-%dT%H:%M:%S")} {text}'
    with log_lock:
        os.makedirs(os.path.dirname(CONFIG['log']), exist_ok=True)
        with open(CONFIG['log'], 'a', encoding='utf-8') as handle:
            handle.write(line + '\n')


class Exhaustion:
    """When each Claude model may be tried again, from the limit responses seen."""

    def __init__(self):
        self.until = {}
        self.lock = threading.Lock()

    def mark(self, model, headers, now=None):
        now = now or time.time()
        until = reset_time(headers, now) or now + CONFIG['exhaustedMinutes'] * 60
        with self.lock:
            self.until[model] = max(until, self.until.get(model, 0))
        return until

    def is_out(self, model, now=None):
        with self.lock:
            return self.until.get(model, 0) > (now or time.time())


def reset_time(headers, now):
    for name in ('anthropic-ratelimit-unified-reset', 'anthropic-ratelimit-requests-reset'):
        value = headers.get(name)
        if not value:
            continue
        if re.fullmatch(r'\d+(\.\d+)?', value):
            stamp = float(value)
            return stamp if stamp > now else None
        try:
            from email.utils import parsedate_to_datetime
            return parsedate_to_datetime(value).timestamp()
        except (TypeError, ValueError):
            pass
        try:
            import datetime
            return datetime.datetime.fromisoformat(value.replace('Z', '+00:00')).timestamp()
        except ValueError:
            pass
    retry = headers.get('retry-after')
    if retry and re.fullmatch(r'\d+', retry):
        return now + int(retry)
    return None


def is_usage_limit(status, body):
    if status != 429:
        return False
    try:
        error = json.loads(body).get('error') or {}
    except (ValueError, AttributeError):
        return True
    return error.get('type') in (None, 'rate_limit_error') or bool(re.search(r'usage|limit', str(error.get('message')), re.I))


def candidates(model, exhaustion):
    """The Claude models to try for a request naming `model`, in order."""
    chain = CONFIG['claudeChain']
    rest = chain[chain.index(model) + 1:] if model in chain else chain
    order = [model] + [m for m in rest if m != model]
    return [m for m in order if not exhaustion.is_out(m)]


def is_local(model):
    return isinstance(model, str) and (model in CONFIG['localAliases'] or model.startswith('local/'))


EXHAUSTION = Exhaustion()
localmodel.configure(CONFIG.get('local'), log)
# Requests since start: passed to Anthropic, moved to another Claude model, sent to the local model.
COUNTS = {'anthropic': 0, 'moved': 0, 'local': 0}


class Handler(http.server.BaseHTTPRequestHandler):
    protocol_version = 'HTTP/1.1'

    def log_message(self, *args):
        pass

    def do_GET(self):
        if self.path == '/gateway/health':
            body = json.dumps({'ok': True, 'requests': COUNTS, 'local': localmodel.status(),
                               'exhausted': {m: int(t) for m, t in EXHAUSTION.until.items() if t > time.time()}}).encode()
            return self.reply(200, {'content-type': 'application/json'}, body)
        self.forward('GET', b'')

    def with_body(self):
        length = int(self.headers.get('content-length') or 0)
        self.forward(self.command, self.rfile.read(length) if length else b'')

    do_POST = do_PUT = do_PATCH = do_DELETE = with_body

    def do_HEAD(self):
        self.forward('HEAD', b'')

    def reply(self, status, headers, body):
        self.send_response(status)
        for name, value in headers.items():
            self.send_header(name, value)
        self.send_header('content-length', str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def forward(self, method, body):
        path = self.path
        request = None
        if method == 'POST' and urllib.parse.urlsplit(path).path.startswith('/v1/messages') and body:
            try:
                request = json.loads(body)
            except ValueError:
                request = None
        model = request.get('model') if isinstance(request, dict) else None
        if is_local(model):
            return self.to_local(path, request, reason='requested')
        COUNTS['anthropic'] += 1
        if (request is None or not model or
                (not CONFIG['claudeChain'] and not CONFIG['localFallback']) or bypass_claude_routing()):
            status, headers, response = self.upstream(method, path, body, stream_to_client=True)
            if status is not None:
                self.relay(status, headers, response)
            return
        limited = None
        for name in candidates(model, EXHAUSTION):
            if name != model:
                COUNTS['moved'] += 1
                request = dict(request, model=name)
                body = json.dumps(request).encode()
            status, headers, response = self.upstream(method, path, body, stream_to_client=False)
            if status is None:
                return
            if not is_usage_limit(status, response):
                return self.relay(status, headers, response)
            limited = status, headers, response
            until = EXHAUSTION.mark(name, headers)
            log(f'limit {name} until {time.strftime("%Y-%m-%dT%H:%M", time.localtime(until))}')
        if CONFIG['localFallback']:
            return self.to_local(path, request, reason=f'Claude out for {model}')
        # Let Claude Code handle agent limits separately from the main session.
        if limited:
            return self.relay(*limited)
        self.reply(429, {'content-type': 'application/json'},
                   json.dumps({'type': 'error', 'error': {'type': 'rate_limit_error',
                              'message': 'All configured Claude models have reached their usage limits.'}}).encode())

    def upstream(self, method, path, body, stream_to_client):
        target = urllib.parse.urlsplit(CONFIG['upstream'])
        conn_class = http.client.HTTPSConnection if target.scheme == 'https' else http.client.HTTPConnection
        kwargs = {'context': ssl.create_default_context()} if target.scheme == 'https' else {}
        conn = conn_class(target.hostname, target.port, timeout=600, **kwargs)
        headers = {k: v for k, v in self.headers.items() if k.lower() not in HOP}
        headers['host'] = target.hostname
        if body:
            headers['content-length'] = str(len(body))
        try:
            conn.request(method, path, body=body or None, headers=headers)
            resp = conn.getresponse()
        except OSError as error:
            log(f'upstream error {method} {path}: {error!r}')
            self.reply(502, {'content-type': 'application/json'},
                       json.dumps({'type': 'error', 'error': {'type': 'api_error', 'message': f'gateway: {error}'}}).encode())
            return None, None, None
        resp_headers = {k.lower(): v for k, v in resp.getheaders()}
        if resp.status == 429 or not stream_to_client and resp.status >= 400:
            data = resp.read()
            conn.close()
            return resp.status, resp_headers, data
        self.stream(resp, resp_headers)
        conn.close()
        return None, None, None

    def stream(self, resp, headers):
        self.send_response(resp.status)
        for name, value in headers.items():
            if name not in HOP:
                self.send_header(name, value)
        self.send_header('transfer-encoding', 'chunked')
        self.end_headers()
        try:
            while True:
                chunk = resp.read1(65536)
                if not chunk:
                    break
                self.wfile.write(b'%x\r\n%s\r\n' % (len(chunk), chunk))
                self.wfile.flush()
            if resp.length:
                raise http.client.IncompleteRead(b'', resp.length)
            self.wfile.write(b'0\r\n\r\n')
        except (OSError, http.client.HTTPException) as error:
            # Without the final chunk Claude Code sees the cut and retries
            # instead of waiting on an open connection.
            self.close_connection = True
            log(f'stream cut: {error!r}')

    def relay(self, status, headers, body):
        self.reply(status, {k: v for k, v in headers.items() if k not in HOP}, body)

    def to_local(self, path, request, reason):
        try:
            server = localmodel.ensure()
        except Exception as error:
            log(f'local model unavailable ({reason}): {error!r}')
            message = f'Local model unavailable: {error}'
            return self.reply(529, {'content-type': 'application/json'},
                              json.dumps({'type': 'error', 'error': {'type': 'overloaded_error', 'message': message}}).encode())
        COUNTS['local'] += 1
        body = json.dumps(localmodel.adapt(request, server)).encode()
        log(f'local {server["alias"]} ({reason}) model={request.get("model")} stream={request.get("stream")}')
        conn = http.client.HTTPConnection('127.0.0.1', server['port'], timeout=3600)
        try:
            conn.request('POST', urllib.parse.urlsplit(path).path, body=body,
                         headers={'content-type': 'application/json', 'content-length': str(len(body))})
            resp = conn.getresponse()
        except OSError as error:
            log(f'local request failed: {error!r}')
            return self.reply(529, {'content-type': 'application/json'},
                              json.dumps({'type': 'error', 'error': {'type': 'overloaded_error', 'message': f'local model: {error}'}}).encode())
        self.stream(resp, {k.lower(): v for k, v in resp.getheaders()})
        conn.close()


class Server(socketserver.ThreadingMixIn, http.server.HTTPServer):
    daemon_threads = True
    # launchd may restart the gateway while old terminal connections are in TIME_WAIT.
    allow_reuse_address = sys.platform == 'darwin'


def main():
    host, port = CONFIG['listen'].rsplit(':', 1)
    server = Server((host, int(port)), Handler)
    log(f'listening on {host}:{port} pid={os.getpid()}')
    server.serve_forever()


if __name__ == '__main__':
    sys.exit(main())
