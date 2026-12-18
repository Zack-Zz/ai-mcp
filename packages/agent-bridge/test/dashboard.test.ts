import { describe, expect, it } from 'vitest';
import { projectDashboard } from '../src/dashboard/index.js';

describe('dashboard projection', () => {
  it('retains useful status and excludes prompts, identities, paths and diagnostic bodies', () => {
    const result = projectDashboard({
      groupId: 'group',
      cursor: 3,
      events: [{ cursor: { secret: 'SECRET' }, time: 'now' }],
      tasks: [
        {
          slot: 'api',
          title: 'Save menu',
          phase: 'blocked',
          engine: 'zcode',
          repoRoot: '/private/business',
          sessionId: 'private-session',
          action: { prompt: 'SECRET' },
          issues: [{ issueId: 'i', message: 'SECRET', sent: true }],
          delivery: {
            changed: ['SECRET'],
            verifications: [{ id: 'unit', exitCode: 0, diagnostic: 'SECRET' }]
          }
        }
      ]
    });
    expect(JSON.stringify(result)).not.toMatch(/SECRET|private-session|private\/business/);
    expect(result).toMatchObject({
      groupId: 'group',
      tasks: [{ title: 'Save menu', phase: 'blocked', changedFiles: 1 }]
    });
  });
});

import { startDashboard } from '../src/dashboard/index.js';
import { afterEach } from 'vitest';
const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of cleanup.splice(0)) await close();
});
describe('local dashboard service', () => {
  it('requires observer capability and rejects cross-origin and write access', async () => {
    const board = await startDashboard({
      groupId: 'group',
      read: async () => ({ groupId: 'group', cursor: 1, tasks: [], events: [] })
    });
    cleanup.push(board.close);
    const url = new URL(board.url),
      auth = { Authorization: 'Bearer ' + url.hash.slice(1) };
    expect((await fetch(url.origin + '/')).status).toBe(200);
    expect((await fetch(url.origin + '/snapshot')).status).toBe(401);
    expect((await fetch(url.origin + '/snapshot', { headers: auth })).status).toBe(200);
    expect(
      (
        await fetch(url.origin + '/snapshot', {
          headers: { ...auth, Origin: 'https://unrelated.example' }
        })
      ).status
    ).toBe(403);
    expect((await fetch(url.origin + '/snapshot', { method: 'POST', headers: auth })).status).toBe(
      405
    );
    expect((await fetch(url.origin + '/private-file', { headers: auth })).status).toBe(404);
    const page = await (await fetch(url.origin)).text();
    expect(page).toContain('history.replaceState');
    expect(page).not.toContain(url.hash.slice(1));
  });
  it('pushes group snapshots through authenticated SSE and close releases streams', async () => {
    const board = await startDashboard({
      groupId: 'group',
      read: async () => ({ groupId: 'group', cursor: 2, tasks: [], events: [] })
    });
    cleanup.push(board.close);
    const url = new URL(board.url);
    const res = await fetch(url.origin + '/events', {
      headers: { Authorization: 'Bearer ' + url.hash.slice(1) }
    });
    expect(res.headers.get('content-type')).toBe('text/event-stream');
    const reader = res.body!.getReader();
    const data = new TextDecoder().decode((await reader.read()).value);
    expect(data).toContain('"groupId":"group"');
    await reader.cancel();
  });
  it('refuses a mismatched group before providing a listener', async () => {
    await expect(
      startDashboard({ groupId: 'expected', read: async () => ({ groupId: 'wrong' }) })
    ).rejects.toThrow('group mismatch');
  });
});

it('retains observation across a tab reload without putting it back into the address', async () => {
  const { dashboardDocument } = await import('../src/dashboard/page.js');
  const script = dashboardDocument().split('<script>')[1]!.split('</script>')[0]!;
  const { runInNewContext } = await import('node:vm');
  const map = new Map<string, string>();
  const sent: string[] = [];
  const sessionStorage = {
    getItem: (k: string) => map.get(k),
    setItem: (k: string, v: string) => map.set(k, v)
  };
  const render = (hash: string) =>
    runInNewContext(script, {
      sessionStorage,
      location: { hash, pathname: '/' },
      history: { replaceState: () => {} },
      document: { getElementById: () => ({}) },
      fetch: (_p: string, x: { headers: { Authorization: string } }) => {
        sent.push(x.headers.Authorization);
        return new Promise(() => {});
      }
    });
  const token = 'a'.repeat(64);
  render('#' + token);
  render('');
  expect(sent).toEqual(['Bearer ' + token, 'Bearer ' + token]);
});

it('preserves unknown delivery, known zero changes and hook termination reasons', () => {
  const data = projectDashboard({
    groupId: 'g',
    tasks: [
      { slot: 'a', phase: 'pending' },
      {
        slot: 'b',
        delivery: { changed: [] },
        hook: { kind: 'error', reason: 'MAX_TOKEN_BUDGET_EXCEEDED', at: '2026-12-16T10:00:00.000Z' }
      }
    ]
  });
  expect(data.tasks[0]!.changedFiles).toBeNull();
  expect(data.tasks[1]!.changedFiles).toBe(0);
  expect(data.tasks[1]!.hook?.reason).toBe('MAX_TOKEN_BUDGET_EXCEEDED');
});
it('describes pending work and executor names without claiming they are running', async () => {
  const { presentTask, nextAction } = await import('../src/dashboard/presentation.js');
  expect(presentTask({ phase: 'pending', engine: 'zcode' })).toMatchObject({
    engine: 'ZCode',
    color: 'waiting',
    step: '确认项目',
    next: '等待只读确认与正式派发'
  });
  expect(presentTask({ phase: 'running', engine: 'antigravity' })).toMatchObject({
    engine: 'Antigravity',
    color: 'working',
    step: '执行任务'
  });
  expect(nextAction({ tasks: [{ phase: 'pending' }] })).toContain('派发');
  expect(nextAction({ tasks: [{ phase: 'running', hook: { kind: 'stop' } }] })).toContain('核对');
});
it('retains recent events for a newly opened observer after subsequent empty deltas', async () => {
  let calls = 0;
  const board = await startDashboard({
    groupId: 'g',
    read: async () => ({
      groupId: 'g',
      cursor: 7,
      tasks: [],
      events:
        calls++ === 0
          ? [
              {
                cursor: 7,
                slot: 'api',
                phase: 'running',
                reason: 'report',
                time: '2026-12-16T10:00:00.000Z'
              }
            ]
          : []
    })
  });
  cleanup.push(board.close);
  await new Promise((r) => setTimeout(r, 20));
  const url = new URL(board.url);
  const r = await fetch(url.origin + '/snapshot', {
    headers: { Authorization: 'Bearer ' + url.hash.slice(1) }
  });
  expect(((await r.json()) as { events: unknown[] }).events).toHaveLength(1);
});

it('explains memory warnings without suggesting a new send', async () => {
  const { nextAction } = await import('../src/dashboard/presentation.js');
  const view = projectDashboard({
    groupId: 'group',
    tasks: [{ slot: 'Z', phase: 'ready' }],
    memoryPressure: 'warning'
  });
  expect(nextAction(view)).toMatch(/内存/);
  expect(projectDashboard({ memoryPressure: 'private' })).toMatchObject({
    memoryPressure: 'unknown'
  });
});

it('does not collect when no observer is subscribed and refreshes snapshots on demand', async () => {
  let calls = 0;
  const board = await startDashboard({
    groupId: 'idle',
    read: async () => ({ groupId: 'idle', cursor: ++calls })
  });
  cleanup.push(board.close);
  await new Promise((r) => setTimeout(r, 550));
  expect(calls).toBe(1);
  const url = new URL(board.url);
  const response = await fetch(url.origin + '/snapshot', {
    headers: { Authorization: 'Bearer ' + url.hash.slice(1) }
  });
  expect(response.status).toBe(200);
  expect(calls).toBe(2);
});

it('projects bounded task timing and resource holds without diagnostic bodies', () => {
  const view = projectDashboard({
    groupId: 'g',
    tasks: [
      {
        slot: 'a',
        createdAt: '2026-12-18T00:00:00Z',
        resourceWait: {
          since: '2026-12-18T00:01:00Z',
          operation: 'claim',
          pressure: 'warning',
          diagnostic: 'SECRET'
        }
      }
    ]
  });
  expect(view.tasks[0]).toMatchObject({
    createdAt: '2026-12-18T00:00:00Z',
    resourceWait: { since: '2026-12-18T00:01:00Z', operation: 'claim', pressure: 'warning' }
  });
  expect(JSON.stringify(view)).not.toContain('SECRET');
});

it('projects coordination health without exposing channel secrets', () => {
  const view = projectDashboard({
    coordination: {
      pendingEvents: 2,
      wakeCount: 1,
      status: 'submitted',
      listenerUntil: '2026-12-18T12:00:00Z',
      socket: '/SECRET',
      token: 'SECRET',
      hookEnabled: true
    }
  });
  expect(view.coordination).toMatchObject({
    pendingEvents: 2,
    wakeCount: 1,
    status: 'submitted',
    hookEnabled: true
  });
  expect(JSON.stringify(view)).not.toContain('SECRET');
});

it('distinguishes resource waiting from a failed result', async () => {
  const { presentTask, nextAction } = await import('../src/dashboard/presentation.js');
  expect(presentTask({ phase: 'waiting_resource' })).toMatchObject({
    color: 'waiting',
    step: '等待资源恢复'
  });
  expect(nextAction({ tasks: [{ phase: 'waiting_resource' }] })).toContain('稳定恢复');
});

it('resumes collection for observers and pauses after the last stream disconnects', async () => {
  let calls = 0;
  const board = await startDashboard({
    groupId: 'g',
    read: async () => ({ groupId: 'g', cursor: ++calls })
  });
  cleanup.push(board.close);
  const url = new URL(board.url);
  const headers = { Authorization: 'Bearer ' + url.hash.slice(1) };
  const first = await fetch(url.origin + '/events', { headers });
  const reader = first.body!.getReader();
  await reader.read();
  await new Promise((r) => setTimeout(r, 300));
  expect(calls).toBeGreaterThan(1);
  await reader.cancel();
  await new Promise((r) => setTimeout(r, 300));
  const stopped = calls;
  await new Promise((r) => setTimeout(r, 300));
  expect(calls).toBe(stopped);
  const next = await fetch(url.origin + '/events', { headers });
  const nextReader = next.body!.getReader();
  await nextReader.read();
  await new Promise((r) => setTimeout(r, 30));
  expect(calls).toBeGreaterThan(stopped);
  await nextReader.cancel();
});

it('projects listener channel identity and recovered resource readiness', () => {
  const view = projectDashboard({
    coordination: { listenerKind: 'host' },
    tasks: [{ resourceReady: true }]
  });
  expect(view.coordination).toMatchObject({ listenerKind: 'host' });
  expect(view.tasks[0]).toMatchObject({ resourceReady: true });
});
it('publishes changed coordination without a task cursor change', async () => {
  let phase = 'submitted';
  const board = await startDashboard({
    groupId: 'g',
    read: async () => ({ groupId: 'g', cursor: 1, coordination: { status: phase } })
  });
  cleanup.push(board.close);
  const url = new URL(board.url),
    reader = (
      await fetch(url.origin + '/events', {
        headers: { Authorization: 'Bearer ' + url.hash.slice(1) }
      })
    ).body!.getReader();
  await reader.read();
  phase = 'claimed';
  const part = await Promise.race([
    reader.read(),
    new Promise<never>((_, reject) => setTimeout(() => reject(Error('No health update')), 1000))
  ]);
  expect(new TextDecoder().decode(part.value)).toContain('"status":"claimed"');
  await reader.cancel();
});

it('freezes finished duration and distinguishes original-host waiting from pushed wakes', async () => {
  const { elapsedLabel, listenerLabel } = await import('../src/dashboard/presentation.js');
  expect(
    elapsedLabel('2026-12-18T00:00:00Z', '2026-12-18T00:01:05Z', Date.parse('2026-12-18T05:00:00Z'))
  ).toBe('1 分 5 秒');
  expect(elapsedLabel('2026-12-18T00:00:00Z', undefined, Date.parse('2026-12-18T00:02:00Z'))).toBe(
    '2 分 0 秒'
  );
  expect(listenerLabel('host', '2026-12-18T01:00:00Z', Date.parse('2026-12-18T00:00:00Z'))).toBe(
    '原会话工具等待 · 在线'
  );
  expect(
    listenerLabel('wake', '2026-12-18T01:00:00Z', Date.parse('2026-12-18T02:00:00Z'))
  ).toContain('已到期');
});

it('expires a listener in the health projection without changing the event cursor', () => {
  const before = projectDashboard({
    cursor: 3,
    coordination: { listenerUntil: new Date(Date.now() + 60000).toISOString() }
  });
  const after = projectDashboard({
    cursor: 3,
    coordination: { listenerUntil: new Date(Date.now() - 60000).toISOString() }
  });
  expect(before.coordination.listenerActive).toBe(true);
  expect(after.coordination.listenerActive).toBe(false);
  expect(after.cursor).toBe(before.cursor);
});

it('ticks live clocks without rebuilding task cards and freezes terminal clocks', async () => {
  const { dashboardDocument } = await import('../src/dashboard/page.js');
  const { runInNewContext } = await import('node:vm');
  class Element {
    textContent = '';
    className = '';
    id = '';
    hidden = false;
    open = false;
    dataset: Record<string, string> = {};
    children: Element[] = [];
    append(...children: Element[]) {
      this.children.push(...children);
    }
    replaceChildren(...children: Element[]) {
      this.children = children;
    }
    get firstElementChild() {
      return this.children[0];
    }
    querySelector(selector: string): Element | undefined {
      return this.querySelectorAll(selector)[0];
    }
    querySelectorAll(selector: string): Element[] {
      return this.children.flatMap((c) => [
        ...((selector === 'strong' && c.tag === 'strong') ||
        (selector === '[data-clock-from]' && c.dataset.clockFrom) ||
        (selector === 'details[open]' && c.tag === 'details' && c.open)
          ? [c]
          : []),
        ...c.querySelectorAll(selector)
      ]);
    }
    setAttribute() {}
    constructor(public tag = 'div') {}
  }
  const roots = new Map(
    [
      'connection',
      'name',
      'sync',
      'summary',
      'next',
      'health',
      'tasks',
      'empty',
      'events',
      'copy',
      'copy-status',
      'toggle'
    ].map((id) => [id, new Element()])
  );
  const document = {
    createElement: (tag: string) => new Element(tag),
    getElementById: (id: string) =>
      roots.get(id) ??
      [...roots.values()]
        .flatMap((e) => e.children.flatMap((c) => [c, ...c.children]))
        .find((e) => e.id === id),
    querySelectorAll: (selector: string) =>
      [...roots.values()].flatMap((e) => e.querySelectorAll(selector))
  };
  let tick = () => {};
  const context = {
    document,
    location: { hash: '', pathname: '/' },
    history: { replaceState() {} },
    setInterval: (fn: () => void) => {
      tick = fn;
      return 1;
    },
    sessionStorage: { getItem: () => '' }
  };
  const script = dashboardDocument()
    .split('<script>')[1]!
    .split('</script>')[0]!
    .replace('if(token)connect();else', 'globalThis.renderTest=render;if(token)connect();else');
  const sandbox = runInNewContext(script + ';globalThis', context) as {
    renderTest: (g: unknown) => void;
  };
  const now = Date.now();
  const g = projectDashboard({
    groupId: 'g',
    tasks: [
      { slot: 'a', phase: 'running', createdAt: new Date(now - 10000).toISOString() },
      {
        slot: 'b',
        phase: 'accepted',
        workReported: true,
        finishedAt: new Date(now - 40000).toISOString(),
        hook: { kind: 'stop', idle: null },
        createdAt: new Date(now - 100000).toISOString(),
        updatedAt: new Date(now - 35000).toISOString()
      }
    ]
  });
  sandbox.renderTest(g);
  const card = roots.get('tasks')!.children[0];
  tick();
  expect(roots.get('tasks')!.children[0]).toBe(card);
  expect(roots.get('tasks')!.children[1]!.querySelector('[data-clock-from]')!.textContent).toBe(
    '1 分 5 秒'
  );
  sandbox.renderTest({ ...g, coordination: { ...g.coordination, status: 'claimed' } });
  expect(roots.get('tasks')!.children[0]).toBe(card);
  sandbox.renderTest({
    ...g,
    tasks: [g.tasks[1]],
    coordination: { ...g.coordination, status: 'idle', pendingEvents: 0 }
  });
  tick();
  expect(roots.get('next')!.textContent).toBe('全部任务已验收。');
  expect(roots.get('health')!.querySelector('strong')!.textContent).toBe('任务已结束');
  expect(roots.get('health')!.querySelector('strong')!.className).not.toBe('error');
  const taskContent = JSON.stringify(roots.get('tasks'));
  expect(taskContent).not.toContain('停止状态待核对');
  expect(taskContent).not.toContain('等待停止状态核对');
  expect(taskContent).toContain('完成回报与 Stop 已匹配');
  const html = dashboardDocument();
  expect(html.indexOf('id="tasks"')).toBeLessThan(html.indexOf('id="health"'));
});

it('projects quiet execution and queue receipt separately from coordinator pickup without leaking control bindings', () => {
  const view = projectDashboard({
    quietMode: true,
    completionPolicy: 'all-complete',
    coordination: {
      transport: 'codex-queue',
      status: 'queued',
      notificationId: 'SECRET',
      queueId: 'SECRET'
    },
    tasks: [
      {
        slot: 'z',
        transport: 'zcode-mcp',
        simulated: true,
        startedAt: '2026-12-18T01:00:00Z',
        finishedAt: '2026-12-18T01:02:00Z',
        workerToken: 'SECRET',
        verificationWait: true
      }
    ]
  });
  expect(view).toMatchObject({
    quietMode: true,
    completionPolicy: 'all-complete',
    coordination: { transport: 'codex-queue', status: 'queued' },
    tasks: [
      {
        transport: 'zcode-mcp',
        simulated: true,
        verificationWait: true,
        startedAt: '2026-12-18T01:00:00Z'
      }
    ]
  });
  expect(JSON.stringify(view)).not.toContain('SECRET');
});

it('computes observed concurrency from execution intervals and leaves missing evidence unknown', async () => {
  const { executionSummary } = await import('../src/dashboard/presentation.js');
  const tasks = [
    { startedAt: '2026-12-18T01:00:00Z', finishedAt: '2026-12-18T01:02:00Z' },
    { startedAt: '2026-12-18T01:01:00Z', finishedAt: '2026-12-18T01:03:00Z' }
  ];
  expect(executionSummary(tasks)).toMatchObject({ overlapMs: 60000, peak: 2, observed: true });
  expect(executionSummary([{ phase: 'running' }])).toMatchObject({ overlapMs: 0, observed: false });
  expect(executionSummary([{ startedAt: 'bad', finishedAt: 'bad' }])).toMatchObject({
    observed: false
  });
});

it('publishes a transport or simulation change even when the task cursor is unchanged', async () => {
  let simulated = false;
  const board = await startDashboard({
    groupId: 'quiet',
    read: async () => ({
      groupId: 'quiet',
      cursor: 1,
      quietMode: true,
      tasks: [{ slot: 'z', simulated }]
    })
  });
  cleanup.push(board.close);
  const url = new URL(board.url);
  const stream = await fetch(url.origin + '/events', {
    headers: { Authorization: 'Bearer ' + url.hash.slice(1) }
  });
  const reader = stream.body!.getReader();
  await reader.read();
  simulated = true;
  let text = '';
  const result = await Promise.race([
    (async () => {
      while (!text.includes('"simulated":true')) {
        const value = await reader.read();
        if (value.done) return false;
        text += new TextDecoder().decode(value.value);
      }
      return true;
    })(),
    new Promise((resolve) => setTimeout(() => resolve(false), 900))
  ]);
  await reader.cancel();
  expect(result).toBe(true);
});

it('keeps all-complete groups waiting until peers finish and distinguishes queue pickup from review', async () => {
  const { nextAction, presentTask } = await import('../src/dashboard/presentation.js');
  const group = {
    quietMode: true,
    completionPolicy: 'all-complete',
    tasks: [{ phase: 'review' }, { phase: 'running' }]
  };
  expect(nextAction(group)).toContain('等待其他执行端');
  expect(nextAction({ ...group, coordination: { status: 'queued' } })).toContain('已入队');
  expect(nextAction({ ...group, coordination: { status: 'claimed' } })).toContain('原会话已接手');
  expect(nextAction({ ...group, coordination: { status: 'unknown' } })).toContain('投递结果未知');
  expect(nextAction({ ...group, coordination: { status: 'overdue' } })).toContain('超时');
  expect(presentTask({ phase: 'ready', transport: 'zcode-mcp' }).next).toContain('后台领取');
  expect(presentTask({ phase: 'queued', transport: 'antigravity-sidecar' }).next).toContain('后台');
  expect(
    nextAction({ quietMode: true, tasks: [{ phase: 'accepted' }, { phase: 'cancelled' }] })
  ).toContain('取消');
});

it('excludes permission pauses and merges a single worker overlapping intervals', async () => {
  const { executionSummary } = await import('../src/dashboard/presentation.js');
  const at = (n: number) => new Date(n * 60000).toISOString();
  const result = executionSummary([
    {
      executionIntervals: [
        { start: at(0), end: at(1) },
        { start: at(4), end: at(5) }
      ]
    },
    {
      executionIntervals: [
        { start: at(2), end: at(3) },
        { start: at(2.5), end: at(3.5) }
      ]
    }
  ]);
  expect(result).toMatchObject({ peak: 1, overlapMs: 0, complete: true });
  expect(
    executionSummary([{ startedAt: at(0), finishedAt: at(5), executionIntervals: [] }])
  ).toMatchObject({ observed: false, complete: false });
  expect(
    executionSummary([
      { executionIntervals: [{ start: at(0), end: at(1) }], executionIncomplete: true }
    ])
  ).toMatchObject({ complete: false });
});
it('projects execution segments and pending feedback without exposing other fields', () => {
  const result = projectDashboard({
    tasks: [
      {
        executionIntervals: [
          { start: '2026-01-01T00:00:00Z', end: '2026-01-01T00:01:00Z', secret: 'PRIVATE' }
        ],
        feedbackPending: true,
        feedbackOverdue: true,
        executionIncomplete: true
      }
    ]
  });
  expect(result.tasks[0]).toMatchObject({
    executionIntervals: [{ start: '2026-01-01T00:00:00Z', end: '2026-01-01T00:01:00Z' }],
    feedbackPending: true,
    feedbackOverdue: true,
    executionIncomplete: true
  });
  expect(JSON.stringify(result)).not.toContain('PRIVATE');
});

it('reports active time without counting blocked gaps and explains feedback waiting', async () => {
  const { executionSummary, presentTask, nextAction } =
    await import('../src/dashboard/presentation.js');
  const at = (n: number) => new Date(n * 60000).toISOString();
  expect(
    executionSummary([
      {
        executionIntervals: [
          { start: at(0), end: at(1) },
          { start: at(4), end: at(5) }
        ]
      }
    ])
  ).toMatchObject({ elapsedMs: 120000 });
  expect(presentTask({ phase: 'stopped', feedbackPending: true }).next).toContain('纠偏');
  expect(nextAction({ tasks: [{ phase: 'stopped', feedbackOverdue: true }] })).toContain(
    '恢复后台等待'
  );
});
it('keeps legacy elapsed estimates explicitly incomplete', async () => {
  const { executionSummary } = await import('../src/dashboard/presentation.js');
  expect(
    executionSummary([{ startedAt: '2026-01-01T00:00:00Z', finishedAt: '2026-01-01T00:01:00Z' }])
  ).toMatchObject({ complete: false, elapsedMs: 60000 });
});

it('keeps the final cancellation notice visible until Codex finishes the decision', async () => {
  const { nextAction } = await import('../src/dashboard/presentation.js');
  const view = (status: string) =>
    nextAction({
      quietMode: true,
      tasks: [{ phase: 'cancelled', cancelling: true }],
      coordination: { status }
    });
  expect(view('waiting')).toContain('待处理');
  expect(view('queued')).toContain('等待 Codex');
  expect(view('claimed')).toContain('本轮决策');
  expect(view('completed')).toContain('未计入验收');
});
