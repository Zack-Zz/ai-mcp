import { beforeEach, afterEach, vi } from 'vitest';
import { mkdtemp, realpath, rm, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { promisify } from 'node:util';
import { execFile } from 'node:child_process';
import { BridgeApplication } from '../src/application/service.js';
import { spec } from './application-harness.js';
import { parseConfig } from '../src/contracts/validation.js';
import { receiveHook } from '../src/application/desktop-hooks.js';
import * as memory from '../src/runtime/memory-pressure.js';
import type { DeskTask } from '../src/application/desktop-actions.js';
import { randomUUID } from 'node:crypto';
const run = promisify(execFile);
export let root: string, app: BridgeApplication;
export const coordinatorSessionId = randomUUID(),
  groupId = 'g';
export const base = { coordinatorSessionId, groupId };
const engines = ['zcode', 'antigravity'] as const;
export const slots = ['Z', 'A'];
export function settings() {
  return {
    schemaVersion: 1,
    stateRoot: join(root, 'state'),
    desktopInbox: join(root, 'inbox'),
    clients: [
      { id: 'origin', role: 'controller', engine: 'codex', sessionId: coordinatorSessionId },
      ...slots.map((slot) => ({
        id: 'w' + slot,
        role: 'worker',
        sessionId: 'client-' + slot,
        projectIds: [slot]
      }))
    ],
    defaultCallerRef: 'origin',
    projects: slots.map((id) => ({
      id,
      repoRoot: join(root, id),
      verifications: [
        {
          id: 'contract',
          command: process.execPath,
          args: [
            '-e',
            "process.exit(require('node:fs').readFileSync('answer','utf8')==='done'?0:1)"
          ]
        }
      ]
    })),
    desktopProfiles: engines.map((engine, i) => ({
      engine,
      projectId: slots[i],
      desktopProject: 'Desk-' + slots[i],
      appVersion: '1',
      workerRef: 'w' + slots[i],
      transport: i ? 'antigravity-sidecar' : 'zcode-mcp',
      simulated: true
    })),
    engines: {},
    codexQueue: { executable: join(root, 'queue'), home: join(root, 'codex') }
  };
}
export const plan = {
  ...base,
  quietMode: true,
  completionPolicy: 'all-complete',
  wakeTransport: 'codex-queue',
  tasks: engines.map((engine, i) => ({
    slot: slots[i],
    projectId: slots[i],
    engine,
    taskSpec: { ...spec, writeScope: ['answer'], verificationIds: ['contract'] }
  }))
};
export type Job = {
  slot: string;
  marker: string;
  actionId: string;
  sessionId: string;
  prompt: string;
};
export const create = (extra = {}) =>
  app.dispatch('origin', 'desktop.create', { ...plan, requestId: randomUUID(), ...extra });
export const take = async (slot: string, waitMs = 0) =>
  (
    (await app.dispatch('w' + slot, 'worker.take', { groupId, slot, waitMs })) as {
      job: Job | null;
    }
  ).job;
export const report = (job: Job, status = 'running', extras = {}) =>
  app.dispatch('w' + job.slot, 'worker.report', {
    groupId,
    slot: job.slot,
    actionId: job.actionId,
    sessionId: job.sessionId,
    marker: job.marker,
    status,
    requestId: randomUUID(),
    ...(status === 'finished' ? { toolsIdle: true, queueEmpty: true } : {}),
    ...extras
  });
export const get = () =>
  app.dispatch('origin', 'desktop.get', base) as Promise<{ tasks: DeskTask[] }>;
export const wait = (waitMs = 0) =>
  app.dispatch('origin', 'desktop.wait-decision', { ...base, waitMs, listener: true }) as Promise<{
    batch: { events: { slot: string; kind: string }[]; batchId: string } | null;
  }>;
export const hook = (job: Job, session = job.sessionId) =>
  receiveHook(
    job.slot === 'Z' ? 'zcode' : 'antigravity',
    join(root, 'inbox'),
    job.slot === 'Z'
      ? {
          cwd: join(root, 'Z'),
          session_id: session,
          hook_event_name: 'Stop',
          last_assistant_message: '[Z ' + job.marker + '] complete'
        }
      : {
          cwd: join(root, 'A'),
          hookEventName: 'Stop',
          fullyIdle: true,
          conversationId: session,
          rootConversationId: session,
          lastUserInput: job.prompt,
          terminationReason: 'NO_TOOL_CALL'
        }
  );
beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'quiet-test-')));
  vi.spyOn(memory, 'memoryPressure').mockResolvedValue('normal');
});
afterEach(async () => {
  await app?.close();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await rm(root, { force: true, recursive: true });
});
export async function open() {
  const cfg = parseConfig(settings());
  for (const p of cfg.projects) {
    await mkdir(p.repoRoot);
    await run('git', ['init', '-q'], { cwd: p.repoRoot });
    await run(
      'git',
      [
        '-c',
        'user.name=Fixture',
        '-c',
        'user.email=fixture@example.invalid',
        'commit',
        '-qm',
        'test',
        '--allow-empty'
      ],
      { cwd: p.repoRoot }
    );
  }
  app = await BridgeApplication.open(cfg);
}
export async function reopen(cfg = parseConfig(settings())) {
  app = await BridgeApplication.open(cfg);
}
