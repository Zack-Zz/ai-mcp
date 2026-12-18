import { closeCancellation, observeRound } from './desktop-rounds.js';
import { BridgeError } from '../contracts/errors.js';
import {
  recoverGroup,
  groupTransition,
  checkGroupContext,
  checkGroupInputs,
  registration,
  prepareGroup,
  createGroupTask,
  groupView,
  replaceTask,
  type Host,
  type Group,
  type Update
} from './desktop-groups.js';
import { DesktopWorkers, finishCandidate, workerReport } from './desktop-workers.js';
import { verifyDesktop } from './desktop-verification.js';
import { privateDirectory } from '../client/security.js';
import type { Artifact } from '../contracts/types.js';
import { memoryPressure } from '../runtime/memory-pressure.js';
import { DesktopProgress } from './desktop-progress.js';
import { recordDecision, replayDecision } from './desktop-notifications.js';
import { ResourceRecovery, holdTask, releaseHold, ResourceHold } from './desktop-resources.js';
import { DecisionSignal } from './decisions.js';
import {
  registerMcpRound,
  listenInbox,
  matchHook,
  sameHook,
  type Observation
} from './desktop-hooks.js';
import { type DesktopWrite, parseDesktop } from '../contracts/desktop.js';
import type { BridgeConfig, Caller, ProjectConfig } from '../contracts/validation.js';
import { type Journal, digest } from '../runtime/journal.js';
import { prepareWorkspace, inspectDesktopInputs } from '../workspaces/index.js';
import { reconcile, ensure, ended, type DeskTask } from './desktop-actions.js';

type TaskWrite = Exclude<DesktopWrite, { verb: 'create' }>;
type Creating = Extract<DesktopWrite, { verb: 'create' }>;
const keyOf = (caller: string, id: string) => JSON.stringify([caller, id]);
const groupKey = (g: Group) => keyOf(g.owner, g.groupId);

/** The runtime holds leases and observations. Only the opted-in Codex host can operate a desktop. */
export class DesktopCoordinator {
  private groups = new Map<string, Group>();
  private receipts = new Map<string, string>();
  private progress = new Map<string, DesktopProgress>();
  private jobs = new Map<string, { controller: AbortController; done: Promise<void> }>();
  private closed = false;
  private listenerKind = new Map<string, 'host' | 'wake'>();
  private listenerUntil = new Map<string, number>();
  private recovery = new ResourceRecovery(
    () => this.tasks().some((t) => t.phase === 'waiting_resource'),
    async (recover) => this.resumeWaiting(recover)
  );
  private workers = new DesktopWorkers({
    find: (worker, group, slot) => {
      if (![...this.groups.values()].some((g) => g.groupId === group)) {
        ensure(
          this.config.desktopProfiles?.some((p) => p.workerRef === worker.id),
          'No profile is registered for this worker',
          'POLICY_DENIED'
        );
        return;
      }
      return this.assignment(worker, group, slot);
    },
    claim: async (a, id, signal) => {
      const args = {
        verb: 'claim' as const,
        groupId: a.team.groupId,
        coordinatorSessionId: a.team.session,
        requestId: id,
        slot: a.task.slot,
        focus: 'clear' as const,
        resume: false
      };
      await this.write(a.owner, a.key, args, { reason: 'worker-claim' }, signal);
      const claimed = this.get(a.key, a.owner).tasks.find((t) => t.taskId === a.task.taskId)!;
      await registerMcpRound(this.config.desktopInbox!, claimed);
      const current = this.get(a.key, a.owner).tasks.find((t) => t.taskId === a.task.taskId)!;
      ensure(
        !current.cancelling && current.action?.actionId === claimed.action?.actionId,
        'Assignment was revoked'
      );
      return current;
    },
    report: (worker, r, hash) =>
      this.commit(async () => {
        this.assertOpen();
        const { key, owner, task } = this.assignment(worker, r.groupId, r.slot);
        const prior = this.receipts.get(keyOf(worker.id, r.requestId));
        if (prior) ensure(prior === hash, 'Worker request already used', 'IDEMPOTENCY_CONFLICT');
        const late =
          r.status === 'running' &&
          task.lastActionId === r.actionId &&
          task.lastMarker === r.marker &&
          r.sessionId === task.sessionId;
        if (prior || late)
          return {
            groupId: r.groupId,
            slot: r.slot,
            phase: task.phase,
            cancelling: !!task.cancelling,
            replayed: true
          };
        const next = finishCandidate(workerReport(task, r));
        const group = replaceTask(this.get(key, owner), next);
        await this.save({
          group,
          slot: task.slot,
          key: keyOf(worker.id, r.requestId),
          hash,
          reason: 'worker-' + r.status
        });
        if (next.phase === 'verifying') this.verify(group, next);
        return {
          groupId: r.groupId,
          slot: r.slot,
          phase: next.phase,
          cancelling: !!next.cancelling
        };
      })
  });
  private assignment(worker: Caller, groupId: string, slot: string) {
    const groups = [...this.groups.values()].filter(
      (g) =>
        g.quietMode &&
        g.groupId === groupId &&
        g.tasks.some((t) => t.workerRef === worker.id && t.slot === slot)
    );
    const team = groups[0];
    const owner = this.config.clients.find((c) => c.id === team?.owner);
    const task = team?.tasks.find((t) => t.slot === slot);
    ensure(
      groups.length === 1 &&
        team &&
        owner &&
        task &&
        task.sessionId === worker.sessionId &&
        worker.projectIds?.includes(task.projectId),
      'Worker not bound to this task',
      'POLICY_DENIED'
    );
    const key = groupKey(team);
    this.get(key, owner);
    ensure(!this.drift(team), 'Desktop registration changed', 'CONFIG_MISMATCH');
    return { key, owner, task, team };
  }
  private readonly signals = new Map<string, DecisionSignal>();
  private closeInbox?: () => Promise<void>;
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
    const signal = this.signals.get(key) ?? new DecisionSignal();
    this.signals.set(key, signal);
    signal.notify();
    this.workers.notify();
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
      const next = recoverGroup(group);
      if (next) await this.save({ group: next, reason: 'recovery' });
    }
    this.recovery.arm();
    if (this.config.desktopInbox)
      this.closeInbox = await listenInbox(await privateDirectory(this.config.desktopInbox), (e) =>
        this.ingest(e)
      );
  }
  private ingest(e: Observation) {
    return this.commit(async () => {
      this.assertOpen();
      const matches = [...this.groups.values()].flatMap((g) =>
        g.tasks.filter((t) => matchHook(t, e)).map((t) => ({ g, t }))
      );
      if (matches.length !== 1) return;
      const { g, t } = matches[0]!;
      if (this.drift(g) || sameHook(t.hook, e)) return;
      if (e.kind === 'submitted' && t.hook) return;
      if (e.permissionDigest && t.permissionReceipts?.includes(e.permissionDigest)) return;
      const next = finishCandidate(observeRound(t, e));
      const group = replaceTask(g, next);
      await this.save({ group, slot: t.slot, reason: 'hook-' + e.kind });
      if (next.phase === 'verifying') this.verify(group, next);
    });
  }
  private async save(update: Update) {
    if (update.slot) {
      const target = update.group.tasks.find((t) => t.slot === update.slot)!;
      update = {
        ...update,
        group: replaceTask(update.group, { ...target, updatedAt: new Date().toISOString() })
      };
    }
    const row = await this.journal.append('desktop.changed', update);
    this.apply(update, row.sequence, row.timestamp);
    this.recovery.arm();
  }
  private tasks() {
    return Array.from(this.groups.values()).flatMap((group) => group.tasks);
  }
  busy(root: string) {
    return (
      this.reservations.has(root) ||
      this.tasks().some((t) => !ended(t) && !t.deferred && t.repoRoot === root)
    );
  }
  private view(group: Group) {
    const key = groupKey(group);
    return groupView(
      group,
      this.progress.get(key)!.cursor,
      this.drift(group),
      !!this.config.desktopInbox,
      this.listenerUntil.get(key),
      this.listenerKind.get(key),
      this.verificationWaiting
    );
  }
  private drift(group: Group) {
    // An older journal binds the whole config. Never silently rebind a changed registration.
    return (
      group.configHash !== registration(this.config, group.tasks) &&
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
  async dispatch(
    caller: Caller,
    operation: string,
    input: unknown,
    signal?: AbortSignal
  ): Promise<unknown> {
    if (operation.startsWith('worker.'))
      return this.workers.dispatch(caller, operation, input, signal);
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
    if (args.verb === 'wait-decision') {
      const group = this.get(key, caller);
      if (args.transport)
        ensure(
          group.wakeTransport === args.transport && !this.drift(group),
          'Wake transport or registration mismatch',
          'POLICY_DENIED'
        );
      if (args.listener || args.hostWait) {
        this.listenerUntil.set(key, Date.now() + args.waitMs + 10000);
        this.listenerKind.set(key, args.listener ? 'wake' : 'host');
      }
      return this.signals
        .get(key)!
        .wait(
          () => this.get(key, caller),
          args.waitMs,
          args.afterBatchId,
          args.listener,
          args.hostWait
        );
    }
    if (args.verb === 'watch') {
      const snapshot = await this.watch(caller, key, args.cursor, args.waitMs);
      if (!args.resources) return snapshot;
      if (!this.pressure || Date.now() - this.pressure.at > 5000)
        this.pressure = { at: Date.now(), reading: memoryPressure() };
      return { ...snapshot, memoryPressure: await this.pressure.reading };
    }
    if (args.verb === 'preflight') {
      const entries = await prepareGroup(
        this.config,
        caller,
        args,
        (c, id) => this.project(c, id),
        (root) => this.busy(root),
        (root) => this.host.nativeBusy(root)
      );
      return {
        groupId: args.groupId,
        mode: args.quietMode ? 'background' : 'codex-assisted',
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
    if (args.verb === 'claim')
      ensure(
        !this.get(key, caller).quietMode,
        'Background work cannot use GUI claims',
        'POLICY_DENIED'
      );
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
      if (pending) {
        const result = await pending.done;
        if (args.verb === 'delivery' && !this.receipts.has(receipt)) return result;
      }
      const replay = this.get(key, caller);
      return 'batchId' in args
        ? replayDecision(replay, args)
        : { ...this.view(replay), replayed: true };
    }
    ensure(
      !replayOnly,
      'Configuration changed before this request was recorded. Check the group before starting a new operation',
      'IDEMPOTENCY_CONFLICT'
    );
    const request = { key: receipt, hash, reason: args.verb };
    const done =
      'batchId' in args
        ? this.commit(async () => {
            this.assertOpen();
            const current = this.get(key, caller);
            if (
              args.verb === 'ack' ||
              args.verb === 'reconcile-notice' ||
              (args.verb === 'delivery' && args.status === 'dispatching')
            )
              ensure(!this.drift(current), 'Desktop registration changed', 'CONFIG_MISMATCH');
            const { team, reply } = recordDecision(current, args);
            if (team) await this.save({ ...request, group: team });
            return reply;
          })
        : args.verb === 'create'
          ? this.create(caller, key, args, request)
          : this.write(caller, key, args, request);
    this.pending.set(receipt, { hash, done });
    try {
      return await done;
    } finally {
      this.pending.delete(receipt);
    }
  }

  private pressure?: { at: number; reading: ReturnType<typeof memoryPressure> };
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
    const entries = await prepareGroup(
      this.config,
      caller,
      args,
      (c, id) => this.project(c, id),
      (root) => this.busy(root),
      (root) => this.host.nativeBusy(root)
    );
    const roots = entries.filter((e) => !e.task.dependsOn.length).map((e) => e.inspection.repoRoot);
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
      for (const entry of entries) {
        this.assertOpen();
        tasks.push(await createGroupTask(this.config, entry));
      }
      return await this.commit(async () => {
        this.assertOpen();
        ensure(!this.groups.has(key), 'Group already exists');
        if (args.quietMode)
          ensure(
            ![...this.groups.values()].some(
              (g) =>
                g.groupId === args.groupId &&
                g.tasks.some((t) => tasks.some((n) => t.workerRef === n.workerRef))
            ),
            'Worker group identity is already bound',
            'STATE_CONFLICT'
          );
        const group = {
          ...(args.quietMode
            ? {
                quietMode: true,
                completionPolicy: args.completionPolicy ?? ('all-complete' as const),
                wakeTransport: args.wakeTransport ?? ('host' as const)
              }
            : {}),
          owner: caller.id,
          session: args.coordinatorSessionId,
          groupId: args.groupId,
          configHash: registration(this.config, tasks),
          tasks
        };
        await this.save({ ...request, group });
        return this.view(group);
      });
    } finally {
      for (const root of roots) this.reservations.delete(root);
    }
  }

  private checkInputs(caller: Caller, group: Group, original: DeskTask, args: TaskWrite) {
    return checkGroupInputs(caller, group, original, args, {
      stateRoot: this.config.stateRoot,
      transition: (g, t, a) => groupTransition(g, t, a, this.tasks(), this.drift(g)),
      project: (c, id) => this.project(c, id),
      assertCurrent: (t) => this.assertCurrent(t),
      checkContext: (t) => checkGroupContext(this.config, t)
    });
  }
  private async write(
    caller: Caller,
    key: string,
    args: TaskWrite,
    request: Omit<Update, 'group'>,
    signal?: AbortSignal
  ) {
    let start = this.get(key, caller);
    let original = start.tasks.find((t) => t.slot === args.slot);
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
      if (scan && original.deferred && args.verb === 'claim') {
        await this.activate(caller, key, start, original);
        start = this.get(key, caller);
        original = start.tasks.find((t) => t.slot === args.slot)!;
      }
      const inspected = original;
      let signature;
      try {
        signature = scan ? await this.checkInputs(caller, start, original, args) : undefined;
      } catch (error) {
        if (error instanceof ResourceHold && args.verb === 'claim') {
          await this.commit(async () => {
            const team = this.get(key, caller);
            if (!this.closed && team.tasks.includes(inspected))
              await this.save({
                group: replaceTask(team, holdTask(inspected, 'claim', error.pressure)),
                slot: inspected.slot,
                reason: 'resource-hold'
              });
          });
        }
        throw error;
      }
      return await this.commit(async () => {
        this.assertOpen();
        if (signal?.aborted)
          throw new BridgeError('REQUEST_ABORTED', 'Worker admission was cancelled');
        const latest = this.get(key, caller);
        const current = latest.tasks.find((t) => t.slot === args.slot)!;
        // Untouched slots retain identity. A newer cancellation or report wins over a stale scan.
        ensure(
          !scan || current === original,
          'Task changed during inspection. Read current state before retrying'
        );
        const task = groupTransition(latest, current, args, this.tasks(), this.drift(latest));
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
  private async assertCurrent(task: DeskTask) {
    await checkGroupContext(this.config, task);
    const actual = await inspectDesktopInputs(this.config.stateRoot, task);
    ensure(
      task.delivery?.snapshotId === actual.snapshotId && !actual.outOfScope.length,
      'Source changed since verification',
      'STALE_DELIVERY'
    );
  }
  private verificationWaiting = new Set<string>();
  private verificationTail: Promise<void> = Promise.resolve();
  private verify(group: Group, task: DeskTask) {
    const controller = new AbortController();
    const start = async () => {
      this.verificationWaiting.delete(task.taskId);
      await this.capture(group, task, controller.signal);
    };
    if (group.quietMode) this.verificationWaiting.add(task.taskId);
    const done = group.quietMode ? this.verificationTail.then(start) : start();
    if (group.quietMode) this.verificationTail = done.catch(() => undefined);
    this.jobs.set(task.taskId, { controller, done });
    void done.then(
      () => this.jobs.delete(task.taskId),
      () => {
        this.closed = true;
      }
    );
  }
  private async capture(group: Group, task: DeskTask, signal: AbortSignal) {
    const { delivery, completeArtifacts, passed, hold, stopUnconfirmed, note } =
      await verifyDesktop(this.config.stateRoot, task, signal, () =>
        checkGroupContext(this.config, task)
      );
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
      if (hold && !current.cancelling && !stopUnconfirmed) {
        const held = holdTask(
          { ...current, phase: 'stopped' },
          'verify',
          hold.pressure,
          hold.snapshotId
        );
        const artifact = completeArtifacts?.find((a) => a.kind === 'verification');
        if (artifact) held.verificationResume = { snapshotId: hold.snapshotId, artifact };
        await this.save({
          group: replaceTask(previous, held),
          slot: held.slot,
          reason: 'resource-hold'
        });
        return;
      }
      if (current.phase === 'cancelled') closeCancellation(current);
      delete current.verificationResume;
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
  private async activate(caller: Caller, key: string, team: Group, task: DeskTask) {
    for (const slot of task.dependsOn) {
      const dep = team.tasks.find((t) => t.slot === slot)!;
      ensure(dep.phase === 'accepted', 'Waiting for dependency ' + slot);
      await this.assertCurrent(dep);
    }
    ensure(!this.drift(team), 'Desktop registration changed', 'CONFIG_MISMATCH');
    await checkGroupContext(this.config, task);
    await this.host.serialize(async () => {
      ensure(
        !this.busy(task.repoRoot) && !this.host.nativeBusy(task.repoRoot),
        'Workspace in use',
        'WORKSPACE_BUSY'
      );
      this.reservations.add(task.repoRoot);
    });
    try {
      const project = this.project(caller, task.projectId);
      const binding = await prepareWorkspace(
        this.config.stateRoot,
        project,
        'existing',
        task.taskId,
        task.spec
      );
      ensure(
        binding.baselineRef === task.head &&
          binding.repoRoot === task.repoRoot &&
          binding.workingDirectory === task.workingDirectory,
        'Deferred workspace changed',
        'STALE_INPUT'
      );
      await this.commit(async () => {
        this.assertOpen();
        const latest = this.get(key, caller);
        ensure(latest.tasks.includes(task), 'Task changed during activation');
        await this.save({
          group: replaceTask(latest, { ...task, ...binding, deferred: false }),
          slot: task.slot,
          reason: 'workspace-ready'
        });
      });
    } finally {
      this.reservations.delete(task.repoRoot);
    }
  }
  private async resumeWaiting(recover: boolean) {
    for (const [key, team] of this.groups) {
      for (const t of team.tasks) {
        const wait = t.resourceWait;
        if (!wait || t.phase !== 'waiting_resource' || this.closed) continue;
        if (!recover && (wait.delayed || Date.now() - Date.parse(wait.since) < 300000)) continue;
        let task = releaseHold(t);
        if (!recover || this.drift(team)) {
          if (wait.delayed) continue;
          task = { ...t, resourceWait: { ...wait, delayed: true } };
        } else if (wait.operation === 'verify') {
          try {
            const owner = this.config.clients.find((c) => c.id === team.owner);
            ensure(owner, 'Missing original controller');
            this.get(key, owner);
            await checkGroupContext(this.config, t);
            for (const slot of t.dependsOn)
              await this.assertCurrent(team.tasks.find((p) => p.slot === slot)!);
            const actual = await inspectDesktopInputs(this.config.stateRoot, t);
            ensure(
              actual.snapshotId === wait.snapshotId && !actual.outOfScope.length,
              'Workspace changed while waiting',
              'STALE_INPUT'
            );
            task.phase = 'verifying';
          } catch {
            task.note = 'Reconcile changed inputs or access before requesting verification again.';
            task.resourceReady = true;
          }
        } else task.resourceReady = true;
        await this.commit(async () => {
          const latest = this.groups.get(key)!;
          if (this.closed || !latest.tasks.includes(t)) return;
          const group = replaceTask(latest, task);
          await this.save({
            group,
            slot: t.slot,
            reason: task.resourceWait ? 'resource-delayed' : 'resource-ready'
          });
          if (task.phase === 'verifying') this.verify(group, task);
        });
        if (recover) return;
      }
    }
  }
  async close() {
    this.closed = true;
    this.workers.close();
    for (const signal of this.signals.values()) signal.close();
    await this.recovery.close();
    await this.closeInbox?.();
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
