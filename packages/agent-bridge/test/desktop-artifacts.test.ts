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
async function fixture() {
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
