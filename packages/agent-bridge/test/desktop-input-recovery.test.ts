import { describe, expect, it } from 'vitest';
import {
  claimAction,
  occupied,
  recordAction,
  type DeskTask
} from '../src/application/desktop-actions.js';
import { parseDesktop } from '../src/contracts/desktop.js';
const make = (engine = 'zcode') =>
  ({
    slot: engine,
    engine,
    projectId: engine,
    repoRoot: '/fixture/' + engine,
    head: 'abc',
    phase: 'running',
    sessionId: 'worker-' + engine,
    cancelling: true,
    issues: [],
    spec: {
      objective: 'task',
      writeScope: [],
      acceptanceCriteria: [],
      constraints: [],
      contextRefs: []
    }
  }) as unknown as DeskTask;
const claim = (task: DeskTask, resume = false, peers: DeskTask[] = []) =>
  claimAction(
    task,
    parseDesktop('desktop.claim', {
      groupId: 'g',
      coordinatorSessionId: 'coordinator',
      requestId: 'c',
      slot: task.slot,
      focus: 'clear',
      resume
    }) as Parameters<typeof claimAction>[1],
    peers
  );
const report = (task: DeskTask, status: string, extra = {}) =>
  recordAction(
    task,
    parseDesktop('desktop.report', {
      groupId: 'g',
      coordinatorSessionId: 'coordinator',
      requestId: 'r',
      slot: task.slot,
      actionId: task.action!.actionId,
      marker: task.action!.marker,
      sessionId: task.sessionId,
      status,
      ...extra
    }) as Parameters<typeof recordAction>[1],
    []
  );
describe('short desktop input recovery', () => {
  it('yields a definitely unsent stop and reacquires it without releasing the running workspace', () => {
    const task = make();
    claim(task);
    const firstId = task.action!.actionId;
    report(task, 'yielded', { notSent: true });
    expect(task.phase).toBe('yielded');
    expect(task.cancelling).toBe(true);
    expect(occupied(task)).toBe(true);
    expect(() => claim(task)).toThrow();
    claim(task, true);
    expect(task.action!.kind).toBe('stop');
    expect(task.action!.actionId).not.toBe(firstId);
    expect(task.sessionId).toBe('worker-zcode');
  });
  it('requires non-delivery evidence for a claimed stop and preserves uncertain stops', () => {
    const task = make();
    claim(task);
    expect(() => report(task, 'yielded')).toThrow();
    report(task, 'unknown');
    expect(() => report(task, 'yielded', { notSent: true })).toThrow();
    expect(occupied(task)).toBe(true);
    expect(() => claim(task)).toThrow();
    report(task, 'stopped', { stopped: true, queueEmpty: true, toolsIdle: true });
    expect(task.phase).toBe('cancelled');
  });
  it.each(['sent', 'queued'])(
    'lets the other application claim immediately after %s readback',
    (status) => {
      const a = make();
      a.phase = 'ready';
      a.cancelling = false;
      const b = make('antigravity');
      b.phase = 'ready';
      b.cancelling = false;
      claim(a);
      expect(() => claim(b, false, [a])).toThrow();
      report(a, status);
      claim(b, false, [a]);
      expect(a.phase).toBe(status);
      expect(b.phase).toBe('claimed');
    }
  );
});
