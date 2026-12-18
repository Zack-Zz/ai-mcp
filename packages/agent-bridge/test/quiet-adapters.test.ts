import pkg from '../package.json' with { type: 'json' };
import { BridgeError } from '../src/contracts/errors.js';
import { it, expect, vi } from 'vitest';
import { sendAgentApi } from '../src/quiet/agentapi.js';
it('sends the exact task to its bound conversation without a shell or UI', async () => {
  const run = vi.fn(async () => ({ stdout: 'ok' }));
  const input = {
    command: '/trusted/agentapi',
    conversationId: 'original',
    prompt: '[task one] entire outcome',
    timeoutMs: 1000
  };
  expect(await sendAgentApi({ ...input, execute: run })).toEqual({ status: 'submitted' });
  expect(run).toHaveBeenCalledWith(
    '/trusted/agentapi',
    ['send-message', 'original', input.prompt],
    expect.objectContaining({ shell: false, timeout: 1000 })
  );
});
it('retains ambiguous timeouts and never retries', async () => {
  const run = vi
    .fn()
    .mockRejectedValue(Object.assign(Error('private output'), { code: 'ETIMEDOUT' }));
  await expect(
    sendAgentApi({
      command: '/trusted/agentapi',
      conversationId: 'original',
      prompt: 'work',
      timeoutMs: 1000,
      execute: run
    })
  ).rejects.toMatchObject({ code: 'DELIVERY_UNKNOWN', executionDisposition: 'unknown' });
  expect(run).toHaveBeenCalledTimes(1);
});
it('rejects invalid conversation identity before executing', async () => {
  const run = vi.fn();
  await expect(
    sendAgentApi({
      command: '/trusted/agentapi',
      conversationId: '../other',
      prompt: 'work',
      timeoutMs: 1000,
      execute: run
    })
  ).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
  expect(run).not.toHaveBeenCalled();
});

import { runSidecar, createQuietMcpServer } from '../src/quiet/index.js';
const binding = {
  groupId: 'g',
  slot: 'A',
  engine: 'antigravity' as const,
  sessionId: 'original',
  projectId: 'p',
  repoRoot: '/repo'
};
const job = {
  actionId: 'act',
  marker: 'mark',
  prompt: 'Entire outcome',
  sessionId: 'original',
  slot: 'A',
  projectId: 'p',
  engine: 'antigravity',
  repoRoot: '/repo'
};
it('does not count Sidecar submission as worker execution', async () => {
  const dispatch = vi
    .fn()
    .mockResolvedValueOnce({ groupId: 'g', job })
    .mockResolvedValueOnce({ groupId: 'g', job: null, complete: true });
  const execute = vi.fn().mockResolvedValue({ stdout: 'private' });
  await runSidecar({ dispatch }, binding, { execute });
  expect(execute).toHaveBeenCalledTimes(1);
  expect(dispatch.mock.calls.map(([op]) => op)).toEqual(['worker.take', 'worker.take']);
});
it('does not send a different group, project, session, engine or workspace', async () => {
  for (const diff of [
    { sessionId: 'other' },
    { projectId: 'other' },
    { repoRoot: '/other' },
    { engine: 'zcode' },
    { slot: 'B' }
  ]) {
    const dispatch = vi.fn().mockResolvedValue({ groupId: 'g', job: { ...job, ...diff } }),
      execute = vi.fn();
    await expect(runSidecar({ dispatch }, binding, { execute })).rejects.toMatchObject({
      code: 'INVALID_TASK_BINDING'
    });
    expect(execute).not.toHaveBeenCalled();
  }
  const dispatch = vi.fn().mockResolvedValue({ groupId: 'other', job }),
    execute = vi.fn();
  await expect(runSidecar({ dispatch }, binding, { execute })).rejects.toMatchObject({
    code: 'INVALID_TASK_BINDING'
  });
  expect(execute).not.toHaveBeenCalled();
});
it('records unknown once on native timeout and leaves the next job untouched', async () => {
  const dispatch = vi
    .fn()
    .mockResolvedValueOnce({ groupId: 'g', job })
    .mockResolvedValue({ phase: 'unknown' });
  const execute = vi.fn().mockRejectedValue(Error('secret diagnostic'));
  await expect(runSidecar({ dispatch }, binding, { execute })).rejects.toMatchObject({
    code: 'DELIVERY_UNKNOWN'
  });
  expect(dispatch).toHaveBeenCalledTimes(2);
  expect(dispatch.mock.calls[1]).toEqual([
    'worker.report',
    expect.objectContaining({ status: 'unknown' })
  ]);
  expect(execute).toHaveBeenCalledTimes(1);
});
it('does not replay a send when a subsequent wait fails', async () => {
  const dispatch = vi
    .fn()
    .mockResolvedValueOnce({ groupId: 'g', job })
    .mockRejectedValueOnce(Error('lost ack'));
  const execute = vi.fn().mockResolvedValue({});
  await expect(runSidecar({ dispatch }, binding, { execute })).rejects.toThrow('lost ack');
  expect(execute).toHaveBeenCalledTimes(1);
});
it('uses no native sender when stopped before taking work', async () => {
  const signal = new AbortController();
  signal.abort();
  const dispatch = vi.fn(),
    execute = vi.fn();
  await runSidecar({ dispatch }, binding, { signal: signal.signal, execute });
  expect(dispatch).not.toHaveBeenCalled();
  expect(execute).not.toHaveBeenCalled();
});
it('distinguishes a missing executable from uncertain post-launch outcomes', async () => {
  await expect(
    sendAgentApi({
      conversationId: 'original',
      prompt: 'work',
      execute: vi.fn().mockRejectedValue(Object.assign(Error(), { code: 'ENOENT' }))
    })
  ).rejects.toMatchObject({ code: 'ADAPTER_UNAVAILABLE', executionDisposition: 'not_started' });
});
it('rejects a ZCode binding in the native Antigravity sidecar', async () => {
  await expect(
    runSidecar({ dispatch: vi.fn() }, { ...binding, engine: 'zcode' })
  ).rejects.toMatchObject({ code: 'INVALID_TASK_BINDING' });
});
it('constructs separate bound MCP endpoints for ZCode and Antigravity', async () => {
  const dispatch = vi.fn();
  const z = createQuietMcpServer({ dispatch }, { ...binding, engine: 'zcode' });
  const a = createQuietMcpServer({ dispatch }, binding);
  await z.close();
  await a.close();
  expect(dispatch).not.toHaveBeenCalled();
});

import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
it('exposes only scoped worker tools and rejects missing idle evidence before reporting', async () => {
  const dispatch = vi.fn().mockResolvedValue({ groupId: 'g', slot: 'A', phase: 'stopped' });
  const server = createQuietMcpServer({ dispatch }, binding);
  const client = new Client(
    { name: 'quiet-test', version: '1' },
    { versionNegotiation: { mode: { pin: '2026-07-28' } } }
  );
  const [ct, st] = InMemoryTransport.createLinkedPair();
  const handle = serveStdio(() => server, { transport: st, legacy: 'reject' });
  await client.connect(ct);
  try {
    expect((await client.listTools()).tools.map((x) => x.name).sort()).toEqual([
      'bridge_worker_finish',
      'bridge_worker_report',
      'bridge_worker_status'
    ]);
    await client
      .callTool({
        name: 'bridge_worker_finish',
        arguments: { actionId: 'act', marker: 'mark', requestId: 'req' }
      })
      .catch(() => {});
    expect(dispatch).not.toHaveBeenCalled();
    await client.callTool({
      name: 'bridge_worker_finish',
      arguments: {
        actionId: 'act',
        marker: 'mark',
        requestId: 'req',
        queueEmpty: true,
        toolsIdle: true
      }
    });
    expect(dispatch).toHaveBeenCalledWith(
      'worker.report',
      expect.objectContaining({
        groupId: 'g',
        slot: 'A',
        sessionId: 'original',
        status: 'finished',
        queueEmpty: true,
        toolsIdle: true
      })
    );
  } finally {
    await client.close();
    await handle.close();
  }
});
it('ZCode waits for a bound long task and preserves worker identities on reports', async () => {
  const zBinding = { ...binding, engine: 'zcode' as const, slot: 'Z' };
  const dispatch = vi
    .fn()
    .mockResolvedValueOnce({ groupId: 'g', job: { ...job, engine: 'zcode', slot: 'Z' } })
    .mockResolvedValueOnce({ groupId: 'g', slot: 'Z', phase: 'running' })
    .mockRejectedValueOnce(new Error('private'));
  const server = createQuietMcpServer({ dispatch }, zBinding);
  const client = new Client(
    { name: 'z-worker', version: '1' },
    { versionNegotiation: { mode: { pin: '2026-07-28' } } }
  );
  const [ct, st] = InMemoryTransport.createLinkedPair(),
    handle = serveStdio(() => server, { transport: st, legacy: 'reject' });
  await client.connect(ct);
  try {
    expect((await client.listTools()).tools.map((t) => t.name)).toContain('bridge_worker_wait');
    await client.callTool({ name: 'bridge_worker_wait', arguments: { waitMs: 0 } });
    expect(dispatch).toHaveBeenCalledWith(
      'worker.take',
      { groupId: 'g', slot: 'Z', repoRoot: '/repo', waitMs: 0 },
      expect.any(AbortSignal)
    );
    await client.callTool({
      name: 'bridge_worker_report',
      arguments: { actionId: 'act', marker: 'mark', requestId: 'r', status: 'running' }
    });
    expect(dispatch.mock.calls[1]).toEqual([
      'worker.report',
      {
        groupId: 'g',
        slot: 'Z',
        sessionId: 'original',
        actionId: 'act',
        marker: 'mark',
        requestId: 'r',
        status: 'running'
      }
    ]);
    const fail = await client.callTool({ name: 'bridge_worker_wait', arguments: { waitMs: 0 } });
    expect(fail.isError).toBe(true);
    expect(JSON.stringify(fail)).not.toContain('private');
  } finally {
    await client.close();
    await handle.close();
  }
});
it('bounds native payloads and command values', async () => {
  for (const input of [
    { prompt: '' },
    { prompt: 'x\0y' },
    { prompt: 'x'.repeat(65537) },
    { timeoutMs: 0 },
    { timeoutMs: 60001 },
    { command: '../agentapi' }
  ]) {
    const execute = vi.fn();
    await expect(
      sendAgentApi({ conversationId: 's', prompt: 'work', ...input, execute })
    ).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    expect(execute).not.toHaveBeenCalled();
  }
});
it('handles an empty wait without invoking native APIs and rejects malformed results', async () => {
  const dispatch = vi
      .fn()
      .mockResolvedValueOnce({ groupId: 'g', job: null })
      .mockResolvedValueOnce({ malformed: true }),
    execute = vi.fn();
  await expect(runSidecar({ dispatch }, binding, { execute })).rejects.toMatchObject({
    code: 'PROTOCOL_ERROR'
  });
  expect(execute).not.toHaveBeenCalled();
});

import { PassThrough } from 'node:stream';
import { StdioServerTransport } from '@modelcontextprotocol/server/stdio';
import { runQuietAdapter } from '../src/quiet/index.js';
it('handles a desktop initialize handshake on isolated worker stdio with no controller tools', async () => {
  const input = new PassThrough(),
    output = new PassThrough();
  let body = '';
  output.on('data', (part) => (body += part));
  const server = await runQuietAdapter('mcp', { dispatch: vi.fn() }, binding, {
    transport: new StdioServerTransport(input, output)
  });
  const send = (msg: unknown) => input.write(JSON.stringify(msg) + '\n');
  try {
    send({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-11-25',
        capabilities: {},
        clientInfo: { name: 'desktop', version: '1' }
      }
    });
    await vi.waitFor(() => expect(body).toContain('2025-11-25'));
    expect(JSON.parse(body)).toHaveProperty('result.protocolVersion', '2025-11-25');
    expect(JSON.parse(body)).toHaveProperty('result.serverInfo.version', pkg.version);
    body = '';
    send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    send({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
    await vi.waitFor(() => expect(body).toContain('bridge_worker_finish'));
    const tools = JSON.parse(body).result.tools as { name: string }[];
    expect(tools.map((t) => t.name).sort()).toEqual([
      'bridge_worker_finish',
      'bridge_worker_report',
      'bridge_worker_status'
    ]);
  } finally {
    await server?.close();
    input.destroy();
    output.destroy();
  }
});

it('renews a long worker wait locally without another model request or changing its binding', async () => {
  const now = Date.now();
  const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
  const dispatch = vi
    .fn()
    .mockImplementationOnce(async () => {
      clock.mockReturnValue(now + 45000);
      return { groupId: 'g', job: null };
    })
    .mockResolvedValueOnce({ groupId: 'g', job: { ...job, engine: 'zcode', slot: 'Z' } });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  const handle = serveStdio(
    () => createQuietMcpServer({ dispatch }, { ...binding, engine: 'zcode', slot: 'Z' }),
    { transport: st, legacy: 'reject' }
  );
  const client = new Client(
    { name: 'dedicated-worker', version: '1' },
    { versionNegotiation: { mode: { pin: '2026-07-28' } } }
  );
  await client.connect(ct);
  try {
    const result = await client.callTool({
      name: 'bridge_worker_wait',
      arguments: { waitMs: 75000 }
    });
    expect(result.isError).not.toBe(true);
    expect(dispatch.mock.calls.map(([op, args]) => [op, args])).toEqual(
      [45000, 30000].map((waitMs) => [
        'worker.take',
        { groupId: 'g', slot: 'Z', repoRoot: '/repo', waitMs }
      ])
    );
    expect(dispatch.mock.calls[0]![2]).toBeInstanceOf(AbortSignal);
    expect(dispatch.mock.calls[1]![2]).toBe(dispatch.mock.calls[0]![2]);
  } finally {
    clock.mockRestore();
    await client.close();
    await handle.close();
  }
});

it('does not let the regular MCP waiter claim tasks reserved for a separate Remote connection', async () => {
  const [ct, st] = InMemoryTransport.createLinkedPair();
  const remote = { ...binding, engine: 'zcode' as const, transport: 'zcode-remote' as const };
  const handle = serveStdio(() => createQuietMcpServer({ dispatch: vi.fn() }, remote), {
    transport: st,
    legacy: 'reject'
  });
  const client = new Client(
    { name: 'remote-worker', version: '1' },
    { versionNegotiation: { mode: { pin: '2026-07-28' } } }
  );
  await client.connect(ct);
  try {
    const names = (await client.listTools()).tools.map((t) => t.name);
    expect(names).not.toContain('bridge_worker_wait');
    expect(names).toContain('bridge_worker_finish');
  } finally {
    await client.close();
    await handle.close();
  }
});

it('does not send a job when cancellation arrives after the durable claim', async () => {
  const control = new AbortController();
  const dispatch = vi
    .fn()
    .mockImplementationOnce(async () => {
      control.abort();
      return { groupId: 'g', job };
    })
    .mockResolvedValue({});
  const execute = vi.fn();
  await expect(
    runSidecar({ dispatch }, binding, { signal: control.signal, execute })
  ).rejects.toMatchObject({ code: 'REQUEST_ABORTED' });
  expect(execute).not.toHaveBeenCalled();
  expect(dispatch.mock.calls[1]).toEqual([
    'worker.report',
    expect.objectContaining({ status: 'unknown' })
  ]);
});

it('persists uncertainty through the production recovery wrapper when shutdown interrupts a native send', async () => {
  const stop = new AbortController();
  const fresh = { dispatch: vi.fn().mockResolvedValue({}) };
  const original = {
    dispatch: vi
      .fn()
      .mockResolvedValueOnce({ groupId: 'g', job })
      .mockRejectedValueOnce(new BridgeError('CONNECTION_CLOSED', 'runtime stopped', 'unknown'))
  };
  const { recoveringClient } = await import('../src/entrypoints/reconnect.js');
  const client = recoveringClient(original, async () => fresh, 'worker', { signal: stop.signal });
  const execute = vi.fn(async () => {
    stop.abort();
    throw new Error('timed out');
  });
  await expect(runSidecar(client, binding, { signal: stop.signal, execute })).rejects.toMatchObject(
    { code: 'DELIVERY_UNKNOWN' }
  );
  expect(execute).toHaveBeenCalledTimes(1);
  expect(fresh.dispatch).toHaveBeenCalledWith(
    'worker.report',
    expect.objectContaining({ status: 'unknown', actionId: job.actionId, marker: job.marker }),
    expect.any(AbortSignal)
  );
  expect(original.dispatch.mock.calls[1]?.[1]).toEqual(fresh.dispatch.mock.calls[0]?.[1]);
});
it('renews an empty sidecar wait when a safe reconnect uses the last of the slice', async () => {
  const dispatch = vi
    .fn()
    .mockRejectedValueOnce(
      new BridgeError('CONNECTION_TIMEOUT', 'wait budget exhausted', 'not_started')
    )
    .mockResolvedValue({ groupId: 'g', job: null, complete: true });
  await expect(runSidecar({ dispatch }, binding)).resolves.toBeUndefined();
  expect(dispatch).toHaveBeenCalledTimes(2);
});
