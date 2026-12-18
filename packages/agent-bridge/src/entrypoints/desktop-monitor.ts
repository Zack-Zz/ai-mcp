import { recoveringClient, retryable } from './reconnect.js';
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { join } from 'node:path';
import { unlink } from 'node:fs/promises';
import type { BridgeConfig } from '../contracts/validation.js';
import { BridgeError } from '../contracts/errors.js';
import { digest, atomicWrite } from '../runtime/journal.js';
import { privateDirectory, readPrivate, writeExclusive } from '../client/security.js';
import { queueNotice } from '../wake/queue.js';
import { deliverCodex } from '../wake/index.js';
import { startDashboard } from '../dashboard/index.js';

type Client = { dispatch: (operation: string, args: unknown) => Promise<unknown> };
/** A runtime restart changes the authenticated connection. Never replay an ambiguous delivery. */
export function reconnectingObserver(
  initial: Client,
  reconnect: () => Promise<Client>,
  options: { signal?: AbortSignal; deadline?: number } = {}
): Client {
  return recoveringClient(initial, reconnect, 'observer', options);
}
type Batch = { batchId: string; durable?: boolean };

async function deliverReserved(
  client: Client,
  query: { groupId: string; coordinatorSessionId: string },
  batchId: string,
  socket: string,
  queueConfig?: BridgeConfig,
  deadline = Infinity
) {
  const notificationId = randomUUID();
  const update = async (status: string) => {
    const reply = (await client
      .dispatch('desktop.delivery', {
        ...query,
        batchId,
        notificationId,
        ...(queueConfig ? { transport: 'codex-queue' } : {}),
        requestId: randomUUID(),
        status
      })
      .catch((error: unknown) => {
        // A missing reservation reply is not permission to enqueue. After enqueue,
        // even a definitely unstarted receipt write leaves the notification uncertain.
        if (
          queueConfig &&
          retryable(error) &&
          (status !== 'dispatching' || error.executionDisposition === 'unknown')
        )
          throw new BridgeError(
            'WAKE_DELIVERY_FAILED',
            'Inspect the original Queue notice before recovery',
            'unknown'
          );
        throw error;
      })) as { groupId: string; batchId: string; reserved?: boolean; acknowledged?: boolean };
    if (reply.groupId !== query.groupId || reply.batchId !== batchId)
      throw new BridgeError('PROTOCOL_ERROR', 'Notification identity mismatch');
    return reply;
  };
  let reserved = false,
    superseded = false,
    reserveError: unknown;
  let pending: Promise<boolean> | undefined;
  const reserve = async () => {
    try {
      if (Date.now() >= deadline) {
        superseded = true;
        return false;
      }
      const result = await update('dispatching');
      reserved = result.reserved === true;
      superseded = !reserved;
      return reserved;
    } catch (error) {
      reserveError = error;
      throw error;
    }
  };
  let receipt;
  try {
    receipt = queueConfig
      ? await queueNotice(
          queueConfig,
          query.coordinatorSessionId,
          query.groupId,
          batchId,
          notificationId,
          () => (pending = reserve())
        )
      : await deliverCodex(
          socket,
          query.coordinatorSessionId,
          query.groupId,
          batchId,
          () => (pending = reserve())
        );
  } catch (error) {
    await pending?.catch(() => undefined);
    if (reserveError) throw reserveError;
    if (superseded) return;
    if (reserved)
      await update(
        error instanceof BridgeError && error.executionDisposition === 'not_started'
          ? 'not-sent'
          : 'unknown'
      );
    throw error;
  }
  const status = queueConfig ? 'queued' : 'submitted';
  const final = await update(status);
  if (!final.reserved && !final.acknowledged)
    throw new BridgeError(
      'WAKE_DELIVERY_FAILED',
      'Delivery receipt requires reconciliation',
      'unknown'
    );
  return {
    groupId: query.groupId,
    batchId,
    notificationId,
    status,
    acknowledged: final.acknowledged === true,
    ...receipt
  };
}
export async function monitorDesktop(
  operation: string,
  args: Record<string, unknown>,
  config: BridgeConfig,
  client: Client,
  emit: (data: unknown) => void
) {
  const groupId = String(args.groupId),
    coordinatorSessionId = String(args.coordinatorSessionId);
  const query = { groupId, coordinatorSessionId };
  if (operation === 'desktop.dashboard') {
    const board = await startDashboard({
      groupId,
      ...(typeof args.port === 'number' ? { port: args.port } : {}),
      read: (cursor) =>
        client.dispatch('desktop.watch', {
          ...query,
          resources: true,
          cursor: cursor ?? 0,
          waitMs: cursor === undefined ? 0 : 5000
        })
    });
    emit({ groupId, url: board.url });
    return new Promise<void>((resolve, reject) => {
      const stop = () => {
        process.off('SIGINT', stop);
        process.off('SIGTERM', stop);
        void Promise.resolve(board.close()).then(() => resolve(), reject);
      };
      process.once('SIGINT', stop);
      process.once('SIGTERM', stop);
    });
  }
  const deadline = args.timeoutMs === undefined ? Infinity : Date.now() + Number(args.timeoutMs);
  let failures = 0;
  const foreground = operation === 'desktop.listen';
  const queued = args.transport === 'codex-queue';
  if (queued && !config.codexQueue)
    throw new BridgeError(
      'POLICY_DENIED',
      'Codex queue is not enabled in this local configuration'
    );
  let afterBatchId: string | undefined;
  do {
    const waitUntil = Math.min(deadline, Date.now() + 45000);
    const result = (await client
      .dispatch('desktop.wait-decision', {
        ...query,
        ...(queued ? { transport: 'codex-queue' } : {}),
        ...(foreground ? { hostWait: true } : { listener: true }),
        ...(afterBatchId ? { afterBatchId } : {}),
        waitMs: Math.max(0, waitUntil - Date.now())
      })
      .catch((error: unknown) => {
        // A short outage at the boundary of a long poll must not terminate --follow.
        if (
          error instanceof BridgeError &&
          error.code === 'CONNECTION_TIMEOUT' &&
          Date.now() >= waitUntil
        )
          return { groupId, batch: null };
        throw error;
      })) as { groupId: string; batch: Batch | null; complete?: boolean; activeDecision?: unknown };
    if (result.groupId !== groupId)
      throw new BridgeError('PROTOCOL_ERROR', 'Decision group mismatch');
    if (foreground && (result.complete || result.batch || result.activeDecision)) {
      emit(result);
      return;
    }
    if (result.complete) {
      emit({ groupId, status: 'complete' });
      return;
    }
    if (!result.batch) continue;
    if (Number(args.timeoutMs) > 0 && Date.now() >= deadline) break;
    const { batchId } = result.batch;
    if (result.batch.durable) {
      let data;
      try {
        data = await deliverReserved(
          client,
          query,
          batchId,
          String(args.socket),
          queued ? config : undefined,
          Number(args.timeoutMs) === 0 ? Infinity : deadline
        );
      } catch (error) {
        // A persisted uncertain notice fences the batch. Keep the listener available
        // for a later explicit reconciliation, without repeating the enqueue.
        if (
          queued &&
          args.follow &&
          error instanceof BridgeError &&
          error.code === 'WAKE_DELIVERY_FAILED' &&
          error.executionDisposition === 'unknown'
        ) {
          emit({ groupId, batchId, status: 'unknown', acknowledged: false });
          continue;
        }
        if (
          !(error instanceof BridgeError) ||
          !args.follow ||
          error.code !== 'WAKE_DELIVERY_FAILED' ||
          error.executionDisposition !== 'not_started' ||
          ++failures > 4
        )
          throw error;
        await sleep(
          Math.min(Math.max(0, deadline - Date.now()), 500 * 2 ** failures + Math.random() * 200)
        );
        continue;
      }
      if (!data) continue;
      failures = 0;
      emit(data);
      if (args.follow) continue;
      return;
    }
    if (queued)
      throw new BridgeError('UNSUPPORTED_CAPABILITY', 'Queue requires durable notifications');
    // Older runtimes without the journal reservation protocol use a local per-batch fence.
    const directory = await privateDirectory(join(config.stateRoot, 'wake'));
    const file = join(directory, digest({ ...query, batchId }) + '.json');
    const current = (await client.dispatch('desktop.wait-decision', { ...query, waitMs: 0 })) as {
      groupId: string;
      batch: Batch | null;
    };
    if (current.groupId !== groupId)
      throw new BridgeError('PROTOCOL_ERROR', 'Decision group mismatch');
    if (current.batch?.batchId !== batchId) continue;
    const existing = async () => {
      try {
        const previous = JSON.parse(await readPrivate(file));
        emit({
          groupId,
          batchId,
          status: 'already-reserved',
          delivery: previous.status === 'submitted' ? 'submitted' : 'unknown',
          acknowledged: false
        });
        return true;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false;
        throw err;
      }
    };
    afterBatchId = batchId;
    if (await existing()) {
      if (args.follow === true) continue;
      return;
    }
    // Connect and discover the owner first. Only fence the actual turn/start.
    let acquired = false,
      superseded = false,
      invalidGroup = false;
    const reserve = async () => {
      const latest = (await client.dispatch('desktop.wait-decision', { ...query, waitMs: 0 })) as {
        groupId: string;
        batch: Batch | null;
      };
      if (latest.groupId !== groupId) {
        invalidGroup = true;
        return false;
      }
      if (latest.batch?.batchId !== batchId) {
        superseded = true;
        return false;
      }
      await writeExclusive(file, JSON.stringify({ batchId, status: 'dispatching' }));
      acquired = true;
      return true;
    };
    try {
      const receipt = await deliverCodex(
        String(args.socket),
        coordinatorSessionId,
        groupId,
        batchId,
        reserve
      );
      const data = { groupId, batchId, status: 'submitted', acknowledged: false, ...receipt };
      await atomicWrite(file, JSON.stringify(data));
      emit(data);
      if (args.follow === true) continue;
      return;
    } catch (error) {
      if (invalidGroup) throw new BridgeError('PROTOCOL_ERROR', 'Decision group mismatch');
      if (superseded) {
        afterBatchId = undefined;
        continue;
      }
      if (error instanceof BridgeError && error.executionDisposition === 'not_started') {
        if (acquired) await unlink(file);
        else if (await existing()) {
          if (args.follow) continue;
          return;
        }
      } else if (!acquired) {
        await writeExclusive(file, JSON.stringify({ batchId, status: 'unknown' }));
      }
      throw error;
    }
  } while (Date.now() < deadline);
  emit({ groupId, status: 'timeout', acknowledged: false });
}
