import { afterEach, describe, expect, it, vi } from 'vitest';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, mkdir, realpath, writeFile, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { BridgeApplication } from '../src/application/service.js';
import { parseConfig } from '../src/contracts/validation.js';
import * as memory from '../src/runtime/memory-pressure.js';
import type { Artifact } from '../src/contracts/types.js';
import type { ArtifactList, ArtifactPage } from '../src/contracts/operations.js';
import { runCli } from '../src/entrypoints/cli.js';
import { spec } from './application-harness.js';
type TaskView = {
  taskId: string;
  phase: string;
  head: string;
  action: { actionId: string; marker: string };
  delivery: { deliveryId: string };
};
type GroupView = { tasks: TaskView[] };
const run = promisify(execFile);
const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const done of cleanup.splice(0).reverse()) await done();
});
async function fixture(hooks = false) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'desktop-artifact-')));
  const repo = join(root, 'repo');
  await mkdir(repo);
  await run('git', ['init', '-q'], { cwd: repo });
  await run(
    'git',
    [
      '-c',
      'user.name=Fixture',
      '-c',
      'user.email=f@example.invalid',
      'commit',
      '-qm',
      'baseline',
      '--allow-empty'
    ],
    { cwd: repo }
  );
  const config = parseConfig({
    schemaVersion: 1,
    stateRoot: join(root, 'state'),
    ...(hooks ? { desktopInbox: join(root, 'inbox') } : {}),
    engines: { codex: { command: 'fixture' } },
    projects: [{ id: 'p', repoRoot: repo }],
    clients: [
      { id: 'origin', engine: 'codex', role: 'controller', sessionId: 'chat' },
      { id: 'other', engine: 'codex', role: 'controller', sessionId: 'other-chat' }
    ],
    desktopProfiles: [{ engine: 'zcode', projectId: 'p', desktopProject: 'p', appVersion: '1' }]
  });
  let app = await BridgeApplication.open(config);
  let seq = 0;
  cleanup.push(async () => {
    await app.close();
    await rm(root, { recursive: true, force: true });
  });
  const call = (verb: string, args: Record<string, unknown> = {}) =>
    app.dispatch('origin', 'desktop.' + verb, {
      groupId: 'g',
      coordinatorSessionId: 'chat',
      ...(['get', 'preflight', 'watch'].includes(verb) ? {} : { requestId: 'r' + ++seq }),
      ...args
    }) as Promise<GroupView>;
  const tasks = [
    {
      slot: 'B',
      engine: 'zcode',
      projectId: 'p',
      taskSpec: { ...spec, writeScope: ['answer.txt'] }
    }
  ];
  await call('create', { tasks });
  async function claim() {
    return (await call('claim', { slot: 'B', focus: 'clear' })).tasks[0]!;
  }
  async function report(t: TaskView, status: string, extra = {}) {
    return call('report', {
      slot: 'B',
      actionId: t.action.actionId,
      marker: t.action.marker,
      sessionId: 'worker-chat',
      status,
      ...extra
    });
  }
  const proof = { stopped: true, queueEmpty: true, toolsIdle: true };
  return {
    root,
    repo,
    config,
    call,
    claim,
    report,
    proof,
    get app() {
      return app;
    },
    async reopen() {
      await app.close();
      app = await BridgeApplication.open(config);
    },
    async deliver() {
      const check = await claim();
      await report(check, 'confirmed', { ...proof, head: check.head, repoRoot: repo });
      const work = await claim();
      await report(work, 'stopped', proof);
      await writeFile(join(repo, 'answer.txt'), 'correct');
      await call('verify', { slot: 'B' });
      for (let n = 0; n < 100; n++) {
        const task = (await call('get')).tasks[0]!;
        if (task.phase === 'review') return task;
        await new Promise((r) => setTimeout(r, 20));
      }
      throw Error('verification timeout');
    }
  };
}
describe('desktop artifact retrieval', () => {
  it('uses existing paged artifact operations and survives restart without leaking internal paths', async () => {
    vi.spyOn(memory, 'memoryPressure').mockResolvedValue('normal');
    const f = await fixture();
    const task = await f.deliver();
    expect(JSON.stringify(task.delivery)).not.toContain(f.root + '/state');
    const args = { taskId: task.taskId, coordinatorSessionId: 'chat' };
    const listing = (await f.app.dispatch('origin', 'artifact.list', args)) as ArtifactList;
    expect(listing.artifacts.length).toBeGreaterThan(0);
    expect(listing.artifacts[0]).not.toHaveProperty('path');
    const artifact = listing.artifacts.find((a) => a.name === 'diff.patch')!;
    const input = { ...args, artifactId: artifact.artifactId, limit: 10 };
    const page = (await f.app.dispatch('origin', 'artifact.read', input)) as ArtifactPage;
    expect(page.bytesRead).toBe(10);
    expect(page.nextOffset).toBe(10);
    await expect(f.app.dispatch('other', 'artifact.list', args)).rejects.toMatchObject({
      code: 'POLICY_DENIED'
    });
    await expect(
      f.app.dispatch('origin', 'artifact.read', { ...input, coordinatorSessionId: 'other-chat' })
    ).rejects.toMatchObject({ code: 'POLICY_DENIED' });
    await expect(
      f.app.dispatch('origin', 'artifact.read', {
        taskId: task.taskId,
        artifactId: artifact.artifactId
      })
    ).rejects.toMatchObject({ code: 'POLICY_DENIED' });
    const configFile = join(f.root, 'config.json');
    await writeFile(configFile, JSON.stringify(f.config), { mode: 0o600 });
    vi.stubEnv('CODEX_THREAD_ID', 'other-chat');
    const output: string[] = [];
    const code = await runCli(
      [
        'artifact',
        'list',
        '--task',
        task.taskId,
        '--config',
        configFile,
        '--caller-ref',
        'origin',
        '--json'
      ],
      {
        stdout: (s) => output.push(s),
        stderr: () => {},
        connect: async () => ({
          dispatch: (operation, args) => f.app.dispatch('origin', operation, args)
        })
      }
    );
    expect(code).toBe(2);
    expect(JSON.parse(output[0]!).error.code).toBe('POLICY_DENIED');
    await f.reopen();
    expect(await f.app.dispatch('origin', 'artifact.list', args)).toEqual(listing);
    const journal = await readFile(join(f.root, 'state', 'events.jsonl'), 'utf8');
    const rows = journal
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l));
    const state = rows.filter((r) => r.type === 'desktop.changed').at(-1).data.group;
    const internal = state.artifactIndex[task.taskId].find(
      (a: Artifact) => a.artifactId === artifact.artifactId
    );
    await writeFile(internal.path, 'tampered');
    await expect(f.app.dispatch('origin', 'artifact.read', input)).rejects.toMatchObject({
      code: 'ARTIFACT_CORRUPT'
    });
  });
  it('defers new work under pressure while retaining report and cancel operations', async () => {
    const f = await fixture();
    const check = await f.claim();
    await f.report(check, 'confirmed', { ...f.proof, head: check.head, repoRoot: f.repo });
    vi.spyOn(memory, 'memoryPressure').mockResolvedValue('critical');
    await expect(f.claim()).rejects.toMatchObject({ code: 'MEMORY_PRESSURE_RETRY' });
    await expect(f.call('cancel', { slot: 'B' })).resolves.toMatchObject({
      tasks: [{ phase: 'cancelled' }]
    });
  });
});

import * as workspaces from '../src/workspaces/index.js';
import { beforeEach } from 'vitest';
describe('decision-only delivery', () => {
  beforeEach(() => {
    vi.spyOn(memory, 'memoryPressure').mockResolvedValue('normal');
  });
  const group = { groupId: 'g', coordinatorSessionId: 'chat' };
  const wait = (f: Awaited<ReturnType<typeof fixture>>, waitMs = 0) =>
    f.app.dispatch('origin', 'desktop.wait-decision', { ...group, waitMs }) as Promise<{
      groupId: string;
      batch: null | { batchId: string; events: Array<{ slot: string; kind: string }> };
    }>;
  async function bind(f: Awaited<ReturnType<typeof fixture>>) {
    const check = await f.claim();
    await f.report(check, 'confirmed', { ...f.proof, head: check.head, repoRoot: f.repo });
  }
  it('returns no task history on timeout and wakes for a durable blocker exactly until acknowledged', async () => {
    const f = await fixture();
    const { claim, report, call } = f;
    await bind(f);
    const work = await claim();
    await report(work, 'running');
    expect(await wait(f, 1)).toEqual({ groupId: 'g', batch: null });
    const response = wait(f, 1000);
    await report(work, 'blocked');
    const { batch } = await response;
    expect(batch?.events).toMatchObject([{ slot: 'B', kind: 'blocked' }]);
    expect(await wait(f)).toEqual({ groupId: 'g', batch });
    await expect(call('ack', { batchId: 'wrong' })).rejects.toMatchObject({
      code: 'STATE_CONFLICT'
    });
    await call('ack', { batchId: batch!.batchId });
    expect((await wait(f)).batch).toBeNull();
    await f.reopen();
    expect((await wait(f)).batch?.events[0]?.kind).toBe('unknown');
  });
  it('binds Stop to the claimed round and never accepts a hook as an idle proof', async () => {
    const f = await fixture(true);
    const { claim, report, call, root } = f;
    await bind(f);
    const work = await claim();
    await report(work, 'running');
    const { runCli } = await import('../src/entrypoints/cli.js');
    const action = work.action;
    async function publish(session: string, marker: string) {
      const base = { session_id: session, agent_type: 'zcode', cwd: f.repo };
      for (const evt of [
        { hook_event_name: 'UserPromptSubmit', prompt: '[B ' + marker + '] run task' },
        { hook_event_name: 'Stop', last_assistant_message: 'test' }
      ]) {
        expect(
          await runCli(['desktop', 'hook', '--engine', 'zcode', '--inbox', join(root, 'inbox')], {
            stdin: (async function* () {
              yield JSON.stringify({ ...base, ...evt });
            })(),
            stdout: () => {},
            stderr: () => {}
          })
        ).toBe(0);
      }
    }
    await publish('wrong', action.marker);
    await publish('worker-chat', 'desk-55555555-5555');
    expect((await wait(f, 80)).batch).toBeNull();
    await publish('worker-chat', action.marker);
    const { batch } = await wait(f, 1800);
    expect(batch?.events).toMatchObject([{ slot: 'B', kind: 'stop' }]);
    expect((await call('get')).tasks[0]).toMatchObject({
      phase: 'running',
      hook: { kind: 'stop' }
    });
    await expect(call('verify', { slot: 'B' })).rejects.toThrow(/Stop/);
    await call('ack', { batchId: batch!.batchId });
    await publish('worker-chat', action.marker);
    expect((await wait(f, 80)).batch).toBeNull();
  });

  it('reports each failed verification even when the verifier throws before capturing the delivery', async () => {
    const f = await fixture();
    const { claim, report, call, app, proof } = f;
    await bind(f);
    await report(await claim(), 'stopped', proof);
    const capture = vi
      .spyOn(workspaces, 'captureDelivery')
      .mockRejectedValue(new Error('fixture cannot capture'));
    try {
      const getBatch = async () => {
        await call('verify', { slot: 'B' });
        const { batch } = (await app.dispatch('origin', 'desktop.wait-decision', {
          ...group,
          waitMs: 500
        })) as { batch: { batchId: string } | null };
        expect(batch).not.toBeNull();
        await call('ack', { batchId: batch!.batchId });
        await call('finish-decision', { batchId: batch!.batchId });
        return batch!.batchId;
      };
      const first = await getBatch();
      expect(await getBatch()).not.toBe(first);
    } finally {
      capture.mockRestore();
    }
  });
});

it('keeps a stop that reached the inbox during an outage as recovery evidence, without releasing the task', async () => {
  vi.spyOn(memory, 'memoryPressure').mockResolvedValue('normal');
  const f = await fixture(true);
  const check = await f.claim();
  await f.report(check, 'confirmed', { ...f.proof, head: check.head, repoRoot: f.repo });
  const work = await f.claim();
  await f.report(work, 'running');
  await f.app.close();
  const { receiveHook } = await import('../src/application/desktop-hooks.js');
  const payload = { session_id: 'worker-chat', agent_type: 'zcode', cwd: f.repo };
  const box = join(f.root, 'inbox');
  await receiveHook('zcode', box, {
    ...payload,
    hook_event_name: 'UserPromptSubmit',
    prompt: '[B ' + work.action.marker + '] demo'
  });
  await receiveHook('zcode', box, { ...payload, hook_event_name: 'Stop' });
  await f.reopen();
  await vi.waitFor(async () =>
    expect((await f.call('get')).tasks[0]).toMatchObject({
      phase: 'unknown',
      hook: { kind: 'stop' }
    })
  );
  await expect(f.call('verify', { slot: 'B' })).rejects.toThrow();
});

it('shows pressure on the observer without changing readiness or starting work', async () => {
  const f = await fixture();
  vi.spyOn(memory, 'memoryPressure').mockResolvedValue('warning');
  const response = await f.app.dispatch('origin', 'desktop.watch', {
    groupId: 'g',
    coordinatorSessionId: 'chat',
    resources: true
  });
  expect(response).toMatchObject({ memoryPressure: 'warning', tasks: [{ phase: 'pending' }] });
});
