import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { join } from 'node:path';
import { mkdir, mkdtemp, rm, writeFile, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { BridgeApplication } from '../src/application/service.js';
import { parseConfig } from '../src/contracts/validation.js';
import { spec } from './application-harness.js';

type Action = { actionId: string; marker: string; kind: string; prompt: string };
type View = {
  groupId: string;
  cursor: number;
  tasks: Array<{
    taskId: string;
    phase: string;
    slot: string;
    repoRoot: string;
    head: string;
    action?: Action;
    delivery?: { deliveryId: string; verifications: unknown[] };
  }>;
  events?: unknown[];
};
let root: string;
let app: BridgeApplication;
let config: ReturnType<typeof parseConfig>;
let sequence = 0;
const run = promisify(execFile);
const tasks = ['zcode', 'antigravity'].map((engine, i) => ({
  engine,
  slot: i ? 'F' : 'B',
  projectId: i ? 'web' : 'server',
  taskSpec: { ...spec, writeScope: ['answer.txt'], verificationIds: ['check'] }
}));
const proof = { stopped: true, queueEmpty: true, toolsIdle: true };
const group = { groupId: 'trial', coordinatorSessionId: 'chat' };
function call(verb: string, args: Record<string, unknown> = {}, caller = 'origin') {
  return app.dispatch(caller, 'desktop.' + verb, {
    ...group,
    ...(['preflight', 'get', 'watch'].includes(verb) ? {} : { requestId: 'r' + ++sequence }),
    ...args
  }) as Promise<View>;
}
const send = (slot = 'B', extras = {}) => call('claim', { slot, focus: 'clear', ...extras });
function report(view: View, slot: string, status: string, extras = {}) {
  const task = view.tasks.find((t) => t.slot === slot)!;
  const action = task.action!;
  return call('report', {
    slot,
    actionId: action.actionId,
    marker: action.marker,
    sessionId: 'chat-' + slot,
    status,
    ...extras
  });
}
async function bind(slot = 'B') {
  const view = await send(slot);
  const item = view.tasks.find((t) => t.slot === slot)!;
  expect(item.action?.kind).toBe('check');
  return report(view, slot, 'confirmed', { ...proof, head: item.head, repoRoot: item.repoRoot });
}
beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'desk-bridge-')));
  for (const task of tasks) {
    const cwd = join(root, task.projectId);
    await mkdir(cwd);
    await run('git', ['init', '-q'], { cwd });
    await run(
      'git',
      [
        '-c',
        'user.name=Fixture',
        '-c',
        'user.email=t@example.invalid',
        'commit',
        '-qm',
        'Baseline',
        '--allow-empty'
      ],
      { cwd }
    );
  }
  config = parseConfig({
    schemaVersion: 1,
    stateRoot: join(root, 'state'),
    engines: { codex: { command: 'test-double' } },
    projects: tasks.map((t) => ({
      id: t.projectId,
      repoRoot: join(root, t.projectId),
      verifications: [
        {
          id: 'check',
          command: process.execPath,
          args: [
            '-e',
            "process.exit(require('fs').readFileSync('answer.txt','utf8')==='correct'?0:1)"
          ]
        }
      ]
    })),
    clients: [
      { id: 'origin', engine: 'codex', role: 'controller', sessionId: 'chat' },
      { id: 'other', engine: 'codex', role: 'controller', sessionId: 'chat' },
      { id: 'worker', engine: 'codex', role: 'worker', sessionId: 'chat' }
    ]
  });
  app = await BridgeApplication.open(config);
});
afterEach(async () => {
  await app?.close();
  await rm(root, { force: true, recursive: true });
});
async function enabled() {
  await app.close();
  config = parseConfig({
    ...config,
    desktopProfiles: tasks.map((t) => ({
      engine: t.engine,
      projectId: t.projectId,
      desktopProject: t.projectId,
      appVersion: '1'
    }))
  });
  app = await BridgeApplication.open(config);
  return call('create', { tasks, requestId: 'new' });
}
vi.mock('../src/runtime/memory-pressure.js', () => ({ memoryPressure: async () => 'normal' }));

describe('Codex assisted desktop groups', () => {
  it('requires explicit desktop profiles instead of falling back to a native CLI', async () => {
    await expect(call('preflight', { tasks })).rejects.toMatchObject({
      code: 'UNSUPPORTED_CAPABILITY'
    });
  });
  it('runs two desktop workers but permits only one short UI action and yields on focus conflict', async () => {
    const v = await enabled();
    expect(v.tasks).toHaveLength(2);
    const again = await call('create', { tasks, requestId: 'new' });
    expect(again.tasks[0]!.taskId).toBe(v.tasks[0]!.taskId);
    await expect(call('create', { tasks: tasks.slice(1), requestId: 'new' })).rejects.toMatchObject(
      { code: 'IDEMPOTENCY_CONFLICT' }
    );
    await expect(call('get', {}, 'other')).rejects.toMatchObject({ code: 'POLICY_DENIED' });
    await expect(call('get', { coordinatorSessionId: 'wrong' })).rejects.toMatchObject({
      code: 'POLICY_DENIED'
    });
    await expect(send('B', { focus: 'busy' })).resolves.toMatchObject({
      tasks: [{ phase: 'yielded' }, {}]
    });
    await expect(send()).rejects.toMatchObject({ code: 'FOCUS_HELD' });
    const check = await send('B', { resume: true });
    await expect(send('F')).rejects.toMatchObject({ code: 'DESKTOP_BUSY' });
    await expect(
      report(check, 'B', 'confirmed', { ...proof, repoRoot: root, head: check.tasks[0]!.head })
    ).rejects.toThrow(/binding|match/i);
    await report(check, 'B', 'confirmed', {
      ...proof,
      repoRoot: check.tasks[0]!.repoRoot,
      head: check.tasks[0]!.head
    });
    const work = await send();
    expect(work.tasks[0]!.action?.prompt).toContain(spec.objective);
    await report(work, 'B', 'running');
    await bind('F');
    const fe = await send('F');
    await report(fe, 'F', 'queued');
    await expect(send('F')).rejects.toThrow();
    await expect(report(fe, 'F', 'stopped', { ...proof, toolsIdle: false })).rejects.toThrow();
    await expect(report(fe, 'F', 'stopped', { ...proof, sessionId: 'chat-B' })).rejects.toThrow();
    expect((await call('watch', { cursor: v.cursor })).events?.length).toBeGreaterThan(1);
  });
  it('queues corrections for the original conversation, verifies a fresh delivery and refuses stale review', async () => {
    await enabled();
    await bind();
    const work = await send();
    await report(work, 'B', 'sent');
    const fix = { slot: 'B', issueId: 'fix1', message: 'Fix wrong count' };
    await call('feedback', fix);
    await expect(call('feedback', fix)).rejects.toThrow();
    await expect(send()).rejects.toThrow();
    await report(work, 'B', 'stopped', proof);
    const correction = await send();
    expect(correction.tasks[0]!.action?.prompt).toContain(fix.message);
    await report(correction, 'B', 'stopped', { ...proof, appliedIssueId: 'fix1' });
    const path = join(root, 'server', 'answer.txt');
    await writeFile(path, 'correct');
    await call('verify', { slot: 'B' });
    const result = await until('review');
    const review = {
      slot: 'B',
      deliveryId: result.tasks[0]!.delivery!.deliveryId,
      verdict: 'accept',
      note: 'checked'
    };
    await writeFile(path, 'drift');
    await expect(call('review', review)).rejects.toThrow(/changed|stale/i);
    await writeFile(path, 'correct');
    expect((await call('review', review)).tasks[0]!.phase).toBe('accepted');
  });
  it('reconciles a lost acknowledgement after restart without replaying or unlocking the workspace', async () => {
    await enabled();
    await bind();
    const work = await send();
    await app.close();
    app = await BridgeApplication.open(config);
    expect((await call('get')).tasks[0]!.phase).toBe('unknown');
    await expect(send()).rejects.toThrow();
    await expect(call('create', { groupId: 'conflict', tasks })).rejects.toThrow();
    await report(work, 'B', 'running');
    await call('cancel', { slot: 'B' });
    const stop = await send();
    expect(stop.tasks[0]!.action?.kind).toBe('stop');
    await expect(report(work, 'B', 'stopped', proof)).rejects.toThrow();
    expect(
      (await report(stop, 'B', 'stopped', { ...proof, cancelled: true })).tasks[0]!.phase
    ).toBe('cancelled');
  });
  it('blocks dependency cycles, unregistered desktops, duplicate scopes and workers', async () => {
    await enabled();
    await expect(
      call('create', {
        groupId: 'cyclic',
        tasks: tasks.map((t, i) => ({ ...t, dependsOn: [i ? 'B' : 'F'] }))
      })
    ).rejects.toThrow(/cycle/i);
    await expect(
      call('preflight', { tasks: [{ ...tasks[0], engine: 'antigravity' }] })
    ).rejects.toThrow(/profile/i);
    await expect(call('get', {}, 'worker')).rejects.toThrow(/controller/i);
  });
});
async function until(phase: string) {
  for (let n = 0; n < 100; n++) {
    const view = await call('get');
    if (view.tasks[0]!.phase === phase) return view;
    await new Promise((r) => setTimeout(r, 30));
  }
  throw new Error('Timed out waiting for ' + phase + ': ' + JSON.stringify(await call('get')));
}

describe('desktop stop and feedback regressions', () => {
  it('retains running occupancy when a stop action yields to user focus', async () => {
    await enabled();
    await bind();
    const work = await send();
    await report(work, 'B', 'running');
    await call('cancel', { slot: 'B' });
    await send('B', { focus: 'busy' });
    const view = await call('cancel', { slot: 'B' });
    expect(view.tasks[0]!.phase).not.toBe('cancelled');
    await expect(call('create', { groupId: 'conflict', tasks })).rejects.toThrow();
  });
  it('keeps an expired action exclusive until its send is reconciled', async () => {
    await enabled();
    const original = await send();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 100000);
    try {
      await expect(send('F')).rejects.toMatchObject({ code: 'DESKTOP_BUSY' });
    } finally {
      clock.mockRestore();
    }
    await report(original, 'B', 'unknown');
  });
  it('requires a correction application marker before verifying', async () => {
    await enabled();
    await bind();
    const work = await send();
    await report(work, 'B', 'running');
    await call('feedback', { slot: 'B', issueId: 'fix1', message: 'Correct it' });
    await report(work, 'B', 'stopped', proof);
    const correction = await send();
    await report(correction, 'B', 'blocked');
    await expect(report(correction, 'B', 'stopped', proof)).rejects.toThrow();
    await report(correction, 'B', 'stopped', { ...proof, appliedIssueId: 'fix1' });
  });
  it('offers a reconcile-only action after interrupted verification', async () => {
    await enabled();
    await bind();
    const work = await send();
    await report(work, 'B', 'running');
    await report(work, 'B', 'stopped', proof);
    await writeFile(join(root, 'server', 'answer.txt'), 'correct');
    await call('verify', { slot: 'B' });
    await until('review');
    await app.close();
    // Crash recovery is exercised by preserving a last verifying record through journal.append.
    const { Journal } = await import('../src/runtime/journal.js');
    const j = await Journal.open(join(root, 'state'));
    const last = [...j.records].reverse().find((r) => r.type === 'desktop.changed')!;
    const update = structuredClone(last.data) as {
      group: { tasks: Array<{ phase: string; action?: unknown }> };
      reason: string;
    };
    update.group.tasks[0]!.phase = 'verifying';
    delete update.group.tasks[0]!.action;
    update.reason = 'fixture-interrupted-verification';
    await j.append('desktop.changed', update);
    app = await BridgeApplication.open(config);
    const restored = await call('get');
    expect(restored.tasks[0]!.action?.kind).toBe('reconcile');
    await expect(send()).rejects.toThrow();
    await report(restored, 'B', 'stopped', proof);
    expect((await call('get')).tasks[0]!.phase).toBe('stopped');
  });
});

describe('low-interruption delivery', () => {
  it('allows a complete short ASCII check-in even when the desktop drops non-ASCII input', async () => {
    await enabled();
    const check = await send();
    expect(check.tasks[0]!.action!.prompt).toMatch(/^[ -~]+$/);
    expect(check.tasks[0]!.action!.prompt).toContain('read-only');
    expect(check.tasks[0]!.action!.prompt).toContain('server');
  });
  it('keeps read-only projects read-only in desktop work prompts', async () => {
    await app.close();
    config = parseConfig({
      ...config,
      projects: config.projects.map((p) => ({ ...p, permissionProfile: 'read-only' }))
    });
    await enabled();
    await bind();
    const work = await send();
    expect(work.tasks[0]!.action!.prompt).toContain('Read-only');
    expect(work.tasks[0]!.action!.prompt).not.toContain('内修改');
  });
  it('does not let changing an input during a read-only check-in become a permanent lock', async () => {
    await enabled();
    const original = await send();
    await writeFile(join(root, 'server', 'answer.txt'), 'drift');
    await expect(
      report(original, 'B', 'confirmed', {
        ...proof,
        repoRoot: original.tasks[0]!.repoRoot,
        head: original.tasks[0]!.head
      })
    ).rejects.toThrow();
    await call('cancel', { slot: 'B' });
    const cancelled = await report(original, 'B', 'yielded');
    expect(cancelled.tasks[0]!.phase).toBe('cancelled');
  });
  it('rejects a session of the same engine already used by a different task', async () => {
    await enabled();
    const first = await send();
    await expect(report(first, 'B', 'sent', { sessionId: 'chat' })).rejects.toThrow(/session/i);
  });
  it('releases a delayed read-only claim with explicit non-delivery evidence on recovery', async () => {
    await enabled();
    const check = await send();
    await app.close();
    app = await BridgeApplication.open(config);
    expect((await call('get')).tasks[0]!.phase).toBe('unknown');
    await expect(report(check, 'B', 'yielded')).rejects.toThrow();
    const released = await report(check, 'B', 'yielded', { notSent: true, ...proof });
    expect(released.tasks[0]!.phase).toBe('yielded');
  });
});

describe('passive workspace updates', () => {
  it('surfaces changes on a bounded watch without a UI claim, without treating file activity as completion', async () => {
    await enabled();
    await bind();
    const work = await send();
    const active = await report(work, 'B', 'running');
    await writeFile(join(root, 'server', 'answer.txt'), 'progress');
    // Real git probes can take up to 750 ms on a loaded desktop. The separate
    // stalled-probe test checks short watch deadlines independently.
    const changed = await call('watch', { cursor: active.cursor, waitMs: 1000 });
    expect(changed.events).toEqual([
      expect.objectContaining({ reason: 'workspace-activity', phase: 'running', slot: 'B' })
    ]);
    const quiet = await call('watch', { cursor: changed.cursor, waitMs: 25 });
    expect(quiet.events).toHaveLength(0);
    expect(quiet.tasks[0]!.phase).toBe('running');
    await new Promise((resolve) => setTimeout(resolve, 5));
    await writeFile(join(root, 'server', 'answer.txt'), 'another progress update');
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 1100);
    try {
      const further = await call('watch', { cursor: quiet.cursor, waitMs: 1000 });
      expect(further.events).toEqual([
        expect.objectContaining({ reason: 'workspace-activity', phase: 'running' })
      ]);
      quiet.cursor = further.cursor;
    } finally {
      clock.mockRestore();
    }

    const waiter = call('watch', { cursor: quiet.cursor, waitMs: 500 });
    await report(work, 'B', 'stopped', proof);
    const completed = await waiter;
    expect(completed.tasks[0]!.phase).toBe('stopped');
  });
  it('lets a user cancel a running task even if a previously accepted dependency drifts', async () => {
    await app.close();
    config = parseConfig({
      ...config,
      desktopProfiles: tasks.map((t) => ({
        engine: t.engine,
        projectId: t.projectId,
        desktopProject: t.projectId,
        appVersion: '1'
      }))
    });
    app = await BridgeApplication.open(config);
    await call('create', { tasks: [tasks[0], { ...tasks[1], dependsOn: ['B'] }] });
    await expect(send('F')).rejects.toThrow(/dependency/);
    await bind();
    const work = await send();
    await writeFile(join(root, 'server', 'answer.txt'), 'correct');
    await report(work, 'B', 'stopped', proof);
    await call('verify', { slot: 'B' });
    const view = await until('review');
    await call('review', {
      slot: 'B',
      verdict: 'accept',
      deliveryId: view.tasks[0]!.delivery!.deliveryId,
      note: 'matched'
    });
    await bind('F');
    const fe = await send('F');
    await report(fe, 'F', 'running');
    await writeFile(join(root, 'server', 'answer.txt'), 'drift');
    await call('cancel', { slot: 'F' });
    expect((await send('F')).tasks[1]!.action!.kind).toBe('stop');
  });
});

describe('protect live user edits and contract references', () => {
  it('does not send a work prompt over unreviewed changes between check-in and dispatch', async () => {
    await enabled();
    await bind();
    await writeFile(join(root, 'server', 'answer.txt'), 'unreviewed user draft');
    await expect(send()).rejects.toMatchObject({ code: 'STALE_INPUT' });
    expect((await call('get')).tasks[0]!.phase).toBe('ready');
  });
  it('will not verify a result with a modified shared contract, including files outside the target checkout', async () => {
    const shared = join(root, 'contracts');
    await mkdir(shared);
    const file = join(shared, 'example.json');
    await writeFile(file, '{"field":"initial"}');
    await app.close();
    config = parseConfig({
      ...config,
      projects: config.projects.map((p) => ({ ...p, contextRoots: [shared] })),
      desktopProfiles: [
        { engine: 'zcode', projectId: 'server', desktopProject: 'server', appVersion: '1' }
      ]
    });
    app = await BridgeApplication.open(config);
    await call('create', {
      tasks: [{ ...tasks[0], taskSpec: { ...tasks[0]!.taskSpec, contextRefs: [{ path: file }] } }]
    });
    await bind();
    const work = await send();
    await report(work, 'B', 'stopped', proof);
    await writeFile(file, '{"field":"updated"}');
    await expect(call('verify', { slot: 'B' })).rejects.toMatchObject({ code: 'STALE_INPUT' });
  });
});

import * as workspaces from '../src/workspaces/index.js';
import * as activity from '../src/workspaces/activity.js';
import { Journal } from '../src/runtime/journal.js';
import { stat } from 'node:fs/promises';
function barrier() {
  let release!: () => void;
  const wait = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { wait, release };
}
describe('coordination under contention and recovery', () => {
  afterEach(() => vi.restoreAllMocks());
  it('does not launch verification if shutdown begins during the durable transition', async () => {
    await enabled();
    await bind();
    await report(await send(), 'B', 'stopped', proof);
    const entered = barrier();
    const resume = barrier();
    const append = Journal.prototype.append;
    vi.spyOn(Journal.prototype, 'append').mockImplementationOnce(async function (
      this: Journal,
      type,
      data
    ) {
      entered.release();
      await resume.wait;
      return append.call(this, type, data);
    });
    const capture = vi
      .spyOn(workspaces, 'captureDelivery')
      .mockRejectedValue(new Error('late launch'));
    const verifying = call('verify', { slot: 'B' });
    await entered.wait;
    const closing = app.close();
    resume.release();
    await Promise.allSettled([verifying]);
    await closing;
    expect(capture).not.toHaveBeenCalled();
    app = await BridgeApplication.open(config);
    expect((await call('get')).tasks[0]!.phase).toBe('stopped');
  });
  it('preserves registration when unrelated callers, commands, engines and projects change', async () => {
    await enabled();
    await app.close();
    app = await BridgeApplication.open(
      parseConfig({
        ...config,
        engines: {},
        clients: [{ ...config.clients[0], projectIds: ['web', 'server'] }],
        projects: [
          ...config.projects.map((p) => ({
            ...p,
            verifications: [...p.verifications, { id: 'other', command: 'test' }]
          })),
          { id: 'elsewhere', repoRoot: root }
        ]
      })
    );
    expect((await call('get')).tasks[0]!.phase).toBe('pending');
    await bind();
  });
  it('exposes recovery only for drift, retains proof and denies revoked access', async () => {
    await enabled();
    await bind();
    const active = await send();
    await report(active, 'B', 'sent');
    await app.close();
    app = await BridgeApplication.open(
      parseConfig({
        ...config,
        projects: config.projects.map((p) => ({
          ...p,
          verifications: [{ id: 'check', command: 'changed' }]
        }))
      })
    );
    await expect(call('get')).resolves.toMatchObject({ recoveryOnly: true });
    await expect(send('F')).rejects.toMatchObject({ code: 'CONFIG_MISMATCH' });
    await call('cancel', { slot: 'B' });
    await expect(report(active, 'B', 'stopped')).rejects.toThrow();
    await report(active, 'B', 'stopped', proof);
    expect((await call('get')).tasks[0]!.phase).toBe('cancelled');
    await app.close();
    app = await BridgeApplication.open(
      parseConfig({ ...config, clients: [{ ...config.clients[0], projectIds: ['web'] }] })
    );
    await expect(call('get')).rejects.toMatchObject({ code: 'POLICY_DENIED' });
  });
  it('keeps peer reports and cancellation responsive during slow input inspection and rejects stale work', async () => {
    await enabled();
    await bind();
    await bind('F');
    const front = await send('F');
    await report(front, 'F', 'sent');
    const entered = barrier();
    const resume = barrier();
    const inspect = workspaces.inspectDesktopInputs;
    vi.spyOn(workspaces, 'inspectDesktopInputs').mockImplementationOnce(async (...args) => {
      entered.release();
      await resume.wait;
      return inspect(...args);
    });
    const claim = send().then(
      () => 'claimed',
      (e: Error) => e.message
    );
    await entered.wait;
    const fast = Promise.all([report(front, 'F', 'running'), call('cancel', { slot: 'B' })]);
    const result = await Promise.race([
      fast.then(() => true),
      new Promise((resolve) => setTimeout(() => resolve(false), 300))
    ]);
    resume.release();
    const outcome = await claim;
    await fast;
    expect(result).toBe(true);
    expect(outcome).not.toBe('claimed');
    expect((await call('get')).tasks.map((t) => t.phase)).toEqual(['cancelled', 'running']);
  });
  it('starts the input deadline after slow preparation and never grants two concurrent claims', async () => {
    await enabled();
    await bind();
    const inspect = workspaces.inspectDesktopInputs;
    const now = Date.now();
    vi.spyOn(workspaces, 'inspectDesktopInputs').mockImplementationOnce(async (...args) => {
      vi.spyOn(Date, 'now').mockReturnValue(now + 100000);
      return inspect(...args);
    });
    const claimed = await send();
    expect(claimed.tasks[0]!.action).toMatchObject({ expiresAt: now + 190000 });
    await expect(send('F')).rejects.toMatchObject({ code: 'DESKTOP_BUSY' });
  });
  it('bounds watch by the original deadline even if a probe stalls', async () => {
    await enabled();
    await bind();
    const active = await report(await send(), 'B', 'sent');
    const block = barrier();
    vi.spyOn(activity, 'workspaceActivity').mockImplementation(async () => {
      await block.wait;
      return undefined;
    });
    const watching = call('watch', { cursor: active.cursor, waitMs: 20 });
    const result = await Promise.race([
      watching.then(() => true),
      new Promise((resolve) => setTimeout(() => resolve(false), 200))
    ]);
    block.release();
    await watching;
    expect(result).toBe(true);
  });
  it('bounds transient activity without growing the journal and recovers a cursor after restart', async () => {
    await enabled();
    await bind();
    const active = await report(await send(), 'B', 'sent');
    const file = join(config.stateRoot, 'events.jsonl');
    const bytes = (await stat(file)).size;
    let tick = Date.now();
    vi.spyOn(Date, 'now').mockImplementation(() => tick);
    vi.spyOn(activity, 'workspaceActivity').mockImplementation(async () => String(tick));
    let cursor = active.cursor;
    for (let i = 0; i < 300; i++) {
      tick += 1100;
      const next = await call('watch', { cursor, waitMs: 50 });
      expect(next.cursor).toBeGreaterThan(cursor);
      cursor = next.cursor;
    }
    expect((await stat(file)).size).toBe(bytes);
    await expect(call('watch', { cursor: active.cursor })).resolves.toMatchObject({
      resync: true,
      cursor
    });
    await app.close();
    app = await BridgeApplication.open(config);
    const after = await call('watch', { cursor });
    expect(after.cursor).toBeGreaterThan(cursor);
    expect(after.tasks[0]!.phase).toBe('unknown');
    expect(after.events).toContainEqual(expect.objectContaining({ reason: 'recovery' }));
  });
});

describe('desktop recovery leases', () => {
  afterEach(() => vi.restoreAllMocks());
  it('keeps an unsent yielded stop resumable across restarts', async () => {
    await enabled();
    await bind();
    await report(await send(), 'B', 'running');
    await call('cancel', { slot: 'B' });
    const stop = await send();
    await report(stop, 'B', 'yielded', { notSent: true });
    await app.close();
    app = await BridgeApplication.open(config);
    const next = await send('B', { resume: true });
    expect(next.tasks[0]!.action?.kind).toBe('stop');
    expect(next.tasks[0]!.action?.marker).not.toBe(stop.tasks[0]!.action?.marker);
  });
  it('retains the workspace on cancelling an unconfirmed verifier even after a desktop stop proof', async () => {
    await enabled();
    await bind();
    await report(await send(), 'B', 'stopped', proof);
    const entered = barrier();
    const resume = barrier();
    vi.spyOn(workspaces, 'captureDelivery').mockImplementationOnce(async () => {
      entered.release();
      await resume.wait;
      return {
        deliveryId: 'test',
        runId: 'test',
        snapshotId: 'test',
        baselineSnapshotId: 'test',
        createdAt: 'now',
        scopeEnforcement: 'detect_only',
        outOfScope: [],
        artifacts: [],
        verifications: [
          {
            id: 'check',
            command: 'test',
            args: [],
            exitCode: null,
            stdout: '',
            stderr: 'VERIFICATION_STOP_UNKNOWN',
            stopUnconfirmed: true,
            durationMs: 1
          }
        ]
      };
    });
    await call('verify', { slot: 'B' });
    await entered.wait;
    await call('cancel', { slot: 'B' });
    resume.release();
    await vi.waitFor(async () => expect((await call('get')).tasks[0]!.phase).toBe('unknown'));
    const pending = await call('get');
    expect(pending.tasks[0]!.action?.kind).toBe('reconcile');
    const lease = await import('../src/workspaces/verification.js');
    const idle = vi.spyOn(lease, 'verificationIdle').mockResolvedValue(false);
    await expect(report(pending, 'B', 'stopped', proof)).rejects.toMatchObject({
      code: 'VERIFICATION_STOP_UNKNOWN'
    });
    await expect(
      call('create', { groupId: 'another', tasks: tasks.slice(0, 1) })
    ).rejects.toMatchObject({ code: 'WORKSPACE_BUSY' });
    idle.mockResolvedValue(true);
    expect((await report(pending, 'B', 'stopped', proof)).tasks[0]!.phase).toBe('cancelled');
  });
});

it('accepts original stop evidence while an unsent cancellation is yielded', async () => {
  await enabled();
  await bind();
  const work = await send();
  await report(work, 'B', 'running');
  await call('cancel', { slot: 'B' });
  const stop = await send();
  await report(stop, 'B', 'yielded', { notSent: true });
  const restored = await call('get');
  expect(restored.tasks[0]!.action?.marker).toBe(work.tasks[0]!.action?.marker);
  expect((await report(work, 'B', 'stopped', proof)).tasks[0]!.phase).toBe('cancelled');
});

it('pauses new work at warning, allows stopping a peer and resumes from the original ready task', async () => {
  const pressure = await import('../src/runtime/memory-pressure.js');
  const reading = vi.spyOn(pressure, 'memoryPressure').mockResolvedValue('normal');
  try {
    await enabled();
    await bind();
    await bind('F');
    const work = await send();
    await report(work, 'B', 'sent');
    reading.mockResolvedValue('warning');
    await expect(send('F')).rejects.toMatchObject({ code: 'MEMORY_PRESSURE_RETRY' });
    expect((await call('get')).tasks[1]!.phase).toBe('waiting_resource');
    await call('cancel', { slot: 'B' });
    const stop = await send();
    expect(stop.tasks[0]!.action?.kind).toBe('stop');
    await report(stop, 'B', 'stopped', proof);
    reading.mockResolvedValue('normal');
    await vi.waitFor(async () => expect((await call('get')).tasks[1]!.phase).toBe('ready'), {
      timeout: 4000,
      interval: 100
    });
    expect(
      await app.dispatch('origin', 'desktop.wait-decision', { ...group, waitMs: 0 })
    ).toMatchObject({
      batch: {
        events: expect.arrayContaining([expect.objectContaining({ kind: 'resource-ready' })])
      }
    });
    expect((await send('F')).tasks[1]!.action?.kind).toBe('work');
  } finally {
    reading.mockRestore();
  }
}, 10000);

it('recovers only journaled desktop CLI writes across unrelated configuration changes', async () => {
  const { runCli } = await import('../src/entrypoints/cli.js');
  await enabled();
  const path = join(root, 'fixture-config.json');
  vi.stubEnv('CODEX_THREAD_ID', 'chat');
  const invoke = async (requestId: string, slot: string, offline = false) => {
    await writeFile(path, JSON.stringify(config), { mode: 0o600 });
    const output: string[] = [];
    async function* stdin() {
      yield JSON.stringify({ groupId: 'trial', requestId, slot });
    }
    const command = ['desktop', 'cancel', '--caller-ref', 'origin', '--config', path];
    await runCli([...command, '--spec-file', '-', '--json'], {
      stdin: stdin(),
      stdout: (line) => output.push(line),
      stderr: () => {},
      connect: async () => {
        if (offline) throw new Error('before dispatch');
        return { dispatch: (verb, params) => app.dispatch('origin', verb, params) };
      }
    });
    return JSON.parse(output[0]!);
  };
  try {
    expect((await invoke('saved', 'B')).data.tasks[0].phase).toBe('cancelled');
    expect((await invoke('unsent', 'F', true)).error).toBeDefined();
    await app.close();
    config = parseConfig({
      ...config,
      projects: [...config.projects, { id: 'elsewhere', repoRoot: root }]
    });
    app = await BridgeApplication.open(config);
    const replay = await invoke('saved', 'B');
    expect(replay).toMatchObject({
      requestId: 'saved',
      data: { replayed: true, groupId: 'trial' }
    });
    expect((await invoke('unsent', 'F')).error.code).toBe('IDEMPOTENCY_CONFLICT');
    expect((await invoke('saved', 'F')).error.code).toBe('IDEMPOTENCY_CONFLICT');
    vi.stubEnv('CODEX_THREAD_ID', 'different');
    expect((await invoke('saved', 'B')).error.code).toBe('IDEMPOTENCY_CONFLICT');
    expect((await call('get')).tasks[1]!.phase).toBe('pending');
  } finally {
    vi.unstubAllEnvs();
  }
});

describe('long desktop coordination', () => {
  const wait = (listener = false) =>
    app.dispatch('origin', 'desktop.wait-decision', { ...group, waitMs: 0, listener }) as Promise<{
      batch: null | { batchId: string; events: { slot: string; kind: string }[] };
    }>;
  it('pins the notification, merges intervening events on pickup, then releases only the next batch', async () => {
    await enabled();
    await bind();
    await bind('F');
    const z = await send();
    expect(z.tasks[0]!.action?.prompt).toMatch(/plan.*independently/i);
    await report(z, 'B', 'sent');
    const a = await send('F');
    await report(a, 'F', 'sent');
    await report(z, 'B', 'blocked');
    const batchId = (await wait(true)).batch!.batchId;
    const receipt = { batchId, notificationId: 'n1' };
    await call('delivery', { ...receipt, status: 'dispatching' });
    await report(a, 'F', 'blocked');
    expect((await wait(true)).batch).toBeNull();
    await call('delivery', { ...receipt, status: 'submitted' });
    expect(await wait()).toMatchObject({
      batch: { batchId, events: [{ slot: 'B' }, { slot: 'F' }] }
    });
    await expect(call('ack', { batchId })).resolves.toMatchObject({
      batchId,
      events: [{ slot: 'B' }, { slot: 'F' }]
    });
    await report(z, 'B', 'running');
    await report(z, 'B', 'blocked');
    expect((await wait(true)).batch).toBeNull();
    await expect(call('finish-decision', { batchId: 'stale' })).rejects.toMatchObject({
      code: 'STATE_CONFLICT'
    });
    await call('finish-decision', { batchId });
    expect((await wait(true)).batch?.events).toMatchObject([{ slot: 'B' }]);
    expect(await call('get')).toMatchObject({ coordination: { wakeCount: 1, pendingEvents: 1 } });
  });
  it('arbitrates simultaneous listeners and keeps an ambiguous delivery reserved across restart', async () => {
    await enabled();
    await bind();
    const t = await send();
    await report(t, 'B', 'blocked');
    const batchId = (await wait()).batch!.batchId;
    const results = await Promise.all(
      ['x', 'y'].map((notificationId) =>
        call('delivery', { notificationId, batchId, status: 'dispatching' })
      )
    );
    expect(results).toMatchObject([{ reserved: true }, { reserved: false }]);
    await app.close();
    app = await BridgeApplication.open(config);
    expect((await wait(true)).batch).toBeNull();
    expect(await call('get')).toMatchObject({ coordination: { status: 'unknown' } });
    expect((await wait()).batch?.events).toMatchObject([{ kind: 'unknown' }]);
    await call('ack', { batchId });
    await app.close();
    app = await BridgeApplication.open(config);
    expect(await call('get')).toMatchObject({
      coordination: { status: 'claimed', decisionId: batchId }
    });
    await call('finish-decision', { batchId });
  });
  it('defers reserving a downstream checkout and creating its baseline', async () => {
    await enabled();
    for (const slot of ['B', 'F']) await call('cancel', { slot });
    await call('create', {
      groupId: 'graph',
      tasks: [tasks[0], { ...tasks[1], dependsOn: ['B'] }]
    });
    await expect(
      call('create', { groupId: 'standalone', tasks: [tasks[1]] })
    ).resolves.toMatchObject({ groupId: 'standalone' });
  });
  it('keeps pressure holds over restart, waits for stable recovery then resumes a verification', async () => {
    const pressure = await import('../src/runtime/memory-pressure.js');
    const reading = vi.spyOn(pressure, 'memoryPressure').mockResolvedValue('normal');
    try {
      await enabled();
      await bind();
      await report(await send(), 'B', 'stopped', proof);
      await writeFile(join(root, 'server', 'answer.txt'), 'correct');
      reading.mockResolvedValue('critical');
      await call('verify', { slot: 'B' });
      await vi.waitFor(async () =>
        expect(await call('get')).toMatchObject({
          tasks: [{ phase: 'waiting_resource', resourceWait: { operation: 'verify' } }, {}]
        })
      );
      await app.close();
      app = await BridgeApplication.open(config);
      expect((await wait()).batch).toBeNull();
      reading.mockResolvedValue('normal');
      await vi.waitFor(async () => expect((await call('get')).tasks[0]?.phase).toBe('review'), {
        timeout: 6500,
        interval: 100
      });
      expect((await wait()).batch?.events[0]?.kind).toBe('review');
    } finally {
      reading.mockRestore();
    }
  }, 10000);
});

it('preserves partial success when pressure prevents a later check and resumes without a second launch of the first', async () => {
  const pressure = await import('../src/runtime/memory-pressure.js');
  const reading = vi.spyOn(pressure, 'memoryPressure').mockResolvedValue('normal');
  const count = join(root, 'verification-count');
  try {
    await app.close();
    config = parseConfig({
      ...config,
      projects: config.projects.map((p) => ({
        ...p,
        verifications: [
          {
            id: 'once',
            command: process.execPath,
            args: ['-e', "require('fs').appendFileSync(" + JSON.stringify(count) + ",'1')"]
          },
          ...p.verifications
        ]
      })),
      desktopProfiles: [
        { engine: 'zcode', projectId: 'server', desktopProject: 'server', appVersion: '1' }
      ]
    });
    app = await BridgeApplication.open(config);
    await call('create', {
      tasks: [
        { ...tasks[0], taskSpec: { ...tasks[0]!.taskSpec, verificationIds: ['once', 'check'] } }
      ]
    });
    await bind();
    await report(await send(), 'B', 'stopped', proof);
    await writeFile(join(root, 'server', 'answer.txt'), 'correct');
    reading
      .mockResolvedValueOnce('normal')
      .mockResolvedValueOnce('warning')
      .mockResolvedValue('normal');
    await call('verify', { slot: 'B' });
    await vi.waitFor(
      async () => expect((await call('get')).tasks[0]?.phase).toBe('waiting_resource'),
      { timeout: 1800 }
    );
    await vi.waitFor(async () => expect((await call('get')).tasks[0]?.phase).toBe('review'), {
      timeout: 6000
    });
    const { readFile } = await import('node:fs/promises');
    expect(await readFile(count, 'utf8')).toBe('1');
  } finally {
    reading.mockRestore();
  }
}, 10000);

it('reconciles a cleared alert after submission and returns unfinished work to a restarted foreground listener', async () => {
  await enabled();
  await bind();
  const turn = await send();
  await report(turn, 'B', 'blocked');
  const wait = () =>
    app.dispatch('origin', 'desktop.wait-decision', {
      ...group,
      hostWait: true,
      waitMs: 0
    }) as Promise<{ batch: { batchId: string } }>;
  const batchId = (await wait()).batch.batchId;
  const receipt = { batchId, notificationId: 'n1' };
  await call('delivery', { ...receipt, status: 'dispatching' });
  await call('delivery', { ...receipt, status: 'submitted' });
  await report(turn, 'B', 'running');
  await expect(wait()).resolves.toMatchObject({
    batch: { batchId, events: [{ slot: 'B', kind: 'reconcile' }] }
  });
  await call('ack', { batchId });
  await expect(wait()).resolves.toMatchObject({ batch: null, activeDecision: { batchId } });
  await call('finish-decision', { batchId });
  await expect(wait()).resolves.toMatchObject({ batch: null });
});
