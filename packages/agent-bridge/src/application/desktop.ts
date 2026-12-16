import { contextFingerprint } from '../workspaces/context.js';
import { randomUUID } from 'node:crypto';
import { workspaceActivity } from '../workspaces/activity.js';
import type { Artifact } from '../contracts/types.js';
import { memoryPressure } from '../runtime/memory-pressure.js';
import { DesktopProgress } from './desktop-progress.js';
import { verificationIdle } from '../workspaces/verification.js';
import { BridgeError } from '../contracts/errors.js';
import { type DesktopPlan, type DesktopWrite, parseDesktop } from '../contracts/desktop.js';
import type { BridgeConfig, Caller, ProjectConfig } from '../contracts/validation.js';
import { type Journal, digest } from '../runtime/journal.js';
import {
  inspectWorkspace,
  prepareWorkspace,
  inspectDesktopInputs,
  captureDelivery
} from '../workspaces/index.js';
import {
  claimAction,
  recordAction,
  checkGraph,
  ensure,
  occupied,
  ended,
  type DeskTask
} from './desktop-actions.js';

type Group = {
  groupId: string;
  owner: string;
  session: string;
  configHash: string;
  tasks: DeskTask[];
  artifactIndex?: Record<string, Artifact[]>;
};
type Update = { group: Group; slot?: string; reason: string; key?: string; hash?: string };
type TaskWrite = Exclude<DesktopWrite, { verb: 'create' }>;
type Creating = Extract<DesktopWrite, { verb: 'create' }>;
function reconcile() {
  return {
    actionId: randomUUID(),
    marker: 'reconcile-' + randomUUID(),
    kind: 'reconcile' as const,
    prompt:
      'Read-only recovery. Do not send or restart work. Confirm the original session round, queue and background tools are all stopped.',
    expiresAt: 0
  };
}
function replaceTask(group: Group, task: DeskTask): Group {
  return { ...group, tasks: group.tasks.map((t) => (t.taskId === task.taskId ? task : t)) };
}
type Host = {
  serialize<T>(fn: () => Promise<T>): Promise<T>;
  nativeBusy(root: string): boolean;
};
const keyOf = (caller: string, id: string) => JSON.stringify([caller, id]);
const groupKey = (g: Group) => keyOf(g.owner, g.groupId);

/** The runtime holds leases and observations. Only the opted-in Codex host can operate a desktop. */
export class DesktopCoordinator {
  private groups = new Map<string, Group>();
  private receipts = new Map<string, string>();
  private progress = new Map<string, DesktopProgress>();
  private jobs = new Map<string, { controller: AbortController; done: Promise<void> }>();
  private closed = false;
  private reservations = new Set<string>();
  private preparing = new Set<string>();
  private pending = new Map<string, { hash: string; done: Promise<unknown> }>();
  private writes: Promise<unknown> = Promise.resolve();
  // Only final state comparisons and journal writes share this queue. Reserving a new
  // root also synchronizes with native admissions, never with a slow input scan.
  private commit<T>(fn: () => Promise<T>): Promise<T> {
    const result = this.writes.then(fn);
    this.writes = result.catch(() => undefined);
    return result;
  }
  constructor(
    private config: BridgeConfig,
    private journal: Journal,
    private host: Host
  ) {}
  private apply(entry: Update, cursor: number, time: string) {
    const key = groupKey(entry.group);
    this.groups.set(key, entry.group);
    if (entry.key && entry.hash) this.receipts.set(entry.key, entry.hash);
    const timeline = this.progress.get(key) ?? new DesktopProgress();
    this.progress.set(key, timeline);
    timeline.transition(
      cursor,
      time,
      entry.reason,
      entry.group.tasks.find((t) => t.slot === entry.slot)
    );
  }
  async open() {
    for (const row of this.journal.records) {
      if (row.type === 'desktop.changed')
        this.apply(row.data as Update, row.sequence, row.timestamp);
    }
    for (const group of this.groups.values()) {
      const next = structuredClone(group);
      let changed = false;
      for (const task of next.tasks) {
        if ((occupied(task) && task.phase !== 'yielded') || task.phase === 'verifying') {
          task.note =
            'Runtime restarted. Reconcile the previous turn and any running commands before continuing.';
          if (task.phase === 'verifying' && !task.action) task.action = reconcile();
          task.phase = 'unknown';
          changed = true;
        }
      }
      if (changed) await this.save({ group: next, reason: 'recovery' });
    }
  }
  private async save(update: Update) {
    const row = await this.journal.append('desktop.changed', update);
    this.apply(update, row.sequence, row.timestamp);
  }
  private tasks() {
    return Array.from(this.groups.values()).flatMap((group) => group.tasks);
  }
  busy(root: string) {
    return (
      this.reservations.has(root) || this.tasks().some((t) => !ended(t) && t.repoRoot === root)
    );
  }
  private view(group: Group) {
    const timeline = this.progress.get(groupKey(group))!;
    return structuredClone({
      groupId: group.groupId,
      cursor: timeline.cursor,
      ...(this.drift(group) ? { recoveryOnly: true } : {}),
      mode: 'codex-assisted',
      tasks: group.tasks.map((t) => ({
        slot: t.slot,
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
      }))
    });
  }
  private registration(tasks: DeskTask[]) {
    return digest(
      tasks.map((t) => {
        const project = this.config.projects.find((p) => p.id === t.projectId);
        return {
          profile: this.config.desktopProfiles?.find(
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
  private drift(group: Group) {
    // An older journal binds the whole config. Never silently rebind a changed registration.
    return (
      group.configHash !== this.registration(group.tasks) &&
      group.configHash !== digest(this.config)
    );
  }
  private get(key: string, caller: Caller) {
    const group = this.groups.get(key);
    ensure(
      group &&
        group.session === caller.sessionId &&
        group.owner === caller.id &&
        caller.role === 'controller' &&
        caller.engine === 'codex',
      'Desktop group not bound to this caller',
      'POLICY_DENIED'
    );
    for (const task of group.tasks) this.project(caller, task.projectId);
    return group;
  }
  artifacts(caller: Caller, taskId: string, coordinatorSessionId?: string): Artifact[] | undefined {
    const group = Array.from(this.groups.values()).find((g) =>
      g.tasks.some((t) => t.taskId === taskId)
    );
    if (!group) return undefined;
    ensure(
      group.owner === caller.id &&
        group.session === caller.sessionId &&
        coordinatorSessionId === group.session,
      'Desktop artifacts belong to the original coordinator session',
      'POLICY_DENIED'
    );
    this.get(groupKey(group), caller);
    ensure(!this.drift(group), 'Desktop registration changed', 'CONFIG_MISMATCH');
    return structuredClone(group.artifactIndex?.[taskId] ?? []);
  }
  private async watch(caller: Caller, key: string, cursor: number, waitMs: number) {
    const group = this.get(key, caller);
    const recovery = this.drift(group);
    const page = await this.progress.get(key)!.watch(
      cursor,
      waitMs,
      () => (recovery ? [] : this.groups.get(key)!.tasks),
      () =>
        this.commit(async () => {
          if (!this.closed)
            await this.save({ group: this.groups.get(key)!, reason: 'activity-checkpoint' });
        })
    );
    return { ...this.view(this.get(key, caller)), ...page };
  }
  private project(caller: Caller, id: string): ProjectConfig {
    const project = this.config.projects.find((p) => p.id === id);
    ensure(
      project && (!caller.projectIds || caller.projectIds.includes(id)),
      'Unregistered desktop project',
      'POLICY_DENIED'
    );
    return project;
  }
  private async prepare(caller: Caller, plan: DesktopPlan) {
    checkGraph(plan);
    const roots = new Set<string>();
    const entries = [];
    for (const task of plan.tasks) {
      const profile = this.config.desktopProfiles?.find(
        (p) => p.engine === task.engine && p.projectId === task.projectId
      );
      ensure(profile, 'A matching desktop profile is required', 'UNSUPPORTED_CAPABILITY');
      const project = this.project(caller, task.projectId);
      const inspection = await inspectWorkspace(project, 'existing', task.taskSpec);
      ensure(!roots.has(inspection.repoRoot), 'Only one task per repository', 'WORKSPACE_BUSY');
      roots.add(inspection.repoRoot);
      ensure(
        !this.busy(inspection.repoRoot) && !this.host.nativeBusy(inspection.repoRoot),
        'Workspace in use',
        'WORKSPACE_BUSY'
      );
      entries.push({ task, profile, project, inspection });
    }
    return entries;
  }
  async dispatch(caller: Caller, operation: string, input: unknown): Promise<unknown> {
    // A replay-only request must match the original operation fingerprint.
    const replayOnly =
      input !== null &&
      typeof input === 'object' &&
      !Array.isArray(input) &&
      'replayOnly' in input &&
      input.replayOnly === true;
    const args = parseDesktop(
      operation,
      replayOnly
        ? Object.fromEntries(Object.entries(input).filter(([key]) => key !== 'replayOnly'))
        : input
    );
    ensure(
      caller.role === 'controller' &&
        caller.engine === 'codex' &&
        caller.sessionId === args.coordinatorSessionId,
      'Use a registered Codex controller bound to the originating session',
      'POLICY_DENIED'
    );
    const key = keyOf(caller.id, args.groupId);
    if (args.verb === 'get') return this.view(this.get(key, caller));
    if (args.verb === 'watch') return this.watch(caller, key, args.cursor, args.waitMs);
    if (args.verb === 'preflight') {
      const entries = await this.prepare(caller, args);
      return {
        groupId: args.groupId,
        mode: 'codex-assisted',
        tasks: entries.map(({ task, profile, inspection }) => ({
          ...profile,
          slot: task.slot,
          repoRoot: inspection.repoRoot,
          head: inspection.baselineRef,
          dirty: inspection.dirty,
          scopeEnforcement: inspection.scopeEnforcement
        }))
      };
    }
    this.assertOpen();
    const receipt = keyOf(caller.id, args.requestId);
    const hash = digest(args);
    const prior = this.receipts.get(receipt);
    const pending = this.pending.get(receipt);
    if (prior || pending) {
      ensure(
        (prior ?? pending?.hash) === hash,
        'Desktop request was already used',
        'IDEMPOTENCY_CONFLICT'
      );
      if (pending) await pending.done;
      return { ...this.view(this.get(key, caller)), replayed: true };
    }
    ensure(
      !replayOnly,
      'Configuration changed before this request was recorded. Check the group before starting a new operation',
      'IDEMPOTENCY_CONFLICT'
    );
    const request = { key: receipt, hash, reason: args.verb };
    const done =
      args.verb === 'create'
        ? this.create(caller, key, args, request)
        : this.write(caller, key, args, request);
    this.pending.set(receipt, { hash, done });
    try {
      return await done;
    } finally {
      this.pending.delete(receipt);
    }
  }

  private assertOpen() {
    ensure(!this.closed, 'Desktop coordinator is closing', 'RUNTIME_STOPPING');
  }

  private async create(
    caller: Caller,
    key: string,
    args: Creating,
    request: Omit<Update, 'group'>
  ) {
    ensure(!this.groups.has(key), 'Group already exists');
    const entries = await this.prepare(caller, args);
    const roots = entries.map((e) => e.inspection.repoRoot);
    await this.host.serialize(async () => {
      this.assertOpen();
      ensure(
        roots.every((root) => !this.busy(root) && !this.host.nativeBusy(root)),
        'Workspace in use',
        'WORKSPACE_BUSY'
      );
      for (const root of roots) this.reservations.add(root);
    });
    try {
      const tasks: DeskTask[] = [];
      for (const { task, profile, project, inspection } of entries) {
        this.assertOpen();
        const taskId = 'task_' + randomUUID();
        const binding = await prepareWorkspace(
          this.config.stateRoot,
          project,
          'existing',
          taskId,
          task.taskSpec
        );
        ensure(
          binding.baselineRef === inspection.baselineRef &&
            binding.repoRoot === inspection.repoRoot,
          'Source changed since preflight'
        );
        tasks.push({
          ...profile,
          ...binding,
          taskId,
          slot: task.slot,
          head: binding.baselineRef,
          contextHash: await contextFingerprint(project, task.taskSpec),
          readOnly: project.permissionProfile === 'read-only',
          phase: 'pending',
          dependsOn: task.dependsOn,
          spec: task.taskSpec,
          issues: []
        });
      }
      return await this.commit(async () => {
        this.assertOpen();
        ensure(!this.groups.has(key), 'Group already exists');
        const group = {
          owner: caller.id,
          session: args.coordinatorSessionId,
          groupId: args.groupId,
          configHash: this.registration(tasks),
          tasks
        };
        await this.save({ ...request, group });
        return this.view(group);
      });
    } finally {
      for (const root of roots) this.reservations.delete(root);
    }
  }

  private transition(group: Group, original: DeskTask, args: TaskWrite) {
    ensure(!ended(original), 'Desktop task closed');
    const task = structuredClone(original);
    const peers = this.tasks().filter((t) => t.taskId !== task.taskId);
    if (this.drift(group)) {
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
        ensure(
          !task.cancelling || task.phase === 'yielded' || task.action?.kind === 'stop',
          'Only stop actions are allowed during cancellation'
        );
        break;
      case 'report':
        recordAction(task, args, peers);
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
        if (task.phase === 'review') task.phase = 'stopped';
        break;
      case 'cancel':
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
        task.phase = 'verifying';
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
    return task;
  }

  private async checkInputs(caller: Caller, group: Group, original: DeskTask, args: TaskWrite) {
    const task = this.transition(group, original, args);
    if (args.verb === 'report') {
      if (original.action?.kind === 'reconcile' && args.status === 'stopped')
        ensure(
          await verificationIdle(this.config.stateRoot),
          'Verification process group has not stopped',
          'VERIFICATION_STOP_UNKNOWN'
        );
      if (args.status === 'confirmed' && !original.cancelling) {
        const current = await inspectDesktopInputs(this.config.stateRoot, task);
        ensure(
          current.snapshotId === task.baselineSnapshotId,
          'Input changed during read-only check-in'
        );
      }
      return;
    }
    if (task.cancelling || task.phase === 'yielded') return;
    for (const slot of task.dependsOn) {
      const dependency = group.tasks.find((t) => t.slot === slot)!;
      ensure(dependency.phase === 'accepted', 'Waiting for dependency ' + slot);
      await this.assertCurrent(dependency);
    }
    if (args.verb === 'review') return this.assertCurrent(task);
    await this.checkContext(task);
    if (args.verb !== 'claim') return;
    if (task.action?.kind === 'work') {
      const inputs = await inspectDesktopInputs(this.config.stateRoot, task);
      ensure(
        inputs.snapshotId === task.baselineSnapshotId,
        'Workspace changed after check-in. Review changes before sending',
        'STALE_INPUT'
      );
    }
    const current = await inspectWorkspace(
      this.project(caller, task.projectId),
      'existing',
      task.spec
    );
    ensure(
      current.repoRoot === task.repoRoot &&
        current.baselineRef === task.head &&
        current.workingDirectory === task.workingDirectory,
      'Workspace or HEAD changed'
    );
    if (task.action && ['work', 'feedback'].includes(task.action.kind)) {
      const pressure = await memoryPressure();
      ensure(
        pressure !== 'warning' && pressure !== 'critical',
        'Memory pressure pauses new desktop work; retry after recovery',
        'MEMORY_PRESSURE_RETRY'
      );
      return workspaceActivity(task.repoRoot);
    }
  }

  private async write(
    caller: Caller,
    key: string,
    args: TaskWrite,
    request: Omit<Update, 'group'>
  ) {
    const start = this.get(key, caller);
    const original = start.tasks.find((t) => t.slot === args.slot);
    ensure(original, 'Unknown task', 'TASK_NOT_FOUND');
    const scan =
      (args.verb === 'claim' && !original.cancelling && args.focus === 'clear') ||
      args.verb === 'verify' ||
      (args.verb === 'review' && args.verdict === 'accept') ||
      (args.verb === 'report' &&
        (args.status === 'confirmed' || original.action?.kind === 'reconcile'));
    if (scan) {
      ensure(
        !this.preparing.has(original.taskId),
        'Input check already in progress',
        'WORKSPACE_BUSY'
      );
      this.preparing.add(original.taskId);
    }
    try {
      const signature = scan ? await this.checkInputs(caller, start, original, args) : undefined;
      return await this.commit(async () => {
        this.assertOpen();
        const latest = this.get(key, caller);
        const current = latest.tasks.find((t) => t.slot === args.slot)!;
        // Untouched slots retain identity. A newer cancellation or report wins over a stale scan.
        ensure(
          !scan || current === original,
          'Task changed during inspection. Read current state before retrying'
        );
        const task = this.transition(latest, current, args);
        const group = replaceTask(latest, task);
        await this.save({ ...request, group, slot: task.slot });
        if (args.verb === 'claim' && task.action && ['work', 'feedback'].includes(task.action.kind))
          this.progress
            .get(key)!
            .track(task.taskId, typeof signature === 'string' ? signature : undefined);
        if (args.verb === 'verify') {
          if (this.closed) {
            const restored = replaceTask(group, current);
            await this.save({
              group: restored,
              slot: task.slot,
              reason: 'verification-not-started'
            });
            return this.view(restored);
          }
          this.verify(group, task);
        }
        if (args.verb === 'cancel') this.jobs.get(task.taskId)?.controller.abort();
        return this.view(group);
      });
    } finally {
      if (scan) this.preparing.delete(original.taskId);
    }
  }
  private async checkContext(task: DeskTask) {
    const project = this.config.projects.find((p) => p.id === task.projectId)!;
    ensure(
      !task.spec.contextRefs.length ||
        task.contextHash === (await contextFingerprint(project, task.spec)),
      'Shared context changed; reconcile this plan before proceeding',
      'STALE_INPUT'
    );
  }
  private async assertCurrent(task: DeskTask) {
    await this.checkContext(task);
    const actual = await inspectDesktopInputs(this.config.stateRoot, task);
    ensure(
      task.delivery?.snapshotId === actual.snapshotId && !actual.outOfScope.length,
      'Source changed since verification',
      'STALE_DELIVERY'
    );
  }
  private verify(group: Group, task: DeskTask) {
    const controller = new AbortController();
    const done = this.capture(group, task, controller.signal);
    this.jobs.set(task.taskId, { controller, done });
    void done.then(
      () => this.jobs.delete(task.taskId),
      () => {
        this.closed = true;
      }
    );
  }
  private async capture(group: Group, task: DeskTask, signal: AbortSignal) {
    const runId = 'run_' + randomUUID();
    let delivery: DeskTask['delivery'];
    let completeArtifacts: Artifact[] | undefined;
    let passed = false;
    let stopUnconfirmed = false;
    let note = 'Could not validate the current snapshot';
    try {
      const result = await captureDelivery(this.config.stateRoot, task, runId, {
        stdout: '',
        stderr: '',
        result: { source: 'codex-assisted', slot: task.slot },
        signal
      });
      stopUnconfirmed = result.verifications.some((v) => v.stopUnconfirmed);
      completeArtifacts = result.artifacts;
      const actual = await inspectDesktopInputs(this.config.stateRoot, task);
      await this.checkContext(task);
      const checks = result.verifications;
      passed =
        !result.outOfScope.length &&
        result.snapshotId === actual.snapshotId &&
        !actual.outOfScope.length &&
        checks.length === task.spec.verificationIds.length &&
        checks.every((v) => v.exitCode === 0);
      note = passed
        ? 'Review the delivery and its assertions'
        : 'Verification failed or inputs changed';
      delivery = {
        deliveryId: result.deliveryId,
        snapshotId: result.snapshotId,
        changed: actual.changed.slice(0, 200),
        outOfScope: result.outOfScope.slice(0, 200),
        verifications: checks.map((v) => ({
          id: v.id,
          exitCode: v.exitCode,
          durationMs: v.durationMs,
          diagnostic: v.exitCode === 0 ? '' : (v.stderr || v.stdout).slice(-1024)
        })),
        artifacts: result.artifacts.map(({ artifactId, name, sha256, size }) => ({
          artifactId,
          name,
          sha256,
          size
        }))
      };
    } catch (error) {
      stopUnconfirmed ||=
        error instanceof BridgeError && error.code === 'VERIFICATION_STOP_UNKNOWN';
      note = error instanceof Error ? error.message : 'Desktop verification failed';
    }
    await this.commit(async () => {
      const previous = this.groups.get(groupKey(group))!;
      const current = structuredClone(previous.tasks.find((t) => t.taskId === task.taskId)!);
      const latest = replaceTask(previous, current);
      if (current.phase !== 'verifying') return;
      current.phase = stopUnconfirmed
        ? 'unknown'
        : current.cancelling
          ? 'cancelled'
          : passed
            ? 'review'
            : 'failed';
      if (stopUnconfirmed) current.action = reconcile();
      current.note = note;
      if (delivery) current.delivery = delivery;
      if (completeArtifacts) {
        latest.artifactIndex = { ...previous.artifactIndex };
        latest.artifactIndex[task.taskId] = [
          ...(latest.artifactIndex[task.taskId] ?? []),
          ...completeArtifacts
        ];
      }
      await this.save({ group: latest, slot: task.slot, reason: 'verification' });
    });
  }
  async close() {
    this.closed = true;
    for (const timeline of this.progress.values()) timeline.close();
    for (const job of this.jobs.values()) job.controller.abort();
    // Stop admission before draining. No completion waits inside the writer queue.
    await Promise.allSettled([...this.pending.values()].map((request) => request.done));
    await this.writes;
    const drained = await Promise.allSettled([...this.jobs.values()].map((job) => job.done));
    const failure = drained.find((result) => result.status === 'rejected');
    if (failure) throw failure.reason;
  }
}
