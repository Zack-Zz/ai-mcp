type Row = Record<string, unknown>;
const object = (value: unknown): Row =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Row) : {};
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value.slice(0, 256) : []);
const label = (value: unknown, limit = 180) =>
  typeof value === 'string' ? value.slice(0, limit) : '';
const identifier = (value: unknown) =>
  typeof value === 'string' && /^[a-zA-Z0-9_.:-]{1,128}$/.test(value) ? value : '';
export function projectDashboard(value: unknown) {
  const group = object(value);
  return {
    groupId: identifier(group.groupId),
    cursor:
      typeof group.cursor === 'number' && Number.isSafeInteger(group.cursor) ? group.cursor : 0,
    recoveryOnly: group.recoveryOnly === true,
    quietMode: typeof group.quietMode === 'boolean' ? group.quietMode : null,
    completionPolicy: ['all-complete', 'dependency-ready', 'exception-only'].includes(
      identifier(group.completionPolicy)
    )
      ? identifier(group.completionPolicy)
      : '',

    memoryPressure: ['normal', 'warning', 'critical'].includes(identifier(group.memoryPressure))
      ? identifier(group.memoryPressure)
      : 'unknown',
    syncedAt: new Date().toISOString(),
    coordination: (() => {
      const c = object(group.coordination);
      const count = (v: unknown) =>
        typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : null;
      return {
        transport: ['codex-queue', 'app-server', 'host'].includes(identifier(c.transport))
          ? identifier(c.transport)
          : '',
        needsReconciliation: c.needsReconciliation === true,
        lastResolution: ['received', 'not-sent', 'discarded'].includes(identifier(c.lastResolution))
          ? identifier(c.lastResolution)
          : '',
        lastReconciledAt: label(c.lastReconciledAt, 40),
        queueCount: count(c.queueCount),
        lastQueuedAt: label(c.lastQueuedAt, 40),
        pendingEvents: count(c.pendingEvents),
        wakeCount: count(c.wakeCount),
        listenerUntil: label(c.listenerUntil, 40),
        listenerActive: Date.parse(label(c.listenerUntil, 40)) > Date.now(),
        listenerKind: ['host', 'wake'].includes(identifier(c.listenerKind))
          ? identifier(c.listenerKind)
          : '',
        lastWakeAt: label(c.lastWakeAt, 40),
        lastAckAt: label(c.lastAckAt, 40),
        hookEnabled: c.hookEnabled === true,
        status: [
          'queued',
          'completed',
          'idle',
          'dispatching',
          'submitted',
          'unknown',
          'claimed',
          'overdue',
          'waiting'
        ].includes(identifier(c.status))
          ? identifier(c.status)
          : 'unknown'
      };
    })(),
    tasks: list(group.tasks).map((value) => {
      const task = object(value),
        delivery = object(task.delivery),
        hook = object(task.hook);
      return {
        transport: ['zcode-mcp', 'antigravity-sidecar', 'zcode-remote', 'desktop-ui'].includes(
          identifier(task.transport)
        )
          ? identifier(task.transport)
          : '',
        simulated: task.simulated === true,
        ...(Array.isArray(task.executionIntervals)
          ? {
              executionIntervals: task.executionIntervals.slice(0, 256).map((v: unknown) => ({
                start: label(object(v).start, 40),
                ...(typeof object(v).end === 'string' ? { end: label(object(v).end, 40) } : {})
              }))
            }
          : {}),
        executionIncomplete:
          task.executionIncomplete === true ||
          (Array.isArray(task.executionIntervals) && task.executionIntervals.length > 256),
        feedbackPending: task.feedbackPending === true,
        feedbackOverdue: task.feedbackOverdue === true,
        startedAt: label(task.startedAt, 40),
        finishedAt: label(task.finishedAt, 40),
        verificationWait: task.verificationWait === true,
        workReported: task.workReported === true,
        slot: identifier(task.slot),
        title: label(task.title || task.slot),
        engine: identifier(task.engine),
        projectId: identifier(task.projectId),
        phase: identifier(task.phase),
        dependsOn: list(task.dependsOn).map(identifier),
        acceptanceCriteria: list(task.acceptanceCriteria).map((v) => label(v, 400)),
        updatedAt: label(task.updatedAt, 40),
        createdAt: label(task.createdAt, 40),
        resourceWaitMs:
          typeof task.resourceWaitMs === 'number' && task.resourceWaitMs >= 0
            ? task.resourceWaitMs
            : 0,
        resourceWait: task.resourceWait
          ? {
              since: label(object(task.resourceWait).since, 40),
              operation: identifier(object(task.resourceWait).operation),
              pressure: identifier(object(task.resourceWait).pressure)
            }
          : null,
        resourceReady: task.resourceReady === true,
        cancelling: task.cancelling === true,
        issues: list(task.issues).map((value) => {
          const issue = object(value);
          return {
            issueId: identifier(issue.issueId),
            sent: issue.sent === true,
            applied: issue.applied === true
          };
        }),
        changedFiles: Array.isArray(delivery.changed) ? delivery.changed.length : null,
        verifications: list(delivery.verifications).map((value) => {
          const v = object(value);
          return {
            id: identifier(v.id),
            exitCode: typeof v.exitCode === 'number' ? v.exitCode : null,
            durationMs: typeof v.durationMs === 'number' ? v.durationMs : null
          };
        }),
        hook: Object.keys(hook).length
          ? {
              kind: identifier(hook.kind),
              reason: identifier(hook.reason),
              idle: typeof hook.idle === 'boolean' ? hook.idle : null,
              at: label(hook.at, 40)
            }
          : null
      };
    }),
    events: list(group.events).map((value) => {
      const e = object(value);
      return {
        cursor: typeof e.cursor === 'number' && Number.isSafeInteger(e.cursor) ? e.cursor : 0,
        time: label(e.time, 40),
        slot: identifier(e.slot),
        phase: identifier(e.phase),
        reason: identifier(e.reason)
      };
    })
  };
}
