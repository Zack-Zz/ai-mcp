import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it, expect, vi } from 'vitest';
import { verificationGuardian } from '../src/workspaces/verification-lease.js';
import { runVerification } from '../src/workspaces/verification.js';
vi.mock('../src/runtime/memory-pressure.js', () => ({ memoryPressure: async () => 'normal' }));

describe('durable verification lease', () => {
  it('a fresh module refuses a command while an earlier detached group remains alive', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'bridge-lease-'));
    const marker = join(dir, 'started');
    const state = join(dir, 'state');
    const first = runVerification(
      {
        id: 'first',
        command: process.execPath,
        args: [
          '-e',
          `require('fs').writeFileSync(${JSON.stringify(marker)},'yes');setTimeout(()=>{},800)`
        ],
        timeoutMs: 3000
      },
      dir,
      1024,
      undefined,
      undefined,
      state
    );
    await vi.waitFor(async () => expect(await readFile(marker, 'utf8')).toBe('yes'), {
      timeout: 3000,
      interval: 10
    });
    vi.resetModules();
    const fresh = await import('../src/workspaces/verification.js');
    const second = await fresh.runVerification(
      {
        id: 'second',
        command: process.execPath,
        args: ['-e', "console.log('BAD')"],
        timeoutMs: 1000
      },
      dir,
      1024,
      undefined,
      undefined,
      state
    );
    expect(second.stdout).toBe('');
    expect(second.stderr).toContain('VERIFICATION_STOP_UNKNOWN');
    await first;
    expect(await fresh.verificationIdle(state)).toBe(true);
    await rm(dir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });
  it('survives a real SIGKILL of the coordinating process and recovers after the silent command ends', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'bridge-crash-'));
    const marker = join(dir, 'running');
    const state = join(dir, 'state');
    const worker = join(dir, 'worker.mjs');
    const moduleUrl = new URL('../src/workspaces/verification.ts', import.meta.url).href;
    const pressureFixture = new URL('./fixtures/normal-memory.mjs', import.meta.url).href;
    await writeFile(
      worker,
      `import {runVerification} from ${JSON.stringify(moduleUrl)}; await runVerification({id:'crash',command:process.execPath,args:['-e',${JSON.stringify(`require('fs').writeFileSync(${JSON.stringify(marker)},'yes');setTimeout(()=>{},1200)`)}],timeoutMs:4000},${JSON.stringify(dir)},1024,undefined,undefined,${JSON.stringify(state)});`
    );
    const child = spawn(
      process.execPath,
      ['--import', 'tsx', '--import', pressureFixture, worker],
      { stdio: 'ignore' }
    );
    try {
      const deadline = Date.now() + 4000;
      while (!(await readFile(marker, 'utf8').catch(() => '')) && Date.now() < deadline)
        await new Promise((r) => setTimeout(r, 10));
      expect(await readFile(marker, 'utf8')).toBe('yes');
      child.kill('SIGKILL');
      await new Promise<void>((resolve) => child.once('exit', () => resolve()));
      const fresh = await import('../src/workspaces/verification.js');
      expect(await fresh.verificationIdle(state)).toBe(false);
      const result = await fresh.runVerification(
        {
          id: 'blocked',
          command: process.execPath,
          args: ['-e', "console.log('BAD')"],
          timeoutMs: 1000
        },
        dir,
        1024,
        undefined,
        undefined,
        state
      );
      expect(result.stderr).toContain('VERIFICATION_STOP_UNKNOWN');
      expect(result.stdout).toBe('');
      await new Promise((r) => setTimeout(r, 1500));
      expect(await fresh.verificationIdle(state)).toBe(true);
    } finally {
      child.kill('SIGKILL');
      await rm(dir, { recursive: true, force: true });
    }
  });
  it('a spawn failure and pre-launch cancellation do not strand a lease', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'bridge-spawn-'));
    const state = join(dir, 'state');
    const config = { id: 'missing', command: join(dir, 'missing'), args: [], timeoutMs: 1000 };
    const failed = await runVerification(config, dir, 1024, undefined, undefined, state);
    expect(failed.stderr).toContain('COMMAND_SPAWN_FAILED');
    const { verificationIdle } = await import('../src/workspaces/verification.js');
    expect(await verificationIdle(state)).toBe(true);
    const abort = new AbortController();
    abort.abort();
    const cancelled = await runVerification(config, dir, 1024, abort.signal, undefined, state);
    expect(cancelled.signal).toBe('ABORTED');
    expect(await verificationIdle(state)).toBe(true);
    await rm(dir, { recursive: true, force: true });
  });
  it('a guardian delayed until its parent disconnects cannot start the configured command', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'bridge-grant-'));
    const state = join(dir, 'state');
    await mkdir(state);
    const marker = join(dir, 'bad');
    const child = spawn(
      process.execPath,
      [
        '-e',
        `setTimeout(()=>{${verificationGuardian}},150)`,
        join(state, 'verification-lease'),
        'nonce',
        process.execPath,
        JSON.stringify(['-e', `require('fs').writeFileSync(${JSON.stringify(marker)},'bad')`]),
        '2000'
      ],
      { detached: true, stdio: ['ignore', 'ignore', 'ignore', 'ipc'] }
    );
    child.disconnect();
    await new Promise<void>((r) => child.once('exit', () => r()));
    expect(await readFile(marker, 'utf8').catch(() => 'absent')).toBe('absent');
    await rm(dir, { recursive: true, force: true });
  });
  it('serializes concurrent idle inspections and admission after an old lease ends', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'bridge-idle-'));
    const state = join(dir, 'state');
    const config = { id: 'short', command: process.execPath, args: ['-e', ''], timeoutMs: 1000 };
    await runVerification(config, dir, 1024, undefined, undefined, state);
    const fresh = await import('../src/workspaces/verification-lease.js');
    const results = await Promise.all(
      Array.from({ length: 30 }, (_, i) =>
        i % 2 ? fresh.verificationIdle(state) : fresh.acquireVerificationLease(state)
      )
    );
    expect(results.every(Boolean)).toBe(true);
    expect(await fresh.verificationIdle(state)).toBe(true);
    const next = await runVerification(config, dir, 1024, undefined, undefined, state);
    expect(next.exitCode).toBe(0);
    await rm(dir, { recursive: true, force: true });
  });
});

it('waits for a legitimate background check longer than the cancellation grace period', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'bridge-subcheck-'));
  try {
    const result = await runVerification(
      {
        id: 'slow-child',
        command: process.execPath,
        args: [
          '-e',
          "require('child_process').spawn(process.execPath,['-e','setTimeout(()=>{},1600)'],{stdio:'ignore'}).unref()"
        ],
        timeoutMs: 3500
      },
      dir,
      1024,
      undefined,
      undefined,
      join(dir, 'state')
    );
    expect(result.exitCode).toBe(0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it('keeps the timeout on a silent descendant after both wrapper exit and Bridge SIGKILL', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'bridge-orphan-timeout-'));
  const marker = join(dir, 'running');
  const state = join(dir, 'state');
  const worker = join(dir, 'worker.mjs');
  const moduleUrl = new URL('../src/workspaces/verification.ts', import.meta.url).href;
  const fixture = new URL('./fixtures/normal-memory.mjs', import.meta.url).href;
  const descendant =
    "require('fs').writeFileSync(" + JSON.stringify(marker) + ",'running');setTimeout(()=>{},3500)";
  const wrapper =
    "require('child_process').spawn(process.execPath,['-e'," +
    JSON.stringify(descendant) +
    "],{stdio:'ignore'}).unref()";
  const cmd = { id: 'wrapper', command: process.execPath, args: ['-e', wrapper], timeoutMs: 950 };
  await writeFile(
    worker,
    'import {runVerification} from ' +
      JSON.stringify(moduleUrl) +
      '; await runVerification(' +
      JSON.stringify(cmd) +
      ',' +
      JSON.stringify(dir) +
      ',1024,undefined,undefined,' +
      JSON.stringify(state) +
      ')'
  );
  const child = spawn(process.execPath, ['--import', 'tsx', '--import', fixture, worker], {
    stdio: 'ignore'
  });
  try {
    await vi.waitFor(async () => expect(await readFile(marker, 'utf8')).toBe('running'), {
      timeout: 2200,
      interval: 10
    });
    await new Promise((r) => setTimeout(r, 120));
    const exited = new Promise((resolve) => child.once('exit', resolve));
    expect(child.kill('SIGKILL')).toBe(true);
    await exited;
    const { verificationIdle } = await import('../src/workspaces/verification.js');
    expect(await verificationIdle(state)).toBe(false);
    await vi.waitFor(async () => expect(await verificationIdle(state)).toBe(true), {
      timeout: 1800,
      interval: 50
    });
  } finally {
    if (child.exitCode === null && !child.signalCode) child.kill('SIGKILL');
    await rm(dir, { recursive: true, force: true });
  }
});
