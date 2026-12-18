import { createServer, type ServerResponse } from 'node:http';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { once } from 'node:events';
import { projectDashboard } from './projection.js';
import { dashboardDocument } from './page.js';
export { projectDashboard } from './projection.js';
export type DashboardOptions = {
  groupId: string;
  read: (cursor?: number) => Promise<unknown>;
  port?: number;
};
export async function startDashboard(options: DashboardOptions) {
  const token = randomBytes(32).toString('hex');
  const peers = new Set<ServerResponse>();
  let closed = false,
    latest: ReturnType<typeof projectDashboard> | undefined;
  let origin = '';
  const matches = (provided: string) => {
    const a = Buffer.from(provided),
      b = Buffer.from('Bearer ' + token);
    return a.length === b.length && timingSafeEqual(a, b);
  };
  const publish = (message: string) => {
    for (const response of peers) {
      if (response.writableLength > 1024 * 1024) response.destroy();
      else response.write(message);
    }
  };
  let resume: (() => void) | undefined;
  const server = createServer(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    if (
      req.headers.host !== new URL(origin).host ||
      (req.headers.origin && req.headers.origin !== origin)
    ) {
      res.writeHead(403);
      res.end();
      return;
    }
    if (req.method !== 'GET') {
      res.writeHead(405);
      res.end();
      return;
    }
    if (req.url === '/') {
      res.setHeader(
        'Content-Security-Policy',
        "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; img-src data:; frame-ancestors 'none'; base-uri 'none'; form-action 'none'"
      );
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.end(dashboardDocument());
      return;
    }
    if (!matches(req.headers.authorization ?? '')) {
      res.writeHead(401);
      res.end();
      return;
    }
    if (req.url === '/snapshot') {
      try {
        await read();
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify(latest));
      } catch {
        res.writeHead(503);
        res.end();
      }
      return;
    }
    if (req.url === '/events') {
      if (peers.size >= 8) {
        res.writeHead(429);
        res.end();
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream', Connection: 'keep-alive' });
      res.write('data: ' + JSON.stringify(latest) + '\n\n');
      peers.add(res);
      resume?.();
      req.on('close', () => peers.delete(res));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  const read = async (cursor?: number) => {
    const value = projectDashboard(await options.read(cursor));
    if (value.groupId !== options.groupId) throw Error('Dashboard group mismatch');
    const history = new Map((latest?.events ?? []).map((event) => [event.cursor, event]));
    for (const event of value.events) history.set(event.cursor, event);
    const events = [...history.values()].sort((a, b) => a.cursor - b.cursor).slice(-50);
    latest = { ...value, events };
    return latest;
  };
  await read();
  server.listen(options.port ?? 0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw Error('Dashboard address unavailable');
  origin = 'http://127.0.0.1:' + address.port;
  const timer = setInterval(() => publish(': heartbeat\n\n'), 15000);
  timer.unref();
  void (async () => {
    let recovering = false;
    while (!closed) {
      if (!peers.size)
        await new Promise<void>((resolve) => {
          resume = resolve;
        });
      resume = undefined;
      if (closed) break;
      try {
        const previous = latest?.cursor;
        const priorPressure = latest?.memoryPressure;
        const priorContent = JSON.stringify([
          latest?.coordination,
          latest?.quietMode,
          latest?.completionPolicy,
          latest?.tasks
        ]);
        const value = await read(previous);
        if (closed) break;
        if (
          recovering ||
          value.cursor !== previous ||
          priorPressure !== value.memoryPressure ||
          priorContent !==
            JSON.stringify([
              value.coordination,
              value.quietMode,
              value.completionPolicy,
              value.tasks
            ])
        )
          publish('data: ' + JSON.stringify(value) + '\n\n');
        recovering = false;
        await new Promise((resolve) => {
          const t = setTimeout(resolve, 250);
          t.unref();
        });
      } catch {
        if (closed) break;
        if (!recovering) publish('event: offline\ndata: {}\n\n');
        recovering = true;
        await new Promise((resolve) => {
          const t = setTimeout(resolve, 1500);
          t.unref();
        });
      }
    }
  })();
  return {
    url: origin + '/#' + token,
    close: async () => {
      if (closed) return;
      closed = true;
      clearInterval(timer);
      resume?.();
      for (const res of peers) res.end();
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) =>
        server.close((e) => (e ? reject(e) : resolve()))
      );
    }
  };
}
