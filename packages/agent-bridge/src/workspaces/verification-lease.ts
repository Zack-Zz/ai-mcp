import { mkdir, readFile, rename, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

function absent(pid: number, group = false) {
  try {
    process.kill(group ? -pid : pid, 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ESRCH';
  }
}

// Only absence permits recovery. We never signal a persisted PID, so PID reuse
// can delay recovery but cannot terminate an unrelated process.
async function inspectLease(stateRoot: string): Promise<boolean> {
  const path = join(stateRoot, 'verification-lease');
  try {
    const record = JSON.parse(await readFile(join(path, 'owner.json'), 'utf8')) as {
      token: string;
      pid?: number;
    };
    if (!Number.isSafeInteger(record.pid) || record.pid! <= 0) return false;
    if (!absent(record.pid!, process.platform !== 'win32')) return false;
    // The runtime lock permits one owner per stateRoot. Its verification queue
    // serializes recovery and admission. A completed guardian cannot write again.
    const tombstone = `${path}.finished-${randomUUID()}`;
    await rename(path, tombstone);
    await rm(tombstone, { recursive: true, force: true });
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      try {
        await stat(path);
        return false;
      } catch (pendingError) {
        return (pendingError as NodeJS.ErrnoException).code === 'ENOENT';
      }
    }
    return false;
  }
}

const leaseTails = new Map<string, Promise<unknown>>();
function serializeLease<T>(stateRoot: string, operation: () => Promise<T>): Promise<T> {
  const previous = leaseTails.get(stateRoot) ?? Promise.resolve();
  const next = previous.then(operation, operation);
  leaseTails.set(stateRoot, next);
  void next
    .finally(() => {
      if (leaseTails.get(stateRoot) === next) leaseTails.delete(stateRoot);
    })
    .catch(() => {});
  return next;
}

export async function verificationIdle(stateRoot: string): Promise<boolean> {
  return serializeLease(stateRoot, () => inspectLease(stateRoot));
}

export async function acquireVerificationLease(
  stateRoot: string
): Promise<{ path: string; token: string } | undefined> {
  return serializeLease(stateRoot, async () => {
    await mkdir(stateRoot, { recursive: true, mode: 0o700 });
    if (!(await inspectLease(stateRoot))) return undefined;
    return { path: join(stateRoot, 'verification-lease'), token: randomUUID() };
  });
}

// This source is embedded in the bundle. The guardian persists its process-group
// identity before spawning any configured command, including after Bridge dies.
// The completed nonempty directory is published atomically. An unpublished
// staging directory never authorizes execution and cannot block later admission.
export const verificationGuardian = String.raw`
if (!process.connected) process.exit(0);
let authorized = false;
process.on('disconnect',()=>{ if (!authorized) process.exit(0); });
const fs = require('node:fs');
const cp = require('node:child_process');
const [path, token, command, rawArgs, timeoutMs] = process.argv.slice(1);
const staging = path + '.preparing-' + token;
fs.mkdirSync(staging, {mode:0o700});
const owner = staging + '/owner.json';
const fd = fs.openSync(owner, 'wx', 0o600);
fs.writeFileSync(fd, JSON.stringify({token, pid:process.pid}));
fs.fsyncSync(fd); fs.closeSync(fd);
const dir = fs.openSync(staging, 'r'); fs.fsyncSync(dir); fs.closeSync(dir);
try { fs.renameSync(staging,path); } catch { fs.rmSync(staging,{recursive:true,force:true}); console.error('VERIFICATION_LEASE_BUSY'); process.exit(75); }
const parent = fs.openSync(require('node:path').dirname(path), 'r'); fs.fsyncSync(parent); fs.closeSync(parent);
process.once('message', message => {
  if (message !== token || !process.connected) process.exit(1);
  authorized = true;
  process.disconnect();
  process.on('SIGTERM', () => {});
  const timer = setTimeout(() => {
    try { process.kill(-process.pid, 'SIGTERM'); } catch {}
    setTimeout(() => { try { process.kill(-process.pid, 'SIGKILL'); } catch {} }, 200);
  }, Number(timeoutMs));

  // Keep the group leader alive while a wrapper's silent helpers still run.
  // Query only the owned group. The watcher never acts on a persisted PID.
  function drain(delay) {
    const result = cp.spawnSync('/bin/ps', ['-g',String(process.pid),'-o','pid=,pgid='],
      {encoding:'utf8',timeout:500,maxBuffer:1024*1024});
    const members = result.stdout?.trim().split('\n').map(row=>row.trim().split(/\s+/).map(Number)) ?? [];
    const owned = members.filter(([,group])=>group===process.pid);
    if (result.status!==0 || !owned.some(([pid])=>pid===process.pid)) {
      // The Bridge still checks group absence independently. Never infer that
      // helpers stopped from the absence of ps permission.
      clearTimeout(timer);
      return;
    }
    if (owned.some(([pid])=>pid!==process.pid && pid!==result.pid)) {
      setTimeout(()=>drain(Math.min(delay*2,500)),delay);
    } else clearTimeout(timer);
  }
  const child = cp.spawn(command, JSON.parse(rawArgs), {stdio:['ignore','inherit','inherit'], shell:false});
  child.once('error', () => {
    console.error('COMMAND_SPAWN_FAILED');
    clearTimeout(timer);
    process.exitCode=1;
  });
  child.once('exit', code => {
    process.exitCode=code ?? 1;
    drain(25);
  });
});
process.send(token);
`;
