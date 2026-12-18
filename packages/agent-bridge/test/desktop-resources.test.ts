import { it, vi, expect, afterEach } from 'vitest';
import * as pressure from '../src/runtime/memory-pressure.js';
import { ResourceRecovery } from '../src/application/desktop-resources.js';
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});
it('does not fire a delayed warning on the first healthy sample immediately before recovery', async () => {
  vi.useFakeTimers();
  const read = vi
    .spyOn(pressure, 'memoryPressure')
    .mockResolvedValueOnce('warning')
    .mockResolvedValueOnce('unknown')
    .mockResolvedValue('normal');
  const step = vi.fn(async () => {});
  const recovery = new ResourceRecovery(() => true, step);
  recovery.arm();
  await vi.advanceTimersByTimeAsync(8000);
  expect(read).toHaveBeenCalledTimes(4);
  expect(step.mock.calls).toEqual([
    [false, 'warning'],
    [false, 'unknown'],
    [true, 'normal']
  ]);
  await recovery.close();
});
