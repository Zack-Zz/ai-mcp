import { it, expect, vi } from 'vitest';
import { DesktopWorkers, type Assignment } from '../src/application/desktop-workers.js';
import type { DeskTask } from '../src/application/desktop-actions.js';
import type { Caller } from '../src/contracts/validation.js';
const worker = { id: 'w', role: 'worker', sessionId: 's' } as Caller;
it('aborts a waiting take and does not claim a later task', async () => {
  let available = false;
  const claim = vi.fn();
  const workers = new DesktopWorkers({
    find: () =>
      available
        ? ({
            task: { taskId: 't', phase: 'ready', dependsOn: [] },
            team: { tasks: [] }
          } as unknown as Assignment)
        : undefined,
    claim,
    report: vi.fn()
  });
  const controller = new AbortController();
  const invoke = workers.dispatch.bind(workers) as (
    w: Caller,
    o: string,
    a: unknown,
    s?: AbortSignal
  ) => Promise<unknown>;
  const result = invoke(
    worker,
    'worker.take',
    { groupId: 'g', slot: 'Z', waitMs: 5000 },
    controller.signal
  ).catch((e) => e);
  controller.abort();
  const settled = await Promise.race([
    result,
    new Promise((r) => setTimeout(() => r({ code: 'still_waiting' }), 100))
  ]);
  available = true;
  workers.notify();
  workers.close();
  expect(settled).toMatchObject({ code: 'REQUEST_ABORTED' });
  expect(claim).not.toHaveBeenCalled();
});
it('retains a persisted claim when cancellation wins after admission', async () => {
  const controller = new AbortController();
  let claimed = false;
  const task = {
    taskId: 't',
    phase: 'queued',
    dependsOn: [],
    action: { actionId: 'a', marker: 'm', prompt: 'work' }
  } as unknown as DeskTask;
  const claim = vi.fn(async () => {
    claimed = true;
    controller.abort();
    return task;
  });
  const workers = new DesktopWorkers({
    find: () =>
      claimed
        ? undefined
        : ({ task: { ...task, phase: 'ready' }, team: { tasks: [] } } as unknown as Assignment),
    claim,
    report: vi.fn()
  });
  const invoke = workers.dispatch.bind(workers) as (
    w: Caller,
    o: string,
    a: unknown,
    s?: AbortSignal
  ) => Promise<unknown>;
  await expect(
    invoke(worker, 'worker.take', { groupId: 'g', slot: 'Z', waitMs: 0 }, controller.signal)
  ).rejects.toMatchObject({ code: 'REQUEST_ABORTED', executionDisposition: 'unknown' });
  expect(claim).toHaveBeenCalledTimes(1);
  expect(claimed).toBe(true);
  workers.close();
});

import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseConfig } from '../src/contracts/validation.js';
import { BridgeClient } from '../src/client/index.js';
import { serveRuntime } from '../src/runtime/ipc.js';
it('propagates client cancellation through authenticated IPC and removes the abandoned waiter', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'worker-abort-')));
  let available = false,
    entered = false;
  const claim = vi.fn();
  const workers = new DesktopWorkers({
    find: () =>
      available
        ? ({
            task: { taskId: 't', phase: 'ready', dependsOn: [] },
            team: { tasks: [] }
          } as unknown as Assignment)
        : undefined,
    claim,
    report: vi.fn()
  });
  const cfg = parseConfig({
    schemaVersion: 1,
    stateRoot: root,
    projects: [{ id: 'p', repoRoot: root }],
    engines: { codex: { command: 'fixture' } },
    clients: [worker]
  });
  const server = await serveRuntime(cfg, {
    application: {
      async dispatch(_caller, operation, args, signal) {
        entered = true;
        return workers.dispatch(worker, operation, args, signal);
      },
      async close() {
        workers.close();
      },
      async idle() {}
    }
  });
  try {
    const client = await BridgeClient.connect(cfg, { callerRef: 'w' });
    const controller = new AbortController();
    const pending = client
      .dispatch('worker.take', { groupId: 'g', slot: 'Z', waitMs: 5000 }, controller.signal)
      .catch((e) => e);
    await vi.waitFor(() => expect(entered).toBe(true));
    controller.abort();
    expect(await pending).toMatchObject({ code: 'REQUEST_ABORTED' });
    await new Promise((resolve) => setTimeout(resolve, 35));
    available = true;
    workers.notify();
    await new Promise((resolve) => setTimeout(resolve, 35));
    expect(claim).not.toHaveBeenCalled();
    const early = new AbortController();
    early.abort();
    await expect(
      client.dispatch('worker.take', { groupId: 'g', slot: 'Z', waitMs: 0 }, early.signal)
    ).rejects.toMatchObject({ code: 'REQUEST_ABORTED', executionDisposition: 'not_started' });
    expect(claim).not.toHaveBeenCalled();
  } finally {
    await server.close();
    await rm(root, { recursive: true, force: true });
  }
});

it('does not start a claim when an event is processed after the wait budget', async () => {
  vi.useFakeTimers();
  try {
    let ready = false;
    const claim = vi.fn().mockRejectedValue(new Error('late claim'));
    const workers = new DesktopWorkers({
      find: () =>
        ready
          ? ({
              task: { taskId: 't', phase: 'ready', dependsOn: [] },
              team: { tasks: [] }
            } as unknown as Assignment)
          : undefined,
      claim,
      report: vi.fn()
    });
    const done = workers
      .dispatch(worker, 'worker.take', { groupId: 'g', slot: 'Z', waitMs: 20 })
      .catch((e) => e.message);
    vi.setSystemTime(Date.now() + 21);
    ready = true;
    workers.notify();
    expect(await done).toMatchObject({ job: null });
    expect(claim).not.toHaveBeenCalled();
    workers.close();
  } finally {
    vi.useRealTimers();
  }
});
