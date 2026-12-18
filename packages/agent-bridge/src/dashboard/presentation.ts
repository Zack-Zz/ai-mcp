type Task = {
  phase?: string;
  engine?: string;
  transport?: string;
  hook?: { kind?: string } | null;
  cancelling?: boolean;
  feedbackPending?: boolean;
  feedbackOverdue?: boolean;
  dependsOn?: string[];
};
export function presentTask(task: Task) {
  const names: Record<string, string> = {
    zcode: 'ZCode',
    antigravity: 'Antigravity',
    codex: 'Codex'
  };
  const states: Record<string, [string, string, string]> = {
    waiting_resource: ['waiting', '等待资源恢复', 'Bridge 本地检查资源，稳定恢复后继续原任务'],
    pending: ['waiting', '确认项目', '等待只读确认与正式派发'],
    ready: ['waiting', '准备派发', '等待领取正式开发动作'],
    claimed: ['working', '派发消息', '核对完整草稿并回读送达标记'],
    sent: ['working', '等待执行', '消息已送达，等待执行端开始'],
    queued: ['waiting', '等待执行', '等待原会话消费已排队消息'],
    running: ['working', '执行任务', '等待关键结果或阻塞回报'],
    yielded: ['waiting', '等待输入', '用户操作结束后重新核对目标'],
    blocked: ['attention', '需要处理', '核对阻塞原因及允许的下一步'],
    unknown: ['attention', '需要核实', '核对原会话、队列及后台工具'],
    stopped: ['reviewing', '准备验证', '原轮次已停止，等待登记验证'],
    verifying: ['working', '验证交付', '等待已登记验证结束'],
    review: ['reviewing', '等待验收', '核对交付与验收条件'],
    failed: ['attention', '需要纠偏', '按失败用例返回原会话修复'],
    accepted: ['finished', '验收完成', '本项交付已验收'],
    cancelled: ['waiting', '已取消', '本项不再执行']
  };
  const [color, step, next] = states[task.phase ?? ''] ?? [
    'attention',
    '状态待核实',
    '重新核对原任务状态'
  ];
  const background = !!task.transport && task.transport !== 'desktop-ui';
  const backgroundNext = background
    ? (
        {
          pending: '等待后台执行端登记与领取',
          ready: '等待执行端后台领取完整任务',
          claimed: '正在向绑定会话后台派发',
          queued: '等待后台执行端开始任务',
          sent: '已送达后台会话，等待执行开始'
        } as Record<string, string>
      )[task.phase ?? '']
    : undefined;
  return {
    engine: names[task.engine ?? ''] ?? task.engine ?? '执行端',
    color,
    step,
    next:
      task.phase === 'accepted' || task.phase === 'cancelled'
        ? next
        : task.feedbackPending
          ? task.feedbackOverdue
            ? '纠偏尚未领取，请在原会话恢复后台等待'
            : '等待原会话领取纠偏任务'
          : task.cancelling
            ? '正在核对原轮次停止与取消结果'
            : task.hook &&
                ['stop', 'error', 'cancelled', 'permission'].includes(task.hook.kind ?? '') &&
                ['running', 'sent', 'queued', 'claimed'].includes(task.phase ?? '')
              ? '已收到 Hook，等待核对原轮次状态'
              : (backgroundNext ?? next)
  };
}
export function nextAction(group: {
  tasks: Task[];
  quietMode?: boolean | null;
  completionPolicy?: string;
  coordination?: { status?: string; needsReconciliation?: boolean };
  recoveryOnly?: boolean;
  memoryPressure?: string;
}) {
  if (group.recoveryOnly) return '配置发生变化，先核对原执行状态，再决定恢复方式。';
  const tasks = group.tasks;
  if (!tasks.length) return '等待登记本组任务。';
  if (group.coordination?.needsReconciliation)
    return '请在 Codex 原会话核对原通知和队列。确认投递进程已停止并取得用户确认后，再恢复这条通知。';
  if (group.quietMode && group.coordination?.status === 'unknown')
    return '投递结果未知，核对原会话与持久化通知，勿重新派单。';
  if (group.quietMode && group.coordination?.status === 'overdue')
    return '协调处理超时，核对原会话是否接手并恢复未完成决策。';
  const active = tasks.filter((t) => !['accepted', 'cancelled'].includes(t.phase ?? ''));
  if (active.some((t) => t.feedbackOverdue))
    return '纠偏任务尚未领取，请让原执行会话恢复后台等待。';
  if (active.some((t) => t.cancelling)) return '核对取消中的轮次、待发消息和后台工具。';
  if (
    tasks.some(
      (t) =>
        ['blocked', 'unknown', 'failed'].includes(t.phase ?? '') ||
        (['running', 'sent', 'queued', 'claimed'].includes(t.phase ?? '') &&
          ['error', 'permission', 'cancelled'].includes(t.hook?.kind ?? ''))
    )
  )
    return '存在阻塞或异常，需要协调者核对。';
  if (
    !group.quietMode &&
    tasks.some(
      (t) =>
        t.hook?.kind === 'stop' && ['running', 'sent', 'queued', 'claimed'].includes(t.phase ?? '')
    )
  )
    return '已收到候选结束回报，需要核对会话、队列和工具。';
  if (!active.length) {
    const state = group.coordination?.status;
    if (state === 'waiting') return '执行已结束，原会话还有待处理的事件。';
    if (state === 'dispatching') return '执行已结束，正在投递最后一批通知。';
    if (state === 'queued' || state === 'submitted')
      return '执行已结束，等待 Codex 原会话接手最后一批通知。';
    if (state === 'claimed') return 'Codex 原会话已接手，等待结束本轮决策。';
    return tasks.every((t) => t.phase === 'accepted')
      ? '全部任务已验收。'
      : '任务组已结束，取消的任务未计入验收。';
  }
  if (group.quietMode && group.coordination?.status === 'queued')
    return '完成通知已入队，等待 Codex 原会话接手。';
  if (group.quietMode && group.coordination?.status === 'claimed')
    return 'Codex 原会话已接手，正在核对成果与统一验收。';
  if (group.quietMode && group.coordination?.status === 'dispatching')
    return '正在投递完成通知，尚未确认入队或原会话接手。';
  if (
    ['warning', 'critical'].includes(group.memoryPressure ?? '') &&
    tasks.some((t) => ['ready', 'stopped', 'failed'].includes(t.phase ?? ''))
  )
    return '内存压力较高，已暂停新的开发、纠偏和验证。原会话保留，恢复后再领取。';
  if (tasks.some((t) => t.phase === 'waiting_resource'))
    return '任务正在等待资源，Bridge 本地检查并在稳定恢复后继续。';
  if (
    group.quietMode &&
    group.completionPolicy === 'all-complete' &&
    tasks.some((t) => t.phase === 'review') &&
    tasks.some((t) => !['review', 'accepted', 'cancelled'].includes(t.phase ?? ''))
  )
    return '部分成果已通过独立验证，等待其他执行端完成后统一验收。';
  if (group.quietMode && tasks.some((t) => ['ready', 'pending', 'claimed'].includes(t.phase ?? '')))
    return '等待后台执行端领取与运行，不占用桌面焦点。';
  if (tasks.some((t) => t.phase === 'review')) return '已有结果待验收，核对本轮交付与共享约定。';
  if (tasks.some((t) => t.phase === 'verifying')) return '登记验证正在运行，等待完整结果。';
  if (tasks.some((t) => ['pending', 'ready', 'claimed'].includes(t.phase ?? '')))
    return '部分任务尚未正式派发，先确认目标项目与会话。';
  if (tasks.some((t) => t.phase === 'stopped')) return '原轮次已停止，可以安排登记验证。';
  return '执行端正在处理任务，Bridge 等待关键事件。';
}

/** Pure helpers also embedded in the local panel. */
export function elapsedLabel(from: string, until?: string, now = Date.now()) {
  const end = until ? Date.parse(until) : now;
  const ms = end - Date.parse(from);
  return Number.isFinite(ms) && ms >= 0
    ? Math.floor(ms / 60000) + ' 分 ' + (Math.floor(ms / 1000) % 60) + ' 秒'
    : '未记录';
}
export function listenerLabel(kind: string, until: string, now = Date.now()) {
  const name = kind === 'host' ? '原会话工具等待' : kind === 'wake' ? '外部推送监听' : '协调监听';
  return name + (Date.parse(until) > now ? ' · 在线' : ' · 未连接或已到期');
}

/** Count only explicitly recorded execution intervals. Activity hints are not execution evidence. */
export function executionSummary(
  tasks: {
    startedAt?: string;
    finishedAt?: string;
    phase?: string;
    executionIntervals?: { start: string; end?: string }[];
    executionIncomplete?: boolean;
  }[],
  now = Date.now()
) {
  const points: [number, number][] = [];
  let elapsedMs = 0;
  let observed = 0,
    complete = tasks.length > 0;
  for (const task of tasks) {
    const explicit = Array.isArray(task.executionIntervals);
    if (!explicit) complete = false;
    const intervals = explicit
      ? task.executionIntervals!
      : [{ start: task.startedAt ?? '', end: task.finishedAt }];
    const ranges: [number, number][] = [];
    for (const interval of intervals) {
      const start = Date.parse(interval.start);
      const end = interval.end ? Date.parse(interval.end) : task.phase === 'running' ? now : NaN;
      if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) {
        complete = false;
        continue;
      }
      if (end > start) ranges.push([start, end]);
    }
    ranges.sort((a, b) => a[0] - b[0]);
    const merged: [number, number][] = [];
    for (const range of ranges) {
      const prior = merged.at(-1);
      if (prior && range[0] <= prior[1]) prior[1] = Math.max(prior[1], range[1]);
      else merged.push([...range]);
    }
    if (!merged.length) {
      complete = false;
      continue;
    }
    observed++;
    if (task.executionIncomplete) complete = false;
    for (const [start, end] of merged) {
      elapsedMs += end - start;
      points.push([start, 1], [end, -1]);
    }
  }
  points.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  let previous = points[0]?.[0] ?? 0,
    active = 0,
    peak = 0,
    overlapMs = 0;
  for (const [at, change] of points) {
    if (active > 1) overlapMs += at - previous;
    active += change;
    peak = Math.max(peak, active);
    previous = at;
  }
  return { peak, overlapMs, elapsedMs, observed: observed > 0, complete };
}
