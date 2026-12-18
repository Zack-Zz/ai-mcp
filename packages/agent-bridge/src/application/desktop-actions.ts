import {
  armCorrection,
  pendingCorrection,
  overdueCorrection,
  closeCancellation,
  pauseExecution
} from './desktop-rounds.js';
import { releaseHold } from './desktop-resources.js';
import { randomUUID } from 'node:crypto';
import type { Observation } from './desktop-hooks.js';
import type { DesktopPlan, DesktopWrite } from '../contracts/desktop.js';
import type { DeliveryTask } from '../workspaces/index.js';
import { BridgeError } from '../contracts/errors.js';

type Phase =
  | 'pending'
  | 'waiting_resource'
  | 'ready'
  | 'claimed'
  | 'yielded'
  | 'sent'
  | 'queued'
  | 'running'
  | 'blocked'
  | 'unknown'
  | 'stopped'
  | 'cancelled'
  | 'verifying'
  | 'review'
  | 'failed'
  | 'accepted';
type Action = {
  actionId: string;
  marker: string;
  kind: 'check' | 'work' | 'feedback' | 'stop' | 'reconcile';
  prompt: string;
  expiresAt: number;
  issueId?: string;
};
export type DeskTask = DeliveryTask &
  Omit<DesktopPlan['tasks'][number], 'taskSpec'> & {
    desktopProject: string;
    workerRef?: string | undefined;
    transport?: 'zcode-mcp' | 'zcode-remote' | 'antigravity-sidecar' | undefined;
    simulated?: boolean | undefined;
    startedAt?: string;
    finishedAt?: string;
    workReported?: boolean;
    verificationWait?: boolean;
    workerDeadline?: number;
    feedbackDeadline?: number;
    permissionReceipts?: string[];
    executionIntervals?: { start: string; end?: string }[];
    executionIncomplete?: boolean;
    lastActionId?: string;
    lastMarker?: string;
    appVersion: string;
    head: string;
    readOnly: boolean;
    contextHash: string;
    hook?: Observation;
    createdAt?: string;
    deferred?: boolean;
    resourceWait?: {
      since: string;
      prior: Phase;
      operation: 'claim' | 'verify';
      pressure: 'warning' | 'critical';
      snapshotId?: string;
      delayed?: boolean;
    };
    resourceWaitMs?: number;
    resourceReady?: boolean;
    verificationResume?: { snapshotId: string; artifact: import('../contracts/types.js').Artifact };
    updatedAt?: string;
    decisionEpoch?: number;
    phase: Phase;
    sessionId?: string;
    action?: Action;
    interrupted?: Action;
    note?: string;
    previous?: Phase;
    cancelling?: boolean;
    issues: { issueId: string; message: string; sent: boolean; applied?: boolean }[];
    delivery?: {
      deliveryId: string;
      snapshotId: string;
      changed: string[];
      outOfScope: string[];
      verifications: {
        id: string;
        exitCode: number | null;
        durationMs: number;
        diagnostic: string;
      }[];
      artifacts: { artifactId: string; name: string; sha256: string; size: number }[];
    };
  };
type Claim = Extract<DesktopWrite, { verb: 'claim' }>;
type Report = Extract<DesktopWrite, { verb: 'report' }>;
export function ensure(
  condition: unknown,
  message: string,
  code = 'STATE_CONFLICT'
): asserts condition {
  if (!condition) throw new BridgeError(code, message);
}
export const ended = (task: DeskTask) => ['accepted', 'cancelled'].includes(task.phase);
const activePhases = ['claimed', 'sent', 'queued', 'running', 'blocked', 'unknown'];
export const occupied = (task: DeskTask) =>
  activePhases.includes(task.phase) ||
  (task.phase === 'yielded' && activePhases.includes(task.previous ?? ''));
export function checkGraph(plan: DesktopPlan) {
  const byId = new Map(plan.tasks.map((t) => [t.slot, t]));
  ensure(byId.size === plan.tasks.length, 'Duplicate task slot', 'INVALID_ARGUMENT');
  const seen = new Set<string>();
  function visit(id: string, chain: string[]) {
    if (seen.has(id)) return;
    const task = byId.get(id);
    ensure(task, 'Unknown dependency', 'INVALID_ARGUMENT');
    ensure(!chain.includes(id), 'Task dependency cycle', 'INVALID_ARGUMENT');
    for (const parent of task.dependsOn) visit(parent, [...chain, id]);
    seen.add(id);
  }
  for (const id of byId.keys()) visit(id, []);
}
export function claimAction(task: DeskTask, input: Claim, peers: DeskTask[]) {
  if (task.phase === 'yielded') {
    ensure(
      input.resume && input.focus === 'clear',
      'Wait until the user has yielded focus and resume explicitly',
      'FOCUS_HELD'
    );
    task.phase = task.previous!;
    delete task.previous;
  }
  const stopping =
    task.cancelling &&
    occupied(task) &&
    task.action?.kind !== 'stop' &&
    task.phase !== 'claimed' &&
    task.phase !== 'unknown';
  const issue = task.issues.find((f) => !f.sent);
  const correction = issue && ['stopped', 'failed', 'review'].includes(task.phase);
  ensure(
    stopping || correction || task.phase === 'ready' || task.phase === 'pending',
    'No eligible desktop action'
  );
  if (input.focus === 'busy') {
    task.previous = task.phase;
    task.phase = 'yielded';
    task.note = 'Resume only after the user is done and the target is clear';
    return;
  }
  ensure(
    task.workerRef || !peers.some((p) => p.phase === 'claimed' && !p.workerRef),
    'Another short input action is pending',
    'DESKTOP_BUSY'
  );
  if (!stopping)
    ensure(
      !peers.some(
        (p) =>
          p.engine === task.engine &&
          occupied(p) &&
          (!task.workerRef || !p.workerRef || p.sessionId === task.sessionId)
      ),
      'Another desktop turn is active',
      'DESKTOP_BUSY'
    );
  const kind = stopping
    ? 'stop'
    : task.phase === 'pending'
      ? 'check'
      : correction
        ? 'feedback'
        : 'work';
  const marker = 'desk-' + randomUUID().slice(0, 13);
  const context = '[' + task.slot + ' ' + marker + '] ';
  const check =
    'Check ' +
    task.projectId +
    ' (read-only). Reply with this marker, actual Git root and full HEAD. No edits or builds. Then stop.';
  const work = [
    kind === 'feedback'
      ? 'Correction ' + issue?.issueId + ' ' + issue?.message
      : task.spec.objective,
    'Plan and carry out the whole outcome independently. Organize your own steps, check your work and consolidate findings into a single final response. Pause only for a blocker or a decision outside scope.',
    (task.readOnly ? 'Read-only. Never edit files. Inspect only ' : 'Edit only ') +
      JSON.stringify(task.spec.writeScope) +
      ' in ' +
      task.repoRoot +
      '.',
    'Acceptance: ' + task.spec.acceptanceCriteria.join(' / '),
    ...task.spec.constraints,
    ...task.spec.contextRefs.map((ref) => ref.path + ' ' + (ref.description ?? '')),
    'No staging, commits, pushes, installs, deployment, delegation, builds or new worktrees. Reply with the marker, results and blockers. Then stop.'
  ].join('\n');
  task.previous = task.phase;
  if (stopping && task.action) task.interrupted = task.action;
  task.action = {
    actionId: randomUUID(),
    marker,
    kind,
    expiresAt: Date.now() + 90000,
    prompt:
      context +
      (kind === 'check'
        ? check
        : kind === 'stop'
          ? 'Stop only the bound turn. Check its queue and background tools.'
          : work),
    ...(correction ? { issueId: issue.issueId } : {})
  };
  if (task.workerRef) {
    ensure(kind === 'work' || kind === 'feedback', 'Only background work can be claimed');
    delete task.workReported;
    delete task.feedbackDeadline;
    delete task.permissionReceipts;
    task.executionIntervals ??= [];
    delete task.startedAt;
    delete task.finishedAt;
    delete task.delivery;
    task.phase = 'queued';
    task.workerDeadline = Date.now() + (task.spec.limits?.timeoutMs ?? 1800000);
    task.action.expiresAt = task.workerDeadline;
    task.action.prompt +=
      '\nAction ' +
      task.action.actionId +
      '. At startup and major phase boundaries, check bridge_worker_status with this actionId and marker. If cancelling, stop new work, drain other tools and pending input, then finish and end the turn marked cancelled. Report running with bridge_worker_report on actual start and resumption. Report blocked while waiting for permission. After your self-checks, with no queued edits or background tools, call bridge_worker_finish for this action and marker with queueEmpty=true and toolsIdle=true. Then end the turn with a final response starting exactly with ' +
      context.trim() +
      '. If blocked report blocked. Never start heavy builds yourself.';
    ensure(
      Buffer.byteLength(task.action.prompt) <= 65536,
      'Background task exceeds 64 KiB',
      'INPUT_LIMIT'
    );
  } else task.phase = 'claimed';
  delete task.note;
}
export function recordAction(task: DeskTask, input: Report, peers: DeskTask[]) {
  const action = task.action;
  ensure(
    occupied(task) &&
      action &&
      action.actionId === input.actionId &&
      action.marker === input.marker,
    'Stale desktop action or marker',
    'INVALID_TASK_BINDING'
  );
  ensure(
    input.sessionId !== input.coordinatorSessionId,
    'Coordinator cannot be the execution session',
    'SESSION_MISMATCH'
  );
  ensure(
    !task.sessionId || task.sessionId === input.sessionId,
    'Session mismatch',
    'SESSION_MISMATCH'
  );
  if (input.status === 'yielded') {
    const reconciled =
      task.phase === 'unknown' &&
      input.notSent &&
      input.stopped &&
      input.queueEmpty &&
      input.toolsIdle;
    ensure(
      (task.phase === 'claimed' || reconciled) &&
        task.previous &&
        (action.kind !== 'stop' || (task.phase === 'claimed' && input.notSent)),
      'Only an unsent input can be yielded'
    );
    // An unsent stop leaves the original execution active and cancellation pending.
    task.phase = task.cancelling && action.kind !== 'stop' ? 'cancelled' : 'yielded';
    if (action.kind === 'stop' && task.interrupted) task.action = task.interrupted;
    else delete task.action;
    delete task.interrupted;
    return;
  }
  if (input.note) task.note = input.note;
  if (input.status === 'unknown') {
    task.phase = 'unknown';
    return;
  }
  ensure(
    !peers.some(
      (p) => !ended(p) && !p.deferred && p.engine === task.engine && p.sessionId === input.sessionId
    ),
    'Desktop session is already bound',
    'SESSION_MISMATCH'
  );
  task.sessionId = input.sessionId;
  if (action.kind === 'reconcile')
    ensure(input.status === 'stopped', 'Recovery actions only observe a fully stopped round');
  if (input.status === 'confirmed' || input.status === 'stopped') {
    ensure(
      input.stopped && input.queueEmpty && input.toolsIdle,
      'Check turn, pending messages and background tools before release'
    );
    if (input.status === 'confirmed') {
      ensure(
        action.kind === 'check' && input.repoRoot === task.repoRoot && input.head === task.head,
        'Check-in did not match project binding',
        'INVALID_TASK_BINDING'
      );
      task.phase = task.cancelling ? 'cancelled' : 'ready';
    } else {
      ensure(action.kind !== 'check' || task.cancelling, 'A check-in needs explicit confirmation');
      if (action.issueId && !task.cancelling) {
        ensure(
          input.appliedIssueId === action.issueId,
          'Feedback requires evidence that its issue was processed'
        );
        task.issues.find((i) => i.issueId === action.issueId)!.applied = true;
      }
      ensure(!input.cancelled || task.cancelling, 'No pending cancellation');
      task.phase = task.cancelling ? 'cancelled' : 'stopped';
    }
    delete task.action;
    delete task.interrupted;
    delete task.previous;
  } else {
    ensure(
      !(task.phase === 'running' && ['sent', 'queued'].includes(input.status)),
      'Out-of-order desktop event'
    );
    task.phase = input.status;
  }
  if (action.issueId && ['sent', 'queued', 'running', 'stopped'].includes(input.status))
    task.issues.find((i) => i.issueId === action.issueId)!.sent = true;
}

export function transitionTask(
  original: DeskTask,
  args: Exclude<DesktopWrite, { verb: 'create' }>,
  peers: DeskTask[],
  drift: boolean
) {
  ensure(!ended(original), 'Desktop task closed');
  const task = structuredClone(original);
  if (task.resourceWait)
    ensure(args.verb === 'cancel', 'Resource recovery is still pending', 'MEMORY_PRESSURE_RETRY');

  if (drift) {
    ensure(
      args.verb === 'cancel' ||
        (task.cancelling && (args.verb === 'claim' || args.verb === 'report')),
      'Desktop registration changed. Only cancellation and reconciliation are available',
      'CONFIG_MISMATCH'
    );
  }
  switch (args.verb) {
    case 'claim':
      claimAction(task, args, peers);
      delete task.resourceReady;
      if (task.action?.actionId !== original.action?.actionId) delete task.hook;
      ensure(
        !task.cancelling || task.phase === 'yielded' || task.action?.kind === 'stop',
        'Only stop actions are allowed during cancellation'
      );
      break;
    case 'report':
      if (task.workerRef)
        ensure(
          args.status === 'stopped' &&
            (task.phase === 'unknown' || (task.cancelling && args.cancelled)),
          'Only a stopped recovery or the exact pending cancellation may be reconciled',
          'POLICY_DENIED'
        );
      recordAction(task, args, peers);
      if (!task.action || task.sessionId !== task.hook?.sessionId) delete task.hook;
      break;
    case 'feedback':
      ensure(
        !task.cancelling &&
          task.sessionId &&
          task.action?.kind !== 'check' &&
          !['unknown', 'verifying', 'ready', 'claimed', 'yielded'].includes(task.phase),
        'No confirmed desktop work to correct'
      );
      ensure(
        !task.issues.some((i) => i.issueId === args.issueId),
        'Duplicate correction',
        'IDEMPOTENCY_CONFLICT'
      );
      task.issues.push({ issueId: args.issueId, message: args.message, sent: false });
      if (task.phase === 'review' || (task.workerRef && task.phase === 'failed'))
        task.phase = 'stopped';
      break;
    case 'cancel':
      if (task.workerRef) pauseExecution(task);
      delete task.resourceReady;
      if (task.resourceWait) {
        const released = releaseHold(task);
        released.phase = 'cancelled';
        return released;
      }
      if (
        task.phase === 'verifying' ||
        occupied(task) ||
        (task.phase === 'yielded' && task.cancelling)
      )
        task.cancelling = true;
      else task.phase = 'cancelled';
      break;
    case 'verify':
      ensure(
        ['stopped', 'failed', 'review'].includes(task.phase) &&
          !task.issues.some((i) => !i.applied),
        'Stop and resolve pending issues before verification'
      );
      delete task.resourceReady;
      delete task.verificationResume;
      task.phase = 'verifying';
      task.decisionEpoch = (task.decisionEpoch ?? 0) + 1;
      delete task.delivery;
      break;
    case 'review':
      ensure(
        task.phase === 'review' && task.delivery?.deliveryId === args.deliveryId,
        'Delivery does not match this review'
      );
      task.phase = args.verdict === 'accept' ? 'accepted' : 'stopped';
      task.note = args.note;
      break;
  }
  if (
    task.phase !== original.phase &&
    ['blocked', 'unknown', 'cancelled', 'failed'].includes(task.phase)
  )
    task.decisionEpoch = (task.decisionEpoch ?? 0) + 1;
  if (task.workerRef && task.phase === 'cancelled') closeCancellation(task);
  armCorrection(task);
  return task;
}

export function taskView(t: DeskTask) {
  return {
    slot: t.slot,
    transport: t.transport ?? 'desktop-ui',
    simulated: t.simulated ?? false,
    startedAt: t.startedAt,
    executionIntervals: t.executionIntervals,
    executionIncomplete: t.executionIncomplete,
    feedbackPending: pendingCorrection(t),
    feedbackOverdue: overdueCorrection(t),
    finishedAt: t.finishedAt,
    verificationWait: t.verificationWait,
    workReported: t.workReported,
    title: t.spec.objective.slice(0, 160),
    acceptanceCriteria: t.spec.acceptanceCriteria.slice(0, 8).map((value) => value.slice(0, 240)),
    updatedAt: t.updatedAt,
    createdAt: t.createdAt,
    resourceWaitMs: t.resourceWaitMs,
    resourceWait: t.resourceWait,
    resourceReady: t.resourceReady,
    ...(t.hook
      ? {
          hook: {
            kind: t.hook.kind,
            at: t.hook.at,
            idle: t.hook.idle,
            reason: t.hook.reason,
            sessionId: t.hook.sessionId
          }
        }
      : {}),
    taskId: t.taskId,
    engine: t.engine,
    projectId: t.projectId,
    desktopProject: t.desktopProject,
    appVersion: t.appVersion,
    readOnly: t.readOnly,
    repoRoot: t.repoRoot,
    head: t.head,
    phase: t.phase,
    sessionId: t.sessionId,
    dependsOn: t.dependsOn,
    action: t.action,
    issues: t.issues,
    note: t.note,
    cancelling: t.cancelling,
    delivery: t.delivery
  };
}

export function reconcile() {
  return {
    actionId: randomUUID(),
    marker: 'reconcile-' + randomUUID(),
    kind: 'reconcile' as const,
    prompt:
      'Read-only recovery. Do not send or restart work. Confirm the original session round, queue and background tools are all stopped.',
    expiresAt: 0
  };
}
