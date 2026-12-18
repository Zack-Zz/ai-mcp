import { tmpdir } from 'node:os';
import { realpath } from 'node:fs/promises';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { monitorDesktop } from '../src/entrypoints/desktop-monitor.js';
import type { BridgeConfig } from '../src/contracts/validation.js';
import { BridgeError } from '../src/contracts/errors.js';
import { deliverCodex } from '../src/wake/index.js';
import { startDashboard } from '../src/dashboard/index.js';
vi.mock('../src/wake/index.js', () => ({ deliverCodex: vi.fn() }));
vi.mock('../src/dashboard/index.js', () => ({ startDashboard: vi.fn() }));
let root: string;
beforeEach(async () => {
  root = await realpath(
    await mkdtemp(join(process.platform === 'darwin' ? '/private/tmp' : tmpdir(), 'monitor-tests-'))
  );
  vi.mocked(deliverCodex).mockResolvedValue({ turnId: 'turn-1' });
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
  await rm(root, { recursive: true, force: true });
});
const args = { groupId: 'g', coordinatorSessionId: 's', socket: '/private/fake', timeoutMs: 0 };
const response = { groupId: 'g', batch: { batchId: 'batch-1' } };
function config() {
  return { stateRoot: root } as BridgeConfig;
}
describe('event monitor delivery receipts', () => {
  it('submits one tool event and treats later delivery attempts as reserved', async () => {
    const dispatch = vi.fn().mockResolvedValue(response),
      emit = vi.fn();
    await monitorDesktop('desktop.wake', args, config(), { dispatch }, emit);
    await monitorDesktop('desktop.wake', args, config(), { dispatch }, emit);
    expect(deliverCodex).toHaveBeenCalledTimes(1);
    expect(emit.mock.calls[0]![0]).toMatchObject({
      status: 'submitted',
      acknowledged: false,
      turnId: 'turn-1'
    });
    expect(emit.mock.calls[1]![0]).toMatchObject({
      status: 'already-reserved',
      acknowledged: false
    });
    expect(dispatch.mock.calls.every((c) => c[0] === 'desktop.wait-decision')).toBe(true);
  });
  it('returns bounded timeout without invoking a model when no decision exists', async () => {
    const emit = vi.fn(),
      dispatch = vi.fn().mockResolvedValue({ groupId: 'g', batch: null });
    await monitorDesktop('desktop.wake', args, config(), { dispatch }, emit);
    expect(emit).toHaveBeenCalledWith({ groupId: 'g', status: 'timeout', acknowledged: false });
    expect(deliverCodex).not.toHaveBeenCalled();
  });
  it('keeps the receipt reserved after uncertain delivery', async () => {
    vi.mocked(deliverCodex).mockRejectedValueOnce(
      new BridgeError('WAKE_DELIVERY_FAILED', 'unknown', 'unknown')
    );
    const dispatch = vi.fn().mockResolvedValue(response),
      emit = vi.fn();
    await expect(
      monitorDesktop('desktop.wake', args, config(), { dispatch }, emit)
    ).rejects.toMatchObject({ executionDisposition: 'unknown' });
    await monitorDesktop('desktop.wake', args, config(), { dispatch }, emit);
    expect(deliverCodex).toHaveBeenCalledTimes(1);
    expect(emit).toHaveBeenCalledWith(expect.objectContaining({ status: 'already-reserved' }));
  });
  it('allows retry after a confirmed unsent failure', async () => {
    vi.mocked(deliverCodex).mockRejectedValueOnce(
      new BridgeError('WAKE_UNAVAILABLE', 'not loaded', 'not_started')
    );
    const dispatch = vi.fn().mockResolvedValue(response);
    await expect(
      monitorDesktop('desktop.wake', args, config(), { dispatch }, vi.fn())
    ).rejects.toMatchObject({ executionDisposition: 'not_started' });
    expect(await readdir(join(root, 'wake'))).toHaveLength(0);
    await monitorDesktop('desktop.wake', args, config(), { dispatch }, vi.fn());
    expect(deliverCodex).toHaveBeenCalledTimes(2);
  });
  it('rejects mismatched group and denied access before creating delivery receipts', async () => {
    await expect(
      monitorDesktop(
        'desktop.wake',
        args,
        config(),
        { dispatch: vi.fn().mockResolvedValue({ ...response, groupId: 'wrong' }) },
        vi.fn()
      )
    ).rejects.toMatchObject({ code: 'PROTOCOL_ERROR' });
    await expect(
      monitorDesktop(
        'desktop.wake',
        args,
        config(),
        { dispatch: vi.fn().mockRejectedValue(new BridgeError('POLICY_DENIED', 'denied')) },
        vi.fn()
      )
    ).rejects.toMatchObject({ code: 'POLICY_DENIED' });
    expect(deliverCodex).not.toHaveBeenCalled();
  });
  it('rejects a mismatched group on the receipt recheck', async () => {
    const dispatch = vi
      .fn()
      .mockResolvedValueOnce(response)
      .mockResolvedValueOnce({ ...response, groupId: 'wrong' });
    await expect(
      monitorDesktop('desktop.wake', args, config(), { dispatch }, vi.fn())
    ).rejects.toMatchObject({ code: 'PROTOCOL_ERROR' });
    expect(deliverCodex).not.toHaveBeenCalled();
  });
  it('does not deliver a batch that changed while acquiring the receipt', async () => {
    const dispatch = vi
        .fn()
        .mockResolvedValueOnce(response)
        .mockResolvedValueOnce({ groupId: 'g', batch: null }),
      emit = vi.fn();
    await monitorDesktop('desktop.wake', args, config(), { dispatch }, emit);
    expect(deliverCodex).not.toHaveBeenCalled();
    expect(await readdir(join(root, 'wake'))).toHaveLength(0);
  });
});
describe('dashboard process lifecycle', () => {
  it('emits its URL and closes its observer on a shutdown signal', async () => {
    const close = vi.fn().mockResolvedValue(undefined);
    let read: ((cursor?: number) => Promise<unknown>) | undefined;
    vi.mocked(startDashboard).mockImplementation(async (opts) => {
      read = opts.read;
      return { url: 'http://127.0.0.1:9876/#observer', close };
    });
    const dispatch = vi.fn().mockResolvedValue(response),
      emit = vi.fn(),
      old = process.listeners('SIGTERM');
    const work = monitorDesktop(
      'desktop.dashboard',
      { ...args, port: 9876 },
      config(),
      { dispatch },
      emit
    );
    await vi.waitFor(() => expect(emit).toHaveBeenCalled());
    await read!();
    await read!(2);
    expect(dispatch.mock.calls).toEqual([
      [
        'desktop.watch',
        { groupId: 'g', coordinatorSessionId: 's', resources: true, cursor: 0, waitMs: 0 }
      ],
      [
        'desktop.watch',
        { groupId: 'g', coordinatorSessionId: 's', resources: true, cursor: 2, waitMs: 5000 }
      ]
    ]);
    const stop = process.listeners('SIGTERM').find((f) => !old.includes(f))!;
    stop('SIGTERM');
    await work;
    expect(close).toHaveBeenCalledOnce();
    expect(process.listeners('SIGTERM')).toEqual(old);
  });
  it('does not emit an accessible page when dashboard authorization fails', async () => {
    vi.mocked(startDashboard).mockRejectedValueOnce(
      new BridgeError('POLICY_DENIED', 'unbound group')
    );
    const emit = vi.fn();
    await expect(
      monitorDesktop('desktop.dashboard', args, config(), { dispatch: vi.fn() }, emit)
    ).rejects.toMatchObject({ code: 'POLICY_DENIED' });
    expect(emit).not.toHaveBeenCalled();
  });
});

it('does not leave an unsent reservation while validating the batch', async () => {
  const dispatch = vi
    .fn()
    .mockResolvedValueOnce(response)
    .mockRejectedValueOnce(Error('connection failed before delivery'));
  await expect(
    monitorDesktop('desktop.wake', args, config(), { dispatch }, vi.fn())
  ).rejects.toThrow();
  expect(await readdir(join(root, 'wake')).catch(() => [])).toHaveLength(0);
  await monitorDesktop(
    'desktop.wake',
    args,
    config(),
    { dispatch: vi.fn().mockResolvedValue(response) },
    vi.fn()
  );
  expect(deliverCodex).toHaveBeenCalledOnce();
});

it('can follow successive batches without polling the model or consuming any ack', async () => {
  const pages = [response, { groupId: 'g', batch: { batchId: 'batch-2' } }];
  const emit = vi.fn();
  const dispatch = vi.fn(async (_op: string, input: unknown) => {
    const request = input as { afterBatchId?: string };
    const view =
      request.afterBatchId === 'batch-1'
        ? pages[1]
        : request.afterBatchId === 'batch-2'
          ? { groupId: 'g', batch: null, complete: true }
          : undefined;
    if (view) current = view;
    return current;
  });
  let current: unknown = response;
  await monitorDesktop(
    'desktop.wake',
    { ...args, follow: true, timeoutMs: 2000 },
    config(),
    { dispatch },
    emit
  );
  expect(deliverCodex).toHaveBeenCalledTimes(2);
  expect(emit.mock.calls.map((r) => r[0].status)).toEqual(['submitted', 'submitted', 'complete']);
});

it('continues following when another result arrives inside the final reserve callback', async () => {
  const merged = { groupId: 'g', batch: { batchId: 'both' } };
  let reads = 0;
  const dispatch = vi.fn(async (_o: string, input: unknown) => {
    if ((input as { afterBatchId?: string }).afterBatchId === 'both')
      return { groupId: 'g', batch: null, complete: true };
    return ++reads <= 2 ? response : merged;
  });
  vi.mocked(deliverCodex).mockImplementation(async (_s, _t, _g, _b, claim) => {
    if (!(await claim!()))
      throw new BridgeError('WAKE_DELIVERY_FAILED', 'batch changed', 'not_started');
    return { turnId: 'real' };
  });
  const emit = vi.fn();
  await monitorDesktop(
    'desktop.wake',
    { ...args, follow: true, timeoutMs: 2000 },
    config(),
    { dispatch },
    emit
  );
  expect(emit.mock.calls.map((r) => r[0].status)).toEqual(['submitted', 'complete']);
  expect(emit.mock.calls[0]![0].batchId).toBe('both');
});
it('returns only the actionable batch to the waiting host without a second model call', async () => {
  const emit = vi.fn();
  const dispatch = vi
    .fn()
    .mockResolvedValueOnce({ groupId: 'g', batch: null })
    .mockResolvedValue(response);
  await monitorDesktop(
    'desktop.listen',
    { ...args, timeoutMs: 2000 },
    config(),
    { dispatch },
    emit
  );
  expect(emit).toHaveBeenCalledWith(response);
  expect(deliverCodex).not.toHaveBeenCalled();
});

it('releases late journal reservations after the socket gave up before any turn was sent', async () => {
  const receipts: string[] = [];
  const dispatch = vi.fn(async (operation: string, request: unknown) => {
    if (operation === 'desktop.wait-decision')
      return { groupId: 'g', batch: { batchId: 'ab', durable: true } };
    const { status } = request as { status: string };
    receipts.push(status);
    if (status === 'dispatching') await new Promise((resolve) => setTimeout(resolve, 40));
    return { groupId: 'g', batchId: 'ab', reserved: true };
  });
  vi.mocked(deliverCodex).mockImplementationOnce(async (_s, _t, _g, _b, claim) => {
    void claim!();
    throw new BridgeError('WAKE_DELIVERY_FAILED', 'socket deadline', 'not_started');
  });
  await expect(
    monitorDesktop('desktop.wake', args, config(), { dispatch }, vi.fn())
  ).rejects.toMatchObject({ executionDisposition: 'not_started' });
  expect(receipts).toEqual(['dispatching', 'not-sent']);
});
it('keeps following a superseded reservation and submits only the new batch', async () => {
  const receipts: string[] = [];
  const dispatch = vi.fn(async (operation: string, request: unknown) => {
    if (operation === 'desktop.wait-decision')
      return receipts.length === 3
        ? { groupId: 'g', complete: true, batch: null }
        : { groupId: 'g', batch: { batchId: receipts.length ? 'ab' : 'a', durable: true } };
    const { status, batchId } = request as { status: string; batchId: string };
    receipts.push(batchId + '-' + status);
    return { groupId: 'g', batchId, reserved: batchId === 'ab' };
  });
  vi.mocked(deliverCodex).mockImplementation(async (_s, _t, _g, _b, claim) => {
    if (!(await claim!())) throw new BridgeError('WAKE_DELIVERY_FAILED', 'changed', 'not_started');
    return { turnId: 't' };
  });
  const emit = vi.fn();
  await monitorDesktop(
    'desktop.wake',
    { ...args, follow: true, timeoutMs: 3000 },
    config(),
    { dispatch },
    emit
  );
  expect(receipts).toEqual(['a-dispatching', 'ab-dispatching', 'ab-submitted']);
  expect(emit.mock.calls.map((row) => row[0].status)).toEqual(['submitted', 'complete']);
});

it('returns a previously claimed decision to a reconnecting foreground host', async () => {
  const active = { groupId: 'g', batch: null, activeDecision: { batchId: 'b', events: [] } };
  const dispatch = vi.fn().mockResolvedValue(active);
  const emit = vi.fn();
  await monitorDesktop('desktop.listen', args, config(), { dispatch }, emit);
  expect(emit).toHaveBeenCalledWith(active);
  expect(deliverCodex).not.toHaveBeenCalled();
});

it('does not reserve a batch returned after the positive wait budget expired', async () => {
  const now = Date.now();
  vi.spyOn(Date, 'now')
    .mockReturnValueOnce(now)
    .mockReturnValueOnce(now)
    .mockReturnValue(now + 101);
  const dispatch = vi
    .fn()
    .mockResolvedValue({ groupId: 'g', batch: { batchId: 'late', durable: true } });
  const emit = vi.fn();
  await monitorDesktop('desktop.wake', { ...args, timeoutMs: 100 }, config(), { dispatch }, emit);
  expect(dispatch).toHaveBeenCalledTimes(1);
  expect(deliverCodex).not.toHaveBeenCalled();
  expect(emit).toHaveBeenCalledWith({ groupId: 'g', status: 'timeout', acknowledged: false });
});
it.each([false, true])(
  'distinguishes lost receipts from an acknowledged fast pickup (%s)',
  async (acknowledged) => {
    const dispatch = vi.fn(async (op: string, body: unknown) => {
      if (op === 'desktop.wait-decision')
        return { groupId: 'g', batch: { batchId: 'ab', durable: true } };
      const status = (body as { status: string }).status;
      return {
        groupId: 'g',
        batchId: 'ab',
        reserved: status === 'dispatching',
        ...(acknowledged ? { acknowledged: true } : {})
      };
    });
    vi.mocked(deliverCodex).mockImplementationOnce(async (_s, _t, _g, _b, claim) => {
      await claim!();
      return { turnId: 'turn' };
    });
    const emit = vi.fn();
    const pending = monitorDesktop('desktop.wake', args, config(), { dispatch }, emit);
    if (acknowledged) {
      await pending;
      expect(emit).toHaveBeenCalledWith(expect.objectContaining({ acknowledged: true }));
    } else {
      await expect(pending).rejects.toMatchObject({ executionDisposition: 'unknown' });
      expect(emit).not.toHaveBeenCalled();
    }
  }
);
