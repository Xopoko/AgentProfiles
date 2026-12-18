"""The local model behind the gateway: an Anthropic-compatible server on a local port.

By default the gateway only uses a server that already listens on `local.port` (llama-server,
or any server speaking the Anthropic Messages API, possibly behind an SSH tunnel). Starting
llama-server is opt-in: with `autoStart: true` and a non-empty `catalog`, the manager reads free
RAM and VRAM (`nvidia-smi`, when present) and whether a GPU-heavy program from `gpuHeavy` is
running, then starts the first catalog model whose files exist and that fits. llama-server's
`--fit` places it: layers and MoE experts that do not fit in the VRAM left after the reserve
stay in RAM.
"""
import json
import os
import pathlib
import shutil
import subprocess
import sys
import threading
import time
import urllib.request

STATE_DIR = pathlib.Path.home() / '.claude' / 'limit-gateway'
DEFAULTS = {
    'port': 8080,
    # Exact model id the server on `port` must report from /v1/models; checked before each request.
    'requiredAlias': None,
    # Start llama-server when nothing answers on `port`. Off: the gateway never spawns processes.
    'autoStart': False,
    # llama-server executable: a path, or a name looked up on PATH.
    'server': 'llama-server',
    'ctx': 131072,
    'parallel': 2,
    'maxTokens': 32768,
    'startSeconds': 600,
    # VRAM left free for other programs: while a program from `gpuHeavy` runs, and otherwise.
    'reserveMiB': {'busy': 8192, 'idle': 1024},
    # Process names (e.g. "UnrealEditor.exe") that raise the VRAM reserve while they run.
    'gpuHeavy': [],
    # Fixed free RAM in GiB instead of probing the system; null probes.
    'ramGiB': None,
    # First entry that fits wins: {"alias", "sizeGiB", "args": ["-m", "~/models/x.gguf", ...]}.
    # `sizeGiB` covers weights plus what the server keeps beside them.
    'catalog': [],
    # Extra llama-server arguments added to every catalog entry.
    'common': ['-fa', 'on', '--jinja'],
    'log': str(STATE_DIR / 'llama-server.log'),
}
FILE_ARGS = ('-m', '--model', '--ple', '--mmproj')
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
    settings['reserveMiB'] = {**DEFAULTS['reserveMiB'], **(settings.get('reserveMiB') or {})}
    settings['log'] = os.path.expanduser(settings['log'])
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
    if not shutil.which('nvidia-smi'):
        return 0
    out = run(['nvidia-smi', '--query-gpu=memory.free', '--format=csv,noheader,nounits'])
    try:
        return int(out.split()[0])
    except (IndexError, ValueError):
        return 0


def free_ram_gib():
    try:
        if os.name == 'nt':
            import ctypes

            class MemoryStatus(ctypes.Structure):
                _fields_ = [('length', ctypes.c_ulong), ('load', ctypes.c_ulong)] + [
                    (name, ctypes.c_ulonglong) for name in ('totalPhys', 'availPhys', 'totalPage', 'availPage',
                                                            'totalVirtual', 'availVirtual', 'availExtended')]
            status = MemoryStatus(length=ctypes.sizeof(MemoryStatus))
            ctypes.windll.kernel32.GlobalMemoryStatusEx(ctypes.byref(status))
            return status.availPhys / 1024 ** 3
        if sys.platform == 'darwin':
            out = run(['vm_stat'])
            page = int(out.split('page size of ')[1].split()[0])
            pages = {k.strip(): int(v.strip(' .')) for k, v in
                     (line.split(':', 1) for line in out.splitlines()[1:] if ':' in line)
                     if v.strip(' .').isdigit()}
            free = sum(pages.get(k, 0) for k in ('Pages free', 'Pages inactive', 'Pages speculative'))
            return free * page / 1024 ** 3
        with open('/proc/meminfo', encoding='ascii') as handle:
            for line in handle:
                if line.startswith('MemAvailable:'):
                    return int(line.split()[1]) / 1024 ** 2
    except (OSError, ValueError, IndexError, AttributeError):
        pass
    return 0.0


def gpu_heavy_running(names):
    if not names:
        return []
    if os.name == 'nt':
        running = {line.split('","')[0].strip('"').lower() for line in run(['tasklist', '/FO', 'CSV', '/NH']).splitlines()}
    else:
        running = {os.path.basename(line.strip()).lower() for line in run(['ps', '-axo', 'comm=']).splitlines()}
    return [name for name in names if name.lower() in running]


def entry_files(entry):
    args = entry['args']
    return [os.path.expanduser(args[i + 1]) for i, arg in enumerate(args[:-1]) if arg in FILE_ARGS]


def choose(cfg, ram_gib, vram_mib, busy):
    """The catalog entry to start and the VRAM reserve for `--fit`, or why none fits."""
    reserve = cfg['reserveMiB']['busy' if busy else 'idle']
    usable = ram_gib + max(0, vram_mib - reserve) / 1024
    for entry in cfg['catalog']:
        if not all(os.path.exists(path) for path in entry_files(entry)):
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
        if not cfg['autoStart']:
            raise RuntimeError(f'no server on port {port} and local.autoStart is off')
        if not cfg['catalog']:
            raise RuntimeError('local.autoStart is on but local.catalog is empty')
        server = shutil.which(os.path.expanduser(cfg['server']))
        if not server:
            raise RuntimeError(f'llama-server not found: {cfg["server"]}')
        busy = gpu_heavy_running(cfg['gpuHeavy'])
        ram = cfg['ramGiB'] if cfg.get('ramGiB') is not None else free_ram_gib()
        entry, reserve = choose(cfg, ram, free_vram_mib(), bool(busy))
        args = [os.path.expanduser(arg) if prev in FILE_ARGS else arg
                for prev, arg in zip([None, *entry['args']], entry['args'])]
        argv = [server, *args, '--alias', entry['alias'], '--host', '127.0.0.1', '--port', str(port),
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
