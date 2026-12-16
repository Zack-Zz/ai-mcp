import { describe, it, expect, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { runVerification } from '../src/workspaces/verification.js';

const config = (id: string, delay: number) => ({
  id,
  command: process.execPath,
  args: ['-e', `console.log(Date.now());setTimeout(()=>console.log(Date.now()),${delay})`],
  timeoutMs: 2000
});
vi.mock('../src/runtime/memory-pressure.js', () => ({ memoryPressure: async () => 'normal' }));

describe('shared verification capacity', () => {
  it('does not release its slot while an owned background descendant is active', async () => {
    const root = await mkdtemp(join(tmpdir(), 'bridge-descendant-'));
    try {
      const leader = {
        id: 'leader',
        command: process.execPath,
        args: [
          '-e',
          "require('child_process').spawn(process.execPath,['-e',\"setTimeout(()=>require('fs').writeFileSync('done','yes'),250)\"],{stdio:'ignore'}).unref()"
        ],
        timeoutMs: 2000
      };
      const follower = {
        id: 'follower',
        command: process.execPath,
        args: ['-e', "process.exit(require('fs').existsSync('done')?0:2)"],
        timeoutMs: 2000
      };
      const [first, second] = await Promise.all([
        runVerification(leader, root, 1000),
        runVerification(follower, root, 1000)
      ]);
      expect(first.exitCode).toBe(0);
      expect(second.exitCode).toBe(0);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
  it('does not accept a leader success if its descendant times out', async () => {
    const result = await runVerification(
      {
        id: 'background-timeout',
        command: process.execPath,
        args: [
          '-e',
          "require('child_process').spawn(process.execPath,['-e','setTimeout(()=>{},5000)'],{stdio:'ignore'}).unref()"
        ],
        timeoutMs: 100
      },
      process.cwd(),
      1000
    );
    expect(result.exitCode).toBeNull();
    expect(result.stderr).toContain('VERIFICATION_TIMEOUT');
  });
  it('rechecks admission after waiting and does not execute changed inputs', async () => {
    let changed = false;
    const head = runVerification(config('head', 100), process.cwd(), 1000);
    const guarded = runVerification(
      config('guarded', 10),
      process.cwd(),
      1000,
      undefined,
      async () => (changed ? 'INPUT_CHANGED' : undefined)
    );
    changed = true;
    const rejected = await guarded;
    expect(rejected.exitCode).toBe(1);
    expect(rejected.stdout).toBe('');
    expect(rejected.stderr).toContain('INPUT_CHANGED');
    await head;
  });
  it('serializes heavy verification requests from different tasks', async () => {
    const [first, second] = await Promise.all([
      runVerification(config('one', 100), process.cwd(), 1000),
      runVerification(config('two', 10), process.cwd(), 1000)
    ]);
    const timestamps = (text: string) => text.trim().split('\n').map(Number);
    expect(timestamps(second.stdout)[0]).toBeGreaterThanOrEqual(timestamps(first.stdout)[1]!);
  });
  it('cancels a queued verifier without spawning it', async () => {
    const controller = new AbortController();
    const first = runVerification(config('one', 120), process.cwd(), 1000);
    const pending = runVerification(config('two', 10), process.cwd(), 1000, controller.signal);
    const third = runVerification(config('three', 10), process.cwd(), 1000);
    controller.abort();
    const cancelled = await pending;
    expect(cancelled.stdout).toBe('');
    expect(cancelled.exitCode).toBeNull();
    expect(cancelled.stderr).toContain('VERIFICATION_CANCELLED');
    const [head, next] = await Promise.all([first, third]);
    expect(Number(next.stdout.trim().split('\n')[0])).toBeGreaterThanOrEqual(
      Number(head.stdout.trim().split('\n')[1])
    );
  });
});
