import { EventEmitter } from 'node:events';
import { workspaceActivity } from '../workspaces/activity.js';
import { ensure, type DeskTask } from './desktop-actions.js';

type Event = { cursor: number; time: string; slot?: string; phase?: string; reason: string };
type Probe = {
  digest: string | undefined;
  checkedAt: number;
  intervalMs?: number;
  pending?: Promise<void>;
  phase?: DeskTask['phase'];
};
const observing = (task: DeskTask) => ['sent', 'queued', 'running', 'blocked'].includes(task.phase);
const windowSize = 256;
// Durable transitions start disjoint ranges. A restart advances past any in-memory hints.
const stride = 1_000_000;

export class DesktopProgress {
  private events: Event[] = [];
  private evicted = 0;
  private probes = new Map<string, Probe>();
  private changes = new EventEmitter();
  private closed = false;

  get cursor() {
    return this.events.at(-1)!.cursor;
  }

  private push(event: Event) {
    this.events.push(event);
    if (this.events.length > windowSize) this.evicted = this.events.shift()!.cursor;
    this.changes.emit('change');
  }

  transition(sequence: number, time: string, reason: string, task?: DeskTask) {
    if (task) {
      const probe = this.probes.get(task.taskId);
      if (!observing(task)) this.probes.delete(task.taskId);
      else if (probe) probe.phase = task.phase;
    }
    this.push({
      cursor: sequence * stride,
      time,
      reason,
      ...(task ? { slot: task.slot, phase: task.phase } : {})
    });
  }

  track(taskId: string, digest: string | undefined) {
    this.probes.set(taskId, { digest, checkedAt: 0 });
  }

  private probe(task: DeskTask, rollover: () => Promise<void>) {
    const prior = this.probes.get(task.taskId);
    if (prior?.pending || (prior && Date.now() - prior.checkedAt < (prior.intervalMs ?? 1000)))
      return;
    const entry: Probe = {
      digest: prior?.digest,
      checkedAt: Date.now(),
      phase: task.phase,
      intervalMs: prior?.intervalMs ?? 1000
    };
    this.probes.set(task.taskId, entry);
    entry.pending = workspaceActivity(task.repoRoot)
      .then(async (signature) => {
        if (this.closed || this.probes.get(task.taskId) !== entry) return;
        if (signature === undefined) {
          entry.intervalMs = Math.min(30000, (entry.intervalMs ?? 1000) * 2);
          return;
        }
        const changed = entry.digest !== undefined && entry.digest !== signature;
        entry.digest = signature;
        entry.intervalMs = changed ? 1000 : Math.min(30000, (entry.intervalMs ?? 1000) * 2);
        if (!changed) return;
        if ((this.cursor + 1) % stride === 0) {
          await rollover();
          return;
        }
        delete entry.pending;
        this.push({
          cursor: this.cursor + 1,
          time: new Date().toISOString(),
          reason: 'workspace-activity',
          slot: task.slot,
          phase: entry.phase ?? task.phase
        });
      })
      .catch(() => undefined)
      .finally(() => {
        delete entry.pending;
      });
  }

  async watch(
    cursor: number,
    waitMs: number,
    tasks: () => DeskTask[],
    rollover: () => Promise<void>
  ) {
    ensure(cursor <= this.cursor, 'Invalid desktop event cursor', 'INVALID_ARGUMENT');
    if (waitMs && this.cursor === cursor && !this.closed) {
      await new Promise<void>((resolve) => {
        const finish = () => {
          clearTimeout(timer);
          clearInterval(poll);
          this.changes.off('change', finish);
          resolve();
        };
        const observe = () => {
          for (const task of tasks()) if (observing(task)) this.probe(task, rollover);
        };
        const timer = setTimeout(finish, waitMs);
        const poll = setInterval(observe, 1000);
        this.changes.once('change', finish);
        observe();
      });
    }
    if (cursor < this.evicted) return { resync: true, cursor: this.cursor, events: [] };
    const events = this.events.filter((event) => event.cursor > cursor).slice(0, 100);
    return { events: structuredClone(events), cursor: events.at(-1)?.cursor ?? cursor };
  }

  close() {
    this.closed = true;
    this.probes.clear();
    this.changes.emit('change');
  }
}
