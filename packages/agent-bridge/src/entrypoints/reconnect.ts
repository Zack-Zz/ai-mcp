import { setTimeout as sleep } from 'node:timers/promises';
import { BridgeError } from '../contracts/errors.js';

export type RecoveringClient = {
  dispatch(operation: string, body: unknown, signal?: AbortSignal): Promise<unknown>;
};
type Options = { signal?: AbortSignal; deadline?: number };
const transient = new Set([
  'CONNECTION_CLOSED',
  'CONNECTION_FAILED',
  'RUNTIME_UNAVAILABLE',
  'CONNECTION_TIMEOUT',
  'RUNTIME_STOPPING',
  'SERVICE_UNAVAILABLE'
]);
const timedOut = () => new BridgeError('CONNECTION_TIMEOUT', 'Recovery deadline reached');

function check({ signal, deadline }: Options) {
  signal?.throwIfAborted();
  if (deadline !== undefined && Date.now() >= deadline) throw timedOut();
}
// A waiter can leave without cancelling another waiter's shared authentication attempt.
function bounded<T>(attempt: Promise<T>, { signal, deadline }: Options) {
  return new Promise<T>((resolve, reject) => {
    const timer =
      deadline === undefined
        ? undefined
        : setTimeout(() => finish(() => reject(timedOut())), Math.max(0, deadline - Date.now()));
    const abort = () =>
      finish(() => reject(new BridgeError('REQUEST_ABORTED', 'Recovery cancelled')));
    function finish(settle: () => void) {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      settle();
    }
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();
    attempt.then(
      (value) => finish(() => resolve(value)),
      (error) => finish(() => reject(error))
    );
  });
}
export function retryable(error: unknown): error is BridgeError {
  return error instanceof BridgeError && transient.has(error.code);
}
async function backoff(attempt: number, options: Options) {
  check(options);
  const remaining = (options.deadline ?? Infinity) - Date.now();
  await sleep(Math.min(remaining, 5000, 100 * 2 ** Math.min(attempt, 6)), undefined, {
    signal: options.signal
  });
  check(options);
}
export function recoveringClient(
  initial: RecoveringClient,
  reconnect: () => Promise<RecoveringClient>,
  kind: 'observer' | 'worker',
  options: Options = {}
): RecoveringClient {
  let active = initial;
  let renewing: Promise<RecoveringClient> | undefined;
  async function renew(stale: RecoveringClient, limits: Options) {
    for (let n = 0; active === stale; n++) {
      check(limits);
      try {
        renewing ??= reconnect().finally(() => {
          renewing = undefined;
        });
        const fresh = await bounded(renewing, limits);
        if (active === stale) active = fresh;
        return;
      } catch (error) {
        if (!retryable(error)) throw error;
        await backoff(n, limits);
      }
    }
  }
  return {
    async dispatch(operation, body, signal) {
      let limits: Options = {
        ...options,
        ...(signal
          ? { signal: options.signal ? AbortSignal.any([signal, options.signal]) : signal }
          : {})
      };
      const value = body as { waitMs?: number; status?: string };
      const waiting = typeof value?.waitMs === 'number';
      const zero = waiting && value.waitMs === 0;
      if (waiting) {
        // A snapshot never waits for events but may need to authenticate a replacement runtime.
        const budget = zero && operation === 'desktop.watch' ? 5000 : value.waitMs!;
        limits.deadline = Math.min(limits.deadline ?? Infinity, Date.now() + budget);
      }
      // An uncertain claimed delivery needs a short independent drain after shutdown.
      const drain =
        kind === 'worker' && operation === 'worker.report' && value?.status === 'unknown';
      if (drain) limits = { deadline: Date.now() + 5000 };
      const observerRead = operation === 'desktop.watch' || operation === 'desktop.wait-decision';
      const workerRead = operation === 'worker.status';
      const workerWrite = operation === 'worker.take' || operation === 'worker.report';
      if (
        !(kind === 'observer'
          ? observerRead || operation === 'desktop.delivery'
          : workerRead || workerWrite)
      )
        throw new BridgeError('POLICY_DENIED', 'Operation is outside this adapter');
      // Once a batch is selected, the wait timeout must not strand a reservation or
      // discard its receipt. Never trigger new work after an explicit listener stop.
      const delivery = operation === 'desktop.delivery';
      const settling = delivery && (body as { status?: string })?.status !== 'dispatching';
      if (settling) limits = { deadline: Date.now() + 5000 };
      for (let failures = 0; ; failures++) {
        if (failures || (!delivery && !zero)) check(limits);
        else if (zero) limits.signal?.throwIfAborted();
        else if (!settling) limits.signal?.throwIfAborted();
        // A reconnect started at the end of the previous slice can still be in flight.
        if (renewing && !zero) await renew(active, limits);
        const current = active;
        try {
          const request = waiting
            ? {
                ...(body as object),
                waitMs: Math.max(
                  0,
                  Math.min(value.waitMs!, (limits.deadline ?? Infinity) - Date.now())
                )
              }
            : body;
          // Closing the underlying IPC request also releases its socket and 55s response timer.
          // A committed worker claim still needs a reply; never race that write against a read timer.
          const boundRead =
            operation === 'desktop.wait-decision' && !zero && options.deadline !== undefined;
          if (drain || settling || boundRead) {
            const local = new AbortController();
            const signal = limits.signal
              ? AbortSignal.any([limits.signal, local.signal])
              : local.signal;
            try {
              return await bounded(
                current.dispatch(operation, request, signal),
                boundRead ? { ...limits, deadline: options.deadline! } : limits
              );
            } finally {
              local.abort();
            }
          }
          return await (limits.signal
            ? current.dispatch(operation, request, limits.signal)
            : current.dispatch(operation, request));
        } catch (error) {
          if (!retryable(error)) throw error;
          // Old-instance rejection happens before application dispatch. A lost reply does not
          // have that guarantee. Never repeat an uncertain take or delivery reservation.
          const safe =
            settling ||
            observerRead ||
            workerRead ||
            operation === 'worker.report' ||
            error.executionDisposition === 'not_started' ||
            error.code === 'RUNTIME_UNAVAILABLE';
          if (!safe && operation === 'desktop.delivery') throw error;
          try {
            if (failures) await backoff(failures - 1, limits);
            await renew(current, limits);
          } catch (failure) {
            // An ambiguous claim stays ambiguous even if authentication itself times out.
            throw safe ? failure : error;
          }
          if (!safe) throw error;
        }
      }
    }
  };
}
