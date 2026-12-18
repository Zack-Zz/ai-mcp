import { afterEach, expect, it, vi } from 'vitest';
import { DesktopProgress } from '../src/application/desktop-progress.js';
import type { DeskTask } from '../src/application/desktop-actions.js';
import * as activity from '../src/workspaces/activity.js';
afterEach(() => vi.restoreAllMocks());
it('backs off unchanged metadata and resets the cadence after actual activity', async () => {
  const progress = new DesktopProgress();
  const task = { slot: 'a', taskId: 'a', phase: 'running' } as DeskTask;
  let now = 100000,
    signature = 'unchanged';
  vi.spyOn(Date, 'now').mockImplementation(() => now);
  const sample = vi.spyOn(activity, 'workspaceActivity').mockImplementation(async () => signature);
  progress.transition(1, new Date().toISOString(), 'report', task);
  progress.track('a', signature);
  await progress.watch(
    progress.cursor,
    5,
    () => [task],
    async () => {}
  );
  now += 1100;
  await progress.watch(
    progress.cursor,
    5,
    () => [task],
    async () => {}
  );
  expect(sample).toHaveBeenCalledTimes(1);
  now += 1100;
  signature = 'changed';
  await progress.watch(
    progress.cursor,
    5,
    () => [task],
    async () => {}
  );
  expect(sample).toHaveBeenCalledTimes(2);
  now += 1100;
  await progress.watch(
    progress.cursor,
    5,
    () => [task],
    async () => {}
  );
  expect(sample).toHaveBeenCalledTimes(3);
  progress.close();
});
