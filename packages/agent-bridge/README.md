# Agent Bridge

`@ai-mcp/agent-bridge` 是 ai-mcp 的独立能力模块。统一 CLI、MCP 和 TypeScript
客户端连接同一个本地任务服务，适配 Claude Code、ZCode、Codex 的独立原生
会话。服务保存任务、精确 session ID、运行日志、工作区基线和交付产物。
ai-code 的 `ai-agent-delegation` 插件负责明确派发、交接与结果验收。

版本：1.0.0。Node >=22.16；本轮实际验证 macOS。普通开发仍沿用当前
会话/原生子代理。仅在用户明确交给其他工具或另一个独立会话时派发。
[设计](https://github.com/Zack-Zz/ai-mcp/blob/agent-bridge/v1.0.0/docs/modules/agent-bridge.md)与[实现证据](https://github.com/Zack-Zz/ai-mcp/blob/agent-bridge/v1.0.0/docs/reviews/2026-10-08-agent-bridge-implementation.md)
分别记录契约和验证边界。

## 构建与受控配置

从 [Agent Bridge 1.0.0 的 GitHub Release](https://github.com/Zack-Zz/ai-mcp/releases/tag/agent-bridge/v1.0.0)
下载 `ai-mcp-agent-bridge-1.0.0.tgz` 和 `SHA256SUMS`，在下载目录执行以下操作。
macOS 上先核对摘要，通过后再安装。

```sh
shasum -a 256 -c SHA256SUMS && npm install --global ./ai-mcp-agent-bridge-1.0.0.tgz
agent-bridge --help
```

如需从源码构建，可使用下面的仓库命令。

在仓库根目录执行 `pnpm --filter @ai-mcp/agent-bridge build`。构建后可通过
`node packages/agent-bridge/dist/cli.js --help` 使用；不需要安装系统服务。
构建会清空本包的 dist 目录并生成当前代码，打包前也会执行同一构建。
GitHub Release 安装包只包含 dist、README、package.json 和 MIT 许可证。
当前仅在 GitHub 分发。包内 private 设置用于防止发布到 npm，不影响从 tgz 安装。
安装发布版后，使用 agent-bridge --help 检查 CLI。发布/安装本包与修改用户全局
配置需要单独的用户指令。

配置文件须属于当前用户、权限 0600、非符号链接。stateRoot 使用代码仓库
之外的私有目录（0700），保存任务后保持该目录以便续接。项目和引擎由这份
配置登记，任务输入不能提供任意 executor、提升角色、换账号或覆盖模型。

```json
{
  "schemaVersion": 1,
  "stateRoot": "/absolute/private/bridge-state",
  "defaultCallerRef": "codex-origin",
  "projects": [
    {
      "id": "sample",
      "repoRoot": "/absolute/project",
      "permissionProfile": "workspace-write",
      "verifications": [
        {
          "id": "unit",
          "command": "node",
          "args": ["--test", "test/unit.test.mjs"]
        }
      ]
    }
  ],
  "engines": {
    "claude-code": { "command": "/absolute/path/to/claude" },
    "codex": { "command": "/absolute/path/to/codex" },
    "zcode": { "command": "node", "args": ["/absolute/path/to/zcode.cjs"] }
  },
  "clients": [
    {
      "id": "codex-origin",
      "role": "controller",
      "engine": "codex",
      "sessionId": "trusted-origin-session-id"
    }
  ]
}
```

原生 command 路径是受控配置。args 仅供绝对路径 launcher 前缀（如 ZCode
的 Node 脚本）；不接受覆盖 driver 权限的 CLI flags。原生认证/模型配置沿用
现有工具。不同宿主应使用各自准确、已登记的 callerRef 与 session 绑定。
文件中的 scopeReference、独立会话 flag 或 approved 标记不证明人类授权。

Codex 默认使用其公开 `app-server --listen stdio://` 会话接口；这是一条
JSON-RPC 原生执行通路，与 Bridge 对外的 MCP 入口分别运行。配置省略
`codexTransport` 时归一为 `app-server`；需要原 `exec` 路径时在 codex
引擎配置中显式设置 `"codexTransport": "exec"`。该字段只适用于 Codex，
配置指纹与实际能力证据区分两条通路，不继承旧 exec 的运行证明。

Claude Code、ZCode 的官方与第三方模型均可；Bridge 不维护模型白名单。
例如 GLM-5.3、GLM-5.3-Flash 只是原生模型选择，不是 Bridge engine ID。
模型是否属于某品牌与原生认证、启动、续接和交付是否成功分别判断。

首次验证可由用户在受控客户端中明确配置 `allowUnverified: true`，对选定
安装版本执行限定验收任务；这是验证路径，不是请求内的权限开关。默认
自动化客户端只使用已有新建/续接与结构化事件的实际运行证据。证据按原生
版本和引擎配置绑定，不因 help/version 成功推断模型、认证或任务可用。

## CLI

CLI 自动启动/复用本地 runtime。调用结束或 MCP 断开不取消已有任务。stdout
的 `--json` 输出是单行 `agent-bridge/v1` DTO；诊断和自动 requestId 回执路径
写入 stderr。exit 0 是本次控制操作成功，failed 任务的查询仍可返回 0。

沙箱中的 CLI 客户端通过认证握手连接服务，无需 `ps` 权限。宿主仍须允许
访问私有配置、stateRoot 和唯一 IPC socket；在受限宿主里，可先在受控环境
执行 `agent-bridge runtime serve --config PATH`，再连接它。不得为此自动
关闭宿主沙箱或扩大目标任务权限。[Claude 沙箱说明](https://code.claude.com/docs/en/sandboxing)
支持按会话配置访问范围，本轮只在 macOS 验证了指定私有 socket 的连接。

IPC 的 HMAC 绑定完整运行实例与每次请求，长期 token 不进入请求帧。启动
认证共用 5 秒绝对期限；请求超时不因对端持续发送未完成数据而延长。状态
文件的 0700/0600 权限只隔离其他 UID；同一用户下能读取其他 caller 凭据
或改配置的进程仍属于信任边界，HMAC 不提供这类进程之间的权限隔离。

```sh
agent-bridge --config ./bridge.json engine list --json
agent-bridge --config ./bridge.json preflight --engine claude-code --project sample --spec-file ./task.json --json
agent-bridge --config ./bridge.json task start --engine claude-code --project sample --spec-file ./task.json --request-id handoff-1 --json
agent-bridge --config ./bridge.json task get task_UUID --json
agent-bridge --config ./bridge.json task watch task_UUID --cursor event_7 --wait-ms 30000 --json
agent-bridge --config ./bridge.json task continue task_UUID --message-file ./feedback.txt --request-id followup-1 --json
agent-bridge --config ./bridge.json artifact list --task task_UUID --json
agent-bridge --config ./bridge.json artifact read artifact_ID --task task_UUID --offset 0 --limit 16384 --json
agent-bridge --config ./bridge.json task cancel task_UUID --request-id cancel-1 --json
agent-bridge --config ./bridge.json runtime stop --request-id stop-1 --json
```

`--spec-file -`（或 `--spec-file=-`）从 stdin 读取 TaskSpec JSON，适用于
preflight/start；`--message-file -` 从 stdin 读取续接文本。输入为 UTF-8，
最多 4 MiB，仍使用同一 schema/长度限制。薄客户端使用该路径，不在源码
目录创建控制临时文件；stdin 结束后才处理控制操作，stdout 仍只有 JSON 响应。

```sh
cat /private/handoff.json | agent-bridge --config ./bridge.json preflight --engine codex --project sample --spec-file - --json
cat /private/feedback.txt | agent-bridge --config ./bridge.json task continue task_UUID --message-file - --request-id followup-1 --json
```

`task_UUID`/`artifact_ID` 替换为响应中的真实 ID；不使用最近会话。需要同引擎
独立会话时显式添加 `--independent-session`。spec-file 只放 TaskSpec：

```json
{
  "taskSpecVersion": "1",
  "objective": "修复指定函数",
  "acceptanceCriteria": ["原失败场景通过已登记的单元测试"],
  "writeScope": ["src/example.ts", "test/unit.test.mjs"],
  "constraints": ["保留其他未提交修改"],
  "contextRefs": [{ "path": "src/example.ts" }],
  "scopeReference": "original-human-request-reference",
  "verificationIds": ["unit"]
}
```

重复写请求复用同一 requestId 与原参数。自动生成 ID 的回执在发送前落盘，
按 caller 隔离，保存原始规范化请求。超时/缺失响应的确定性为 unknown，不
生成新 ID 盲重跑。继续只修原范围；项目、权限、验收契约改变时建立新任务。

## TypeScript 客户端

方法名与 CLI/MCP 的任务语义一致；输入有类型、默认字段可省略，返回业务
对象，不要求消费 SDK wire 外壳。控制连接先选择登记 caller，再调用操作。

```ts
import { BridgeClient, parseConfig } from '@ai-mcp/agent-bridge';

const client = await BridgeClient.connect(parseConfig(controlledConfig), {
  callerRef: 'codex-origin'
});
const task = await client.tasks.start({
  engine: 'claude-code',
  projectId: 'sample',
  requestId: 'handoff-1',
  taskSpec: {
    taskSpecVersion: '1',
    objective: '修复指定函数',
    acceptanceCriteria: ['限定单元测试通过'],
    writeScope: ['src/example.ts'],
    scopeReference: 'original-human-request-reference'
  }
});
const status = await client.tasks.get({ taskId: task.taskId });
const artifacts = await client.artifacts.list({ taskId: task.taskId });
```

`connect()` 默认连接已有 runtime。程序化启动由用户应用明确提供 bootstrap
回调，或先使用 CLI 启动；库不自行安装/管理系统服务。任务执行终态与用户
验收分开，产物和注册验证结果是评估依据，模型自述不代表代码已接受。

## MCP

```sh
agent-bridge mcp stdio --config ./bridge.json --caller-ref codex-origin
agent-bridge mcp http --config ./bridge.json --caller-ref codex-origin --credential-file ./http-token.json --port 7001 --json
```

stdio stdout 只承载协议，不能加 --json。HTTP 仅监听 127.0.0.1，检查 Host /
Origin 和独立 Bearer 凭据；http-token.json 为当前用户的私有 0600 文件，内容
`{"token":"64位随机十六进制值"}`。不复用 runtime caller token，不打印密钥。
关闭 MCP 门面只关闭连接；显式 runtime stop 才结束本地服务及其 owned 运行。

10 个 tool 名称带 `agent_bridge_` 前缀，静态 inputSchema、同一业务 DTO，
操作错误 `isError=true`，成功查询 failed 任务 `isError=false`。使用官方 SDK
v2 factory，目前验证协议 `2026-07-28`，legacy 明确拒绝。既有 v1 Gateway
和各原生宿主 MCP 接入须另行验证/迁移，本包不会据 SDK 测试宣称它们通过。
本机 Codex 0.162.0-alpha.2 的实际 MCP 握手仍请求旧协议，当前不能接入
此 MCP 入口；CLI/API 不受该握手影响。不通过自动降级改变已确认协议。

## 会话、工作区与能力差异

- 默认 isolated，从明确 Git HEAD 建立独立 worktree；dirty 原仓库起点拒绝。
  existing 必须显式选择，并记录原有修改。未删除用户文件、不自动 Git 交付。
- 原生事件/结果持久化；重复 requestId 只登记一次。未知启动进入
  recovery_required，不自动重放。已确认未启动或完整停止证据成立时，
  显式 cancel/continue 可保留原文件状态并安全恢复。app-server 输出未关闭
  时，即使进程组消失也不能认定停止；记录 `executionStopped: false`，
  保留工作区租约，不抓取交付、不运行注册验证。服务重启或取消也不清除
  此隔离状态；不能仅凭 PID 消失批准另一写任务。
  app-server 在启动前持久化 `terminationProofRequired:true`；若服务在
  outcome 落盘前崩溃，缺失停止证明也保持隔离，不从进程消失推导安全。
- 同工作区只允许一个活动/未解决任务。终态先确认 owned process group
  退出；app-server 还核对 leader 退出、输出关闭与可信进程所有权。
  未确认保留租约。写范围为事后检测 `detect_only`，cwd 本身不是沙箱。
- Claude 2.1.177：真实新建、准确续接、限定写入、只读工具限制和取消已有证据。
  实测写入缺少要求的末尾换行，说明原生 completed 仍须按验收条件核对。
- Codex App CLI 0.162.0-alpha.2：workspace-write 的新建/续接及读写已有证据。
  原生 read-only 的 apply_patch 实际写入，Bridge **拒绝此只读模式启动**。
  系统 CLI 0.154.0 在先前验证时默认模型返回 HTTP 400，不能替换两个安装版本的结论。
  旧 exec 两次同工具场景残留原生 Git 子进程，原 failed/unknown 保留。
  新默认 app-server 已实测独立新建、服务重启后准确续接及工具执行期间
  取消，停止确认均成立；该轮期间全局配置哈希变化，完整环境绑定验收
  未通过，不据此填写正式 host acceptance。
- ZCode 0.16.9：当前 standalone 账户路径未接入桌面 start-plan JWT/Bearer，
  existing individual 索引也缺失。前次 API-key 转换不符合 start-plan 的
  原生语义，签名失败不能证明桌面 credential 不可用。失败任务持久化/幂等
  已验证；公开 CLI 参数的适配已实现，未发现可编程接入桌面账户会话的
  公开接口。当前入口的成功执行与续接仍未验证，限制不按模型品牌归类。

桌面可见/桌面会话控制、Windows、三宿主插件完整闭环和正式发布均未据此
验收完成。当前状态见实现证据；真实宿主测试不能由 fixture 或包构建推导。

[最新跨工具记录](https://github.com/Zack-Zz/ai-mcp/blob/agent-bridge/v1.0.0/docs/reviews/2026-10-09-native-cross-agent-and-stdin.md)
保存真实 Codex→Claude（glm-5.3）新候选闭环、stdin 输入及具体终态边界。
[开发收口记录](https://github.com/Zack-Zz/ai-mcp/blob/agent-bridge/v1.0.0/docs/reviews/2026-10-09-agent-bridge-development-delivery.md)
记录本轮源码 review、最终工程验证和外部宿主限制。

## Codex 协调 ZCode 和 Antigravity 桌面

`desktop` 是宿主辅助执行通道。Codex 当前会话负责操作两个客户端的界面，
Bridge 保存任务身份、依赖、消息回执、工作区占用和验证记录。后台服务不能
直接调用仅在 Codex 当前会话中提供的电脑操作工具。原有 `engine/task`
通道继续用于原生执行器，不能用其成功结果证明桌面会话可见或受控。

发起会话必须来自现有受控配置，角色为 controller、engine 为 codex，配置的
sessionId 与宿主提供的 `CODEX_THREAD_ID` 一致。CLI 自动从环境读取该值，
请求 JSON 不得填写 coordinatorSessionId。环境变量及 caller 配置属于同一
操作系统用户的信任边界，**CODEX_THREAD_ID 不是强身份认证**。不得为了通过
检查伪造环境变量、复制其他会话的配置或 caller 凭据。以下配置中的占位值须
在明确配置授权下绑定真实宿主信息，插件不会自动修改全局配置。

### 配置示例

```json
{
  "schemaVersion": 1,
  "stateRoot": "/absolute/private/desktop-bridge-state",
  "defaultCallerRef": "codex-origin",
  "projects": [
    {
      "id": "sample-backend",
      "repoRoot": "/absolute/sample/backend",
      "permissionProfile": "workspace-write",
      "verifications": [
        {"id": "backend-unit", "command": "npm", "args": ["test"], "timeoutMs": 60000}
      ]
    },
    {
      "id": "sample-frontend",
      "repoRoot": "/absolute/sample/frontend",
      "permissionProfile": "workspace-write",
      "verifications": [
        {"id": "frontend-unit", "command": "npm", "args": ["test"], "timeoutMs": 60000}
      ]
    }
  ],
  "engines": {},
  "desktopProfiles": [
    {"engine": "zcode", "projectId": "sample-backend", "desktopProject": "sample-server", "appVersion": "tested-version"},
    {"engine": "antigravity", "projectId": "sample-frontend", "desktopProject": "sample-web", "appVersion": "tested-version"}
  ],
  "clients": [
    {
      "id": "codex-origin",
      "role": "controller",
      "engine": "codex",
      "sessionId": "actual-originating-codex-session",
      "projectIds": ["sample-backend", "sample-frontend"]
    }
  ]
}
```

每个 desktopProfile 对应一个已登记仓库和一个指定桌面项目。项目名称相同仍须
核对真实路径及本地现有检出，不能自行切换到远程环境或新工作树。appVersion
记录已核对版本，本身不证明已验收。仅使用桌面辅助通道时可保留 engines 为空。

### 前后端协作计划

将以下内容保存为本地 `plan.json`。它只演示协议，任务内容、路径、验证项及
scopeReference 应来自本次用户要求，不从示例推导权限。任务单按仓库拆分。

```json
{
  "groupId": "sample-login",
  "tasks": [
    {
      "slot": "backend",
      "engine": "zcode",
      "projectId": "sample-backend",
      "taskSpec": {
        "taskSpecVersion": "1",
        "objective": "按共享契约实现登录接口及错误处理",
        "acceptanceCriteria": ["无效输入返回约定错误，回归用例通过"],
        "constraints": ["保留原有改动", "不提交、不推送、不部署"],
        "writeScope": ["src/login/**", "tests/login/**"],
        "contextRefs": [],
        "verificationIds": ["backend-unit"],
        "scopeReference": "actual-current-user-request"
      }
    },
    {
      "slot": "frontend",
      "engine": "antigravity",
      "projectId": "sample-frontend",
      "dependsOn": [],
      "taskSpec": {
        "taskSpecVersion": "1",
        "objective": "按同一契约实现登录界面及错误提示",
        "acceptanceCriteria": ["约定错误可见，重复提交被正确处理"],
        "constraints": ["后端只读", "不提交、不推送、不部署"],
        "writeScope": ["src/login/**", "tests/login/**"],
        "contextRefs": [],
        "verificationIds": ["frontend-unit"],
        "scopeReference": "actual-current-user-request"
      }
    }
  ]
}
```

这两张单按共享契约独立开发。需要等待后端验收再启动的任务可设置
`dependsOn: ["backend"]`，依赖只有在 accepted 后才允许领取。创建组时即为
每仓保留独占，直到 accepted 或 cancelled，排队中的依赖也保留其仓库占用。
同仓任务不得用不同组绕过占用。发起者自身修改及用户编辑仍须遵守写入协调。

### CLI 和状态

所有 desktop 请求都使用 `--spec-file PATH`，也支持 `--spec-file -` 从 stdin
读取 JSON。create 需在计划正文中加稳定 requestId，每个新写操作使用新的 ID，
同一操作超时后保留原 ID 对账。同 ID 不同内容被拒绝。以下命令均在已有可信
宿主环境运行，不在命令中设置或覆盖 CODEX_THREAD_ID。

```sh
agent-bridge --config /absolute/private/bridge.json --caller-ref codex-origin desktop preflight --spec-file plan.json --json
agent-bridge --config /absolute/private/bridge.json --caller-ref codex-origin desktop create --spec-file create.json --json
agent-bridge --config /absolute/private/bridge.json --caller-ref codex-origin desktop get --spec-file group.json --json
agent-bridge --config /absolute/private/bridge.json --caller-ref codex-origin desktop watch --spec-file watch.json --json
```

`group.json` 为 `{"groupId":"sample-login"}`。`watch.json` 可增加数字 cursor
和 waitMs，waitMs 上限 45000。保存返回的 cursor，以事件增量更新进度。
get/watch 是只读操作，不激活桌面、不发送聊天、不启动任务。使用插件薄客户端
create 时，还需要真实用户 delegation intent，且每张单的 scopeReference 与之
一致。这项意图检查不替代 Bridge 的配置和会话检查。

正常阶段为 pending → claimed → sent 或 queued → confirmed 后 ready →
claimed → sent 或 queued → running → stopped → verifying → review → accepted。
首个 claimed 用于只读检查，第二个
claimed 用于正式派单。claimed 不等于已送达，running 不等于验证通过。
绑定不符时拒绝，不自动选择其他项目、应用或会话。

| 操作 | 除 groupId 外的主要字段及行为 |
|---|---|
| preflight | tasks，检查计划与配置，不派单 |
| create | requestId、tasks，持久化组与初始仓库基线 |
| claim | requestId、slot、focus（clear/busy），可选 resume，返回一次具体界面动作 |
| report | requestId、slot、actionId、marker、sessionId、status，可选 note |
| feedback | requestId、slot、issueId、message，原轮停止后才领取纠偏动作 |
| cancel | requestId、slot，只请求停止目标轮次 |
| verify | requestId、slot，异步运行已登记验证，重型任务统一排队 |
| review | requestId、slot、deliveryId、verdict（accept/rework）、note |

claim 返回 task.action，其中包含 actionId、唯一 marker、kind 和 prompt。
kind 包括 check、work、feedback、stop。使用返回的原文执行限定动作并回读消息，
不要用侧栏最近任务或标题猜测会话。确认阶段报告 confirmed 时须提交 repoRoot、
head，以及 stopped、queueEmpty、toolsIdle 都为 true。报告 stopped 也需这三个
布尔值为 true，取消已完成时另可附 cancelled true。会话定位和 marker 必须
来自实际观察。sent、queued、running、blocked、unknown、yielded 分别记录
送达、排队、执行、阻塞、未知和已确认未发送。

### 流畅度、纠偏和验收

Codex 先定位专用会话、项目和输入框，确认可以操作后再领取。慢检查结束后
才开始计算 90 秒有效期。发送后回读标记，立即按观察结果回报 sent 或 queued，
让另一应用在本端思考时领取。等待回复期间通过工作区、验证记录和 watch
了解进度。桌面输入同一时刻只允许一个短操作。目标含草稿、用户正在输入、焦点
改变、弹窗遮挡或会话不明确时让路，保留草稿及剪贴板。确认未发送可报告
<code>yielded</code>，之后暂停输入尝试，等用户结束操作并重新核对上下文后才
以 resume claim 恢复。挂起期间不能通过轮询反复激活窗口。

点击后结果未知时报告 unknown，再查原 marker 和原生消息队列。Bridge 的
幂等记录不能保证外部点击绝对只发生一次。不要新建 ID 盲目重复发送。队列中
已有的纠偏也不能在当前轮结束后再发一次。feedback 应附稳定 issueId、实际
行为、期望结果、证据及回归要求。原授权范围内的跟进和修正沿用既有授权。

取消需核对目标轮次、待发消息、后台工具和关联构建均已停止。应用仍开着或
聊天显示“完成”都不能证明停止，不结束整个桌面应用。结果不明保留占用。
verify 返回后通过 get/watch 跟踪异步验证，再用准确 deliveryId 验收，代码、
共享契约或依赖发生变化时重新判断证据是否仍有效。Codex 的独立重型回归也
应进入同一受控入口。绕过该入口的命令仅受协作约定约束，不能声称全机强制
互斥。writeScope 仍为事后检测，无法构成桌面进程的文件系统沙箱。

辅助观察、自述和原生事件分别记录来源。此通道不证明原生桌面控制能力，
实际桌面验收需绑定应用版本、会话、操作及发行包。本地测试通过、数据库及
Redis 联调、跨集群行为和发布分别报告。验收记录不授予提交、推送、部署或
安装权限。当前不提供跨协调者移交，失联或重启后的未知任务须先核实再恢复。

桌面动作过期后不得继续发送，仍保留输入互斥直到原动作完成对账。可以用原
actionId 和 marker 上报已经观察到的送达或未发送事实，不把过期当成未启动。
验证期间重启会留下 kind 为 reconcile 的只读对账动作，只能确认原会话的轮次、
队列和后台工具全部停止后报告 stopped，再重新验证。不要把此动作作为发单。
纠偏动作报告 stopped 时须附 appliedIssueId，与原 issueId 相同，表明已核对该
问题的处理结果。blocked 不代表纠偏已处理，未处理的反馈会阻止 verify。

有界 watch 等待还会被动检查正在工作的仓库，产生 workspace-activity 事件。
工作领取时记录状态摘要，之后每个仓库最多每秒采样一次 Git porcelain 状态和
前 128 个变化路径的文件大小、修改时间等元数据，不读取源码正文或调用桌面。
重复观察不会重复发事件，同一文件继续变化时可按元数据发现新活动。事件只说明
文件活动，任务仍保持原阶段，不产生完成、停止或测试通过结论。目录过大、Git
超时或读取失败时不猜测状态，继续等待已登记的执行反馈。该采样不阻塞其他
任务的查询与回报，长等待结束后停止轮询。waitMs 包含首次采样的等待时间。

每组保留最近 256 个事件供增量读取。文件活动只在内存中提示，重启时可丢失。
任务变更、请求回执、验证与交付仍持久化。cursor 是不透明数字，不能自行加一。
收到 resync 为 true 时，直接使用本次返回的完整 tasks 与 cursor 并重查工作区。
只读检查逐文件计算摘要，只有初始基线与交付需要保存文件树。扫描期间其他任务
可继续回报，同一任务发生取消或更新时会拒绝过时的检查结果。

用户取消时，停止动作不会被上游依赖已经变化而拦截。依赖的当前有效性仍须在
正式开发、验证和验收前重新检查。

### 发送、验证与恢复边界

1. 每次领取在组内返回 actionId、唯一 marker、原文和 expiresAt。领取后有效期
   为 90 秒。发送前用插件本地 `desktop guard` 比较本次输入的完整正文、
   桌面应用、项目和已绑定会话。失焦、中文丢字、重复粘贴或过期时均不发送。
   guard 依赖宿主观察，只能校验传入事实的一致性，无法控制实际按键。
2. 确认没有发出消息时报告 yielded。若已是 unknown，只有核实消息不存在，
   原轮次、队列及工具全部停止后，才可用原编号和 `notSent: true`、
   `stopped: true`、`queueEmpty: true`、`toolsIdle: true` 对账为 yielded。
   未能确认时不要重发。重新核对上下文后通过 `resume: true` 再领取。
   已领取的 stop 明确未点击时，必须附 `notSent: true` 才能 yielded。保留取消
   请求、原会话和工作区。原任务自行停下时可用原标记提交全停证据。stop 点击
   结果不明时先报告 unknown，只核对原动作，不能通过 yielded 重新发送。
3. 共享的只读 `contextRefs` 在任务组创建时按文件内容绑定。首次开发指令
   下发前重新比对原工作区，后续派发、验证和验收也核对共享资料与前置交付。
   若出现 STALE_INPUT 或 STALE_DELIVERY，检查用户改动和契约版本，保留现有
   文件，确认旧执行停止后再按最新授权重新安排任务。
4. 同一运行目录的原生和桌面登记验证共享一个名额，等待前一进程组结束。macOS
   可读取内存压力时，警告或严重状态暂缓新的开发派发、纠偏和验证，返回
   MEMORY_PRESSURE_RETRY。恢复后可重新申请。测量不可用时标为未知，串行规则
   仍生效。停止状态不明时不再运行新的受控验证，需先核实关联进程。
5. 通过原调用者的 `artifact list` 与 `artifact read` 核对桌面交付，CLI 从
   宿主环境附带会话身份。普通任务与桌面任务的控制入口独立。桌面入口仅
   提供 CLI 与应用服务操作，不通过旧的原生任务 MCP 工具启动桌面任务。


### 重启与配置变更

- 登记验证在执行前落盘记录进程组，并等待 Bridge 明确许可。Bridge 意外退出后，
  后继服务会核实旧组已经退出。出现 `VERIFICATION_STOP_UNKNOWN` 时先保留现场，
  等待旧进程组终止。若旧任务处于 reconcile，仍须核实桌面队列和工具并报告
  stopped。因占用未启动的验证可在恢复后重新申请。不得删除占用记录或按旧 PID 杀进程。
- macOS 上由独立进程监管登记命令和同组后台进程的超时。进程组查询不可用时，
  若 Bridge 同时异常退出，后台进程可能需人工核实。独立脱离进程组的外部服务、
  其他 stateRoot 和直接在桌面启动的构建不受此互斥保证。
- 正常停止 Bridge 后新增无关项目、引擎或未选用的验证命令，保持原控制者配置
  不变，即可用同一 stateRoot 重启并继续。重启后若配置变化，按原请求号与原参数
  重试时只可取回服务已记录的任务状态。若仅有 CLI 的本地回执，服务拒绝执行，
  应先查询任务组再决定是否发起新操作。活跃服务仍校验完整配置。原调用者
  身份、会话和项目权限受客户端凭据约束，变更后可能拒绝连接。
- 项目、权限、桌面绑定或已选验证命令发生变化时，仍获授权的原会话会看到
  `recoveryOnly: true`。可读取状态、请求取消和对账原会话，不能继续派工、
  纠偏、读取交付文件或验收。取消完成后按最新授权另建任务。
