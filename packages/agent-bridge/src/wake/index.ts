import pkg from '../../package.json' with { type: 'json' };
import { lstat, realpath } from 'node:fs/promises';
import { dirname, isAbsolute } from 'node:path';
import { BridgeError } from '../contracts/errors.js';

type Json = Record<string, unknown>;
const object = (value: unknown): Json =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Json) : {};
export async function deliverCodex(
  socketPath: string,
  threadId: string,
  groupId: string,
  batchId: string,
  beforeStart?: () => Promise<boolean>
): Promise<{ turnId: string }> {
  try {
    if (
      !isAbsolute(socketPath) ||
      socketPath.includes(':') ||
      ![threadId, groupId, batchId].every((v) => /^[a-zA-Z0-9_.:-]{1,128}$/.test(v))
    )
      throw Error('Invalid endpoint or identity');
    const socket = await lstat(socketPath),
      parent = await lstat(dirname(socketPath));
    if (
      socket.isSymbolicLink() ||
      !socket.isSocket() ||
      socket.uid !== process.getuid?.() ||
      !parent.isDirectory() ||
      parent.uid !== process.getuid?.() ||
      (parent.mode & 0o077) !== 0 ||
      (await realpath(socketPath)) !== socketPath
    )
      throw Error('Private local socket required');
  } catch {
    throw new BridgeError(
      'WAKE_UNAVAILABLE',
      'Codex requires an owned socket in a private local directory',
      'not_started'
    );
  }
  const { WebSocket } = await import('ws');
  return new Promise((resolve, reject) => {
    let finished = false,
      dispatched = false,
      sequence = 0;
    const pending = new Map<
      number,
      { resolve: (v: unknown) => void; reject: (e: Error) => void }
    >();
    const ws = new WebSocket('ws+unix://' + socketPath + ':/', {
      maxPayload: 1024 * 1024,
      handshakeTimeout: 5000
    });
    const fail = (message: string) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      for (const item of pending.values()) item.reject(new Error('Connection closed'));
      pending.clear();
      ws.terminate();
      reject(
        new BridgeError('WAKE_DELIVERY_FAILED', message, dispatched ? 'unknown' : 'not_started')
      );
    };
    const timer = setTimeout(() => fail('Codex event delivery timed out'), 10000);
    const rpc = (method: string, params: unknown) =>
      new Promise<unknown>((resolve, reject) => {
        const id = ++sequence;
        pending.set(id, { resolve, reject });
        ws.send(JSON.stringify({ id, method, params }));
      });
    ws.on('error', () => fail('Codex event connection failed'));
    ws.on('close', () => fail('Codex event connection closed'));
    ws.on('message', (raw) => {
      try {
        const msg = object(JSON.parse(raw.toString()));
        if (typeof msg.id !== 'number') return;
        const request = pending.get(msg.id);
        if (!request) return;
        pending.delete(msg.id);
        if (msg.error) request.reject(new Error('Codex rejected event request'));
        else request.resolve(msg.result);
      } catch {
        fail('Malformed Codex response');
      }
    });
    ws.on('open', () => {
      void (async () => {
        try {
          await rpc('initialize', {
            clientInfo: { name: 'agent_bridge_events', version: pkg.version }
          });
          ws.send(JSON.stringify({ method: 'initialized', params: {} }));
          let cursor: unknown = undefined,
            found = false;
          const visited = new Set<string>();
          for (let page = 0; page < 100 && !found; page++) {
            const result = object(
              await rpc('thread/loaded/list', { ...(cursor ? { cursor } : {}), limit: 100 })
            );
            if (!Array.isArray(result.data)) throw Error('Invalid loaded-thread list');
            found = result.data.some((id) => id === threadId || object(id).id === threadId);
            if (!result.nextCursor) break;
            if (typeof result.nextCursor !== 'string' || visited.has(result.nextCursor))
              throw Error('Invalid thread list cursor');
            cursor = result.nextCursor;
            visited.add(result.nextCursor);
          }
          if (!found) throw Error('Original thread is not loaded in this Codex server');
          if (beforeStart && !(await beforeStart()))
            throw Error('Batch was superseded or already delivered');
          if (finished || ws.readyState !== WebSocket.OPEN) return;
          dispatched = true;
          const result = object(
            await rpc('turn/start', {
              threadId,
              input: [],
              toolOutput: {
                name: 'agent_bridge_event',
                namespace: null,
                output: JSON.stringify({ groupId, batchId })
              }
            })
          );
          const turn = object(result.turn);
          if (typeof turn.id !== 'string' || !turn.id) throw Error('Missing event turn identity');
          if (finished) return;
          finished = true;
          clearTimeout(timer);
          ws.close();
          resolve({ turnId: turn.id });
        } catch {
          fail('Codex did not confirm delivery to the bound thread');
        }
      })();
    });
  });
}
