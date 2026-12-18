import pkg from '../package.json' with { type: 'json' };
import { tmpdir } from 'node:os';
import { realpath } from 'node:fs/promises';
import { describe, it, expect } from 'vitest';
import { deliverCodex } from '../src/wake/index.js';
describe('Codex tool wake', () => {
  it('rejects nonlocal or nonexistent endpoints before dispatch', async () => {
    await expect(
      deliverCodex('ws://localhost:3000', 'thread', 'group', 'batch')
    ).rejects.toMatchObject({ executionDisposition: 'not_started' });
    await expect(
      deliverCodex('/private/tmp/nonexistent-bridge-wake.sock', 'thread', 'group', 'batch')
    ).rejects.toMatchObject({ executionDisposition: 'not_started' });
  });
});

import { createServer } from 'node:http';
import { mkdtemp, chmod, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { once } from 'node:events';
import { afterEach } from 'vitest';
import { WebSocketServer } from 'ws';
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const done of cleanups.splice(0).reverse()) await done();
});
async function fixture(loaded: boolean, disconnect = false) {
  const dir = await realpath(
    await mkdtemp(join(process.platform === 'darwin' ? '/private/tmp' : tmpdir(), 'bridge-wake-'))
  );
  await chmod(dir, 0o700);
  const socket = join(dir, 'control.sock'),
    server = createServer(),
    wss = new WebSocketServer({ server });
  const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
  wss.on('connection', (ws) =>
    ws.on('message', (raw) => {
      const m = JSON.parse(raw.toString());
      calls.push(m);
      if (!m.id) return;
      if (m.method === 'turn/start' && disconnect) {
        ws.terminate();
        return;
      }
      const result =
        m.method === 'thread/loaded/list'
          ? { data: loaded ? ['thread'] : [], nextCursor: null }
          : m.method === 'turn/start'
            ? { turn: { id: 'turn_1' } }
            : {};
      ws.send(JSON.stringify({ id: m.id, result }));
    })
  );
  server.listen(socket);
  await once(server, 'listening');
  cleanups.push(async () => {
    for (const c of wss.clients) c.terminate();
    await new Promise<void>((r) => server.close(() => r()));
    wss.close();
    await rm(dir, { recursive: true, force: true });
  });
  return { socket, calls };
}
describe('Codex Unix WebSocket protocol', () => {
  it('delivers a tool result only to a thread already loaded on that server', async () => {
    const f = await fixture(true);
    expect(await deliverCodex(f.socket, 'thread', 'group', 'batch')).toEqual({ turnId: 'turn_1' });
    expect(f.calls[0]?.params.clientInfo).toMatchObject({ version: pkg.version });
    expect(f.calls.map((c) => c.method)).toEqual([
      'initialize',
      'initialized',
      'thread/loaded/list',
      'turn/start'
    ]);
    expect(f.calls.at(-1)?.params).toEqual({
      threadId: 'thread',
      input: [],
      toolOutput: {
        name: 'agent_bridge_event',
        namespace: null,
        output: JSON.stringify({ groupId: 'group', batchId: 'batch' })
      }
    });
  });
  it('never resumes or starts an unloaded thread', async () => {
    const f = await fixture(false);
    await expect(deliverCodex(f.socket, 'thread', 'group', 'batch')).rejects.toMatchObject({
      executionDisposition: 'not_started'
    });
    expect(f.calls.some((c) => c.method === 'turn/start' || c.method === 'thread/resume')).toBe(
      false
    );
  });
  it('reports uncertain delivery when the peer disconnects after receiving the event', async () => {
    const f = await fixture(true, true);
    await expect(deliverCodex(f.socket, 'thread', 'group', 'batch')).rejects.toMatchObject({
      executionDisposition: 'unknown'
    });
  });
});

it('aborts before sending when another observer acquired this batch during initialization', async () => {
  const f = await fixture(true);
  let checked = false;
  await expect(
    deliverCodex(f.socket, 'thread', 'group', 'batch', async () => {
      checked = true;
      return false;
    })
  ).rejects.toMatchObject({ executionDisposition: 'not_started' });
  expect(checked).toBe(true);
  expect(f.calls.some((c) => c.method === 'turn/start')).toBe(false);
});
