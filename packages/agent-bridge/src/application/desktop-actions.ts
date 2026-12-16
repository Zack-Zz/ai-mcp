import { randomUUID } from 'node:crypto';
import type { DesktopPlan, DesktopWrite } from '../contracts/desktop.js';
import type { DeliveryTask } from '../workspaces/index.js';
import { BridgeError } from '../contracts/errors.js';

type Phase =
  | 'pending'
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
    appVersion: string;
    head: string;
    readOnly: boolean;
    contextHash: string;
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
    !peers.some((p) => p.phase === 'claimed'),
    'Another short input action is pending',
    'DESKTOP_BUSY'
  );
  if (!stopping)
    ensure(
      !peers.some((p) => p.engine === task.engine && occupied(p)),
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
  task.phase = 'claimed';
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
    !peers.some((p) => p.engine === task.engine && p.sessionId === input.sessionId),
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
