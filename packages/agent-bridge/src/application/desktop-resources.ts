import { memoryPressure, type MemoryPressure } from '../runtime/memory-pressure.js';
import { BridgeError } from '../contracts/errors.js';
import type { DeskTask } from './desktop-actions.js';

export class ResourceHold extends BridgeError {
  constructor(readonly pressure: 'warning' | 'critical') {
    super(
      'MEMORY_PRESSURE_RETRY',
      'Waiting for stable memory recovery. No desktop action was started.'
    );
  }
}
export async function checkPressure() {
  const pressure = await memoryPressure();
  if (pressure === 'warning' || pressure === 'critical') throw new ResourceHold(pressure);
}
export function holdTask(
  task: DeskTask,
  operation: 'claim' | 'verify',
  pressure: 'warning' | 'critical',
  snapshotId?: string
): DeskTask {
  const next = { ...task };
  delete next.resourceReady;
  return {
    ...next,
    phase: 'waiting_resource',
    decisionEpoch: (task.decisionEpoch ?? 0) + 1,
    resourceWait: {
      operation,
      pressure,
      since: new Date().toISOString(),
      prior: task.phase,
      ...(snapshotId ? { snapshotId } : {})
    }
  };
}
export function releaseHold(task: DeskTask): DeskTask {
  const wait = task.resourceWait!;
  const elapsed = Math.max(0, Date.now() - Date.parse(wait.since));
  const next = {
    ...task,
    phase: wait.prior,
    ...(wait.operation === 'claim' && task.workerDeadline !== undefined
      ? { workerDeadline: task.workerDeadline + elapsed }
      : {}),
    ...(wait.operation === 'claim' && task.feedbackDeadline !== undefined
      ? { feedbackDeadline: task.feedbackDeadline + elapsed }
      : {}),
    resourceWaitMs: (task.resourceWaitMs ?? 0) + elapsed
  };
  delete next.resourceWait;
  return next;
}

/** One local sampler for all held tasks. Unknown measurements cannot clear a known warning. */
export class ResourceRecovery {
  private timer?: NodeJS.Timeout | undefined;
  private job?: Promise<void> | undefined;
  private closed = false;
  private normal = 0;
  private delay = 1000;
  constructor(
    private waiting: () => boolean,
    private step: (recover: boolean, reading: MemoryPressure) => Promise<void>
  ) {}
  arm() {
    if (this.closed || this.timer || this.job || !this.waiting()) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.job = this.tick()
        .catch(() => {
          this.delay = 30000;
        })
        .finally(() => {
          this.job = undefined;
          if (!this.waiting()) {
            this.normal = 0;
            this.delay = 1000;
          }
          this.arm();
        });
    }, this.delay);
    this.timer.unref();
  }
  private async tick() {
    const reading = await memoryPressure();
    if (this.closed) return;
    this.normal = reading === 'normal' ? this.normal + 1 : 0;
    this.delay = this.normal ? 1000 : Math.min(30000, this.delay * 2);
    if (this.normal !== 1) await this.step(this.normal >= 2, reading);
    if (this.normal >= 2) this.normal = 0;
  }
  async close() {
    this.closed = true;
    clearTimeout(this.timer);
    await this.job;
  }
}
