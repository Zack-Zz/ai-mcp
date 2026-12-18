import { boardStyles } from './styles.js';
import {
  presentTask,
  nextAction,
  elapsedLabel,
  listenerLabel,
  executionSummary
} from './presentation.js';
export function dashboardDocument() {
  return `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="icon" href="data:,"><title>Agent Bridge · 任务分配</title><style>${boardStyles}</style>
<main><header><svg viewBox="0 0 36 36" aria-hidden="true"><rect width="36" height="36" rx="9" fill="#12243a"/><path d="M18 3Q20 9 25 11Q20 13 18 19Q16 13 11 11Q16 9 18 3" fill="#70edc9"/><path d="M10 21Q11 25 15 26Q11 27 10 31Q9 27 5 26Q9 25 10 21" fill="#53caff"/><path d="M26 21Q27 25 31 26Q27 27 26 31Q25 27 21 26Q25 25 26 21" fill="#b4a2ff"/><path d="M16 17L10 22M20 17L26 22" stroke="#70edc9" stroke-width="2"/></svg>Agent Bridge<span id="connection">正在连接</span></header><h1 id="name">任务分配</h1>
<div class="status"><small>只读观察</small><small id="sync"></small></div>
<div class="summary" id="summary"></div>
<div class="lead"><strong>Codex · 协调者</strong><div id="next">正在取得任务状态</div></div>
<div class="grid" id="tasks"></div><p id="empty" hidden>此任务组暂无任务。</p>
<details class="diagnostics"><summary>协调通道与通知记录</summary>
<section class="health" id="health" aria-label="协调健康状态"></section></details>
<section class="tools"><button id="copy" type="button">复制只读状态查询指令</button><small id="copy-status" role="status"></small></section>
<section class="log">
<div class="row"><h2>最近事件</h2><button id="toggle" type="button" aria-expanded="true">收起</button></div><ol id="events"></ol></section>
<footer>状态来自 Agent Bridge。候选停止仍需确认，测试通过后由协调者验收。关闭此页面不影响执行中的任务。</footer></main>
<script>
(()=>{
const el=id=>document.getElementById(id),key='agent-bridge-observer';
let token=location.hash.slice(1);
try{if(/^[a-f0-9]{64}$/.test(token))sessionStorage.setItem(key,token);else if(!token)token=sessionStorage.getItem(key)||''}catch{/* Restricted browser profile. Use the incoming fragment once. */}
history.replaceState(null,'',location.pathname);
const presentTask=${presentTask.toString()};
const nextAction=${nextAction.toString()};
const elapsedLabel=${elapsedLabel.toString()};
const listenerLabel=${listenerLabel.toString()};
const executionSummary=${executionSummary.toString()};
const phases = {
  waiting_resource: '等待资源',
  pending: '等待派发',
  ready: '已准备',
  claimed: '派发中',
  yielded: '已让出输入',
  sent: '已送达',
  queued: '已排队',
  running: '执行中',
  blocked: '受阻',
  unknown: '状态待核实',
  stopped: '原轮次已停止',
  cancelled: '已取消',
  verifying: '验证中',
  review: '待验收',
  failed: '验证失败',
  accepted: '已验收'
};
const hookReasons = {
  NO_TOOL_CALL: '本轮自然结束',
  ERROR: '执行报错',
  USER_CANCELED: '用户取消',
  MAX_TOKEN_BUDGET_EXCEEDED: '模型额度已达上限',
  MAX_INVOCATIONS: '模型调用次数已达上限',
  MAX_FORCED_INVOCATIONS: '续跑次数已达上限',
  TERMINAL_STEP_TYPE: '执行流程结束',
  TERMINAL_CUSTOM_HOOK: 'Hook 结束了执行',
  INJECTED_RESPONSE: '注入回报后结束',
  OTHER: '未知停止原因'
};
const reasons = {
  'worker-claim': '后台执行端领取完整任务',
  'worker-running': '执行端报告正在执行',
  'worker-finished': '执行端已报完成，等待结束回报',
  'worker-unknown': '后台执行状态未知',
  'worker-blocked': '后台执行受阻',
  'worker-ready': '执行端已连接',
  'worker-started': '后台任务开始',
  'worker-result': '执行端交付结果',
  'queue-submitted': '唤醒已入队',
  'coordinator-claimed': 'Codex 原会话已接手',
  'verification-wait': '等待验证资源',
  'resource-hold': '资源不足，暂缓执行',
  'resource-ready': '资源稳定恢复',
  'resource-delayed': '资源等待较久，需要协调者核对',
  'hook-submitted': '客户端已接收指令',
  'finish-decision': '协调者完成本轮处理',
  'reconcile-notice':'核对 Queue 通知',
  delivery: '更新唤醒通知',
  'workspace-ready': '工作区准备完成',
  'hook-stop': '收到结束候选',
  'hook-error': '客户端异常',
  'hook-busy': '仍有后台任务',
  'hook-cancelled': '客户端取消',
  'hook-permission': '需要权限',
  ack: '协调者已接收回报',
  verification: '验证结束',
  create: '创建任务组',
  claim: '领取界面动作',
  sent: '消息已送达',
  feedback: '下发纠偏',
  cancel: '请求取消',
  'hook-report': '收到 Hook',
  'workspace-activity': '文件活动',
  report: '执行回报',
  recovery: '服务恢复',
  'activity-checkpoint': '活动记录',
  hook: '收到 Hook',
  'hook-received': '收到 Hook',
  verify: '更新验证',
  review: '验收更新'
};
const node = (tag, text, cls) => {
  const e = document.createElement(tag);
  e.textContent = text;
  if (cls) e.className = cls;
  return e;
};
const stamp = (x) => {
  const d = new Date(x);
  return Number.isNaN(d.valueOf())
    ? '—'
    : d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
};
const executionTime=t=>{
 const result=executionSummary([t]);
 return result.observed?'有效执行 '+Math.floor(result.elapsedMs/60000)+' 分 '+Math.floor(result.elapsedMs/1000)%60+' 秒'+(result.complete?'':' · 记录不完整'):'有效执行待记录';
};
let rows = [],
  cursor = -1,
  currentGroup = '',
  taskSignature = '',
  eventSignature = '',
  clockTimer,
  latestTasks = [];
function tick() {
  const parallel = document.getElementById('execution-overlap');
  if (parallel) {
    const measured = executionSummary(latestTasks);
    parallel.textContent = measured.observed
      ? '已观察并发 ' +
        measured.peak +
        ' · 重叠 ' +
        Math.floor(measured.overlapMs / 1000) +
        ' 秒' +
        (measured.complete ? '' : ' · 部分时间未记录')
      : '并行时间待记录';
  }

  for(const e of document.querySelectorAll('[data-execution-slot]')){
 const t=latestTasks.find(t=>t.slot===e.dataset.executionSlot);
 if(t)e.textContent=executionTime(t);
}
  for (const e of document.querySelectorAll('[data-clock-from]'))
    e.textContent = elapsedLabel(e.dataset.clockFrom, e.dataset.clockUntil || undefined);
  const e = document.getElementById('listener-health');
  if (e && e.dataset.finished !== 'true') {
    e.textContent = listenerLabel(e.dataset.kind, e.dataset.until);
    e.className = Date.parse(e.dataset.until) > Date.now() ? '' : 'error';
  }
}

function render(g) {
  latestTasks = g.tasks;
  if (!clockTimer) clockTimer = setInterval(tick, 1000);
  el('connection').textContent = '已连接 · 本机';
  el('connection').className = '';
  el('name').textContent = g.groupId;
  el('sync').textContent = '最近同步 ' + stamp(g.syncedAt);
  const count = {};
  for (const t of g.tasks)
    count[phases[t.phase] || '其他状态'] = (count[phases[t.phase] || '其他状态'] || 0) + 1;
  const memory = { normal: '正常', warning: '警告', critical: '严重', unknown: '未测得' };
  const pressure = node(
    'span',
    '内存压力 · ' + memory[g.memoryPressure],
    ['warning', 'critical'].includes(g.memoryPressure) ? 'error' : 'quiet'
  );
  const quiet = node(
    'span',
    g.quietMode === true ? '后台安静模式' : g.quietMode === false ? '桌面辅助模式' : '运行方式未登记',
    g.quietMode === true ? 'safe' : 'quiet'
  );
  const sim = g.tasks.some((t) => t.simulated) ? [node('span', '含模拟执行', 'mock')] : [];
  const concurrency = executionSummary(g.tasks);
  const parallel = node(
    'span',
    concurrency.observed
      ? '已观察并发 ' + concurrency.peak + ' · 重叠 ' + Math.floor(concurrency.overlapMs / 1000) + ' 秒'
      : '并行时间待记录'
  );
  parallel.id = 'execution-overlap';
  el('summary').replaceChildren(
    quiet,
    ...sim,
    ...Object.entries(count).map(([p, n]) => node('span', n + ' 项' + p)),
    parallel,
    pressure
  );
  el('next').textContent = nextAction(g);
  currentGroup = g.groupId;
  const co = g.coordination || {},
    health = el('health');
  const item = (title, value, warning = false) => {
    const box = node('div', '');
    box.append(node('b', title), node('strong', value, warning ? 'error' : ''));
    return box;
  };

  const finished =
    g.tasks.length > 0 &&
    g.tasks.every((t) => ['accepted', 'cancelled'].includes(t.phase)) &&
    ['idle', 'completed'].includes(co.status) &&
    co.pendingEvents === 0;
  const delivery = {
    queued: '已入队 · 等待原会话接手',
    completed: g.tasks.some((t) => t.phase === 'cancelled') ? '任务已结束' : '统一验收已完成',
    idle: '空闲',
    dispatching: '正在投递',
    submitted: '已发出 · 待接收',
    unknown: '未确认',
    claimed: '协调者处理中',
    overdue: '处理超时 · 待核对',
    waiting: '等待下一批'
  };
  health.replaceChildren(
    item(
      '协调通道',
      finished ? '任务已结束' : listenerLabel(co.listenerKind, co.listenerUntil),
      !finished && !(Date.parse(co.listenerUntil) > Date.now())
    ),
    item('通知状态', co.needsReconciliation ? '等待人工核对' : delivery[co.status] || '未知', co.status === 'overdue' || co.status === 'unknown'),
    item('待处理 / 外部唤醒', (co.pendingEvents ?? '未知') + ' / ' + (co.wakeCount ?? '未知')),
    item('Hook 接收', co.hookEnabled ? '已启用' : '未启用'),
    item(
      '唤醒方式',
      { 'codex-queue': 'Codex Queue', 'app-server': 'App Server 工具回报', host: '原会话工具等待' }[
        co.transport
      ] || '尚未登记'
    ),
    item(
      '完成通知',
      {
        'all-complete': '全部完成后通知',
        'dependency-ready': '依赖就绪后通知',
        'exception-only': '仅异常和必要依赖通知'
      }[g.completionPolicy] || '按原任务约定'
    ),
    item('已入队次数', co.queueCount ?? '未记录'),
    item('最近入队', co.lastQueuedAt ? stamp(co.lastQueuedAt) : '尚无记录'),
    item('最近唤醒', co.lastWakeAt ? stamp(co.lastWakeAt) : '尚无记录'),
    item('最近接收', co.lastAckAt ? stamp(co.lastAckAt) : '尚无记录'),
    ...(co.lastResolution ? [
      item('最近核对', {received:'原会话已接手','not-sent':'确认未发送',discarded:'已移除未送达消息'}[co.lastResolution]),
      item('核对时间',stamp(co.lastReconciledAt))
    ] : [])
  );

  const brief = node(
    'small',
    [
      co.transport === 'codex-queue' ? 'Codex Queue' : null,
      delivery[co.status],
      co.transport === 'codex-queue'
        ? '入队 ' + (co.queueCount ?? '—') + ' · 接手 ' + (co.wakeCount ?? '—')
        : null
    ]
      .filter(Boolean)
      .join('  /  ')
  );
  el('next').append(brief);
  const listenerNode = health.firstElementChild.querySelector('strong');
  listenerNode.id = 'listener-health';
  listenerNode.dataset.finished = String(finished);
  listenerNode.dataset.kind = co.listenerKind;
  listenerNode.dataset.until = co.listenerUntil;
  const signature = JSON.stringify([g.tasks, g.events.filter((e) => e.reason === 'workspace-activity')]);
  if (signature !== taskSignature) {
    taskSignature = signature;
    const expanded = new Set(
      [...el('tasks').querySelectorAll('details[open]')].map((e) => e.dataset.slot)
    );
    el('tasks').replaceChildren(
      ...g.tasks.map((t) => {
        const view = presentTask(t),
          c = node('article', '', 'task'),
          head = node('div', '', 'row');
        c.dataset.state = view.color;
        c.dataset.engine = t.engine;
        head.append(
          node('h2', view.engine, 'engine'),
          node('span', phases[t.phase] || '状态待核实', 'phase')
        );
        if (t.simulated) head.append(node('span', '模拟执行', 'badge mock'));
        c.append(
          head,
          node('div', t.title.length >= 160 ? t.title.slice(0, 159) + '…' : t.title, 'title'),
          node(
            'div',
            '项目 ' + t.projectId + (t.projectId === t.slot ? '' : ' · ' + t.slot) + ' · ' + view.step,
            'stage'
          )
        );
        const facts = node('div', '', 'facts');
        if(t.startedAt||t.executionIntervals?.length){
 const duration=node('span',executionTime(t));duration.dataset.executionSlot=t.slot;facts.append(duration);
}
        if (t.changedFiles !== null) facts.append(node('span', t.changedFiles + ' 个文件'));
        if (t.verifications.length)
          facts.append(
            node(
              'span',
              '验证 ' +
                t.verifications.filter((v) => v.exitCode === 0).length +
                '/' +
                t.verifications.length
            )
          );
        if (t.resourceWaitMs > 0)
          facts.append(node('span', '等待资源 ' + Math.round(t.resourceWaitMs / 1000) + ' 秒'));
        c.append(facts);
        const dl = node('dl', '');
        const field = (k, v) => {
          const dd = node('dd', v);
          dl.append(node('dt', k), dd);
          return dd;
        };
        const clock = (k, from, until) => {
          const dd = field(k, elapsedLabel(from, until));
          dd.dataset.clockFrom = from;
          if (until) dd.dataset.clockUntil = until;
        };
        field(
          '通信',
          {
            'zcode-mcp': '后台 MCP 领取',
            'antigravity-sidecar': 'Antigravity Sidecar',
            'zcode-remote': '官方远控',
            'desktop-ui': '桌面辅助'
          }[t.transport] || '尚未登记'
        );
        if(t.feedbackPending)field('纠偏领取',t.feedbackOverdue?'尚未领取，请恢复原会话等待':'等待原会话领取');
        if (t.verificationWait) field('验证资源', '等待重型验证空位');
        if (t.workReported)
          field('结果', t.finishedAt ? '完成回报与 Stop 已匹配' : '已回报，等待停止状态核对');
        field(
          '依赖',
          t.dependsOn.length
            ? t.dependsOn
                .map((slot) => {
                  const parent = g.tasks.find((p) => p.slot === slot);
                  return slot + ' · ' + (parent ? phases[parent.phase] || '待核实' : '待核实');
                })
                .join('、')
            : '可独立开始'
        );
        field('变更', t.changedFiles === null ? '未交付 · 待核实' : t.changedFiles + ' 个文件');
        field(
          '验证',
          t.verifications.length
            ? t.verifications
                .map(
                  (v) =>
                    v.id + ' ' + (v.exitCode === 0 ? '通过' : v.exitCode === null ? '未完成' : '失败')
                )
                .join('、')
            : '尚无验证结果'
        );
        if (t.issues.length) field('纠偏', t.issues.filter((i) => !i.applied).length + ' 项待核实');
        if (t.hook)
          field(
            'Hook',
            t.hook.kind +
              (t.hook.idle === true
                ? ' · 报告空闲'
                : t.hook.idle === false
                  ? ' · 后台仍在运行'
                  : t.finishedAt
                    ? ' · 已核对'
                    : ' · 状态待核对')
          );
        if (t.createdAt)
          clock(
            '任务历时',
            t.createdAt,
            ['accepted', 'cancelled'].includes(t.phase) ? t.updatedAt : undefined
          );
        if (t.resourceWait) {
          clock('资源等待', t.resourceWait.since);
          field('恢复动作', t.resourceWait.operation === 'verify' ? '继续原任务验证' : '继续原任务派发');
        }
        if (t.resourceReady) field('资源恢复', '资源已恢复，等待原协调者继续');
        if (t.resourceWaitMs > 0) field('累计等待', Math.round(t.resourceWaitMs / 1000) + ' 秒');
        if (t.updatedAt) field('状态更新', stamp(t.updatedAt));
        const activity = g.events
          .filter((e) => e.slot === t.slot && e.reason === 'workspace-activity')
          .at(-1);
        if (activity) field('文件活动', stamp(activity.time));
        if (t.hook) {
          field('回报时间', stamp(t.hook.at));
          if (t.hook.reason) field('停止原因', hookReasons[t.hook.reason] || '其他原因，需核实');
        }
        if (!['accepted', 'cancelled'].includes(t.phase)) c.append(node('div', view.next, 'next-step'));
        const details = node('details', '');
        details.dataset.slot = t.slot;
        details.open = expanded.has(t.slot);
        details.append(node('summary', '执行详情与验收要求'), dl);
        const ul = node('ul', '');
        for (const a of t.acceptanceCriteria) ul.append(node('li', a));
        if (!t.acceptanceCriteria.length) ul.append(node('li', '以原任务单登记的验收条件为准。'));
        details.append(ul);
        c.append(details);
        return c;
      })
    );
    el('empty').hidden = g.tasks.length !== 0;
  }
  if (g.cursor < cursor) rows = [];
  cursor = g.cursor;
  for (const e of g.events) {
    if (!rows.some((r) => r.cursor === e.cursor)) rows.push(e);
  }
  rows = rows.slice(-50);
  const eventVersion = JSON.stringify(rows);
  if (eventVersion !== eventSignature) {
    eventSignature = eventVersion;
    const openEvents = new Set(
      [...el('events').querySelectorAll('details[open]')].map((e) => e.dataset.cursor)
    );
    el('events').replaceChildren(
      ...rows
        .slice()
        .reverse()
        .map((e) => {
          const li = node('li', ''),
            detail = node('details', '');
          detail.dataset.cursor = String(e.cursor);
          detail.open = openEvents.has(String(e.cursor));
          detail.append(
            node(
              'summary',
              (e.slot ? e.slot + ' · ' : '') +
                (reasons[e.reason] || '状态更新') +
                (e.phase ? ' · ' + (phases[e.phase] || e.phase) : '')
            ),
            node('small', '事件 ' + e.cursor + ' · ' + e.reason)
          );
          li.append(node('time', stamp(e.time)), detail);
          return li;
        })
    );
  }
  tick();
}
el('copy').onclick = async () => {
  if (!currentGroup) {
    el('copy-status').textContent = '请等待任务状态加载。';
    return;
  }
  const query =
    "printf '%s' '" +
    JSON.stringify({ groupId: currentGroup }) +
    "' | agent-bridge desktop get --spec-file - --json";
  try {
    await navigator.clipboard.writeText(query);
    el('copy-status').textContent = '已复制，请在原协调会话使用相同 Bridge 配置执行。';
  } catch {
    el('copy-status').textContent = query;
  }
};
el('toggle').onclick = () => {
  const hide = !el('events').hidden;
  el('events').hidden = hide;
  el('toggle').textContent = hide ? '展开' : '收起';
  el('toggle').setAttribute('aria-expanded', String(!hide));
};
async function connect() {
  try {
    const r = await fetch('/events', { headers: { Authorization: 'Bearer ' + token } });
    if (!r.ok) throw Error('Access denied');
    const reader = r.body.getReader(),
      decoder = new TextDecoder();
    let pending = '';
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      pending += decoder.decode(part.value, { stream: true });
      let i;
      while ((i = pending.indexOf('\\n\\n')) >= 0) {
        const block = pending.slice(0, i);
        pending = pending.slice(i + 2);
        if (block.startsWith('event: offline')) {
          el('connection').textContent = 'Bridge 断开 · 保留最近结果';
          el('connection').className = 'error';
        } else if (block.startsWith('data: ')) render(JSON.parse(block.slice(6)));
      }
    }
  } catch {
    el('connection').textContent = '连接中断 · 正在重连';
    el('connection').className = 'error';
  }
  setTimeout(connect, 2500);
}
if(token)connect();else{el('connection').textContent='缺少观察权限，请从原对话重新打开';el('connection').className='error'}
})();
</script></html>`;
}
