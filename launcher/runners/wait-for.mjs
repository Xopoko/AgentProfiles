import { constants, watch, writeSync } from 'node:fs';
import { open, stat } from 'node:fs/promises';
import { dirname } from 'node:path';
import { parseArgs } from 'node:util';

const usage = 'node wait-for.mjs [--file PATH [--change | --contains TEXT]] [--pid PID] [--timeout-ms 60000]';
const string = { type: 'string' };
const options = { file: string, change: { type: 'boolean' }, contains: string, pid: string, 'timeout-ms': string };

function positive(value) {
  return /^[1-9]\d*$/.test(value) && Number(value) <= 2147483647;
}

function parse() {
  const { values, tokens } = parseArgs({ options, tokens: true });
  const { file, change, contains, pid, 'timeout-ms': timeout = '60000' } = values;
  if (tokens.length !== Object.keys(values).length || (!file && !pid) || file === '' ||
      (!file && (change || contains)) || (change && contains) || contains === '' ||
      (pid !== undefined && !positive(pid)) || !positive(timeout)) throw new Error();
  return { file, change, marker: contains && Buffer.from(contains), pid: Number(pid), timeout: Number(timeout) };
}

let watcher, timer, probe, deadline;

// A standalone wait can finish during a scan. Don't wait for pending I/O or drain log events.
function finish(status, code = 0) {
  if (!code && performance.now() >= deadline) {
    status = 'timeout';
    code = 124;
  }
  watcher?.close();
  clearTimeout(timer);
  clearTimeout(probe);
  writeSync(2, status + '\n');
  process.exit(code);
}

function fail(error) {
  finish('error ' + (error.code || 'IO'), 1);
}

// Node has no exit event for an unrelated process. Signal zero only checks liveness.
function checkPid(pid, delay = 50) {
  try {
    process.kill(pid, 0);
  } catch (error) {
    if (error.code === 'ESRCH') finish('exited');
    if (error.code !== 'EPERM') fail(error);
  }
  probe = setTimeout(checkPid, delay, pid, Math.min(delay * 2, 1000));
}

async function snapshot(file) {
  try {
    const info = await stat(file, { bigint: true });
    if (!info.isFile()) finish('error NOT_FILE', 1);
    return info;
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
}

function sameFile(a, b) {
  return a?.dev === b?.dev && a?.ino === b?.ino;
}

function unchanged(a, b) {
  return sameFile(a, b) && a?.size === b?.size && a?.mtimeNs === b?.mtimeNs && a?.ctimeNs === b?.ctimeNs;
}

// Scan a finite snapshot. Overlap reads (including across appends) by one partial marker.
function scanner(file, marker) {
  const buffer = Buffer.allocUnsafe(65536 + marker.length);
  let previous;
  return async info => {
    if (!info) {
      previous = undefined;
      return;
    }
    if (unchanged(info, previous)) return;
    let handle;
    try {
      handle = await open(file, constants.O_RDONLY | constants.O_NONBLOCK);
      const current = await handle.stat({ bigint: true });
      if (!current.isFile()) finish('error NOT_FILE', 1);
      const append = sameFile(previous, current) && previous.size < current.size;
      let offset = append ? Math.max(0, Number(previous.size) - marker.length + 1) : 0;
      const end = Number(current.size);
      while (offset + marker.length <= end) {
        const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, end - offset), offset);
        if (buffer.subarray(0, bytesRead).includes(marker)) finish('matched');
        if (bytesRead < marker.length) break; // Truncated during this read.
        offset += bytesRead - marker.length + 1;
      }
      previous = current;
    } catch (error) {
      if (error.code !== 'ENOENT') throw error; // Rotated between stat and open.
      previous = undefined;
    } finally {
      await handle?.close();
    }
  };
}

async function waitForFile({ file, change, marker }) {
  const baseline = change && await snapshot(file);
  const scan = marker && scanner(file, marker);
  // Watch the directory across atomic renames. Arm before checking and coalesce
  // events during a scan into a single recheck, even when no filename is supplied.
  let event = Promise.withResolvers();
  watcher = watch(dirname(file), () => event.resolve()).on('error', fail);
  for (;;) {
    const info = await snapshot(file);
    if (change) {
      if (!unchanged(info, baseline)) finish('changed');
    } else if (scan) await scan(info);
    else if (info) finish('exists');
    await event.promise;
    event = Promise.withResolvers();
  }
}

let args;
try {
  args = parse();
} catch {
  finish(usage, 2);
}
deadline = performance.now() + args.timeout;
timer = setTimeout(finish, args.timeout, 'timeout', 124);
if (args.pid) checkPid(args.pid);
if (args.file) waitForFile(args).catch(fail);
