import { digest } from '../runtime/journal.js';
import { decisions, type Team } from './decisions.js';
import { ensure } from './desktop-actions.js';
import type { DesktopCommand } from '../contracts/desktop.js';

export type NotificationState = {
  quietMode?: boolean;
  completionPolicy?: 'all-complete' | 'dependency-ready' | 'exception-only';
  wakeTransport?: 'host' | 'app-server' | 'codex-queue';
  queueCount?: number;
  lastQueuedAt?: string;
  acknowledged?: string[];
  wakeCount?: number;
  lastWakeAt?: string;
  lastAckAt?: string;
  pickupReceipts?: string[];
  lastReconciliation?: {
    resolution: 'received' | 'not-sent' | 'discarded';
    at: string;
    evidenceHash: string;
  };
  notification?: {
    notificationId: string;
    events?: { id: string; slot: string; kind: string; at: string }[];
    batchId: string;
    status: 'dispatching' | 'queued' | 'submitted' | 'unknown';
    at: string;
  };
  decision?: {
    notificationId?: string;
    batchId: string;
    at: string;
    events: ReturnType<typeof decisions>['events'];
  };
};

const expired = (at: string) =>
  !Number.isFinite(Date.parse(at)) || Date.now() - Date.parse(at) > 600000;
type Input = Extract<DesktopCommand, { batchId: string }>;

function needsReconciliation(team: Team) {
  const n = team.notification;
  return team.wakeTransport === 'codex-queue' && !!n && (n.status === 'unknown' || expired(n.at));
}

export function replayDecision(team: Team, input: Input) {
  const { batchId } = input;
  const result = { groupId: team.groupId, batchId, replayed: true };
  // A saved final receipt proves that the write committed even if the IPC reply was lost.
  // Never re-authorize the enqueue itself from a replayed reservation.
  if (input.verb === 'delivery' && input.status !== 'dispatching')
    return { ...result, status: input.status, reserved: true };
  if (input.verb !== 'ack' && input.verb !== 'reconcile-notice') return result;
  const active = team.decision;
  const matches =
    active?.batchId === batchId &&
    (!input.notificationId || input.notificationId === active.notificationId);
  return {
    ...result,
    ...(input.verb === 'reconcile-notice'
      ? { notificationId: input.notificationId, resolution: input.resolution }
      : {}),
    ...(matches ? { decisionId: batchId, events: active.events } : {})
  };
}

/** Invoked under the same serialized writer as task transitions. Never resend an uncertain turn. */
export function recordDecision<T extends Team>(current: T, input: Input) {
  const team = { ...current };
  const { groupId, notification, decision } = team;
  const { batchId } = input;
  const at = new Date().toISOString();
  const pending = decisions(team);
  const result = { groupId, batchId };
  if (input.verb === 'finish-decision') {
    ensure(decision?.batchId === batchId, 'No matching active decision');
    delete team.decision;
    return { team, reply: { ...result, finished: true } };
  }
  if (input.verb === 'reconcile-notice') {
    const { resolution, notificationId } = input;
    ensure(
      !decision &&
        notification &&
        notification.batchId === batchId &&
        notification.notificationId === notificationId &&
        needsReconciliation(team),
      'The original queue notice is no longer awaiting reconciliation',
      'STALE_NOTICE'
    );
    ensure(
      resolution !== 'not-sent' || notification.status !== 'queued',
      'Outcome contradicts the recorded queue receipt'
    );
    team.lastReconciliation = { resolution, at, evidenceHash: digest(input.evidenceRef) };
    const receipt = { ...result, resolution, notificationId };
    delete team.notification;
    if (resolution !== 'received') {
      if (resolution === 'discarded' && notification.status !== 'queued') markQueued(team, at);
      return { team, reply: receipt };
    }

    // A human reconciles only the frozen notice. Events added since the crash
    // remain unclaimed for the next listener, even if they concern the same slot.
    const live = new Map(pending.events.map((e) => [e.id, e]));
    const events = (notification.events ?? []).map(
      (e) => live.get(e.id) ?? { ...e, kind: 'reconcile' }
    );
    const handled = new Set([...(team.acknowledged ?? []), ...events.map((e) => e.id)]);
    team.acknowledged = pending.keys.filter((id) => handled.has(id));
    team.lastAckAt = at;
    rememberPickup(team, batchId, notificationId);
    team.decision = { batchId, notificationId, events, at };
    if (notification.status !== 'queued') markQueued(team, at);
    markWake(team, at);
    return { team, reply: { ...receipt, decisionId: batchId, events } };
  }
  if (input.verb === 'ack') {
    ensure(!decision, 'Finish the active decision before claiming another');
    if (input.notificationId || (team.wakeTransport === 'codex-queue' && notification))
      ensure(
        notification && notification.notificationId === input.notificationId,
        'Notification identity changed before pickup'
      );
    ensure(
      notification
        ? notification.batchId === batchId
        : pending.events.length && pending.batchId === batchId,
      'Decision changed. Read the pending batch again'
    );
    if (team.wakeTransport === 'codex-queue' && notification)
      ensure(
        ['queued', 'dispatching'].includes(notification.status) && !expired(notification.at),
        'Queue receipt expired or became uncertain; inspect the original group',
        'STALE_NOTICE'
      );
    // Collect events up to the instant of pickup, including new arrivals during turn/start.
    team.acknowledged = pending.keys;
    team.lastAckAt = at;
    team.decision = {
      batchId,
      at,
      events: pending.events,
      ...(notification ? { notificationId: notification.notificationId } : {})
    };
    if (notification) rememberPickup(team, batchId, notification.notificationId);
    if (notification?.status === 'queued') markWake(team, at);
    if (notification?.status === 'dispatching' && team.wakeTransport === 'codex-queue')
      markQueued(team, at);
    if (notification?.status === 'dispatching') markWake(team, at);
    delete team.notification;
    return { team, reply: { ...result, decisionId: batchId, events: pending.events } };
  }
  const { status, notificationId } = input;
  const transport = input.transport ?? 'app-server';
  ensure(
    (team.wakeTransport ?? 'app-server') === transport &&
      !(status === 'queued' && transport !== 'codex-queue') &&
      !(status === 'submitted' && transport === 'codex-queue'),
    'Transport was not selected by the original coordinator',
    'POLICY_DENIED'
  );
  if (status === 'dispatching') {
    if (notification || decision || pending.batchId !== batchId || !pending.events.length)
      return { reply: { ...result, reserved: false } };
    team.notification = { batchId, notificationId, status, at, events: pending.events };
    return { team, reply: { ...result, reserved: true } };
  }
  // The host can acknowledge and even finish before the socket receipt returns.
  if (
    !notification ||
    notification.batchId !== batchId ||
    notification.notificationId !== notificationId ||
    notification.status !== 'dispatching'
  )
    return {
      reply: {
        ...result,
        reserved: false,
        ...(team.pickupReceipts?.includes(digest([batchId, notificationId]))
          ? { acknowledged: true }
          : {})
      }
    };
  if (status === 'not-sent') delete team.notification;
  else {
    team.notification = { ...notification, status, at };
    if (status === 'queued') markQueued(team, at);
    if (status === 'submitted') markWake(team, at);
  }
  return { team, reply: { ...result, status, reserved: true } };
}
function rememberPickup(team: NotificationState, batchId: string, notificationId: string) {
  // Concurrent listeners can settle out of order, after the next decision has already finished.
  team.pickupReceipts = [...(team.pickupReceipts ?? []), digest([batchId, notificationId])].slice(
    -64
  );
}
function markQueued(team: NotificationState, at: string) {
  team.queueCount = (team.queueCount ?? 0) + 1;
  team.lastQueuedAt = at;
}
function markWake(team: NotificationState, at: string) {
  team.lastWakeAt = at;
  team.wakeCount = (team.wakeCount ?? 0) + 1;
}
export function coordination(team: Team, listenerUntil: number | undefined, hookEnabled: boolean) {
  const pendingEvents = decisions(team).events.length;
  const { notification, decision, lastWakeAt, lastAckAt, wakeCount } = team;
  const current = notification ?? decision;
  const overdue = current && expired(current.at);
  return {
    hookEnabled,
    needsReconciliation: needsReconciliation(team),
    lastResolution: team.lastReconciliation?.resolution,
    lastReconciledAt: team.lastReconciliation?.at,
    transport: team.wakeTransport,
    queueCount: team.queueCount ?? 0,
    lastQueuedAt: team.lastQueuedAt,
    wakeCount: wakeCount ?? 0,
    pendingEvents,
    lastWakeAt,
    lastAckAt,
    listenerUntil: listenerUntil ? new Date(listenerUntil).toISOString() : undefined,
    status:
      !current &&
      team.quietMode &&
      !pendingEvents &&
      team.tasks.every((t) => ['accepted', 'cancelled'].includes(t.phase))
        ? 'completed'
        : overdue
          ? 'overdue'
          : (notification?.status ?? (decision ? 'claimed' : pendingEvents ? 'waiting' : 'idle')),
    ...(notification
      ? { notificationId: notification.notificationId, batchId: notification.batchId }
      : {}),
    ...(decision
      ? {
          decisionId: decision.batchId,
          notificationId: decision.notificationId,
          events: decision.events
        }
      : {})
  };
}
