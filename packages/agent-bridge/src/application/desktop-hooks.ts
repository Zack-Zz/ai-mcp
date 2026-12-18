import { watch } from 'node:fs';
import { realpath, lstat, readdir, unlink, mkdtemp, rename, rmdir } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { digest, atomicWrite } from '../runtime/journal.js';
import { assertPrivate, readPrivate, writeExclusive } from '../client/security.js';
import { BridgeError } from '../contracts/errors.js';
import type { DeskTask } from './desktop-actions.js';

const marker = /^\[([A-Za-z0-9_.:-]{1,128}) (desk-[0-9a-f]{8}-[0-9a-f]{4})\](?:\s|$)/;
const reason = z.enum([
  'NO_TOOL_CALL',
  'MAX_INVOCATIONS',
  'MAX_FORCED_INVOCATIONS',
  'MAX_TOKEN_BUDGET_EXCEEDED',
  'ERROR',
  'USER_CANCELED',
  'TERMINAL_STEP_TYPE',
  'TERMINAL_CUSTOM_HOOK',
  'INJECTED_RESPONSE',
  'OTHER'
]);
const observation = z.strictObject({
  engine: z.enum(['antigravity', 'zcode']),
  cwd: z.string().max(4096).refine(isAbsolute),
  sessionId: z.string().min(1).max(256),
  assistantMarker: z.literal(true).optional(),
  permissionDigest: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
  kind: z.enum(['stop', 'busy', 'permission', 'error', 'cancelled', 'submitted']),
  marker: z.string().regex(/^desk-[0-9a-f]{8}-[0-9a-f]{4}$/),
  slot: z.string().min(1).max(128),
  idle: z.boolean().optional(),
  reason: reason.optional(),
  attempt: z.int().nonnegative().optional(),
  at: z.string().datetime()
});
export type Observation = z.infer<typeof observation>;
type Binding = { slot: string; marker: string };
function extract(value: unknown): Binding | undefined {
  const match = typeof value === 'string' && value.match(marker);
  return match ? { slot: match[1]!, marker: match[2]! } : undefined;
}
type ZBinding = Binding & {
  attempt: number;
  seenInitial: boolean;
  permission?: string | undefined;
  pending?: Observation | undefined;
};
const bindingSchema = z.strictObject({
  slot: z.string().regex(/^[a-zA-Z0-9_.:-]{1,128}$/),
  marker: z.string().regex(/^desk-[0-9a-f]{8}-[0-9a-f]{4}$/),
  attempt: z.int().min(-1).default(-1),
  seenInitial: z.boolean().default(false),
  permission: z.string().optional(),
  pending: observation.optional()
});
async function binding(path: string): Promise<ZBinding | undefined> {
  try {
    const value = JSON.parse(await readPrivate(path));
    if (!value?.marker) return;
    return bindingSchema.parse(value);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw err;
  }
}
async function lockBinding(key: string) {
  const lock = key + '.lock';
  // Publish a nonempty directory atomically. A crash before publication only
  // leaves an isolated candidate, never an ownerless shared lock.
  const candidate = await mkdtemp(key + '.candidate-');
  const filename = 'owner-' + process.pid + '-' + randomUUID();
  await writeExclusive(join(candidate, filename), String(process.pid));
  let published = false;
  try {
    for (let i = 0; i < 80; i++) {
      try {
        // Fresh legacy empty locks may still be initializing their owner.
        try {
          const stat = await lstat(lock);
          assertPrivate(stat, 'directory');
          if ((await readdir(lock)).length === 0 && Date.now() - stat.mtimeMs < 2000) {
            await new Promise((r) => setTimeout(r, 25));
            continue;
          }
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
        }
        await rename(candidate, lock);
        published = true;
        return async () => {
          // Remove our generation from the shared namespace in one rename. A waiter
          // cannot replace an empty lock between the owner's unlink and rmdir.
          await rename(lock, candidate);
          await unlink(join(candidate, filename));
          await rmdir(candidate);
        };
      } catch (err) {
        if (!['EEXIST', 'ENOTEMPTY', 'ENOENT'].includes((err as NodeJS.ErrnoException).code ?? ''))
          throw err;
        try {
          assertPrivate(await lstat(lock), 'directory');
          // A competing cleaner may be acting on the previous dead PID.
          // Only unlink that exact generation, never the new holder.
          const known = (await readdir(lock)).find(
            (n) =>
              n === 'owner' ||
              /^owner-(?:[1-9][0-9]*-)?[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(
                n
              )
          );
          if (!known) {
            await new Promise((r) => setTimeout(r, 25));
            continue;
          }
          // Current names include the owner PID. Opening a file during concurrent
          // release can otherwise observe nlink=0. Only legacy names require a read.
          const pid = /^owner-([1-9][0-9]*)-[0-9a-f]{8}-/.exec(known)?.[1];
          const owner = Number(
            pid ??
              (await readPrivate(join(lock, known)).catch(async (error: unknown) => {
                if (error instanceof BridgeError && error.code === 'STATE_UNSAFE') {
                  // Another cleaner can unlink an opened legacy generation before fstat.
                  // Retry only when that exact filename has disappeared. Existing unsafe
                  // files, links and permissions must still fail the private-state check.
                  await lstat(join(lock, known));
                }
                throw error;
              }))
          );
          if (Number.isInteger(owner) && owner > 0) {
            try {
              process.kill(owner, 0);
            } catch (e) {
              if ((e as NodeJS.ErrnoException).code === 'ESRCH') {
                await unlink(join(lock, known));
                await rmdir(lock).catch((error) => {
                  if (!['ENOTEMPTY', 'ENOENT'].includes(error.code)) throw error;
                });
              }
            }
          }
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
        }
        await new Promise((r) => setTimeout(r, 25));
      }
    }
    throw new BridgeError('STATE_BUSY', 'Hook binding is busy, retry this observation');
  } finally {
    if (!published) {
      await unlink(join(candidate, filename));
      await rmdir(candidate);
    }
  }
}
async function writeEvent(directory: string, event: Observation) {
  const hash = digest({ ...event, at: null });
  const name =
    hash.slice(0, 8) +
    '-' +
    hash.slice(8, 12) +
    '-' +
    hash.slice(12, 16) +
    '-' +
    hash.slice(16, 20) +
    '-' +
    hash.slice(20, 32) +
    (event.kind === 'submitted' ? '.submit' : '.event');
  await atomicWrite(join(directory, name), JSON.stringify(event));
}
async function inboxDirectory(path: string) {
  if (!isAbsolute(path))
    throw new BridgeError('INVALID_CONFIG', 'An absolute hook inbox is required');
  assertPrivate(await lstat(path), 'directory');
  return realpath(path);
}
/** No controller credentials or message text leave this process. */
const workerKey = (directory: string, cwd: string, session: string) =>
  join(directory, digest([cwd, session]) + '.worker');
export async function registerMcpRound(inbox: string, task: DeskTask) {
  if (task.transport !== 'zcode-mcp' || !task.sessionId || !task.action) return;
  const directory = await inboxDirectory(inbox);
  for (const cwd of new Set([task.repoRoot, task.workingDirectory]))
    await atomicWrite(
      workerKey(directory, cwd, task.sessionId),
      JSON.stringify({ slot: task.slot, marker: task.action.marker })
    );
}
export async function receiveHook(engine: string, path: string, raw: unknown) {
  if (
    !raw ||
    typeof raw !== 'object' ||
    Array.isArray(raw) ||
    !['zcode', 'antigravity'].includes(engine)
  )
    throw new BridgeError('INVALID_ARGUMENT', 'Invalid hook payload');
  const input = raw as Record<string, unknown>;
  const zcode = engine === 'zcode';
  const event = zcode ? input.hook_event_name : input.hookEventName;
  const sessionId = zcode ? input.session_id : input.conversationId;
  if (
    typeof sessionId !== 'string' ||
    !sessionId ||
    typeof input.cwd !== 'string' ||
    !isAbsolute(input.cwd)
  )
    return;
  const cwd = await realpath(input.cwd);
  const directory = await inboxDirectory(path);
  const base = { engine, cwd, sessionId };
  let identity: Binding | undefined;
  let status: Record<string, unknown>;
  if (zcode) {
    const key = join(directory, digest({ ...base, agent: input.agent_type ?? null }) + '.binding');
    const release = await lockBinding(key);
    try {
      let current = await binding(key);
      if (current?.pending) {
        await writeEvent(directory, current.pending);
        delete current.pending;
        await atomicWrite(key, JSON.stringify(current));
      }
      if (event === 'UserPromptSubmit') {
        const next = extract(input.prompt);
        if (!next) {
          await atomicWrite(key, '{}');
          return;
        }
        if (current?.marker === next.marker && current.slot === next.slot) return;
        await writeEvent(
          directory,
          observation.parse({ ...base, ...next, kind: 'submitted', at: new Date().toISOString() })
        );
        await atomicWrite(key, JSON.stringify({ ...next, attempt: -1, seenInitial: false }));
        return;
      }
      const echoed = extract(input.last_assistant_message);
      // A task returned by worker_wait has no UserPromptSubmit. Only use a registration
      // installed by this runtime for this exact cwd + worker session.
      if (
        (event === 'Stop' || event === 'PermissionRequest') &&
        (!input.agent_type || ['main', 'zcode'].includes(String(input.agent_type)))
      ) {
        const round = await binding(workerKey(directory, cwd, sessionId));
        if (
          round &&
          (event === 'PermissionRequest' ||
            (echoed?.marker === round.marker && echoed.slot === round.slot))
        ) {
          await writeEvent(
            directory,
            observation.parse({
              ...base,
              slot: round.slot,
              marker: round.marker,
              kind: event === 'Stop' ? 'stop' : 'permission',
              assistantMarker: true,
              ...(event === 'PermissionRequest'
                ? {
                    permissionDigest: digest([
                      input.request_id ?? input.permission_request_id ?? null,
                      input.tool_name ?? null,
                      input.tool_input ?? null
                    ])
                  }
                : {}),
              at: new Date().toISOString()
            })
          );
          return;
        }
      }
      if (!current || (event !== 'Stop' && event !== 'PermissionRequest')) return;
      if (echoed && (current.marker !== echoed.marker || current.slot !== echoed.slot)) return;
      if (
        event === 'Stop' &&
        input.stop_hook_active !== true &&
        (current.seenInitial || current.attempt > 0)
      )
        return;
      // ZCode has no unique Stop event id. Repeated continuation payloads may
      // describe new work, so retain each as a candidate instead of hiding it.
      // Initial retries and file-level redelivery remain idempotent.
      const attempt =
        event === 'Stop'
          ? input.stop_hook_active === true
            ? Math.max(1, current.attempt + 1)
            : 0
          : Math.max(0, current.attempt);
      const signature = digest([attempt, input.tool_name ?? null, input.tool_input ?? null]);
      if (event === 'PermissionRequest' && current.permission === signature) return;
      const clean = observation.parse({
        ...base,
        slot: current.slot,
        marker: current.marker,
        kind: event === 'Stop' ? 'stop' : 'permission',
        attempt,
        at: new Date().toISOString()
      });
      current = {
        ...current,
        attempt,
        seenInitial: current.seenInitial || (event === 'Stop' && input.stop_hook_active !== true),
        pending: clean,
        ...(event === 'PermissionRequest' ? { permission: signature } : {})
      };
      await atomicWrite(key, JSON.stringify(current));
      await writeEvent(directory, clean);
      delete current.pending;
      await atomicWrite(key, JSON.stringify(current));
      return;
    } finally {
      await release();
    }
  } else {
    if (
      event !== 'Stop' ||
      input.rootConversationId !== sessionId ||
      typeof input.fullyIdle !== 'boolean'
    )
      return;
    identity = extract(input.lastUserInput);
    const why = reason.safeParse(input.terminationReason).data ?? 'OTHER';
    const kind =
      why === 'USER_CANCELED'
        ? 'cancelled'
        : !['NO_TOOL_CALL', 'TERMINAL_STEP_TYPE'].includes(why)
          ? 'error'
          : input.fullyIdle
            ? 'stop'
            : 'busy';
    status = { kind, reason: why, idle: input.fullyIdle, attempt: input.executionNum };
  }
  if (!identity) return;
  const clean = observation.parse({
    ...base,
    ...identity,
    ...status,
    at: new Date().toISOString()
  });
  await atomicWrite(join(directory, randomUUID() + '.event'), JSON.stringify(clean));
}
export function matchHook(task: DeskTask, event: Observation) {
  return (
    (task.repoRoot === event.cwd || task.workingDirectory === event.cwd) &&
    (!event.assistantMarker || task.transport === 'zcode-mcp') &&
    task.engine === event.engine &&
    task.slot === event.slot &&
    task.action?.marker === event.marker &&
    task.action.kind !== 'reconcile' &&
    (!task.sessionId || task.sessionId === event.sessionId) &&
    (!task.hook || task.hook.sessionId === event.sessionId) &&
    // After restart, retain the original round's receipt without treating it as a stop proof.
    ['claimed', 'sent', 'queued', 'running', 'blocked', 'unknown'].includes(task.phase) &&
    (!task.hook || task.hook.at <= event.at) &&
    (task.hook?.attempt ?? 0) <= (event.attempt ?? 0)
  );
}
export function sameHook(previous: Observation | undefined, event: Observation) {
  return previous && digest({ ...previous, at: null }) === digest({ ...event, at: null });
}
/** Atomic .event files survive listener downtime. An unlinked item has already been handled. */
export async function listenInbox(path: string, ingest: (event: Observation) => Promise<void>) {
  const dir = await inboxDirectory(path);
  let closed = false,
    dirty = false,
    job: Promise<void> | undefined,
    timer: ReturnType<typeof setTimeout> | undefined,
    interval = 500;
  async function discard(file: string) {
    try {
      await unlink(file);
    } catch (e) {
      if (!['ENOENT', 'EISDIR', 'EPERM'].includes((e as NodeJS.ErrnoException).code ?? '')) throw e;
    }
  }
  async function drain() {
    do {
      dirty = false;
      const names = (await readdir(dir))
          .filter((n) => /^[a-f0-9-]{36}\.(event|submit)$/.test(n))
          .slice(0, 1024),
        pending = [];
      for (const name of names) {
        if (closed) return;
        const file = join(dir, name);
        try {
          const stat = await lstat(file);
          assertPrivate(stat, 'file');
          if (stat.size > 32768) {
            await discard(file);
            continue;
          }
          const result = observation.safeParse(JSON.parse(await readPrivate(file)));
          if (result.success) pending.push({ file, value: result.data });
          else await discard(file);
        } catch {
          await discard(file);
        }
      }
      for (const { file, value } of pending.sort((a, b) => a.value.at.localeCompare(b.value.at))) {
        if (closed) return;
        await ingest(value);
        await discard(file);
      }
    } while (dirty && !closed);
  }
  function fallback(ms: number) {
    if (timer) clearTimeout(timer);
    if (!closed) {
      timer = setTimeout(queue, ms);
      timer.unref();
    }
  }
  function queue() {
    if (closed) return;
    dirty = true;
    if (job) return;
    let failed = false;
    job = drain()
      .catch(() => {
        failed = true;
      })
      .finally(() => {
        job = undefined;
        if (closed) return;
        interval = failed ? 1000 : Math.min(30000, interval * 2);
        if (dirty) queue();
        else fallback(failed ? 1000 : interval);
      });
  }
  const watcher = watch(dir, (_event, name) => {
    if (!name || name.endsWith('.event') || name.endsWith('.submit')) {
      interval = 1000;
      queue();
    }
  });
  watcher.on('error', () => {
    watcher.close();
    fallback(1000);
  });
  // Low-frequency sweeps recover missing macOS file notifications; idle intervals back off.
  queue();
  fallback(1000);
  return async () => {
    closed = true;
    watcher.close();
    if (timer) clearTimeout(timer);
    await job;
  };
}
