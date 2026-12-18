import { tmpdir } from 'node:os';
import { realpath } from 'node:fs/promises';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, mkdir, readdir, readFile, rm, writeFile, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import {
  receiveHook,
  listenInbox,
  sameHook,
  matchHook,
  type Observation
} from '../src/application/desktop-hooks.js';
import { decisions, DecisionSignal } from '../src/application/decisions.js';
import type { DeskTask } from '../src/application/desktop-actions.js';
let root: string, box: string;
const marker = 'desk-12345678-abcd';
beforeEach(async () => {
  root = await realpath(
    await mkdtemp(
      join(process.platform === 'darwin' ? '/private/tmp' : tmpdir(), 'desktop-observations-')
    )
  );
  box = join(root, 'box');
  await mkdir(box, { mode: 0o700 });
});
afterEach(async () => {
  vi.useRealTimers();
  await rm(root, { recursive: true, force: true });
});
const payload = () => ({
  conversationId: 'main-session',
  rootConversationId: 'main-session',
  cwd: root,
  workspacePaths: [root],
  executionNum: 0,
  terminationReason: 'NO_TOOL_CALL',
  fullyIdle: true,
  continuationActive: false,
  hookEventName: 'Stop',
  lastUserInput: '[api ' + marker + '] Implement fixture',
  transcriptPath: '/private/secret',
  artifactDirectoryPath: '/private/secret'
});
async function observed() {
  const files = (await readdir(box)).filter((n) => n.endsWith('.event'));
  return Promise.all(
    files.map(async (name) => JSON.parse(await readFile(join(box, name), 'utf8')) as Observation)
  );
}
function task(slot = 'api', phase = 'running', kind = 'stop') {
  return {
    slot,
    taskId: 'task-' + slot,
    engine: 'antigravity',
    repoRoot: root,
    phase,
    dependsOn: [],
    action: { actionId: 'action-' + slot, marker, kind: 'work' },
    hook: {
      kind,
      engine: 'antigravity',
      cwd: root,
      slot,
      marker,
      sessionId: 'main-session',
      at: new Date().toISOString(),
      attempt: 0
    },
    updatedAt: new Date().toISOString()
  } as unknown as DeskTask;
}
describe('official Antigravity observation payload', () => {
  it('distinguishes ZCode Stop continuation attempts with the same marker', async () => {
    const shared = { session_id: 'z-session', cwd: root, agent_type: 'main' };
    await receiveHook('zcode', box, {
      ...shared,
      hook_event_name: 'UserPromptSubmit',
      prompt: '[api ' + marker + '] fixture'
    });
    await receiveHook('zcode', box, {
      ...shared,
      hook_event_name: 'Stop',
      stop_hook_active: false
    });
    await receiveHook('zcode', box, { ...shared, hook_event_name: 'Stop', stop_hook_active: true });
    const events = await observed();
    expect(events.map((e) => e.attempt).sort()).toEqual([0, 1]);
    expect(sameHook(events[0], events[1]!)).toBe(false);
  });
  it('persists multiple continuation stops and retains the newest attempt for permissions', async () => {
    const shared = { session_id: 'z-session', cwd: root, agent_type: 'main' };
    await receiveHook('zcode', box, {
      ...shared,
      hook_event_name: 'UserPromptSubmit',
      prompt: '[api ' + marker + '] fixture'
    });
    for (const active of [false, true, true])
      await receiveHook('zcode', box, {
        ...shared,
        hook_event_name: 'Stop',
        stop_hook_active: active
      });
    await receiveHook('zcode', box, { ...shared, hook_event_name: 'PermissionRequest' });
    const events = await observed();
    expect(
      events
        .filter((e) => e.kind === 'stop')
        .map((e) => e.attempt)
        .sort()
    ).toEqual([0, 1, 2]);
    expect(events.find((e) => e.kind === 'permission')?.attempt).toBe(2);
    await receiveHook('zcode', box, {
      ...shared,
      hook_event_name: 'UserPromptSubmit',
      prompt: '[api ' + marker + '] fixture'
    });
    await receiveHook('zcode', box, { ...shared, hook_event_name: 'Stop', stop_hook_active: true });
    expect(Math.max(...(await observed()).map((e) => e.attempt ?? 0))).toBe(3);
  });
  it('discards malformed event entries without following symlinks or leaving an unbounded retry backlog', async () => {
    const victim = join(root, 'victim');
    await writeFile(victim, 'keep');
    const bad = join(box, '11111111-1111-1111-1111-111111111111.event');
    const link = join(box, '22222222-2222-2222-2222-222222222222.event');
    await writeFile(bad, '{invalid', { mode: 0o600 });
    await symlink(victim, link);
    const ingest = vi.fn();
    const close = await listenInbox(box, ingest);
    try {
      await vi.waitFor(async () =>
        expect((await readdir(box)).filter((n) => n.endsWith('.event'))).toHaveLength(0)
      );
      expect(await readFile(victim, 'utf8')).toBe('keep');
      expect(ingest).not.toHaveBeenCalled();
    } finally {
      await close();
    }
  });
  it('deduplicates initial Stop retries even after the same prompt is replayed', async () => {
    const shared = { session_id: 'z-dedup', cwd: root, agent_type: 'main' };
    const prompt = {
      ...shared,
      hook_event_name: 'UserPromptSubmit',
      prompt: '[api ' + marker + '] fixture'
    };
    await receiveHook('zcode', box, prompt);
    await receiveHook('zcode', box, {
      ...shared,
      hook_event_name: 'Stop',
      stop_hook_active: false
    });
    await receiveHook('zcode', box, prompt);
    await receiveHook('zcode', box, {
      ...shared,
      hook_event_name: 'Stop',
      stop_hook_active: false
    });
    expect(await observed()).toHaveLength(1);
    await receiveHook('zcode', box, { ...shared, hook_event_name: 'Stop', stop_hook_active: true });
    await receiveHook('zcode', box, {
      ...shared,
      hook_event_name: 'Stop',
      stop_hook_active: false
    });
    await receiveHook('zcode', box, { ...shared, hook_event_name: 'PermissionRequest' });
    expect((await observed()).find((e) => e.kind === 'permission')?.attempt).toBe(1);
  });
  it('serializes concurrent continuation observations across their persistent binding', async () => {
    const shared = { session_id: 'z-concurrent', cwd: root, agent_type: 'main' };
    await receiveHook('zcode', box, {
      ...shared,
      hook_event_name: 'UserPromptSubmit',
      prompt: '[api ' + marker + '] fixture'
    });
    await Promise.all(
      [1, 2, 3].map(() =>
        receiveHook('zcode', box, { ...shared, hook_event_name: 'Stop', stop_hook_active: true })
      )
    );
    expect((await observed()).map((e) => e.attempt).sort()).toEqual([1, 2, 3]);
  });
  it('projects the real Stop fields and drops raw text and private artifact locations', async () => {
    await receiveHook('antigravity', box, payload());
    const events = await observed();
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      kind: 'stop',
      idle: true,
      reason: 'NO_TOOL_CALL',
      sessionId: 'main-session',
      marker,
      slot: 'api',
      attempt: 0
    });
    expect(JSON.stringify(events)).not.toMatch(
      /private\/secret|transcriptPath|Implement fixture|lastUserInput/
    );
  });
  it.each([
    ['ERROR', 'error'],
    ['USER_CANCELED', 'cancelled'],
    ['MAX_TOKEN_BUDGET_EXCEEDED', 'error']
  ])('preserves %s as %s', async (reason, kind) => {
    await receiveHook('antigravity', box, { ...payload(), terminationReason: reason });
    expect((await observed())[0]?.kind).toBe(kind);
  });
  it('keeps background work busy and ignores nested agent completion or unrelated input', async () => {
    await receiveHook('antigravity', box, { ...payload(), fullyIdle: false });
    await receiveHook('antigravity', box, { ...payload(), conversationId: 'child' });
    await receiveHook('antigravity', box, {
      ...payload(),
      lastUserInput: 'unrelated user request'
    });
    expect((await observed()).map((e) => e.kind)).toEqual(['busy']);
  });
  it('recognizes exact bound session and ignores stale action markers or attempts', async () => {
    await receiveHook('antigravity', box, payload());
    const e = (await observed())[0]!,
      t = task();
    delete t.hook;
    expect(matchHook(t, e)).toBe(true);
    expect(matchHook({ ...t, sessionId: 'different' }, e)).toBe(false);
    expect(matchHook({ ...t, action: { ...t.action!, marker: 'desk-87654321-abcd' } }, e)).toBe(
      false
    );
    expect(sameHook(e, { ...e, at: '2030-01-01T00:00:00.000Z' })).toBe(true);
    expect(sameHook(e, { ...e, idle: false })).toBe(false);
  });
  it('replays durable events and removes them only after successful ingest', async () => {
    await receiveHook('antigravity', box, payload());
    let fail = true;
    const ingest = vi.fn(async () => {
      if (fail) throw Error('fixture unavailable');
    });
    const close = await listenInbox(box, ingest);
    try {
      await vi.waitFor(() => expect(ingest).toHaveBeenCalled());
      expect((await observed()).length).toBe(1);
      fail = false;
      await vi.waitFor(async () => expect((await observed()).length).toBe(0), { timeout: 1800 });
    } finally {
      await close();
    }
  });
});
describe('batched decision receipts', () => {
  it('merges two completed candidates and suppresses acknowledged event ids', async () => {
    const team = { groupId: 'g', tasks: [task(), task('ui')] };
    const batch = decisions(team);
    expect(batch.events.map((e) => e.slot)).toEqual(['api', 'ui']);
    expect(decisions({ ...team, acknowledged: batch.events.map((e) => e.id) }).events).toHaveLength(
      0
    );
    const signal = new DecisionSignal();
    try {
      expect((await signal.wait(() => team, 0)).batch?.events).toHaveLength(2);
    } finally {
      signal.close();
    }
  });
  it('holds a single normal result while a peer still works and reports urgent blockers immediately', async () => {
    const team = { groupId: 'g', tasks: [task(), task('ui', 'running', 'busy')] };
    const signal = new DecisionSignal();
    try {
      expect((await signal.wait(() => team, 0)).batch).toBeNull();
      team.tasks[1]!.phase = 'blocked';
      expect((await signal.wait(() => team, 0)).batch?.events.map((e) => e.kind)).toContain(
        'blocked'
      );
    } finally {
      signal.close();
    }
  });
  it('does not treat background-busy events as finished and wakes for dependency boundaries', async () => {
    const a = task(),
      b = task('ui', 'running', 'busy');
    b.dependsOn = ['api'];
    const team = { groupId: 'g', tasks: [a, b] };
    expect(decisions({ groupId: 'busy', tasks: [b] }).events).toHaveLength(0);
    const signal = new DecisionSignal();
    try {
      expect((await signal.wait(() => team, 0)).batch?.events[0]?.slot).toBe('api');
    } finally {
      signal.close();
    }
  });
  it('invalidates an old receipt after a new action and returns stopped listeners explicitly', async () => {
    const a = task(),
      first = decisions({ groupId: 'g', tasks: [a] });
    const next = { ...a, action: { ...a.action!, actionId: 'new-action' } };
    expect(
      decisions({ groupId: 'g', tasks: [next], acknowledged: first.keys }).events
    ).toHaveLength(1);
    const signal = new DecisionSignal();
    signal.close();
    await expect(signal.wait(() => ({ groupId: 'g', tasks: [] }), 20)).rejects.toMatchObject({
      code: 'RUNTIME_STOPPING'
    });
  });
});

it('accepts the registered work directory only in addition to the exact root', () => {
  const s = task();
  const child = { ...s, workingDirectory: s.repoRoot + '/packages/ui' };
  expect(matchHook(child, { ...s.hook!, cwd: child.workingDirectory })).toBe(true);
  expect(matchHook(child, { ...s.hook!, cwd: s.repoRoot + '/packages/other' })).toBe(false);
});

it('continues to wait for a new decision until a different batch or group completion', async () => {
  const signal = new DecisionSignal(),
    team = { groupId: 'g', tasks: [task()] };
  const batch = decisions(team);
  expect((await signal.wait(() => team, 1, batch.batchId)).batch).toBeNull();
  team.tasks[0]!.phase = 'accepted';
  expect(await signal.wait(() => team, 0, batch.batchId)).toEqual({
    groupId: 'g',
    batch: null,
    complete: true
  });
});

it('recovers an abandoned empty hook lock without stealing a live one', async () => {
  const { digest } = await import('../src/runtime/journal.js');
  const lock = join(
    box,
    digest({ engine: 'zcode', cwd: root, sessionId: 'z', agent: null }) + '.binding.lock'
  );
  await mkdir(lock, { mode: 0o700 });
  const { utimes } = await import('node:fs/promises');
  await utimes(lock, 1, 1);
  await receiveHook('zcode', box, {
    cwd: root,
    session_id: 'z',
    hook_event_name: 'UserPromptSubmit',
    prompt: '[api ' + marker + '] demo'
  });
  expect((await readdir(box)).some((n) => n.endsWith('.binding'))).toBe(true);
});

it('publishes submission hints separately and drains them without exposing prompt text', async () => {
  await receiveHook('zcode', box, {
    cwd: root,
    session_id: 'z',
    hook_event_name: 'UserPromptSubmit',
    prompt: '[api ' + marker + '] secret body'
  });
  const names = (await readdir(box)).filter((n) => n.endsWith('.submit'));
  expect(names).toHaveLength(1);
  const text = await readFile(join(box, names[0]!), 'utf8');
  expect(JSON.parse(text).kind).toBe('submitted');
  expect(text).not.toContain('secret body');
  const ingest = vi.fn(async () => {});
  const close = await listenInbox(box, ingest);
  try {
    await vi.waitFor(() => expect(ingest).toHaveBeenCalledOnce());
  } finally {
    await close();
  }
});
it('serializes concurrent hooks without leaving an ownerless lock', async () => {
  await Promise.all(
    Array.from({ length: 8 }, () =>
      receiveHook('zcode', box, {
        cwd: root,
        session_id: 'z',
        hook_event_name: 'UserPromptSubmit',
        prompt: '[api ' + marker + '] demo'
      })
    )
  );
  expect((await readdir(box)).filter((n) => n.endsWith('.submit'))).toHaveLength(1);
  expect((await readdir(box)).filter((n) => n.endsWith('.lock'))).toHaveLength(0);
});

it('preserves an old lock owned by a live process and retries without stealing it', async () => {
  const { digest } = await import('../src/runtime/journal.js');
  const { utimes } = await import('node:fs/promises');
  const lock = join(
    box,
    digest({ engine: 'zcode', cwd: root, sessionId: 'z', agent: null }) + '.binding.lock'
  );
  await mkdir(lock, { mode: 0o700 });
  await writeFile(join(lock, 'owner'), String(process.pid), { mode: 0o600 });
  await utimes(lock, 1, 1);
  await expect(
    receiveHook('zcode', box, {
      cwd: root,
      session_id: 'z',
      hook_event_name: 'UserPromptSubmit',
      prompt: '[api ' + marker + '] demo'
    })
  ).rejects.toMatchObject({ code: 'STATE_BUSY' });
  expect(await readFile(join(lock, 'owner'), 'utf8')).toBe(String(process.pid));
  expect((await readdir(box)).filter((n) => n.includes('.candidate-'))).toHaveLength(0);
});

it('publishes a unique owner filename so stale cleanup cannot unlink a successor lock', async () => {
  const security = await import('../src/client/security.js');
  const write = vi.spyOn(security, 'writeExclusive');
  try {
    for (let i = 0; i < 2; i++)
      await receiveHook('zcode', box, {
        cwd: root,
        session_id: 'owner-test',
        hook_event_name: 'UserPromptSubmit',
        prompt: '[api desk-12345678-abc' + i + '] demo'
      });
    const names = write.mock.calls.map(([path]) => path.split('/').at(-1));
    expect(new Set(names).size).toBe(2);
    expect(names.every((n) => n?.startsWith('owner-'))).toBe(true);
  } finally {
    write.mockRestore();
  }
});

it('distinguishes MCP permission requests by digest while deduplicating exact retries', async () => {
  const { registerMcpRound } = await import('../src/application/desktop-hooks.js');
  await registerMcpRound(box, {
    transport: 'zcode-mcp',
    sessionId: 'z',
    repoRoot: root,
    workingDirectory: root,
    slot: 'Z',
    action: { marker }
  } as DeskTask);
  const common = {
    cwd: root,
    session_id: 'z',
    hook_event_name: 'PermissionRequest',
    tool_name: 'terminal'
  };
  await receiveHook('zcode', box, { ...common, tool_input: { command: 'PRIVATE-FIRST' } });
  await receiveHook('zcode', box, { ...common, tool_input: { command: 'PRIVATE-FIRST' } });
  await receiveHook('zcode', box, { ...common, tool_input: { command: 'PRIVATE-SECOND' } });
  const events = await observed();
  expect(events).toHaveLength(2);
  expect(sameHook(events[0], events[1]!)).toBe(false);
  expect(JSON.stringify(events)).not.toContain('PRIVATE');
});
