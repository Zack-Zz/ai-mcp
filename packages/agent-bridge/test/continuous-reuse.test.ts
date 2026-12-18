import { it, expect, vi } from 'vitest';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parseConfig } from '../src/contracts/validation.js';
import type { DeskTask } from '../src/application/desktop-actions.js';
import { randomUUID } from 'node:crypto';
import {
  root,
  app,
  base,
  settings,
  plan,
  type Job,
  create,
  take,
  report,
  get,
  hook,
  open,
  reopen
} from './quiet-harness.js';

import * as verification from '../src/application/desktop-verification.js';

it.each([
  ['accepted', 'A'],
  ['cancelled', 'A'],
  ['accepted', 'Z'],
  ['cancelled', 'Z']
])('reuses a %s %s session through G2 cancellation and G3', async (first, slot) => {
  const assignment = plan.tasks[slot === 'A' ? 1 : 0];
  await open();
  const getGroup = (groupId: string) =>
    app.dispatch('origin', 'desktop.get', { ...base, groupId }) as Promise<{ tasks: DeskTask[] }>;
  const takeGroup = async (groupId: string) =>
    ((await app.dispatch('w' + slot, 'worker.take', { groupId, slot, waitMs: 0 })) as { job: Job })
      .job;
  const cancel = async (groupId: string, job: Job) => {
    await app.dispatch('origin', 'desktop.cancel', {
      ...base,
      groupId,
      slot,
      requestId: randomUUID()
    });
    await app.dispatch('origin', 'desktop.report', {
      ...base,
      groupId,
      slot,
      actionId: job.actionId,
      marker: job.marker,
      sessionId: job.sessionId,
      requestId: randomUUID(),
      status: 'stopped',
      stopped: true,
      queueEmpty: true,
      toolsIdle: true,
      cancelled: true
    });
    expect((await getGroup(groupId)).tasks[0]).toMatchObject({ phase: 'cancelled' });
    expect((await getGroup(groupId)).tasks[0]!.cancelling).not.toBe(true);
  };
  await create({ tasks: [assignment] });
  const j1 = await takeGroup('g');
  if (first === 'accepted') {
    await writeFile(join(root, slot, 'answer'), 'done');
    await report(j1, 'finished');
    await hook(j1);
    await vi.waitFor(async () => expect((await getGroup('g')).tasks[0]!.phase).toBe('review'), {
      timeout: 4000
    });
    const deliveryId = (await getGroup('g')).tasks[0]!.delivery!.deliveryId;
    await app.dispatch('origin', 'desktop.review', {
      ...base,
      slot,
      deliveryId,
      verdict: 'accept',
      note: 'Fixture accepted',
      requestId: randomUUID()
    });
  } else await cancel('g', j1);
  await app.close();
  await reopen(parseConfig(settings()));
  await create({ groupId: 'g2', tasks: [assignment] });
  const j2 = await takeGroup('g2');
  expect(j2.sessionId).toBe(j1.sessionId);
  await expect(create({ groupId: 'conflict', tasks: [assignment] })).rejects.toThrow();
  if (first === 'cancelled') {
    const parent = plan.tasks[slot === 'A' ? 0 : 1]!;
    await create({
      groupId: 'future',
      tasks: [parent, { ...assignment, dependsOn: [parent.slot] }]
    });
  }
  await cancel('g2', j2);
  await create({ groupId: 'g3', tasks: [assignment] });
  const j3 = await takeGroup('g3');
  expect(j3.sessionId).toBe(j1.sessionId);
  expect(j3.actionId).not.toBe(j2.actionId);
  await cancel('g3', j3);
});

it.each([
  [false, false],
  [true, false],
  [false, true],
  [true, true]
])(
  'finishes verification cancellation only with confirmed stop (unknown=%s, pressure=%s)',
  async (stopUnconfirmed, pressure) => {
    await open();
    let complete!: (value: Awaited<ReturnType<typeof verification.verifyDesktop>>) => void;
    vi.spyOn(verification, 'verifyDesktop').mockImplementation(
      () =>
        new Promise((resolve) => {
          complete = resolve;
        })
    );
    await create({ tasks: [plan.tasks[1]] });
    const j = (await take('A'))!;
    await report(j, 'finished');
    await hook(j);
    await vi.waitFor(async () => expect((await get()).tasks[0]!.phase).toBe('verifying'));
    await app.dispatch('origin', 'desktop.cancel', { ...base, slot: 'A', requestId: randomUUID() });
    expect((await get()).tasks[0]!.cancelling).toBe(true);
    complete({
      passed: false,
      stopUnconfirmed,
      delivery: undefined,
      completeArtifacts: undefined,
      hold: pressure ? { pressure: 'warning', snapshotId: 'fixture' } : undefined,
      note: 'Cancellation fixture'
    });
    await vi.waitFor(async () =>
      expect((await get()).tasks[0]!.phase).toBe(stopUnconfirmed ? 'unknown' : 'cancelled')
    );
    const t = (await get()).tasks[0]!;
    if (stopUnconfirmed) {
      expect(t.cancelling).toBe(true);
      await expect(create({ groupId: 'next', tasks: [plan.tasks[1]] })).rejects.toThrow();
    } else {
      expect(t.cancelling).toBeUndefined();
      expect(t.workerDeadline).toBeUndefined();
      expect(t.feedbackDeadline).toBeUndefined();
      expect(t.finishedAt).toEqual(expect.any(String));
      await create({ groupId: 'next', tasks: [plan.tasks[1]] });
    }
  }
);
