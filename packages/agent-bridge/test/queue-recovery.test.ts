import { it, expect, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { app, base, create, get, open, reopen, root, settings, wait } from './quiet-harness.js';
import { parseConfig } from '../src/contracts/validation.js';
import { monitorDesktop } from '../src/entrypoints/desktop-monitor.js';
import { projectDashboard } from '../src/dashboard/projection.js';
import { nextAction, presentTask } from '../src/dashboard/presentation.js';

type Notice = { batchId: string; notificationId: string };
const write = (verb: string, args: object) =>
  app.dispatch('origin', 'desktop.' + verb, { ...base, requestId: randomUUID(), ...args });
const cancel = (slot: string) => write('cancel', { slot });
const delivery = (notice: Notice, status: string) =>
  write('delivery', { ...notice, transport: 'codex-queue', status });
const resolve = (notice: Notice, resolution = 'received', extra = {}) =>
  write('reconcile-notice', {
    ...notice,
    resolution,
    senderStopped: true,
    evidenceRef: 'user:42',
    ...extra
  });
const finish = (n: Notice) => write('finish-decision', { batchId: n.batchId });
async function setup() {
  await open();
  await create();
  await cancel('Z');
  return { batchId: (await wait()).batch!.batchId, notificationId: randomUUID() };
}
async function restart() {
  await app.close();
  await reopen();
}
async function queueCommand(badReceipt = false) {
  const cfg = settings().codexQueue;
  await mkdir(cfg.home, { recursive: true, mode: 0o700 });
  await writeFile(
    cfg.executable,
    `#!/bin/sh
test "$1" = queue && test "$2" = --thread && test "$3" = "${base.coordinatorSessionId}" || exit 2
printf '%s\\n' "$5" >> notices
${badReceipt ? 'exit 1' : 'echo "Queued message mock-id for thread $3."'}
`,
    { mode: 0o700 }
  );
}
const notices = async () =>
  (await readFile(join(root, 'codex', 'notices'), 'utf8')).trim().split('\n');
const monitor = async (emit: (data: unknown) => void, interrupt?: () => Promise<void>) => {
  await monitorDesktop(
    'desktop.wake',
    { ...base, transport: 'codex-queue', timeoutMs: 2000 },
    parseConfig(settings()),
    {
      async dispatch(op, body) {
        if (op === 'desktop.delivery' && (body as { status: string }).status === 'queued')
          await interrupt?.();
        return app.dispatch('origin', op, body);
      }
    },
    emit
  );
};
it('recovers a crash before enqueue without consuming events or delivering the old reservation', async () => {
  const old = await setup();
  await delivery(old, 'dispatching');
  await restart();
  await expect(wait()).resolves.toMatchObject({ batch: null });
  await expect(write('ack', old)).rejects.toMatchObject({ code: 'STALE_NOTICE' });
  const requestId = randomUUID();
  await expect(resolve(old, 'not-sent', { requestId })).resolves.toMatchObject({
    ...old,
    resolution: 'not-sent'
  });
  await queueCommand();
  const emit = vi.fn();
  await monitor(emit);
  const next = emit.mock.calls[0]![0];
  expect(next).toMatchObject({ batchId: old.batchId, status: 'queued' });
  expect(next.notificationId).not.toBe(old.notificationId);
  await expect(resolve(old, 'not-sent', { requestId })).resolves.toMatchObject({
    replayed: true,
    ...old,
    resolution: 'not-sent'
  });
  await expect(resolve(old, 'received', { requestId })).rejects.toMatchObject({
    code: 'IDEMPOTENCY_CONFLICT'
  });
  await expect(write('ack', old)).rejects.toMatchObject({ code: 'STATE_CONFLICT' });
  await expect(delivery(old, 'queued')).resolves.toMatchObject({ reserved: false });
  await write('ack', { batchId: next.batchId, notificationId: next.notificationId });
  await finish(next);
  expect(await notices()).toHaveLength(1);
  await expect(get()).resolves.toMatchObject({ coordination: { queueCount: 1, wakeCount: 1 } });
});

it.each(['lost-receipt', 'restart-after-send', 'expired-queued'])(
  'recovers %s once, then delivers the next batch to the same idle thread',
  async (fault) => {
    const { batchId } = await setup();
    await queueCommand(fault === 'lost-receipt');
    const emit = vi.fn();
    const attempt = monitor(emit, fault === 'restart-after-send' ? restart : undefined);
    if (fault === 'expired-queued') {
      await attempt;
      const now = Date.now();
      vi.spyOn(Date, 'now').mockReturnValue(now + 601000);
    } else {
      await expect(attempt).rejects.toMatchObject({ executionDisposition: 'unknown' });
      expect(emit).not.toHaveBeenCalled();
    }
    const first = {
      batchId,
      notificationId: (await notices())[0]!.split('event=')[1]!.split(' ')[0]!
    };
    await expect(write('ack', first)).rejects.toMatchObject({ code: 'STALE_NOTICE' });
    const panel = projectDashboard(await get());
    expect(panel.coordination).toMatchObject({ needsReconciliation: true });
    expect(nextAction(panel)).toContain('核对原通知');
    expect(JSON.stringify(panel)).not.toContain(first.notificationId);
    await cancel('A');
    await expect(wait()).resolves.toMatchObject({ batch: null });
    const requestId = randomUUID();
    const receive = () => resolve(first, 'received', { requestId });
    const replies = await Promise.all([receive(), receive()]);
    for (const reply of replies)
      expect(reply).toMatchObject({
        ...first,
        decisionId: batchId,
        resolution: 'received',
        events: [{ slot: 'Z' }]
      });
    if (fault === 'expired-queued') vi.mocked(Date.now).mockRestore();
    await restart();
    expect(await receive()).toMatchObject({ replayed: true, decisionId: batchId, ...first });
    await expect(wait()).resolves.toMatchObject({ batch: null });
    expect(await notices()).toHaveLength(1);
    await finish(first);
    expect((await wait()).batch?.events.map((e) => e.slot)).toEqual(['A']);
    await queueCommand();
    emit.mockClear();
    await monitor(emit);
    const next = emit.mock.calls[0]![0];
    expect(next.batchId).not.toBe(first.batchId);
    await expect(resolve(first)).rejects.toMatchObject({ code: 'STALE_NOTICE' });
    await write('ack', { batchId: next.batchId, notificationId: next.notificationId });
    await finish(next);
    expect(await notices()).toHaveLength(2);
    await expect(wait()).resolves.toMatchObject({ batch: null, complete: true });
    const snapshot = projectDashboard(await get());
    expect(snapshot.coordination).toMatchObject({
      status: 'completed',
      queueCount: 2,
      wakeCount: 2,
      needsReconciliation: false,
      lastResolution: 'received'
    });
    expect(JSON.stringify(snapshot)).not.toContain('user:42');
  }
);

it('does not clear a live send, or mix a queued receipt with a never-sent outcome', async () => {
  const n = await setup();
  await delivery(n, 'dispatching');
  await expect(resolve(n)).rejects.toMatchObject({ code: 'STALE_NOTICE' });
  await delivery(n, 'queued');
  await expect(resolve(n)).rejects.toMatchObject({ code: 'STALE_NOTICE' });
  const now = Date.now();
  vi.spyOn(Date, 'now').mockReturnValue(now + 601000);
  await expect(resolve(n, 'not-sent')).rejects.toMatchObject({ code: 'STATE_CONFLICT' });
  await expect(resolve(n, 'discarded')).resolves.toMatchObject({ ...n, resolution: 'discarded' });
  expect((await wait()).batch?.batchId).toBe(n.batchId);
  await expect(get()).resolves.toMatchObject({ coordination: { queueCount: 1, wakeCount: 0 } });
});
it('rejects stale, unverified, foreign and drifted reconciliation requests', async () => {
  const n = await setup();
  await delivery(n, 'dispatching');
  await delivery(n, 'unknown');
  for (const extra of [{ senderStopped: false }, { evidenceRef: '' }, { notice: 'approved' }])
    await expect(resolve(n, 'received', extra)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
  await expect(
    resolve(n, 'received', { coordinatorSessionId: randomUUID() })
  ).rejects.toMatchObject({ code: 'POLICY_DENIED' });
  for (const extra of [{ notificationId: randomUUID() }, { batchId: 'other' }])
    await expect(resolve(n, 'received', extra)).rejects.toMatchObject({ code: 'STALE_NOTICE' });
  await app.close();
  const cfg = settings();
  cfg.codexQueue.home = join(root, 'different');
  await reopen(parseConfig(cfg));
  await expect(resolve(n)).rejects.toMatchObject({ code: 'CONFIG_MISMATCH' });
  await expect(get()).resolves.toMatchObject({
    coordination: { status: 'unknown', queueCount: 0, wakeCount: 0 }
  });
});
it('recognizes fast pickup even after finish and ignores a late unrelated sender', async () => {
  const n = await setup();
  await delivery(n, 'dispatching');
  await write('ack', n);
  await finish(n);
  await cancel('A');
  const next = { batchId: (await wait()).batch!.batchId, notificationId: randomUUID() };
  await delivery(next, 'dispatching');
  await write('ack', next);
  await finish(next);
  await restart();
  await expect(delivery(n, 'queued')).resolves.toMatchObject({
    reserved: false,
    acknowledged: true
  });
  expect(await delivery({ ...n, notificationId: 'unrelated' }, 'queued')).not.toHaveProperty(
    'acknowledged'
  );
  await expect(get()).resolves.toMatchObject({ coordination: { queueCount: 2, wakeCount: 2 } });
});
it('recovers a confirmed discarded notice even when the original enqueue receipt was lost', async () => {
  const { batchId } = await setup();
  await queueCommand(true);
  await expect(monitor(vi.fn())).rejects.toMatchObject({ executionDisposition: 'unknown' });
  const first = {
    batchId,
    notificationId: (await notices())[0]!.split('event=')[1]!.split(' ')[0]!
  };
  await expect(resolve(first, 'discarded')).resolves.toMatchObject({ resolution: 'discarded' });
  await queueCommand();
  const emit = vi.fn();
  await monitor(emit);
  const next = emit.mock.calls[0]![0];
  expect(next.notificationId).not.toBe(first.notificationId);
  await write('ack', { batchId, notificationId: next.notificationId });
  await finish(next);
  expect(await notices()).toHaveLength(2);
  await expect(get()).resolves.toMatchObject({ coordination: { queueCount: 2, wakeCount: 1 } });
});
it('shows terminal cancellation even for an older snapshot still carrying cancellation flags', () => {
  const task = { phase: 'cancelled', cancelling: true, feedbackPending: true };
  expect(presentTask(task).next).toContain('不再执行');
  expect(nextAction({ tasks: [task] })).toContain('已结束');
});

import { reconnectingObserver } from '../src/entrypoints/desktop-monitor.js';
import { BridgeError } from '../src/contracts/errors.js';
it('replays only a persisted final receipt across IPC reply loss and keeps the same listener for the next batch', async () => {
  await setup();
  await queueCommand();
  let lost = false;
  const queued: unknown[] = [];
  const connection = {
    async dispatch(op: string, body: unknown): Promise<unknown> {
      const data = await app.dispatch('origin', op, body);
      if (op === 'desktop.delivery' && (body as { status: string }).status === 'queued') {
        queued.push(body);
        if (!lost) {
          lost = true;
          await restart();
          throw new BridgeError('CONNECTION_CLOSED', 'lost reply', 'unknown');
        }
      }
      return data;
    }
  };
  const client = reconnectingObserver(connection, async () => ({ ...connection }));
  const seen: Promise<void>[] = [];
  const output: string[] = [];
  await monitorDesktop(
    'desktop.wake',
    { ...base, transport: 'codex-queue', timeoutMs: 5000, follow: true },
    parseConfig(settings()),
    client,
    (data) => {
      const { batchId, notificationId, status } = data as Notice & { status: string };
      output.push(status);
      if (status !== 'queued') return;
      seen.push(
        (async () => {
          await write('ack', { batchId, notificationId });
          if (seen.length === 1) await cancel('A');
          await finish({ batchId, notificationId });
        })()
      );
    }
  );
  await Promise.all(seen);
  expect(output).toEqual(['queued', 'queued', 'complete']);
  expect(queued).toHaveLength(3);
  expect(queued[0]).toEqual(queued[1]);
  expect(await notices()).toHaveLength(2);
});

it('keeps --follow waiting through uncertainty and does not resend until manually reconciled', async () => {
  await setup();
  await queueCommand(true);
  const output: string[] = [];
  const listener = monitorDesktop(
    'desktop.wake',
    { ...base, transport: 'codex-queue', timeoutMs: 4000, follow: true },
    parseConfig(settings()),
    {
      dispatch: (op, body) => app.dispatch('origin', op, body)
    },
    (data) => output.push((data as { status: string }).status)
  ).catch((e) => e.code);
  await vi.waitFor(
    async () => expect(await get()).toMatchObject({ coordination: { status: 'unknown' } }),
    { timeout: 1600 }
  );
  expect(await notices()).toHaveLength(1);
  const {
    coordination: { batchId, notificationId }
  } = (await get()) as unknown as { coordination: Notice };
  await resolve({ batchId, notificationId });
  await queueCommand();
  await cancel('A');
  await finish({ batchId, notificationId });
  await vi.waitFor(() => expect(output).toEqual(['unknown', 'queued']), { timeout: 1800 });
  const { coordination: next } = (await get()) as unknown as { coordination: Notice };
  await write('ack', { batchId: next.batchId, notificationId: next.notificationId });
  await finish(next);
  expect(await listener).toBeUndefined();
  expect(output).toEqual(['unknown', 'queued', 'complete']);
  expect(await notices()).toHaveLength(2);
});
it('does not turn an unrecorded stale delivery into a positive replay under concurrent retries', async () => {
  const n = await setup();
  await delivery(n, 'dispatching');
  await delivery(n, 'unknown');
  const request = { ...n, requestId: 'late-retry', transport: 'codex-queue', status: 'queued' };
  const replies = await Promise.all([write('delivery', request), write('delivery', request)]);
  expect(replies).toMatchObject([{ reserved: false }, { reserved: false }]);
  await expect(get()).resolves.toMatchObject({
    coordination: { status: 'unknown', queueCount: 0 }
  });
});

it.each(['reservation', 'settlement'])(
  'keeps follow online after a lost %s reply and explicit recovery',
  async (stage) => {
    await setup();
    await queueCommand();
    let fail = true;
    const client = {
      async dispatch(op: string, body: unknown) {
        const status = (body as { status?: string }).status;
        if (fail && stage === 'settlement' && status === 'queued') {
          fail = false;
          await restart();
          throw new BridgeError('CONNECTION_TIMEOUT', 'receipt timeout');
        }
        const data = await app.dispatch('origin', op, body);
        if (fail && stage === 'reservation' && status === 'dispatching') {
          fail = false;
          await restart();
          throw new BridgeError('CONNECTION_CLOSED', 'no reply', 'unknown');
        }
        return data;
      }
    };
    const output: string[] = [];
    const listening = monitorDesktop(
      'desktop.wake',
      { ...base, transport: 'codex-queue', timeoutMs: 6000, follow: true },
      parseConfig(settings()),
      client,
      (data) => output.push((data as { status: string }).status)
    ).catch((e) => e.code);
    const notice = async () => {
      const {
        coordination: { batchId, notificationId }
      } = (await get()) as unknown as { coordination: Notice };
      return { batchId, notificationId };
    };
    await vi.waitFor(() => expect(output).toEqual(['unknown']), { timeout: 1500 });
    const n = await notice();
    await resolve(n, stage === 'reservation' ? 'not-sent' : 'received');
    if (stage === 'settlement') await finish(n);
    else {
      await vi.waitFor(() => expect(output).toEqual(['unknown', 'queued']));
      const sent = await notice();
      await write('ack', sent);
      await finish(sent);
    }
    await cancel('A');
    await vi.waitFor(() =>
      expect(output).toEqual(
        stage === 'reservation' ? ['unknown', 'queued', 'queued'] : ['unknown', 'queued']
      )
    );
    const next = await notice();
    await write('ack', next);
    await finish(next);
    expect(await listening).toBeUndefined();
    expect(output.at(-1)).toBe('complete');
    expect(await notices()).toHaveLength(2);
  }
);
