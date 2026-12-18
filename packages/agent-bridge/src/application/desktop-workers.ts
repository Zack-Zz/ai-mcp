import {
  startExecution,
  pauseExecution,
  armCorrection,
  closeCancellation
} from './desktop-rounds.js';
import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { digest } from '../runtime/journal.js';
import type { Caller, BridgeConfig } from '../contracts/validation.js';
import type { DesktopPlan } from '../contracts/desktop.js';
import { threadUuid } from '../wake/queue.js';
import { ensure, ended, type DeskTask } from './desktop-actions.js';
import { BridgeError } from '../contracts/errors.js';
import type { Team } from './decisions.js';
const id = z.string().regex(/^[a-zA-Z0-9_.:-]{1,128}$/);
const base = { groupId: id, slot: id };
const takeSchema = z.strictObject({
  ...base,
  repoRoot: z.string().min(1).max(4096).optional(),
  waitMs: z.int().min(0).max(45000).default(0)
});
const statusSchema = z.strictObject({ ...base, sessionId: id, marker: id, actionId: id });
const reportSchema = z
  .strictObject({
    ...base,
    sessionId: id,
    marker: id,
    actionId: id,
    requestId: id,
    status: z.enum(['running', 'unknown', 'blocked', 'finished']),
    toolsIdle: z.literal(true).optional(),
    queueEmpty: z.literal(true).optional()
  })
  .refine((r) => r.status !== 'finished' || (r.toolsIdle && r.queueEmpty));
type Report = z.infer<typeof reportSchema>;
export type Assignment = {
  team: Team & { owner: string; session: string };
  task: DeskTask;
  owner: Caller;
  key: string;
};
type Port = {
  find: (worker: Caller, group: string, slot: string) => Assignment | undefined;
  claim: (a: Assignment, requestId: string, signal?: AbortSignal) => Promise<DeskTask>;
  report: (worker: Caller, report: Report, hash: string) => Promise<unknown>;
};
export function validateMode(config: BridgeConfig, plan: DesktopPlan) {
  const quiet = plan.quietMode === true;
  ensure(
    !plan.completionPolicy || quiet,
    'Completion policies require background execution',
    'INVALID_ARGUMENT'
  );
  if (plan.wakeTransport === 'codex-queue')
    ensure(
      quiet && config.codexQueue && threadUuid.test(plan.coordinatorSessionId),
      'Queue requires an explicitly enabled quiet group, thread UUID and Codex home',
      'POLICY_DENIED'
    );
  for (const task of plan.tasks) {
    const profile = config.desktopProfiles?.find(
      (p) => task.engine === p.engine && task.projectId === p.projectId
    );
    ensure(
      !!profile?.workerRef === quiet,
      'Quiet execution requires dedicated workers on every slot. GUI fallback is disabled.',
      'UNSUPPORTED_CAPABILITY'
    );
    if (quiet) {
      const worker = config.clients.find((c) => c.id === profile?.workerRef)!;
      ensure(
        worker.sessionId !== plan.coordinatorSessionId,
        'Coordinator cannot act as a worker',
        'SESSION_MISMATCH'
      );
      ensure(
        task.taskSpec.verificationIds.length,
        'Quiet dispatch requires a registered independent check',
        'INVALID_VERIFICATION'
      );
    }
  }
}
export function claimable({ team, task }: Assignment) {
  if (task.cancelling) return false;
  return (
    (task.phase === 'ready' || (task.phase === 'stopped' && task.issues.some((i) => !i.sent))) &&
    task.dependsOn.every((slot) =>
      team.tasks.some((p) => p.slot === slot && p.phase === 'accepted')
    )
  );
}
export function workerReport(t: DeskTask, input: Report): DeskTask {
  ensure(
    t.sessionId === input.sessionId &&
      t.action?.actionId === input.actionId &&
      t.action.marker === input.marker,
    'Stale background action or session',
    'INVALID_TASK_BINDING'
  );
  ensure(
    ['running', 'queued', 'blocked'].includes(t.phase),
    'Reconcile this delivery with the original controller'
  );
  const task = structuredClone(t);
  if (input.status === 'running' || input.status === 'finished') {
    if (input.status === 'running' && !task.workReported && !task.cancelling) {
      if (task.hook?.kind === 'permission') delete task.hook;
      if (!task.hook || ['busy', 'submitted'].includes(task.hook.kind)) startExecution(task);
    }
    task.phase = 'running';
    if (input.status === 'finished') {
      if (!task.startedAt) task.executionIncomplete = true;
      pauseExecution(task);
      task.workReported = true;
      task.workerDeadline = Math.min(task.workerDeadline ?? Infinity, Date.now() + 60000);
    }
  } else {
    pauseExecution(task);
    task.phase = input.status;
    task.decisionEpoch = (t.decisionEpoch ?? 0) + 1;
  }
  return task;
}
/** A completion signal and the independently received end of the same round are both necessary. */
export function finishCandidate(task: DeskTask) {
  if (
    !task.workerRef ||
    !task.workReported ||
    !task.action ||
    task.phase !== 'running' ||
    !(
      task.hook?.kind === 'stop' ||
      (task.cancelling && task.hook?.kind === 'cancelled' && task.hook.idle === true)
    ) ||
    task.hook.sessionId !== task.sessionId ||
    task.hook.marker !== task.action.marker ||
    (task.engine === 'antigravity' && task.hook.idle !== true)
  )
    return task;
  const result = structuredClone(task);
  result.finishedAt = new Date().toISOString();
  result.lastActionId = task.action.actionId;
  result.lastMarker = task.action.marker;
  if (task.action.issueId) {
    const issue = result.issues.find((i) => i.issueId === task.action!.issueId);
    if (issue) {
      if (!task.cancelling) issue.applied = true;
      issue.sent = true;
    }
  }
  result.phase = task.cancelling
    ? 'cancelled'
    : result.issues.some((i) => !i.applied)
      ? 'stopped'
      : 'verifying';
  result.decisionEpoch = (task.decisionEpoch ?? 0) + 1;
  delete result.action;
  delete result.previous;
  delete result.workerDeadline;
  if (result.phase === 'cancelled') closeCancellation(result);
  armCorrection(result);
  return result;
}

/** The caller and assigned slot come from the authenticated runtime, never the worker prompt. */
export class DesktopWorkers {
  private events = new EventEmitter();
  private closed = false;
  private revision = 0;
  private readonly taking = new Set<string>();
  constructor(private port: Port) {
    this.events.setMaxListeners(0);
  }
  notify() {
    this.revision++;
    this.events.emit('change');
  }
  close() {
    this.closed = true;
    this.notify();
  }
  async dispatch(worker: Caller, operation: string, input: unknown, signal?: AbortSignal) {
    ensure(
      worker.role === 'worker' && worker.sessionId,
      'A registered background worker is required',
      'POLICY_DENIED'
    );
    if (operation === 'worker.status') {
      const parsed = statusSchema.safeParse(input);
      ensure(parsed.success, 'Invalid worker status lookup', 'INVALID_ARGUMENT');
      const { groupId, slot, actionId, sessionId, marker } = parsed.data;
      const task = this.port.find(worker, groupId, slot)?.task;
      ensure(
        task &&
          task.sessionId === sessionId &&
          task.action?.actionId === actionId &&
          task.action.marker === marker,
        'Status lookup requires the exact action and worker session',
        'INVALID_TASK_BINDING'
      );
      return { groupId, slot, phase: task.phase, cancelling: !!task.cancelling };
    }
    if (operation === 'worker.report') {
      const r = reportSchema.safeParse(input);
      ensure(r.success, 'Invalid worker report', 'INVALID_ARGUMENT');
      return this.port.report(worker, r.data, digest(r.data));
    }
    const parsed = takeSchema.safeParse(input);
    ensure(
      operation === 'worker.take' && parsed.success,
      'Invalid worker claim',
      'INVALID_ARGUMENT'
    );
    const { groupId, slot, waitMs } = parsed.data;
    const deadline = Date.now() + waitMs;
    for (;;) {
      if (signal?.aborted) throw new BridgeError('REQUEST_ABORTED', 'Worker wait was cancelled');
      ensure(!this.closed, 'Worker service stopped', 'RUNTIME_STOPPING');
      if (waitMs > 0 && Date.now() >= deadline) return { groupId, job: null };
      const rev = this.revision;
      const a = this.port.find(worker, groupId, slot);
      if (a && parsed.data.repoRoot !== undefined)
        ensure(
          a.task.repoRoot === parsed.data.repoRoot,
          'Repository changed before worker admission',
          'INVALID_TASK_BINDING'
        );
      if (a && ended(a.task)) return { groupId, job: null, complete: true };
      if (a && claimable(a) && !this.taking.has(a.task.taskId)) {
        const id = a.task.taskId;
        this.taking.add(id);
        try {
          const task = await this.port.claim(a, randomUUID(), signal);
          if (signal?.aborted)
            throw new BridgeError(
              'REQUEST_ABORTED',
              'Worker claim committed before cancellation; reconcile the original task',
              'unknown'
            );
          ensure(task.action && task.phase === 'queued', 'Claim was cancelled during admission');
          const { actionId, marker, prompt } = task.action;
          return {
            groupId,
            job: {
              slot,
              projectId: task.projectId,
              engine: task.engine,
              sessionId: task.sessionId,
              repoRoot: task.repoRoot,
              actionId,
              marker,
              prompt
            }
          };
        } catch (error) {
          if (!(error instanceof BridgeError) || error.code !== 'MEMORY_PRESSURE_RETRY')
            throw error;
        } finally {
          this.taking.delete(id);
        }
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) return { groupId, job: null };
      if (rev !== this.revision) continue;
      await new Promise<void>((resolve) => {
        const done = () => {
          clearTimeout(timer);
          this.events.off('change', done);
          signal?.removeEventListener('abort', done);
          resolve();
        };
        const timer = setTimeout(done, remaining);
        this.events.once('change', done);
        signal?.addEventListener('abort', done, { once: true });
        if (signal?.aborted) done();
      });
    }
  }
}
