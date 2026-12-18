import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { runCli } from '../src/entrypoints/cli.js';

const verbs = [
  'preflight',
  'create',
  'get',
  'watch',
  'claim',
  'report',
  'feedback',
  'cancel',
  'verify',
  'review'
];
const roots: string[] = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(roots.splice(0).map((p) => rm(p, { recursive: true, force: true })));
});
async function invoke(verb: string, body: unknown) {
  const root = await mkdtemp(join(tmpdir(), 'bridge-desktop-cli-'));
  roots.push(root);
  const config = join(root, 'config.json');
  await writeFile(
    config,
    JSON.stringify({
      schemaVersion: 1,
      stateRoot: join(root, 'state'),
      projects: [{ id: 'p', repoRoot: root }],
      engines: { codex: { command: 'codex' } },
      clients: [{ id: 'terminal', role: 'controller' }]
    }),
    { mode: 0o600 }
  );
  const dispatch = vi.fn(async () => ({ accepted: true }));
  const output: string[] = [];
  async function* input() {
    yield JSON.stringify(body);
  }
  const code = await runCli(['desktop', verb, '--spec-file', '-', '--config', config, '--json'], {
    stdin: input(),
    stdout: (s) => output.push(s),
    stderr: () => {},
    connect: async () => ({ dispatch })
  });
  return { code, dispatch, reply: JSON.parse(output[0]!) };
}
describe('desktop CLI session binding', () => {
  it.each(verbs)('forwards %s with host session and body request identity', async (verb) => {
    vi.stubEnv('CODEX_THREAD_ID', 'thread-fixture');
    const write = !['preflight', 'get', 'watch'].includes(verb);
    const body = { taskId: 'fixture', ...(write ? { requestId: 'stable-operation' } : {}) };
    const result = await invoke(verb, body);
    expect(result.code).toBe(0);
    expect(result.dispatch).toHaveBeenCalledWith('desktop.' + verb, {
      ...body,
      coordinatorSessionId: 'thread-fixture'
    });
    if (write) expect(result.reply.requestId).toBe('stable-operation');
  });
  it('rejects a caller-supplied replay flag before connection', async () => {
    vi.stubEnv('CODEX_THREAD_ID', 'host');
    const result = await invoke('cancel', {
      groupId: 'g',
      slot: 'A',
      requestId: 'r',
      replayOnly: true
    });
    expect(result.reply.error.code).toBe('INVALID_ARGUMENT');
    expect(result.dispatch).not.toHaveBeenCalled();
  });
  it('rejects a forged coordinator field before connection', async () => {
    vi.stubEnv('CODEX_THREAD_ID', 'host');
    const result = await invoke('get', { coordinatorSessionId: 'forged' });
    expect(result.code).not.toBe(0);
    expect(result.dispatch).not.toHaveBeenCalled();
  });
  it('rejects missing host context and missing write request identity', async () => {
    vi.stubEnv('CODEX_THREAD_ID', '');
    expect((await invoke('get', {})).code).not.toBe(0);
    vi.stubEnv('CODEX_THREAD_ID', 'host');
    expect((await invoke('report', {})).code).not.toBe(0);
  });
  it.each([null, [], 42, 'string'])('rejects non-object input %j', async (body) => {
    vi.stubEnv('CODEX_THREAD_ID', 'host');
    expect((await invoke('get', body)).code).not.toBe(0);
  });
});

it('reads pending decisions without creating a write receipt', async () => {
  vi.stubEnv('CODEX_THREAD_ID', 'thread-fixture');
  const r = await invoke('wait-decision', { groupId: 'team', waitMs: 0 });
  expect(r.dispatch).toHaveBeenCalledWith('desktop.wait-decision', {
    groupId: 'team',
    waitMs: 0,
    coordinatorSessionId: 'thread-fixture'
  });
});
it('persists only scoped observations from the native ZCode hook', async () => {
  const root = await mkdtemp(join(tmpdir(), 'hook-test-'));
  roots.push(root);
  const { readFile, readdir } = await import('node:fs/promises');
  const call = async (event: unknown) =>
    runCli(['desktop', 'hook', '--engine', 'zcode', '--inbox', root], {
      stdin: (async function* () {
        yield JSON.stringify(event);
      })(),
      stdout: () => {},
      stderr: () => {}
    });
  const session = { session_id: 'a', cwd: root, agent_type: 'zcode' };
  expect(
    await call({
      ...session,
      hook_event_name: 'UserPromptSubmit',
      prompt: '[api desk-12345678-1234] private text'
    })
  ).toBe(0);
  expect(
    await call({ ...session, hook_event_name: 'Stop', last_assistant_message: 'private reply' })
  ).toBe(0);
  const entries = await readdir(root);
  const rows = await Promise.all(
    entries.filter((n) => n.endsWith('.event')).map((n) => readFile(join(root, n), 'utf8'))
  );
  expect(rows.join()).toContain('"kind":"stop"');
  expect(rows.join()).not.toMatch(/private text|private reply/);
});

it('recovers the read-only wake wait on a replaced runtime without bootstrap or replaying a write', async () => {
  const root = await mkdtemp(join(tmpdir(), 'wake-reconnect-'));
  roots.push(root);
  vi.stubEnv('CODEX_THREAD_ID', 'thread-fixture');
  const config = join(root, 'config.json');
  await writeFile(
    config,
    JSON.stringify({
      schemaVersion: 1,
      stateRoot: join(root, 'state'),
      projects: [{ id: 'p', repoRoot: root }],
      engines: { codex: { command: 'fixture' } },
      clients: [{ id: 'terminal', role: 'controller' }]
    }),
    { mode: 0o600 }
  );
  const { BridgeError } = await import('../src/contracts/errors.js');
  const initial = vi
    .fn()
    .mockRejectedValue(new BridgeError('CONNECTION_CLOSED', 'fixture disconnected', 'unknown'));
  const resumed = vi.fn().mockResolvedValue({ groupId: 'fixture', batch: null, complete: true });
  const connect = vi
    .fn()
    .mockResolvedValueOnce({ dispatch: initial })
    .mockResolvedValueOnce({ dispatch: resumed });
  const code = await runCli(
    [
      'desktop',
      'wake',
      '--group',
      'fixture',
      '--socket',
      '/no/socket',
      '--config',
      config,
      '--json'
    ],
    { connect, stdout: () => {}, stderr: () => {} }
  );
  expect(code).toBe(0);
  expect(connect.mock.calls[1]![1]).toEqual({ callerRef: 'terminal' });
  expect(resumed).toHaveBeenCalledWith(
    'desktop.wait-decision',
    expect.objectContaining({ groupId: 'fixture', coordinatorSessionId: 'thread-fixture' }),
    expect.any(AbortSignal)
  );
});
