import { spawn } from 'node:child_process';
import type { ProjectConfig } from '../contracts/validation.js';
import type { VerificationRecord } from '../contracts/types.js';
import { BridgeError } from '../contracts/errors.js';
import { acquireVerificationLease, verificationGuardian } from './verification-lease.js';
export { verificationIdle } from './verification-lease.js';
import { memoryPressure } from '../runtime/memory-pressure.js';

export function selectedVerifications(config: ProjectConfig['verifications'], ids: string[]) {
  if (new Set(config.map((item) => item.id)).size !== config.length)
    throw new BridgeError('INVALID_VERIFICATION', 'Configured verification IDs must be unique');
  return ids.map((id) => {
    const command = config.find((item) => item.id === id);
    if (!command)
      throw new BridgeError(
        'UNKNOWN_VERIFICATION',
        'Task selected an unregistered verification ID'
      );
    return command;
  });
}
// All adapters and independent delivery checks in this process share one slot.
let verificationTail: Promise<void> = Promise.resolve();
let verificationQuarantine = false;

export async function runVerification(
  config: ProjectConfig['verifications'][number],
  cwd: string,
  maxBytes: number,
  signal?: AbortSignal,
  beforeStart?: () => Promise<string | undefined>,
  stateRoot?: string
): Promise<VerificationRecord> {
  let release!: () => void;
  const previous = verificationTail;
  verificationTail = new Promise<void>((resolve) => {
    release = resolve;
  });
  let abort!: () => void;
  const cancelled = new Promise<void>((resolve) => {
    abort = resolve;
  });
  signal?.addEventListener('abort', abort, { once: true });
  if (signal?.aborted) abort();
  try {
    await Promise.race([previous, cancelled]);
    if (signal?.aborted) {
      // Keep this queue position reserved until earlier commands have stopped.
      void previous.finally(release);
      return {
        id: config.id,
        command: config.command,
        args: [...config.args],
        exitCode: null,
        stdout: '',
        stderr: 'VERIFICATION_CANCELLED',
        signal: 'ABORTED',
        durationMs: 0
      };
    }
    try {
      if (verificationQuarantine && !stateRoot)
        return {
          id: config.id,
          command: config.command,
          args: [...config.args],
          exitCode: null,
          stdout: '',
          stderr: 'VERIFICATION_STOP_UNKNOWN: prior process group has not been confirmed stopped',
          durationMs: 0
        };
      const pressure = await memoryPressure();
      if (pressure === 'warning' || pressure === 'critical')
        return {
          id: config.id,
          command: config.command,
          args: [...config.args],
          exitCode: null,
          stdout: '',
          stderr: `MEMORY_PRESSURE_RETRY: ${pressure}; no command launched`,
          durationMs: 0
        };
      const blocked = await beforeStart?.();
      if (blocked)
        return {
          id: config.id,
          command: config.command,
          args: [...config.args],
          exitCode: 1,
          stdout: '',
          stderr: blocked,
          durationMs: 0
        };
      const lease = stateRoot ? await acquireVerificationLease(stateRoot) : undefined;
      if (stateRoot && !lease)
        return {
          id: config.id,
          command: config.command,
          args: [...config.args],
          exitCode: null,
          stdout: '',
          stderr: 'VERIFICATION_STOP_UNKNOWN: persisted process group still owns verification',
          durationMs: 0
        };
      return await executeVerification(config, cwd, maxBytes, signal, lease);
    } finally {
      release();
    }
  } finally {
    signal?.removeEventListener('abort', abort);
  }
}

async function executeVerification(
  config: ProjectConfig['verifications'][number],
  cwd: string,
  maxBytes: number,
  signal?: AbortSignal,
  lease?: { path: string; token: string }
): Promise<VerificationRecord> {
  const started = Date.now();
  if (signal?.aborted)
    return {
      id: config.id,
      command: config.command,
      args: [...config.args],
      exitCode: null,
      stdout: '',
      stderr: 'VERIFICATION_CANCELLED',
      signal: 'ABORTED',
      durationMs: 0
    };
  return new Promise((resolve) => {
    const child = spawn(
      lease ? process.execPath : config.command,
      lease
        ? [
            '-e',
            verificationGuardian,
            lease.path,
            lease.token,
            config.command,
            JSON.stringify(config.args),
            String(config.timeoutMs)
          ]
        : config.args,
      {
        cwd,
        shell: false,
        detached: process.platform !== 'win32',
        stdio: lease ? ['ignore', 'pipe', 'pipe', 'ipc'] : ['ignore', 'pipe', 'pipe']
      }
    );
    if (lease)
      child.once('message', (message) => {
        if (message === lease.token && !signal?.aborted && child.connected)
          child.send(lease.token, () => {});
        else if (child.connected) child.disconnect();
      });
    let stdout = Buffer.alloc(0);
    let stderr = Buffer.alloc(0);
    let total = 0;
    let truncated = false;
    let timedOut = false;
    let cancelled = false;
    let stopDeadline: number | undefined;
    let escalation: NodeJS.Timeout | undefined;
    const append = (target: 'stdout' | 'stderr', bytes: Buffer) => {
      const available = Math.max(0, maxBytes - total);
      const accepted = bytes.subarray(0, available);
      total += accepted.byteLength;
      truncated ||= accepted.byteLength < bytes.byteLength;
      if (target === 'stdout') stdout = Buffer.concat([stdout, accepted]);
      else stderr = Buffer.concat([stderr, accepted]);
    };
    child.stdout!.on('data', (bytes: Buffer) => append('stdout', bytes));
    child.stderr!.on('data', (bytes: Buffer) => append('stderr', bytes));
    let leaderClosed = false;
    const kill = (signal: NodeJS.Signals) => {
      if (leaderClosed && child.pid && process.platform !== 'win32') {
        try {
          process.kill(child.pid, 0);
          return;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ESRCH') return;
        }
      }
      try {
        if (process.platform !== 'win32' && child.pid) process.kill(-child.pid, signal);
        else child.kill(signal);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ESRCH') child.kill(signal);
      }
    };
    const stop = () => {
      if (stopDeadline !== undefined) return;
      stopDeadline = Date.now() + 1200;
      kill('SIGTERM');
      escalation = setTimeout(() => kill('SIGKILL'), 200);
    };
    const timeout = setTimeout(() => {
      timedOut = true;
      stop();
    }, config.timeoutMs);
    const abort = () => {
      cancelled = true;
      stop();
    };
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();
    child.once('error', () => append('stderr', Buffer.from('\nCOMMAND_SPAWN_FAILED')));
    child.once('close', (exitCode, childSignal) => {
      leaderClosed = true;
      void (async () => {
        let stopped = true;
        if (process.platform !== 'win32' && child.pid) {
          const absent = () => {
            try {
              process.kill(-child.pid!, 0);
              return false;
            } catch (error) {
              return (error as NodeJS.ErrnoException).code === 'ESRCH';
            }
          };
          // A successful leader can delegate to a quiet helper for the remainder
          // of the configured timeout. Only an explicit stop shortens the deadline.
          while (!absent() && Date.now() < (stopDeadline ?? started + config.timeoutMs + 1200))
            await new Promise<void>((done) => setTimeout(done, 25));
          stopped = absent();
          if (!stopped) verificationQuarantine = true;
        }
        clearTimeout(timeout);
        if (escalation) clearTimeout(escalation);
        signal?.removeEventListener('abort', abort);
        const suffix = `${timedOut ? '\nVERIFICATION_TIMEOUT' : ''}${cancelled ? '\nVERIFICATION_CANCELLED' : ''}${truncated ? '\nOUTPUT_TRUNCATED' : ''}${!stopped ? '\nVERIFICATION_STOP_UNKNOWN' : ''}`;
        resolve({
          id: config.id,
          command: config.command,
          args: [...config.args],
          exitCode: stopped && !timedOut && !cancelled ? exitCode : null,
          stdout: stdout.toString('utf8'),
          stderr: stderr.toString('utf8') + suffix,
          ...(childSignal ? { signal: childSignal } : {}),
          ...(!stopped ? { stopUnconfirmed: true } : {}),
          durationMs: Date.now() - started
        });
      })();
    });
  });
}
