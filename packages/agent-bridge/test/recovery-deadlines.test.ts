import { it, expect, vi } from 'vitest';
import { recoveringClient } from '../src/entrypoints/reconnect.js';
import { BridgeError } from '../src/contracts/errors.js';
it('subtracts elapsed time before replaying an acknowledged read after reconnect', async () => {
  vi.useFakeTimers();
  try {
    const fresh = { dispatch: vi.fn().mockResolvedValue({}) };
    const old = {
      dispatch: vi.fn(async () => {
        await new Promise((r) => setTimeout(r, 40));
        throw new BridgeError('RUNTIME_UNAVAILABLE', 'changed');
      })
    };
    const client = recoveringClient(
      old,
      async () => {
        await new Promise((r) => setTimeout(r, 10));
        return fresh;
      },
      'observer'
    );
    const pending = client.dispatch('desktop.wait-decision', { waitMs: 100 });
    await vi.advanceTimersByTimeAsync(50);
    await pending;
    expect(fresh.dispatch.mock.calls[0]?.[1]).toMatchObject({ waitMs: 50 });
  } finally {
    vi.useRealTimers();
  }
});
it('permits one immediate read at a zero timeout', async () => {
  const dispatch = vi.fn().mockResolvedValue({});
  const client = recoveringClient({ dispatch }, vi.fn(), 'observer', { deadline: Date.now() });
  await expect(client.dispatch('desktop.wait-decision', { waitMs: 0 })).resolves.toEqual({});
  expect(dispatch).toHaveBeenCalledTimes(1);
});
it('drains only unknown reports after lifecycle cancellation', async () => {
  const stop = new AbortController();
  stop.abort();
  const fresh = { dispatch: vi.fn().mockResolvedValue({}) };
  const initial = {
    dispatch: vi.fn().mockRejectedValue(new BridgeError('CONNECTION_CLOSED', 'lost'))
  };
  const client = recoveringClient(initial, async () => fresh, 'worker', { signal: stop.signal });
  await expect(
    client.dispatch('worker.report', { status: 'unknown', requestId: 'stable' })
  ).resolves.toEqual({});
  expect(fresh.dispatch).toHaveBeenCalledWith(
    'worker.report',
    {
      status: 'unknown',
      requestId: 'stable'
    },
    expect.any(AbortSignal)
  );
  await expect(client.dispatch('worker.take', { waitMs: 0 })).rejects.toThrow();
});

it('never retries a wait after its budget expires during reconnect', async () => {
  vi.useFakeTimers();
  try {
    const fresh = { dispatch: vi.fn() };
    const client = recoveringClient(
      { dispatch: vi.fn().mockRejectedValue(new BridgeError('RUNTIME_UNAVAILABLE', 'gone')) },
      async () => {
        await new Promise((r) => setTimeout(r, 101));
        return fresh;
      },
      'worker'
    );
    const pending = expect(client.dispatch('worker.take', { waitMs: 100 })).rejects.toMatchObject({
      code: 'CONNECTION_TIMEOUT'
    });
    await vi.advanceTimersByTimeAsync(101);
    await pending;
    expect(fresh.dispatch).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
  }
});
it('bounds an uncertain-report drain even when the transport never responds', async () => {
  vi.useFakeTimers();
  try {
    const stop = new AbortController();
    stop.abort();
    const client = recoveringClient({ dispatch: () => new Promise(() => {}) }, vi.fn(), 'worker', {
      signal: stop.signal
    });
    const pending = expect(
      client.dispatch('worker.report', { status: 'unknown', requestId: 'stable' })
    ).rejects.toMatchObject({ code: 'CONNECTION_TIMEOUT' });
    await vi.advanceTimersByTimeAsync(5000);
    await pending;
  } finally {
    vi.useRealTimers();
  }
});

it('finishes an already reserved receipt across reconnect after the wait deadline', async () => {
  const stop = new AbortController();
  stop.abort();
  const fresh = { dispatch: vi.fn().mockResolvedValue({ reserved: true }) };
  const client = recoveringClient(
    { dispatch: vi.fn().mockRejectedValue(new BridgeError('RUNTIME_UNAVAILABLE', 'restart')) },
    async () => fresh,
    'observer',
    { deadline: Date.now() - 100, signal: stop.signal }
  );
  const body = { status: 'queued', requestId: 'stable-receipt' };
  await expect(client.dispatch('desktop.delivery', body)).resolves.toEqual({ reserved: true });
  expect(fresh.dispatch).toHaveBeenCalledWith('desktop.delivery', body, expect.any(AbortSignal));
  await expect(client.dispatch('desktop.delivery', { status: 'dispatching' })).rejects.toThrow();
});

import { monitorDesktop } from '../src/entrypoints/desktop-monitor.js';
import type { BridgeConfig } from '../src/contracts/validation.js';
it('keeps follow alive across a restart spanning the end of the first long poll', async () => {
  vi.useFakeTimers();
  try {
    const fresh = {
      dispatch: vi.fn().mockResolvedValue({ groupId: 'g', complete: true, batch: null })
    };
    const stale = {
      dispatch: vi.fn(async () => {
        await new Promise((r) => setTimeout(r, 44900));
        throw new BridgeError('RUNTIME_STOPPING', 'restart');
      })
    };
    const client = recoveringClient(
      stale,
      async () => {
        await new Promise((r) => setTimeout(r, 200));
        return fresh;
      },
      'observer'
    );
    const emit = vi.fn();
    const done = monitorDesktop(
      'desktop.wake',
      { groupId: 'g', coordinatorSessionId: 's', follow: true },
      {} as BridgeConfig,
      client,
      emit
    ).catch((e) => e.code);
    await vi.advanceTimersByTimeAsync(91000);
    expect(await done).toBeUndefined();
    expect(emit).toHaveBeenCalledWith({ groupId: 'g', status: 'complete' });
    expect(fresh.dispatch).toHaveBeenCalledTimes(1);
  } finally {
    vi.useRealTimers();
  }
});
it('actually aborts a stalled transport at the drain deadline', async () => {
  vi.useFakeTimers();
  try {
    let aborted = false;
    const stop = new AbortController();
    stop.abort();
    const client = recoveringClient(
      {
        dispatch: (_op, _body, signal) =>
          new Promise(() => {
            signal?.addEventListener('abort', () => {
              aborted = true;
            });
          })
      },
      vi.fn(),
      'worker',
      { signal: stop.signal }
    );
    const done = client
      .dispatch('worker.report', { status: 'unknown', requestId: 's' })
      .catch((e) => e.code);
    await vi.advanceTimersByTimeAsync(5000);
    expect(await done).toBe('CONNECTION_TIMEOUT');
    expect(aborted).toBe(true);
  } finally {
    vi.useRealTimers();
  }
});
it('ends a stalled observer read within the lifetime of a finite monitor', async () => {
  vi.useFakeTimers();
  try {
    const client = recoveringClient(
      { dispatch: () => new Promise(() => {}) },
      vi.fn(),
      'observer',
      { deadline: Date.now() + 80 }
    );
    const emit = vi.fn();
    const done = monitorDesktop(
      'desktop.wake',
      { groupId: 'g', timeoutMs: 80 },
      {} as BridgeConfig,
      client,
      emit
    );
    await vi.advanceTimersByTimeAsync(81);
    expect(emit).toHaveBeenCalledWith({ groupId: 'g', status: 'timeout', acknowledged: false });
    await done;
  } finally {
    vi.useRealTimers();
  }
});
it('keeps the same uncertain report if shutdown occurs while it is already reconnecting', async () => {
  const stop = new AbortController();
  const old = {
    dispatch: vi.fn().mockRejectedValue(new BridgeError('CONNECTION_CLOSED', 'lost', 'unknown'))
  };
  const fresh = { dispatch: vi.fn().mockResolvedValue({ phase: 'unknown' }) };
  const client = recoveringClient(
    old,
    async () => {
      stop.abort();
      return fresh;
    },
    'worker',
    { signal: stop.signal }
  );
  const request = { status: 'unknown', requestId: 'one' };
  await expect(client.dispatch('worker.report', request)).resolves.toEqual({ phase: 'unknown' });
  expect(fresh.dispatch.mock.calls[0]?.[1]).toEqual(request);
});
it('reauthenticates immediate dashboard snapshots without turning them into long polls', async () => {
  const stale = {
    dispatch: vi.fn().mockRejectedValue(new BridgeError('RUNTIME_UNAVAILABLE', 'changed'))
  };
  const fresh = { dispatch: vi.fn().mockResolvedValue({ cursor: 42 }) };
  const client = recoveringClient(stale, async () => fresh, 'observer');
  await expect(client.dispatch('desktop.watch', { cursor: 0, waitMs: 0 })).resolves.toEqual({
    cursor: 42
  });
  expect(fresh.dispatch.mock.calls[0]?.[1]).toEqual({ cursor: 0, waitMs: 0 });
});
it('keeps an ambiguous second worker claim unknown even if its retry budget is gone', async () => {
  vi.useFakeTimers();
  try {
    const error = new BridgeError('CONNECTION_CLOSED', 'lost', 'unknown');
    const fresh = {
      dispatch: vi.fn(async () => {
        vi.setSystemTime(Date.now() + 101);
        throw error;
      })
    };
    const client = recoveringClient(
      { dispatch: vi.fn().mockRejectedValue(new BridgeError('RUNTIME_STOPPING', 'stop')) },
      async () => fresh,
      'worker'
    );
    await expect(client.dispatch('worker.take', { waitMs: 100 })).rejects.toBe(error);
    expect(fresh.dispatch).toHaveBeenCalledTimes(1);
  } finally {
    vi.useRealTimers();
  }
});
