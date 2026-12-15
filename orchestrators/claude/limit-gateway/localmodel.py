"""The local model behind the gateway: which one fits the machine right now, and its server.

The model runs in llama-server, which speaks the Anthropic Messages API. Before a start the
manager reads free VRAM and RAM and whether a GPU-heavy program (Unreal Editor) is running,
then picks the first model in the catalog that fits and lets llama-server's `--fit` place it:
layers and MoE experts that do not fit in the VRAM left after the reserve stay in RAM, which
is slower but leaves the GPU to the other program. A server already listening on the port is
used as it is.
"""
import json
import os
import pathlib
import subprocess
import threading
import time
import urllib.request

LOCALAPPDATA = os.environ.get('LOCALAPPDATA', '')
MODELS = pathlib.Path.home() / '.lmstudio' / 'models'
QWEN4 = MODELS / 'OpenUncensored' / 'Qwen4-35B-A3B-Uncensored-GGUF'
DEFAULTS = {
    'server': os.path.join(LOCALAPPDATA, 'Programs', 'llama.cpp', 'llama-server.exe'),
    'port': 8080,
    'ctx': 131072,
    'parallel': 2,
    'maxTokens': 32768,
    'startSeconds': 600,
    # VRAM left free for other programs: while a GPU-heavy program runs, and otherwise.
    'reserveMiB': {'busy': 8192, 'idle': 1024},
    'gpuHeavy': ['UnrealEditor.exe', 'UnrealEditor-Cmd.exe', 'UnrealEditor-Win64-DebugGame.exe'],
    # First model that fits wins. `sizeGiB` covers weights plus what the server keeps beside them.
    'catalog': [
        {'alias': 'local-model-35b', 'sizeGiB': 44,
         'args': ['-m', str(MODELS / 'LocalModels' / 'Local-Model-35B-GGUF' / 'Local-Model-35B-IQ4_XS.gguf'),
                  '--ple', str(QWEN4 / 'Qwen4-35B-A3B-engram-Q8_0.gguf_file')]},
        {'alias': 'qwen4-35b-a3b-uncensored', 'sizeGiB': 44,
         'args': ['-m', str(QWEN4 / 'Qwen4-35B-A3B-Uncensored-IQ4_XS.gguf'),
                  '--ple', str(QWEN4 / 'Qwen4-35B-A3B-engram-Q8_0.gguf_file')]},
        {'alias': 'qwen3.8-27b', 'sizeGiB': 20,
         'args': ['-m', str(MODELS / 'unsloth' / 'Qwen3.8-27B-GGUF' / 'Qwen3.8-27B-UD-Q4_K_M.gguf')]},
    ],
    'common': ['-fa', 'on', '-ctk', 'q8_0', '-ctv', 'q8_0', '--kv-unified', '--cache-ram', '16384',
               '--load-mode', 'mmap', '-ot', 'per_layer_token_embd=CPU', '--jinja',
               '--temp', '1.0', '--top-p', '0.95', '--top-k', '20', '--min-p', '0.0'],
    'log': str(pathlib.Path.home() / '.claude' / 'limit-gateway' / 'llama-server.log'),
}
# Request fields Claude Code sends that a local server has no use for.
DROP_FIELDS = ('context_management', 'betas', 'metadata', 'output_config', 'mcp_servers', 'container',
               'thinking', 'service_tier', 'speed')
KEEP_BLOCKS = {'text', 'image', 'tool_use', 'tool_result', 'document'}

lock = threading.Lock()
state = {'alias': None, 'pid': None, 'reserve': None, 'started': None}
settings = dict(DEFAULTS)
logger = print


def configure(overrides, log):
    global logger
    settings.clear()
    settings.update(DEFAULTS)
    settings.update(overrides or {})
    logger = log


def config():
    return settings


def run(argv, timeout=20):
    try:
        return subprocess.run(argv, capture_output=True, text=True, timeout=timeout,
                              creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0)).stdout
    except (OSError, subprocess.TimeoutExpired):
        return ''


def free_vram_mib():
    out = run(['nvidia-smi', '--query-gpu=memory.free', '--format=csv,noheader,nounits'])
    try:
        return int(out.split()[0])
    except (IndexError, ValueError):
        return 0


def free_ram_gib():
    out = run(['powershell', '-NoProfile', '-Command', '(Get-CimInstance Win32_OperatingSystem).FreePhysicalMemory'])
    try:
        return int(out.strip()) / 1024 / 1024
    except ValueError:
        return 0.0


def gpu_heavy_running(names):
    out = run(['tasklist', '/FO', 'CSV', '/NH']).lower()
    return [name for name in names if f'"{name.lower()}"' in out]


def choose(cfg, ram_gib, vram_mib, busy):
    """The catalog entry to start and the VRAM reserve for `--fit`, or why none fits."""
    reserve = cfg['reserveMiB']['busy' if busy else 'idle']
    usable = ram_gib + max(0, vram_mib - reserve) / 1024
    for entry in cfg['catalog']:
        files = [entry['args'][i + 1] for i, arg in enumerate(entry['args'][:-1]) if arg in ('-m', '--ple', '--mmproj')]
        if not all(os.path.exists(path) for path in files):
            continue
        if entry['sizeGiB'] <= usable:
            return entry, reserve
    raise RuntimeError(f'no catalog model fits: {usable:.0f} GiB usable (RAM {ram_gib:.0f} GiB, '
                       f'VRAM {vram_mib} MiB free, reserve {reserve} MiB)')


def health(port):
    try:
        with urllib.request.urlopen(f'http://127.0.0.1:{port}/health', timeout=2) as resp:
            return resp.status == 200
    except OSError:
        return False


def served_alias(port):
    try:
        with urllib.request.urlopen(f'http://127.0.0.1:{port}/v1/models', timeout=5) as resp:
            data = json.load(resp)
        return data['data'][0]['id']
    except (OSError, ValueError, KeyError, IndexError):
        return None


def ensure():
    """A running local server: {'port', 'alias', 'maxTokens'}; starts one if needed."""
    cfg = config()
    port = cfg['port']
    with lock:
        required = cfg.get('requiredAlias')
        if required:
            # This port belongs to an external server, possibly behind an SSH tunnel.
            # Check every request: the server can change models without changing ports.
            alias = served_alias(port)
            if alias != required:
                raise RuntimeError(f'expected {required} on port {port}, got {alias or "no model"}')
            state['alias'] = alias
            return {'port': port, 'alias': alias, 'maxTokens': cfg['maxTokens']}
        if health(port):
            alias = state['alias'] or served_alias(port) or 'local'
            state['alias'] = alias
            return {'port': port, 'alias': alias, 'maxTokens': cfg['maxTokens']}
        busy = gpu_heavy_running(cfg['gpuHeavy'])
        entry, reserve = choose(cfg, free_ram_gib(), free_vram_mib(), bool(busy))
        argv = [cfg['server'], *entry['args'], '--alias', entry['alias'], '--host', '127.0.0.1', '--port', str(port),
                '-c', str(cfg['ctx']), '-np', str(cfg['parallel']), '--fit', 'on', '--fit-target', str(reserve),
                *cfg['common']]
        os.makedirs(os.path.dirname(cfg['log']), exist_ok=True)
        with open(cfg['log'], 'ab') as out:
            proc = subprocess.Popen(argv, stdout=out, stderr=subprocess.STDOUT, stdin=subprocess.DEVNULL,
                                    creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0) |
                                    getattr(subprocess, 'CREATE_NEW_PROCESS_GROUP', 0))
        state.update(alias=entry['alias'], pid=proc.pid, reserve=reserve, started=time.time())
        logger(f'starting {entry["alias"]} pid={proc.pid} reserve={reserve}MiB busy={busy or "no"}')
        deadline = time.time() + cfg['startSeconds']
        while time.time() < deadline:
            if health(port):
                return {'port': port, 'alias': entry['alias'], 'maxTokens': cfg['maxTokens']}
            if proc.poll() is not None:
                raise RuntimeError(f'llama-server exited with code {proc.returncode}; see {cfg["log"]}')
            time.sleep(2)
        raise RuntimeError(f'llama-server did not become ready in {cfg["startSeconds"]} s; see {cfg["log"]}')


def status():
    cfg = config()
    return {'port': cfg['port'], 'running': health(cfg['port']), **{k: v for k, v in state.items() if v is not None}}


def adapt(request, server):
    """The Claude Code request reshaped for llama-server's Messages endpoint."""
    body = {k: v for k, v in request.items() if k not in DROP_FIELDS}
    body['model'] = server['alias']
    if isinstance(body.get('max_tokens'), int):
        body['max_tokens'] = min(body['max_tokens'], server['maxTokens'])
    messages = []
    for message in body.get('messages') or []:
        content = message.get('content')
        if isinstance(content, list):
            content = [block for block in content if isinstance(block, dict) and block.get('type') in KEEP_BLOCKS]
            if not content:
                content = [{'type': 'text', 'text': '(empty)'}]
        messages.append({'role': message.get('role'), 'content': content})
    body['messages'] = messages
    if body.get('tools'):
        body['tools'] = [tool for tool in body['tools'] if isinstance(tool, dict) and 'input_schema' in tool]
        if not body['tools']:
            body.pop('tools')
            body.pop('tool_choice', None)
    return body
