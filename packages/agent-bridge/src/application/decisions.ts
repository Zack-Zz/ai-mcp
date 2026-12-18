import { pendingCorrection, overdueCorrection } from './desktop-rounds.js';
import { EventEmitter } from 'node:events';
import { digest } from '../runtime/journal.js';
import { BridgeError } from '../contracts/errors.js';
import type { DeskTask } from './desktop-actions.js';

import type { NotificationState } from './desktop-notifications.js';
export type Team = { groupId: string; tasks: DeskTask[] } & NotificationState;
const urgent = ['blocked', 'failed', 'unknown', 'permission', 'cancelled', 'error'];
function eventFor(t: DeskTask) {
  const hook = t.hook;
  const kind = overdueCorrection(t)
    ? 'feedback-overdue'
    : t.workerRef &&
        t.workerDeadline &&
        t.workerDeadline <= Date.now() &&
        ['queued', 'running', 'ready'].includes(t.phase)
      ? 'worker-stalled'
      : t.resourceWait?.delayed
        ? 'resource-delayed'
        : t.resourceReady
          ? 'resource-ready'
          : ['blocked', 'failed', 'unknown', 'review', 'cancelled'].includes(t.phase)
            ? t.phase
            : hook &&
                t.action &&
                ['claimed', 'sent', 'queued', 'running'].includes(t.phase) &&
                !['busy', 'submitted'].includes(hook.kind)
              ? hook.kind === 'stop' && t.action.kind === 'check'
                ? 'check-stop'
                : hook.kind
              : undefined;
  if (
    !kind ||
    (t.workerRef &&
      (kind === 'stop' ||
        (kind === 'resource-ready' && (t.phase !== 'stopped' || pendingCorrection(t)))))
  )
    return;
  const id = digest([
    t.taskId,
    t.action?.actionId ?? null,
    t.delivery?.deliveryId ?? null,
    kind,
    t.decisionEpoch ?? 0,
    hook?.attempt ?? 0
  ]);
  const at = hook && kind !== 'unknown' ? hook.at : (t.updatedAt ?? new Date(0).toISOString());
  return { id, slot: t.slot, kind, at };
}
export function decisions(team: Team) {
  const waiting = team.tasks.some(
    (t) =>
      !['review', 'accepted', 'cancelled'].includes(t.phase) &&
      !t.dependsOn.some((slot) => team.tasks.some((p) => p.slot === slot && p.phase !== 'accepted'))
  );
  const all = team.tasks
    .filter(
      (t) =>
        !(
          t.workerRef &&
          t.phase === 'ready' &&
          t.dependsOn.some(
            (slot) => !team.tasks.some((p) => p.slot === slot && p.phase === 'accepted')
          )
        )
    )
    .map(eventFor)
    .filter((e): e is NonNullable<typeof e> => !!e)
    .filter((e) => {
      if (!team.quietMode || e.kind !== 'review') return true;
      const upstream = team.tasks.some(
        (t) => t.dependsOn.includes(e.slot) && !['accepted', 'cancelled'].includes(t.phase)
      );
      if (team.completionPolicy === 'exception-only') return upstream;
      return !waiting || (team.completionPolicy === 'dependency-ready' && upstream);
    });
  const events = all.filter((e) => !team.acknowledged?.includes(e.id));
  // A previously delivered alert can clear before the receiver reads it. Keep its
  // identity and request a fresh check, never replay the obsolete action.
  if (!events.length && team.notification?.events)
    for (const prior of team.notification.events) events.push({ ...prior, kind: 'reconcile' });
  const batchId = team.notification?.batchId ?? digest([team.groupId, events.map((e) => e.id)]);
  return { batchId, events, keys: all.map((e) => e.id) };
}
function delay(team: Team, events: ReturnType<typeof decisions>['events']) {
  if (team.quietMode) return 0;
  if (
    events.some(
      (e) =>
        urgent.includes(e.kind) ||
        e.kind === 'check-stop' ||
        e.kind.startsWith('resource-') ||
        team.tasks.some((t) => t.dependsOn.includes(e.slot))
    )
  )
    return 0;
  if (
    !team.tasks.some(
      (t) => !eventFor(t) && ['sent', 'queued', 'running', 'verifying', 'claimed'].includes(t.phase)
    )
  )
    return 0;
  return Math.max(0, Math.min(...events.map((e) => Date.parse(e.at))) + 10000 - Date.now());
}
export class DecisionSignal {
  private changes = new EventEmitter();
  private closed = false;
  notify() {
    this.changes.emit('decision');
  }
  close() {
    this.closed = true;
    this.notify();
  }
  async wait(
    read: () => Team,
    ms: number,
    afterBatchId?: string,
    listener = false,
    hostWait = false
  ) {
    const deadline = Date.now() + ms;
    for (;;) {
      if (this.closed) throw new BridgeError('RUNTIME_STOPPING', 'Decision listener is closing');
      const team = read();
      if (hostWait && team.decision)
        return {
          groupId: team.groupId,
          batch: null,
          activeDecision: structuredClone(team.decision)
        };
      const { batchId, events } = decisions(team);
      const reserved = listener && (team.notification || team.decision);
      if (!listener && team.notification && batchId !== afterBatchId)
        return { groupId: team.groupId, batch: { batchId, events } };
      if (
        !team.notification &&
        !team.decision &&
        (!events.length || batchId === afterBatchId) &&
        team.tasks.every((t) => ['accepted', 'cancelled'].includes(t.phase))
      )
        return { groupId: team.groupId, batch: null, complete: true };
      const nextDeadline = Math.min(
        ...team.tasks.flatMap((t) => {
          const due = pendingCorrection(t)
            ? t.feedbackDeadline
            : ['ready', 'running', 'queued'].includes(t.phase)
              ? t.workerDeadline
              : undefined;
          return due !== undefined && due > Date.now() ? [due] : [];
        })
      );
      const hold =
        !reserved && events.length && batchId !== afterBatchId ? delay(team, events) : Infinity;
      if (!hold)
        return {
          groupId: team.groupId,
          batch: { batchId, events, ...(listener ? { durable: true } : {}) }
        };
      const remaining = deadline - Date.now();
      if (remaining <= 0) return { groupId: team.groupId, batch: null };
      await new Promise<void>((resolve) => {
        const done = () => {
          clearTimeout(timer);
          this.changes.off('decision', done);
          resolve();
        };
        const timer = setTimeout(
          done,
          Math.min(hold, remaining, Math.max(1, nextDeadline - Date.now()))
        );
        this.changes.once('decision', done);
      });
    }
  }
}
