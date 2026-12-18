import { it, expect, vi, afterEach } from 'vitest';
import { decisions, DecisionSignal, type Team } from '../src/application/decisions.js';
import { recordDecision } from '../src/application/desktop-notifications.js';
import { releaseHold, holdTask } from '../src/application/desktop-resources.js';
import { workerReport, finishCandidate } from '../src/application/desktop-workers.js';
import { taskView, transitionTask, type DeskTask } from '../src/application/desktop-actions.js';
import { spec } from './application-harness.js';
const base = { groupId: 'g', coordinatorSessionId: 'thread', slot: 'Z', requestId: 'r' };
const start = Date.parse('2026-12-18T02:00:00Z');
function task(): DeskTask {
  return {
    taskId: 'task1',
    workerRef: 'wZ',
    phase: 'ready',
    spec,
    issues: [],
    slot: 'Z',
    sessionId: 'z',
    engine: 'zcode',
    dependsOn: [],
    workerDeadline: start + 60000
  } as unknown as DeskTask;
}
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});
it('freezes both work and feedback admission during pressure even across a restart', () => {
  vi.useFakeTimers();
  vi.setSystemTime(start);
  const first = task();
  const correction = transitionTask(
    { ...first, phase: 'failed' },
    { ...base, verb: 'feedback', issueId: '1', message: 'fix' },
    [],
    false
  );
  const held = [first, correction].map((t) => holdTask(t, 'claim', 'critical'));
  vi.setSystemTime(start + 90000);
  const tasks = held.map((t) => releaseHold(JSON.parse(JSON.stringify(t))));
  expect(decisions({ groupId: 'g', quietMode: true, tasks }).events).toEqual([]);
  expect(taskView(tasks[1]!)).toMatchObject({ feedbackPending: true, feedbackOverdue: false });
  vi.setSystemTime(start + 150001);
  expect(decisions({ groupId: 'g', quietMode: true, tasks }).events.map((e) => e.kind)).toEqual([
    'worker-stalled',
    'feedback-overdue'
  ]);
});
it('arms the feedback wake for a pending correction even when it arrived during execution', async () => {
  vi.useFakeTimers();
  vi.setSystemTime(start);
  const t = finishCandidate({
    ...task(),
    phase: 'running',
    workReported: true,
    issues: [{ issueId: '1', sent: false, message: 'fix' }],
    action: { marker: 'm', actionId: 'a' },
    hook: { sessionId: 'z', marker: 'm', kind: 'stop' }
  } as DeskTask);
  const signal = new DecisionSignal();
  const waiting = signal.wait(
    () => ({ groupId: 'g', quietMode: true, tasks: [t] }),
    120000,
    undefined,
    true
  );
  await vi.advanceTimersByTimeAsync(61000);
  expect(vi.getTimerCount()).toBe(0);
  expect((await waiting).batch?.events[0]).toMatchObject({ kind: 'feedback-overdue' });
});
it('records separate work segments while keeping one original action and ignoring duplicate starts', () => {
  vi.useFakeTimers();
  vi.setSystemTime(start);
  const job = { ...base, sessionId: 'z', marker: 'm', actionId: 'a' };
  const first = workerReport(
    {
      ...task(),
      phase: 'queued',
      action: { kind: 'work', marker: 'm', actionId: 'a', prompt: 'work', expiresAt: start + 60000 }
    },
    { ...job, status: 'running' }
  );
  vi.setSystemTime(start + 500);
  const repeated = workerReport(first, { ...job, status: 'running' });
  vi.setSystemTime(start + 1000);
  const paused = workerReport(repeated, { ...job, status: 'blocked' });
  vi.setSystemTime(start + 4000);
  const active = workerReport(paused, { ...job, status: 'running' });
  vi.setSystemTime(start + 5000);
  const done = workerReport(active, {
    ...job,
    status: 'finished',
    toolsIdle: true,
    queueEmpty: true
  });
  const iso = (ms: number) => new Date(start + ms).toISOString();
  expect(taskView(done)).toMatchObject({
    executionIntervals: [
      { start: iso(0), end: iso(1000) },
      { start: iso(4000), end: iso(5000) }
    ]
  });
});
it.each(['unknown', 'expired'] as const)(
  'keeps %s notifications read-only even when status changes after lookup',
  (mode) => {
    vi.useFakeTimers();
    vi.setSystemTime(start);
    const original: Team = {
      groupId: 'g',
      quietMode: true,
      wakeTransport: 'codex-queue',
      tasks: [{ ...task(), phase: 'review' }]
    };
    const batchId = decisions(original).batchId;
    const notice = { ...base, batchId, notificationId: 'exact' };
    const reserve = {
      ...notice,
      verb: 'delivery' as const,
      transport: 'codex-queue' as const,
      status: 'dispatching' as const
    };
    const reserved = recordDecision(original, reserve).team!;
    const current = recordDecision(reserved, {
      ...reserve,
      status: mode === 'unknown' ? 'unknown' : 'queued'
    }).team!;
    if (mode === 'expired') vi.setSystemTime(start + 600001);
    expect(() => recordDecision(current, { ...notice, verb: 'ack' })).toThrow(/STALE_NOTICE/);
    expect(current.notification).toBeTruthy();
    expect(current.decision).toBeUndefined();
  }
);
it('does not present a cancelled correction as applied even when both final signals arrive', () => {
  const end = finishCandidate({
    ...task(),
    phase: 'running',
    cancelling: true,
    workReported: true,
    issues: [{ issueId: 'repair', sent: false, message: 'fix' }],
    action: { marker: 'm', actionId: 'a', kind: 'feedback', issueId: 'repair' },
    hook: { sessionId: 'z', marker: 'm', kind: 'stop' }
  } as DeskTask);
  expect(end.phase).toBe('cancelled');
  expect(end.issues[0]!.applied).not.toBe(true);
  expect(taskView(end)).toMatchObject({ feedbackPending: false, feedbackOverdue: false });
});
