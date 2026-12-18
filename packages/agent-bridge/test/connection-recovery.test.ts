import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { it, expect, vi } from 'vitest';
import { reconnectingObserver } from '../src/entrypoints/desktop-monitor.js';
import { BridgeError } from '../src/contracts/errors.js';
it('keeps following a stopping runtime through a failed reconnect', async () => {
  const initial = {
    dispatch: vi.fn().mockRejectedValue(new BridgeError('RUNTIME_STOPPING', 'closing'))
  };
  const resumed = { dispatch: vi.fn().mockResolvedValue({ complete: true }) };
  const connect = vi
    .fn()
    .mockRejectedValueOnce(new BridgeError('RUNTIME_UNAVAILABLE', 'starting'))
    .mockResolvedValue(resumed);
  const client = reconnectingObserver(initial, connect);
  expect(await client.dispatch('desktop.wait-decision', { waitMs: 2000 })).toEqual({
    complete: true
  });
  expect(connect).toHaveBeenCalledTimes(2);
});
import { recoveringClient } from '../src/entrypoints/reconnect.js';
it('reconnects a surviving worker before its next request without replaying an uncertain take', async () => {
  const failure = new BridgeError('CONNECTION_CLOSED', 'lost', 'unknown');
  const old = { dispatch: vi.fn().mockRejectedValue(failure) },
    fresh = { dispatch: vi.fn().mockResolvedValue({ job: null }) };
  const client = recoveringClient(old, async () => fresh, 'worker');
  await expect(client.dispatch('worker.take', {})).rejects.toBe(failure);
  expect(fresh.dispatch).not.toHaveBeenCalled();
  expect(await client.dispatch('worker.take', {})).toEqual({ job: null });
});
it('renews a rejected runtime identity and preserves report idempotency arguments', async () => {
  const body = { requestId: 'same', actionId: 'act' };
  const fresh = { dispatch: vi.fn().mockResolvedValue({ phase: 'running' }) };
  const client = recoveringClient(
    {
      dispatch: vi
        .fn()
        .mockRejectedValue(new BridgeError('RUNTIME_UNAVAILABLE', 'changed', 'unknown'))
    },
    async () => fresh,
    'worker'
  );
  expect(await client.dispatch('worker.report', body)).toEqual({ phase: 'running' });
  expect(fresh.dispatch).toHaveBeenCalledWith('worker.report', body);
});
it('ends recovery at its deadline and lets cancellation interrupt backoff', async () => {
  const failure = new BridgeError('RUNTIME_UNAVAILABLE', 'absent');
  const abort = new AbortController();
  const client = recoveringClient(
    {
      dispatch: async () => {
        throw failure;
      }
    },
    async () => {
      abort.abort();
      throw failure;
    },
    'observer',
    { signal: abort.signal }
  );
  await expect(client.dispatch('desktop.watch', {})).rejects.toThrow();
  const deadline = recoveringClient({ dispatch: vi.fn() }, vi.fn(), 'observer', {
    deadline: Date.now() - 1
  });
  await expect(deadline.dispatch('desktop.watch', {})).rejects.toMatchObject({
    code: 'CONNECTION_TIMEOUT'
  });
});
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { BridgeClient } from '../src/client/index.js';
import { parseConfig } from '../src/contracts/validation.js';
import { serveRuntime } from '../src/runtime/ipc.js';
it('keeps the same worker adapter across a real authenticated runtime replacement', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'bridge-reconnect-')));
  const cfg = parseConfig({
    schemaVersion: 1,
    stateRoot: root,
    projects: [{ id: 'p', repoRoot: root }],
    engines: { codex: { command: 'fixture' } },
    clients: [{ id: 'w', role: 'worker', sessionId: 's', projectIds: ['p'] }]
  });
  let generation = 0;
  const app = () => ({
    dispatch: async () => ({ generation }),
    close: async () => {},
    idle: async () => {}
  });
  let server = await serveRuntime(cfg, { application: app() });
  try {
    const first = await BridgeClient.connect(cfg, { callerRef: 'w' });
    const client = recoveringClient(
      first,
      () => BridgeClient.connect(cfg, { callerRef: 'w' }),
      'worker'
    );
    expect(await client.dispatch('worker.take', {})).toEqual({ generation: 0 });
    await server.close();
    generation++;
    server = await serveRuntime(cfg, { application: app() });
    expect(await client.dispatch('worker.take', {})).toEqual({ generation: 1 });
  } finally {
    await server.close();
    await rm(root, { recursive: true, force: true });
  }
});

it('renews before a rejected reservation but does not replay an ambiguous queue write', async () => {
  const client = { dispatch: vi.fn().mockResolvedValue({ reserved: true }) };
  const fresh = vi.fn().mockResolvedValue(client);
  const old = { dispatch: vi.fn().mockRejectedValue(new BridgeError('RUNTIME_STOPPING', 'stop')) };
  const observer = reconnectingObserver(old, fresh);
  const request = { status: 'dispatching', requestId: 'same', notificationId: 'fixed' };
  await expect(observer.dispatch('desktop.delivery', request)).resolves.toMatchObject({
    reserved: true
  });
  expect(client.dispatch).toHaveBeenCalledTimes(1);
  expect(client.dispatch.mock.calls[0]?.[1]).toEqual(request);
  client.dispatch.mockRejectedValueOnce(
    new BridgeError('CONNECTION_CLOSED', 'ambiguous', 'unknown')
  );
  await expect(observer.dispatch('desktop.delivery', request)).rejects.toMatchObject({
    executionDisposition: 'unknown'
  });
  expect(client.dispatch).toHaveBeenCalledTimes(2);
});
it('bounds backoff by the original wake deadline even while the service is offline', async () => {
  vi.useFakeTimers();
  try {
    const old = {
      dispatch: vi.fn().mockRejectedValue(new BridgeError('RUNTIME_STOPPING', 'stopping'))
    };
    const reconnect = vi
      .fn()
      .mockRejectedValue(new BridgeError('RUNTIME_UNAVAILABLE', 'not ready'));
    const observer = reconnectingObserver(old, reconnect, { deadline: Date.now() + 25 });
    const pending = observer.dispatch('desktop.wait-decision', { waitMs: 25 }).catch((e) => e.code);
    await vi.advanceTimersByTimeAsync(30);
    expect(vi.getTimerCount()).toBe(0);
    expect(await pending).toBe('CONNECTION_TIMEOUT');
  } finally {
    vi.useRealTimers();
  }
});
it('expires during an in-flight reconnect even when the handshake has not returned', async () => {
  let resolve!: (c: { dispatch: ReturnType<typeof vi.fn> }) => void;
  const slow = new Promise<{ dispatch: ReturnType<typeof vi.fn> }>((r) => {
    resolve = r;
  });
  const fresh = { dispatch: vi.fn() };
  const client = reconnectingObserver(
    { dispatch: vi.fn().mockRejectedValue(new BridgeError('RUNTIME_STOPPING', 'closing')) },
    () => slow,
    { deadline: Date.now() + 60 }
  );
  const result = await Promise.race([
    client.dispatch('desktop.wait-decision', {}).catch((e) => e.code),
    new Promise((r) => setTimeout(() => r('still waiting'), 220))
  ]);
  resolve(fresh);
  expect(result).toBe('CONNECTION_TIMEOUT');
  expect(fresh.dispatch).not.toHaveBeenCalled();
});
it('persists an in-flight queue receipt even when the wait deadline elapsed during delivery', async () => {
  const dispatch = vi.fn().mockResolvedValue({ status: 'queued' });
  const observer = reconnectingObserver({ dispatch }, vi.fn(), { deadline: Date.now() - 1 });
  await expect(
    observer.dispatch('desktop.delivery', { status: 'queued', requestId: 'final' })
  ).resolves.toMatchObject({ status: 'queued' });
  expect(dispatch).toHaveBeenCalledTimes(1);
});
