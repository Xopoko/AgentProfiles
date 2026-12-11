"""Opens the orchestration canvas: starts its server hidden unless it runs, then an app window in Edge."""
import json
import os
import pathlib
import shutil
import subprocess
import sys
import time
import urllib.request
import webbrowser

PORT = 8797
URL = f'http://127.0.0.1:{PORT}/'
HERE = pathlib.Path(__file__).resolve().parent
# The page asks the server something every 20 seconds; with no window open it stops after this long.
IDLE_SECONDS = 180


def running():
    try:
        with urllib.request.urlopen(URL + 'api/health', timeout=2) as response:
            return json.load(response).get('app') == 'orchestration-canvas'
    except (OSError, ValueError):
        return False


def edge():
    for base in (os.environ.get('ProgramFiles(x86)'), os.environ.get('ProgramFiles'), os.environ.get('LOCALAPPDATA')):
        path = pathlib.Path(base or '') / 'Microsoft' / 'Edge' / 'Application' / 'msedge.exe'
        if base and path.exists():
            return str(path)
    return shutil.which('msedge')


def main():
    if not running():
        hidden = pathlib.Path(sys.executable).with_name('pythonw.exe')
        python = str(hidden if hidden.exists() else sys.executable)
        flags = getattr(subprocess, 'CREATE_NO_WINDOW', 0) | getattr(subprocess, 'DETACHED_PROCESS', 0)
        subprocess.Popen([python, '-X', 'utf8', str(HERE / 'server.py'), '--port', str(PORT), '--exit-idle', str(IDLE_SECONDS)],
                         cwd=HERE, creationflags=flags, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        for _ in range(50):
            if running():
                break
            time.sleep(0.1)
    browser = edge()
    if browser:
        subprocess.Popen([browser, f'--app={URL}', '--window-size=1360,920'])
    else:
        webbrowser.open(URL)


if __name__ == '__main__':
    main()
