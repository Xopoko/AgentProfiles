import { spawn } from 'node:child_process';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const url = 'http://127.0.0.1:5173';
const isWin = process.platform === 'win32';
const bin = (name) => path.join(root, 'node_modules', '.bin', isWin ? `${name}.cmd` : name);

function waitForServer(target, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve, reject) => {
    const probe = () => {
      if (viteExited) {
        reject(new Error('Vite dev server exited. Is port 5173 already in use?'));
        return;
      }
      const req = http.get(target, (res) => {
        res.resume();
        resolve();
      });
      req.on('error', () => {
        if (viteExited) reject(new Error('Vite dev server exited. Is port 5173 already in use?'));
        else if (Date.now() > deadline) reject(new Error('Vite dev server did not start in time.'));
        else setTimeout(probe, 200);
      });
    };
    probe();
  });
}

const vite = spawn(bin('vite'), ['--host', '127.0.0.1', '--port', '5173', '--strictPort'], {
  cwd: root,
  stdio: 'inherit',
  shell: isWin,
});

let electronProc = null;
let viteExited = false;
vite.on('exit', () => {
  viteExited = true;
});
const cleanup = () => {
  if (electronProc && !electronProc.killed) electronProc.kill();
  if (!vite.killed) vite.kill();
};
process.on('SIGINT', cleanup);
process.on('SIGTERM', cleanup);

try {
  await waitForServer(url);
  const env = { ...process.env, VITE_DEV_SERVER_URL: url };
  delete env.ELECTRON_RUN_AS_NODE;
  electronProc = spawn(bin('electron'), ['.'], {
    cwd: root,
    stdio: 'inherit',
    env,
    shell: isWin,
  });
  electronProc.on('exit', (code) => {
    cleanup();
    process.exit(code ?? 0);
  });
} catch (error) {
  console.error(error.message);
  cleanup();
  process.exit(1);
}
