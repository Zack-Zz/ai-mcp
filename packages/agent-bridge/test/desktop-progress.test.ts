import { afterEach, expect, it, vi } from 'vitest';
import { DesktopProgress } from '../src/application/desktop-progress.js';
import type { DeskTask } from '../src/application/desktop-actions.js';
import * as activity from '../src/workspaces/activity.js';

afterEach(() => vi.restoreAllMocks());

it('does not drop the next due sample when a watch resumes immediately', async () => {
  const progress = new DesktopProgress();
  const tasks = ['Z', 'A'].map((slot) => ({ slot, taskId: slot, phase: 'running' })) as DeskTask[];
  let tick = Date.now();
  vi.spyOn(Date, 'now').mockImplementation(() => tick);
  vi.spyOn(activity, 'workspaceActivity').mockImplementation(async () => String(tick));
  progress.transition(1, new Date().toISOString(), 'report', tasks[0]);
  for (const task of tasks) progress.track(task.taskId, '0');
  for (let i = 0; i < 5; i++) {
    tick += 1100;
    const page = await progress.watch(
      progress.cursor,
      25,
      () => tasks,
      async () => {}
    );
    expect(page.events.map((e) => e.slot)).toEqual(['Z', 'A']);
  }
  progress.close();
});

it('does not regress the reported phase if a slow file sample finishes after a newer report', async () => {
  const progress = new DesktopProgress();
  const task = { slot: 'Z', taskId: 'Z', phase: 'sent' } as DeskTask;
  let finish!: (digest: string) => void;
  vi.spyOn(activity, 'workspaceActivity').mockImplementation(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      })
  );
  progress.transition(1, new Date().toISOString(), 'report', task);
  progress.track(task.taskId, 'before');
  const pending = progress.watch(
    progress.cursor,
    200,
    () => [task],
    async () => {}
  );
  progress.transition(2, new Date().toISOString(), 'report', { ...task, phase: 'running' });
  const next = await pending;
  finish('new');
  await Promise.resolve();
  const activityPage = await progress.watch(
    next.cursor,
    0,
    () => [],
    async () => {}
  );
  expect(activityPage.events[0]).toMatchObject({ phase: 'running' });
});
