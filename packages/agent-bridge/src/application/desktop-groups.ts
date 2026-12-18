import { checkPressure } from './desktop-resources.js';
import { workspaceActivity } from '../workspaces/activity.js';
import { verificationIdle } from '../workspaces/verification.js';
import { inspectDesktopInputs } from '../workspaces/index.js';
import { randomUUID } from 'node:crypto';
import { contextFingerprint } from '../workspaces/context.js';
import type { Artifact } from '../contracts/types.js';
import type { BridgeConfig, Caller, ProjectConfig } from '../contracts/validation.js';
import type { DesktopPlan, DesktopWrite } from '../contracts/desktop.js';
import { digest } from '../runtime/journal.js';
import { inspectWorkspace, prepareWorkspace } from '../workspaces/index.js';
import { coordination, type NotificationState } from './desktop-notifications.js';
import { validateMode } from './desktop-workers.js';
import { armCorrection, pauseExecution } from './desktop-rounds.js';
import {
  occupied,
  reconcile,
  checkGraph,
  ensure,
  taskView,
  transitionTask,
  type DeskTask
} from './desktop-actions.js';
export type Group = NotificationState & {
  groupId: string;
  owner: string;
  session: string;
  configHash: string;
  tasks: DeskTask[];

  artifactIndex?: Record<string, Artifact[]>;
};
export type Update = { group: Group; slot?: string; reason: string; key?: string; hash?: string };
export function replaceTask(group: Group, task: DeskTask): Group {
  const tasks = group.tasks.map((t) => (t.taskId === task.taskId ? task : t));
  if (task.phase === 'accepted' && group.quietMode) {
    for (const [index, child] of tasks.entries()) {
      if (
        child.workerRef &&
        child.phase === 'ready' &&
        !child.workerDeadline &&
        child.dependsOn.includes(task.slot) &&
        child.dependsOn.every((slot) =>
          tasks.some((p) => p.slot === slot && p.phase === 'accepted')
        )
      )
        tasks[index] = {
          ...child,
          workerDeadline: Date.now() + (child.spec.limits?.timeoutMs ?? 1800000)
        };
    }
  }
  return { ...group, tasks };
}
export function registration(config: BridgeConfig, tasks: DeskTask[]) {
  return digest(
    tasks.map((t) => {
      const project = config.projects.find((p) => p.id === t.projectId);
      return {
        ...(t.workerRef
          ? {
              worker: config.clients.find((c) => c.id === t.workerRef),
              inbox: config.desktopInbox,
              queue: config.codexQueue
            }
          : {}),
        profile: config.desktopProfiles?.find(
          (p) => p.engine === t.engine && p.projectId === t.projectId
        ),
        project: project && {
          ...project,
          verifications: t.spec.verificationIds.map((id) =>
            project.verifications.find((v) => v.id === id)
          )
        }
      };
    })
  );
}
export async function prepareGroup(
  config: BridgeConfig,
  caller: Caller,
  plan: DesktopPlan,
  projectFor: (caller: Caller, id: string) => ProjectConfig,
  busy: (root: string) => boolean,
  nativeBusy: (root: string) => boolean
) {
  checkGraph(plan);
  validateMode(config, plan);
  const roots = new Set<string>();
  const entries = [];
  for (const task of plan.tasks) {
    const profile = config.desktopProfiles?.find(
      (p) => p.engine === task.engine && p.projectId === task.projectId
    );
    ensure(profile, 'A matching desktop profile is required', 'UNSUPPORTED_CAPABILITY');
    const project = projectFor(caller, task.projectId);
    const inspection = await inspectWorkspace(project, 'existing', task.taskSpec);
    ensure(!roots.has(inspection.repoRoot), 'Only one task per repository', 'WORKSPACE_BUSY');
    roots.add(inspection.repoRoot);
    if (!task.dependsOn.length)
      ensure(
        !busy(inspection.repoRoot) && !nativeBusy(inspection.repoRoot),
        'Workspace in use',
        'WORKSPACE_BUSY'
      );
    entries.push({ task, profile, project, inspection });
  }
  return entries;
}
export function groupView(
  group: Group,
  cursor: number,
  recoveryOnly: boolean,
  inbox: boolean,
  listenerUntil: number | undefined,
  listenerKind: 'host' | 'wake' | undefined,
  verificationWaiting: Set<string>
) {
  return structuredClone({
    groupId: group.groupId,
    cursor: cursor,
    coordination: {
      ...coordination(group, listenerUntil, inbox),
      listenerKind: listenerKind
    },
    ...(recoveryOnly ? { recoveryOnly: true } : {}),
    mode: group.quietMode ? 'background' : 'codex-assisted',
    quietMode: !!group.quietMode,
    completionPolicy: group.completionPolicy,
    tasks: group.tasks.map((t) => ({
      ...taskView(t),
      verificationWait: verificationWaiting.has(t.taskId)
    }))
  });
}

export async function createGroupTask(
  config: BridgeConfig,
  entry: Awaited<ReturnType<typeof prepareGroup>>[number]
): Promise<DeskTask> {
  const { task, profile, project, inspection } = entry;
  const taskId = 'task_' + randomUUID();
  const binding = task.dependsOn.length
    ? {
        deferred: true,
        repoRoot: inspection.repoRoot,
        workspaceRoot: inspection.repoRoot,
        workingDirectory: inspection.workingDirectory,
        baselineRef: inspection.baselineRef,
        baselineSnapshotId: ''
      }
    : await prepareWorkspace(config.stateRoot, project, 'existing', taskId, task.taskSpec);
  ensure(
    binding.baselineRef === inspection.baselineRef && binding.repoRoot === inspection.repoRoot,
    'Source changed since preflight'
  );
  const worker = profile.workerRef
    ? config.clients.find((c) => c.id === profile.workerRef)
    : undefined;
  return {
    ...profile,
    ...(worker?.sessionId
      ? {
          sessionId: worker.sessionId,
          ...(!task.dependsOn.length
            ? { workerDeadline: Date.now() + (task.taskSpec.limits?.timeoutMs ?? 1800000) }
            : {})
        }
      : {}),
    ...binding,
    taskId,
    slot: task.slot,
    head: binding.baselineRef,
    contextHash: await contextFingerprint(project, task.taskSpec),
    readOnly: project.permissionProfile === 'read-only',
    phase: worker ? 'ready' : 'pending',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    dependsOn: task.dependsOn,
    spec: task.taskSpec,
    issues: []
  };
}
export async function checkGroupInputs(
  caller: Caller,
  group: Group,
  original: DeskTask,
  args: Exclude<DesktopWrite, { verb: 'create' }>,
  port: {
    stateRoot: string;
    transition: (
      group: Group,
      original: DeskTask,
      args: Exclude<DesktopWrite, { verb: 'create' }>
    ) => DeskTask;
    project: (caller: Caller, id: string) => ProjectConfig;
    assertCurrent: (task: DeskTask) => Promise<void>;
    checkContext: (task: DeskTask) => Promise<void>;
  }
) {
  const task = port.transition(group, original, args);
  if (args.verb === 'report') {
    if (original.action?.kind === 'reconcile' && args.status === 'stopped')
      ensure(
        await verificationIdle(port.stateRoot),
        'Verification process group has not stopped',
        'VERIFICATION_STOP_UNKNOWN'
      );
    if (args.status === 'confirmed' && !original.cancelling) {
      const current = await inspectDesktopInputs(port.stateRoot, task);
      ensure(
        current.snapshotId === task.baselineSnapshotId,
        'Input changed during read-only check-in'
      );
    }
    return;
  }
  if (task.cancelling || task.phase === 'yielded') return;
  const enteringWork =
    args.verb === 'claim' && task.action && ['work', 'feedback'].includes(task.action.kind);
  if (enteringWork) await checkPressure();
  for (const slot of task.dependsOn) {
    const dependency = group.tasks.find((t) => t.slot === slot)!;
    ensure(dependency.phase === 'accepted', 'Waiting for dependency ' + slot);
    await port.assertCurrent(dependency);
  }
  if (args.verb === 'review') return port.assertCurrent(task);
  await port.checkContext(task);
  if (args.verb !== 'claim') return;
  if (task.action?.kind === 'work') {
    const inputs = await inspectDesktopInputs(port.stateRoot, task);
    ensure(
      inputs.snapshotId === task.baselineSnapshotId,
      'Workspace changed after check-in. Review changes before sending',
      'STALE_INPUT'
    );
  }
  const current = await inspectWorkspace(
    port.project(caller, task.projectId),
    'existing',
    task.spec
  );
  ensure(
    current.repoRoot === task.repoRoot &&
      current.baselineRef === task.head &&
      current.workingDirectory === task.workingDirectory,
    'Workspace or HEAD changed'
  );
  if (enteringWork) {
    await checkPressure();
    return workspaceActivity(task.repoRoot);
  }
}
export async function checkGroupContext(config: BridgeConfig, task: DeskTask) {
  const project = config.projects.find((p) => p.id === task.projectId)!;
  ensure(
    !task.spec.contextRefs.length ||
      task.contextHash === (await contextFingerprint(project, task.spec)),
    'Shared context changed; reconcile this plan before proceeding',
    'STALE_INPUT'
  );
}
export type Host = {
  serialize<T>(fn: () => Promise<T>): Promise<T>;
  nativeBusy(root: string): boolean;
};
export function groupTransition(
  group: Group,
  original: DeskTask,
  args: Exclude<DesktopWrite, { verb: 'create' }>,
  tasks: DeskTask[],
  drift: boolean
) {
  return transitionTask(
    original,
    args,
    tasks.filter((t) => t.taskId !== original.taskId),
    drift
  );
}

export function recoverGroup(group: Group) {
  const next = structuredClone(group);
  let changed = false;
  if (next.notification?.status === 'dispatching') {
    next.notification = { ...next.notification, status: 'unknown' };
    changed = true;
  }
  for (const task of next.tasks) {
    if (!task.feedbackDeadline) {
      armCorrection(task);
      if (task.feedbackDeadline) changed = true;
    }
    if ((occupied(task) && task.phase !== 'yielded') || task.phase === 'verifying') {
      task.note =
        'Runtime restarted. Reconcile the previous turn and any running commands before continuing.';
      if (task.phase === 'verifying' && !task.action) task.action = reconcile();
      if (task.workerRef) {
        pauseExecution(task, task.updatedAt);
        task.executionIncomplete = true;
      }
      task.phase = 'unknown';
      changed = true;
    }
  }
  return changed ? next : undefined;
}
