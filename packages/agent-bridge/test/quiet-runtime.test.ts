import { it, expect, vi } from 'vitest';
import { writeFile, mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { spec } from './application-harness.js';
import { parseConfig } from '../src/contracts/validation.js';
import { receiveHook } from '../src/application/desktop-hooks.js';
import * as memory from '../src/runtime/memory-pressure.js';
import { decisions, DecisionSignal } from '../src/application/decisions.js';
import type { DeskTask } from '../src/application/desktop-actions.js';
import { randomUUID } from 'node:crypto';
import { recordDecision, coordination } from '../src/application/desktop-notifications.js';
import { runCli } from '../src/entrypoints/cli.js';
import {
  root,
  app,
  coordinatorSessionId,
  groupId,
  base,
  slots,
  settings,
  plan,
  type Job,
  create,
  take,
  report,
  get,
  wait,
  hook,
  open,
  reopen
} from './quiet-harness.js';

it('holds the first review until the last worker reaches review, with immediate errors', async () => {
  const task = (slot: string, phase: string) =>
    ({
      slot,
      phase,
      taskId: slot,
      dependsOn: [],
      updatedAt: '2021-01-01T00:00:00Z'
    }) as unknown as DeskTask;
  const team = {
    groupId,
    quietMode: true,
    completionPolicy: 'all-complete' as const,
    tasks: [task('Z', 'review'), task('A', 'running')]
  };
  expect(decisions(team).events).toEqual([]);
  team.tasks[1]!.phase = 'failed';
  expect(decisions(team).events.map((e) => e.kind)).toEqual(['failed']);
  team.tasks[1]!.phase = 'review';
  const signal = new DecisionSignal();
  expect((await signal.wait(() => team, 0)).batch?.events).toHaveLength(2);
});
it('reserves one queue entry, shows queued separately from acknowledgement and never trusts two deliveries', () => {
  const team = {
    groupId,
    tasks: [{ slot: 'Z', taskId: '1', phase: 'review', dependsOn: [] }] as unknown as DeskTask[],
    wakeTransport: 'codex-queue' as const
  };
  const batchId = decisions(team).batchId;
  const delivery = {
    verb: 'delivery' as const,
    ...base,
    batchId,
    notificationId: 'n',
    requestId: 'r',
    transport: 'codex-queue' as const
  };
  const reserved = recordDecision(team, { ...delivery, status: 'dispatching' }).team!;
  const sent = recordDecision(reserved, { ...delivery, status: 'queued' }).team!;
  expect(coordination(sent, undefined, false)).toMatchObject({
    queueCount: 1,
    wakeCount: 0,
    status: 'queued'
  });
  expect(recordDecision(sent, { ...delivery, status: 'dispatching' }).reply).toMatchObject({
    reserved: false
  });
  const picked = recordDecision(sent, {
    ...base,
    batchId,
    verb: 'ack',
    requestId: 'ack',
    notificationId: 'n'
  }).team!;
  expect(coordination(picked, undefined, false)).toMatchObject({ status: 'claimed', wakeCount: 1 });
});
it('requires explicit worker and transport bindings before a quiet dispatch', async () => {
  const data = settings();
  expect(() =>
    parseConfig({ ...data, desktopProfiles: [{ ...data.desktopProfiles[0], workerRef: 'origin' }] })
  ).toThrow();
  expect(() =>
    parseConfig({
      ...data,
      desktopProfiles: [{ ...data.desktopProfiles[0], transport: 'antigravity-sidecar' }]
    })
  ).toThrow();
  expect(() => parseConfig(data)).not.toThrow();
});
it('prevents UI fallback, claims once per exact slot, waits for finish plus Stop, verifies and batches both', async () => {
  await open();
  await create();
  await expect(
    app.dispatch('origin', 'desktop.claim', { ...base, requestId: 'ui', slot: 'Z', focus: 'clear' })
  ).rejects.toMatchObject({ code: 'POLICY_DENIED' });
  await expect(app.dispatch('wA', 'worker.take', { groupId, slot: 'Z' })).rejects.toMatchObject({
    code: 'POLICY_DENIED'
  });
  const [z, a] = await Promise.all(slots.map((slot) => take(slot)));
  expect(z!.prompt).toMatch(/independently/);
  expect(a!.prompt).toContain('bridge_worker_finish');
  expect(await take('Z')).toBeNull();
  await expect(report(z!, 'running', { sessionId: 'wrong' })).rejects.toThrow();
  await Promise.all([report(z!), report(a!)]);
  await Promise.all(slots.map((slot) => writeFile(join(root, slot, 'answer'), 'done')));
  await expect(report(z!, 'finished', { queueEmpty: false })).rejects.toThrow();
  await hook(z!, 'wrong-session');
  await report(z!, 'finished');
  expect((await get()).tasks[0]?.phase).toBe('running');
  await hook(z!);
  await vi.waitFor(async () => expect((await get()).tasks[0]!.phase).toBe('review'), {
    timeout: 3500
  });
  expect((await wait(15)).batch).toBeNull();
  await hook(a!);
  await vi.waitFor(async () => expect((await get()).tasks[1]!.hook?.kind).toBe('stop'), {
    timeout: 5000
  });
  expect((await wait(10)).batch).toBeNull();
  const done = wait(3000);
  await report(a!, 'finished');
  const doneBatch = await done;
  expect(doneBatch.batch?.events.map((e) => e.kind)).toEqual(['review', 'review']);
  for (const task of (await get()).tasks) {
    const artifactId = task.delivery!.artifacts.find((a) => a.name === 'result.json')!.artifactId;
    const evidence = (await app.dispatch('origin', 'artifact.read', {
      taskId: task.taskId,
      coordinatorSessionId,
      artifactId
    })) as { text: string };
    expect(JSON.parse(evidence.text)).toMatchObject({
      source: 'background',
      simulated: true,
      slot: task.slot,
      transport: task.transport
    });
  }
  expect(await get()).toMatchObject({
    quietMode: true,
    completionPolicy: 'all-complete',
    tasks: [{ simulated: true, phase: 'review' }, { phase: 'review' }]
  });
});
it('does not replay an ambiguous assignment after restart or claim a cancelled task', async () => {
  await open();
  await create();
  const z = await take('Z');
  expect(z).toBeTruthy();
  await app.close();
  await reopen(parseConfig(settings()));
  expect(await take('Z')).toBeNull();
  expect((await wait()).batch?.events[0]?.kind).toBe('unknown');
  await app.dispatch('origin', 'desktop.cancel', { ...base, requestId: 'r1', slot: 'A' });
  expect(await take('A')).toBeNull();
});
it('relays a fixed machine notice to the exact thread via CLI and preserves the queued fence after restart', async () => {
  await open();
  await create();
  const z = (await take('Z'))!;
  await report(z, 'blocked');
  const cfg = settings();
  await mkdir(cfg.codexQueue.home, { mode: 0o700 });
  await writeFile(
    cfg.codexQueue.executable,
    '#!/bin/sh\nprintf "%s\\n" "$@" > "' +
      root +
      '/args"\nprintf "Queued message queue-1 for thread %s.\\n" "$3"\n',
    { mode: 0o700 }
  );
  const path = join(root, 'config.json');
  await writeFile(path, JSON.stringify(cfg), { mode: 0o600 });
  vi.stubEnv('CODEX_THREAD_ID', coordinatorSessionId);
  const cli = async () =>
    runCli(
      [
        '--config',
        path,
        'desktop',
        'wake',
        '--group',
        groupId,
        '--transport',
        'codex-queue',
        '--timeout-ms',
        '20',
        '--json'
      ],
      {
        connect: async () => ({ dispatch: (op, args) => app.dispatch('origin', op, args) }),
        stdout: () => {},
        stderr: () => {}
      }
    );
  expect(await cli()).toBe(0);
  const args = (await readFile(join(root, 'args'), 'utf8')).split('\n');
  expect(args.slice(0, 4)).toEqual(['queue', '--thread', coordinatorSessionId, '--message']);
  expect(args[4]).toContain('Agent Bridge');
  expect(args.join()).not.toContain(z.prompt);
  await app.close();
  await reopen(parseConfig(cfg));
  expect(await get()).toMatchObject({
    coordination: { status: 'queued', queueCount: 1, wakeCount: 0 }
  });
  expect((await wait()).batch).toBeNull();
});

it('checks queue notice identity under the writer lock even if a batch was re-reserved', async () => {
  await open();
  await create();
  const j = (await take('Z'))!;
  await report(j, 'blocked');
  const batchId = (await wait()).batch!.batchId;
  const send = (notificationId: string, status: string) =>
    app.dispatch('origin', 'desktop.delivery', {
      ...base,
      batchId,
      notificationId,
      status,
      transport: 'codex-queue',
      requestId: randomUUID()
    });
  await send('old', 'dispatching');
  await send('old', 'not-sent');
  await send('new', 'dispatching');
  const pick = (notificationId: string) =>
    app.dispatch('origin', 'desktop.ack', {
      ...base,
      batchId,
      notificationId,
      requestId: randomUUID()
    });
  await expect(pick('old')).rejects.toMatchObject({ code: 'STATE_CONFLICT' });
  await expect(pick('new')).resolves.toMatchObject({ batchId });
});
it('does not promote an unrelated Stop or a stale report from another slot into a successful delivery', async () => {
  await open();
  await create();
  const z = (await take('Z'))!;
  const bad = {
    groupId,
    slot: 'A',
    actionId: z.actionId,
    marker: z.marker,
    sessionId: z.sessionId,
    status: 'finished',
    requestId: 'wrong',
    queueEmpty: true,
    toolsIdle: true
  };
  await expect(app.dispatch('wZ', 'worker.report', bad)).rejects.toMatchObject({
    code: 'POLICY_DENIED'
  });
  await report(z, 'running');
  await hook(z);
  await vi.waitFor(async () => expect((await get()).tasks[0]!.hook?.kind).toBe('stop'), {
    timeout: 4800
  });
  expect((await get()).tasks[0]!.phase).toBe('running');
  expect((await wait()).batch).toBeNull();
  await report(z, 'finished');
  const ready = await wait(4000);
  expect(ready.batch?.events[0]?.kind).toBe('failed');
});
it('worker takes are cancellable waits and release under pressure without another controller message', async () => {
  await open();
  await create();
  vi.mocked(memory.memoryPressure).mockResolvedValue('warning');
  const resume = take('Z', 6000);
  await vi.waitFor(async () => expect((await get()).tasks[0]!.phase).toBe('waiting_resource'));
  const blocked = take('A', 5500);
  await vi.waitFor(async () => expect((await get()).tasks[1]!.phase).toBe('waiting_resource'));
  await app.dispatch('origin', 'desktop.cancel', { ...base, requestId: 'stop', slot: 'A' });
  expect(await blocked).toBeNull();
  vi.mocked(memory.memoryPressure).mockResolvedValue('normal');
  expect((await resume)?.slot).toBe('Z');
});

it('allows a registered idle worker to wait before the bound group even exists', async () => {
  await open();
  const job = take('Z', 4000);
  const finished = expect(job).resolves.toMatchObject({ sessionId: 'client-Z' });
  await create();
  await finished;
});
it('avoids accepting a worker finish over active tools or a permission request', async () => {
  await open();
  await create();
  const j = (await take('Z'))!;
  await report(j, 'running');
  await expect(report(j, 'finished', { toolsIdle: false })).rejects.toThrow();
  await receiveHook('zcode', join(root, 'inbox'), {
    cwd: join(root, 'Z'),
    session_id: j.sessionId,
    hook_event_name: 'PermissionRequest',
    tool_name: 'terminal'
  });
  expect((await wait(3200)).batch?.events[0]?.kind).toBe('permission');
});
it('reports an unresponsive claim without releasing it to a second worker', async () => {
  const task = {
    workerRef: 'wZ',
    phase: 'queued',
    workerDeadline: Date.now() - 5,
    slot: 'Z',
    taskId: 'x',
    dependsOn: []
  } as unknown as DeskTask;
  expect(decisions({ groupId, quietMode: true, tasks: [task] }).events[0]?.kind).toBe(
    'worker-stalled'
  );
});

import { replaceTask, type Group } from '../src/application/desktop-groups.js';
it('starts the waiting deadline only once all prerequisites are accepted', async () => {
  await open();
  await create({ tasks: [plan.tasks[0], { ...plan.tasks[1], dependsOn: ['Z'] }] });
  const view = await get();
  const child = { ...view.tasks[1]!, workerRef: 'wA', spec: spec as DeskTask['spec'] };
  expect(child.workerDeadline).toBeUndefined();
  const group = { ...view, tasks: [view.tasks[0]!, child], groupId, quietMode: true } as Group;
  const ready = replaceTask(group, { ...view.tasks[0]!, phase: 'accepted' });
  expect(ready.tasks[1]!.workerDeadline).toBeGreaterThan(Date.now());
  expect(
    decisions({ ...group, tasks: [view.tasks[0]!, { ...child, workerDeadline: 1 }] }).events
  ).toEqual([]);
});
it('does not count the time of a finish-only report as a measured execution start', async () => {
  await open();
  await create();
  const j = (await take('A'))!;
  await report(j, 'finished');
  expect((await get()).tasks[1]!.startedAt).toBeUndefined();
});

import { queueNotice } from '../src/wake/queue.js';
it('fails closed on mismatched receipts, unbound threads, unavailable targets, and losing reservations', async () => {
  const cfg = parseConfig(settings()),
    queue = cfg.codexQueue!;
  const reserve = vi.fn().mockResolvedValue(true);
  const enqueue = (target: string = coordinatorSessionId) =>
    queueNotice(cfg, target, groupId, 'e'.repeat(64), randomUUID(), reserve);
  await expect(enqueue('not-a-thread')).rejects.toMatchObject({ code: 'WAKE_UNAVAILABLE' });
  await expect(enqueue()).rejects.toMatchObject({ code: 'WAKE_UNAVAILABLE' });
  expect(reserve).not.toHaveBeenCalled();
  await mkdir(queue.home, { mode: 0o700 });
  await writeFile(
    queue.executable,
    '#!/bin/sh\necho "Queued message another for thread ' + randomUUID() + '. " \n',
    { mode: 0o700 }
  );
  reserve.mockResolvedValueOnce(false);
  await expect(enqueue()).rejects.toMatchObject({ code: 'WAKE_SUPERSEDED' });
  await expect(enqueue()).rejects.toMatchObject({
    code: 'WAKE_DELIVERY_FAILED',
    executionDisposition: 'unknown'
  });
  expect(reserve).toHaveBeenCalledTimes(2);
});

const stopProof = (job: Job) => ({
  ...base,
  slot: job.slot,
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
it.each(['queued', 'running', 'blocked'])(
  'reconciles a cancelled %s worker only with original idle proof',
  async (phase) => {
    await open();
    await create();
    const j = (await take('A'))!;
    if (phase !== 'queued') await report(j, phase);
    const stop = (overrides = {}) =>
      app.dispatch('origin', 'desktop.report', { ...stopProof(j), ...overrides });
    await expect(stop()).rejects.toThrow();
    await app.dispatch('origin', 'desktop.cancel', { ...base, slot: 'A', requestId: 'cancel-a' });
    await receiveHook('antigravity', join(root, 'inbox'), {
      cwd: join(root, 'A'),
      hookEventName: 'Stop',
      fullyIdle: true,
      conversationId: j.sessionId,
      rootConversationId: j.sessionId,
      lastUserInput: j.prompt,
      terminationReason: 'USER_CANCELED'
    });
    await vi.waitFor(async () => expect((await get()).tasks[1]!.hook?.kind).toBe('cancelled'));
    for (const override of [
      { sessionId: 'wrong' },
      { actionId: 'other' },
      { marker: 'old' },
      { toolsIdle: false },
      { queueEmpty: false },
      { stopped: false },
      { cancelled: false }
    ]) {
      await expect(stop(override)).rejects.toThrow();
    }
    expect((await get()).tasks[1]).toMatchObject({ phase, cancelling: true });
    const input = stopProof(j);
    await app.dispatch('origin', 'desktop.report', input);
    await expect(app.dispatch('origin', 'desktop.report', input)).resolves.toMatchObject({
      replayed: true
    });
    expect((await get()).tasks[1]).toMatchObject({ phase: 'cancelled' });
    expect((await get()).tasks[1]!.cancelling).not.toBe(true);
    await create({ groupId: 'next', tasks: [plan.tasks[1]] });
  }
);
it('lets only the bound worker observe cancellation before a safe finish', async () => {
  await open();
  await create();
  const j = (await take('Z'))!;
  const state = (ref = 'wZ', extra = {}) =>
    app.dispatch(ref, 'worker.status', { ...j, groupId, prompt: undefined, ...extra });
  const input = {
    groupId,
    slot: j.slot,
    marker: j.marker,
    actionId: j.actionId,
    sessionId: j.sessionId
  };
  const status = () => app.dispatch('wZ', 'worker.status', input);
  await expect(app.dispatch('wA', 'worker.status', input)).rejects.toThrow();
  await expect(
    app.dispatch('wZ', 'worker.status', { ...input, actionId: 'stale' })
  ).rejects.toThrow();
  await expect(state()).rejects.toThrow();
  await expect(status()).resolves.toMatchObject({ phase: 'queued', cancelling: false });
  await app.dispatch('origin', 'desktop.cancel', { ...base, slot: 'Z', requestId: 'cancel-z' });
  await expect(status()).resolves.toMatchObject({ cancelling: true });
  await report(j, 'finished');
  expect((await get()).tasks[0]!.phase).not.toBe('cancelled');
  await hook(j);
  await vi.waitFor(async () => expect((await get()).tasks[0]!.phase).toBe('cancelled'));
  expect((await get()).tasks[0]!.delivery).toBeUndefined();
});
it('alerts once for unclaimed feedback after the ZCode turn closes, then resumes the original slot', async () => {
  await open();
  await create();
  const j = (await take('Z'))!;
  await report(j);
  await report(j, 'finished');
  await hook(j);
  await vi.waitFor(async () => expect((await get()).tasks[0]?.phase).toBe('failed'), {
    timeout: 4500
  });
  const input = {
    ...base,
    slot: 'Z',
    issueId: 'correction',
    message: 'repair the test',
    requestId: 'one'
  };
  await app.dispatch('origin', 'desktop.feedback', input);
  expect((await get()).tasks[0]).toMatchObject({ feedbackPending: true, feedbackOverdue: false });
  const now = Date.now();
  const clock = vi.spyOn(Date, 'now').mockReturnValue(now + 61000);
  try {
    const batch = (await wait()).batch!;
    expect(batch.events.map((e) => e.kind)).toEqual(['feedback-overdue']);
    expect((await get()).tasks[0]).toMatchObject({ feedbackOverdue: true });
    await app.dispatch('origin', 'desktop.ack', {
      ...base,
      requestId: 'ack',
      batchId: batch.batchId
    });
    await app.dispatch('origin', 'desktop.finish-decision', {
      ...base,
      requestId: 'finish',
      batchId: batch.batchId
    });
    expect((await wait()).batch).toBeNull();
  } finally {
    clock.mockRestore();
  }
  const correction = (await take('Z'))!;
  expect(correction.sessionId).toBe(j.sessionId);
  expect(correction.prompt).toContain('repair the test');
  expect((await get()).tasks[0]).toMatchObject({ feedbackPending: false });
  expect(await take('Z')).toBeNull();
});
it('rejects a stale queue acknowledgement after registration drift', async () => {
  await open();
  await create();
  await report((await take('A'))!, 'blocked');
  const batchId = (await wait()).batch!.batchId;
  const notice = { ...base, batchId, notificationId: randomUUID() };
  await app.dispatch('origin', 'desktop.delivery', {
    ...notice,
    requestId: 'reserve',
    status: 'dispatching',
    transport: 'codex-queue'
  });
  await app.dispatch('origin', 'desktop.delivery', {
    ...notice,
    requestId: 'send',
    status: 'queued',
    transport: 'codex-queue'
  });
  await app.close();
  const other = settings();
  other.codexQueue.home = join(root, 'updated-home');
  await reopen(parseConfig(other));
  await expect(
    app.dispatch('origin', 'desktop.ack', { ...notice, requestId: 'ack' })
  ).rejects.toMatchObject({ code: 'CONFIG_MISMATCH' });
  expect(await get()).toMatchObject({
    recoveryOnly: true,
    coordination: { status: 'queued', wakeCount: 0 }
  });
});

it.each([0, 1])(
  'pauses all subsequent checks at pressure on check %i, and resumes in order',
  async (index) => {
    await open();
    await app.close();
    const config = settings(),
      log = join(root, 'verifiers');
    const ids = ['first', 'second', 'third'];
    config.projects[0]!.verifications = ids.map((id, i) => ({
      id,
      command: process.execPath,
      args: ['-e', "require('fs').appendFileSync(" + JSON.stringify(log) + ",'" + i + "')"]
    }));
    await reopen(parseConfig(config));
    const task = plan.tasks[0]!;
    await create({ tasks: [{ ...task, taskSpec: { ...task.taskSpec, verificationIds: ids } }] });
    const j = (await take('Z'))!;
    await report(j);
    await writeFile(log, '');
    const pressure = vi.mocked(memory.memoryPressure);
    if (index) pressure.mockResolvedValueOnce('normal');
    pressure.mockResolvedValueOnce('warning').mockResolvedValue('unknown');
    await report(j, 'finished');
    await hook(j);
    await vi.waitFor(async () => expect((await get()).tasks[0]?.phase).toBe('waiting_resource'), {
      timeout: 6000
    });
    expect(await readFile(log, 'utf8')).toBe(index ? '0' : '');
    pressure.mockResolvedValue('normal');
    await vi.waitFor(async () => expect((await get()).tasks[0]?.phase).toBe('review'), {
      timeout: 9000
    });
    expect(await readFile(log, 'utf8')).toBe('012');
  }
);

it('closes measured execution on permission, deduplicates a late retry, and alerts on a second request in the same action', async () => {
  await open();
  await create();
  const job = (await take('Z'))!;
  const request = async (id: string) =>
    receiveHook('zcode', join(root, 'inbox'), {
      cwd: join(root, 'Z'),
      session_id: job.sessionId,
      hook_event_name: 'PermissionRequest',
      request_id: id,
      tool_name: 'test',
      tool_input: { case: id }
    });
  await report(job);
  await request('one');
  const first = (await wait(2800)).batch!;
  expect(first.events[0]?.kind).toBe('permission');
  expect((await get()).tasks[0]!.executionIntervals?.at(-1)?.end).toBeTruthy();
  await app.dispatch('origin', 'desktop.ack', { ...base, requestId: 'a1', batchId: first.batchId });
  await app.dispatch('origin', 'desktop.finish-decision', {
    ...base,
    requestId: 'f1',
    batchId: first.batchId
  });
  await report(job);
  await request('one');
  expect((await wait(150)).batch).toBeNull();
  await request('two');
  const second = (await wait(2800)).batch!;
  expect(second.batchId).not.toBe(first.batchId);
  expect(second.events[0]?.kind).toBe('permission');
  expect((await get()).tasks[0]!.executionIntervals).toHaveLength(2);
});
it('rejects a changed worker path before persisting the claim', async () => {
  await open();
  await create();
  await expect(
    app.dispatch('wZ', 'worker.take', { groupId, slot: 'Z', repoRoot: join(root, 'A') })
  ).rejects.toMatchObject({ code: 'INVALID_TASK_BINDING' });
  expect((await get()).tasks[0]!.phase).toBe('ready');
  await expect(
    app.dispatch('wZ', 'worker.take', { groupId, slot: 'Z', repoRoot: join(root, 'Z') })
  ).resolves.toMatchObject({ job: { slot: 'Z' } });
});
