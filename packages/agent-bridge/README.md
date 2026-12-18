# Agent Bridge

[Background execution · English](#background-execution-and-codex-queue) | [后台执行 · 简体中文](#后台执行与-codex-queue)

`@ai-mcp/agent-bridge` 是 ai-mcp 的独立能力模块。统一 CLI、MCP 和 TypeScript
客户端连接同一个本地任务服务，适配 Claude Code、ZCode、Codex 的独立原生
会话。服务保存任务、精确 session ID、运行日志、工作区基线和交付产物。
ai-code 的 `ai-agent-delegation` 插件负责明确派发、交接与结果验收。

版本：1.0.1。Node >=22.16；本轮实际验证 macOS。普通开发仍沿用当前
会话/原生子代理。仅在用户明确交给其他工具或另一个独立会话时派发。
[设计](https://github.com/Zack-Zz/ai-mcp/blob/agent-bridge/v1.0.0/docs/modules/agent-bridge.md)与[实现证据](https://github.com/Zack-Zz/ai-mcp/blob/agent-bridge/v1.0.0/docs/reviews/2026-10-08-agent-bridge-implementation.md)
分别记录契约和验证边界。

## 构建与受控配置

从 [Agent Bridge 1.0.1 的 GitHub Release](https://github.com/Zack-Zz/ai-mcp/releases/tag/agent-bridge/v1.0.1)
下载 `ai-mcp-agent-bridge-1.0.1.tgz` 和 `SHA256SUMS`，在下载目录执行以下操作。
macOS 上先核对摘要，通过后再安装。

```sh
shasum -a 256 -c SHA256SUMS && npm install --global ./ai-mcp-agent-bridge-1.0.1.tgz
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
        { "id": "backend-unit", "command": "npm", "args": ["test"], "timeoutMs": 60000 }
      ]
    },
    {
      "id": "sample-frontend",
      "repoRoot": "/absolute/sample/frontend",
      "permissionProfile": "workspace-write",
      "verifications": [
        { "id": "frontend-unit", "command": "npm", "args": ["test"], "timeoutMs": 60000 }
      ]
    }
  ],
  "engines": {},
  "desktopProfiles": [
    {
      "engine": "zcode",
      "projectId": "sample-backend",
      "desktopProject": "sample-server",
      "appVersion": "tested-version"
    },
    {
      "engine": "antigravity",
      "projectId": "sample-frontend",
      "desktopProject": "sample-web",
      "appVersion": "tested-version"
    }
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
scopeReference 应来自本次用户要求，不从示例推导权限。优先按仓库分配一次性的完整长任务，
让执行智能体自行编排调查、实现、测试和内部复审，避免按文件或步骤反复派单。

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
`dependsOn: ["backend"]`，依赖只有在 accepted 后才允许领取。无依赖任务创建时建立基线并保留仓库占用，
下游任务延后到激活时检查占用及建立基线，不提前锁住无关仓库。下游激活仍检查
预检记录的检出和 HEAD，变化时需对账，不自动接受新的起点。活动任务保留占用
直到 accepted 或 cancelled。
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

| 操作      | 除 groupId 外的主要字段及行为                                           |
| --------- | ----------------------------------------------------------------------- |
| preflight | tasks，检查计划与配置，不派单                                           |
| create    | requestId、tasks，持久化组，为可启动任务建立初始基线，下游延后          |
| claim     | requestId、slot、focus（clear/busy），可选 resume，返回一次具体界面动作 |
| report    | requestId、slot、actionId、marker、sessionId、status，可选 note         |
| feedback  | requestId、slot、issueId、message，原轮停止后才领取纠偏动作             |
| cancel    | requestId、slot，只请求停止目标轮次                                     |
| verify    | requestId、slot，异步运行已登记验证，重型任务统一排队                   |
| review    | requestId、slot、deliveryId、verdict（accept/rework）、note             |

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
工作领取时记录状态摘要，之后仅在观察活跃时采样 Git porcelain 状态和
前 128 个变化路径的文件大小、修改时间等元数据，不读取源码正文或调用桌面。
变化后以一秒间隔检查，无变化或失败时逐步退避至三十秒。无看板订阅者时停止
纯展示采集，必要的任务事件与资源恢复继续运行。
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
   可读取内存压力时，警告或严重状态暂缓新的开发派发、纠偏和验证，任务进入
   waiting_resource，由本地恢复检查器等待连续正常读数。开发和纠偏恢复后发出
   resource-ready，协调者核对原目标、权限、范围和工作区后再领取；已请求的验证
   仅在原配置、共享输入、依赖和快照仍有效时自动继续，否则要求对账。未知读数
   不解除已知内存警告。命令未启动不是测试失败。停止状态不明时不运行新的受控验证。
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

## 桌面事件回报与任务看板 / Desktop events and dashboard

[English](#desktop-event-setup) · [简体中文](#桌面事件接入)

### Desktop event setup

These optional commands require a build that lists `desktop.hook`, `desktop.wait-decision`, `desktop.ack`, `desktop.finish-decision`, `desktop.listen`, `desktop.wake` and `desktop.dashboard` in `agent-bridge --help`. Check the actual executable before use. A prior installation or release does not acquire local changes.

**1. Receive observations.** Add `"desktopInbox": "/absolute/private/hook-inbox"` alongside `stateRoot` in the existing private configuration before runtime startup. Use a dedicated directory outside the repositories, owned by this user with mode 0700, for exactly one runtime. Start the runtime before sending work. Omit the option to disable observation intake. The hook command reads JSON from stdin, without controller credentials. Use a trusted, fixed executable path and check any workspace hook before granting trust.

The examples below use a stable absolute Bridge executable. If using a JS build, put an absolute Node executable before the entry script. Replace every example path. Merge only the desired entries with existing configuration and keep the same inbox on both sides. Do not give these commands the controller configuration or its secrets.

[ZCode workspace configuration](https://zcode.z.ai/cn/docs/hooks) in `.zcode/config.json` for the built-in agent, after workspace review:

```json
{
  "hooks": {
    "enabled": true,
    "events": {
      "UserPromptSubmit": [
        {
          "hooks": [
            {
              "type": "process",
              "command": "/absolute/bin/agent-bridge",
              "args": [
                "desktop",
                "hook",
                "--engine",
                "zcode",
                "--inbox",
                "/absolute/private/hook-inbox"
              ],
              "enabled": true,
              "timeoutMs": 7000
            }
          ]
        }
      ],
      "PermissionRequest": [
        {
          "hooks": [
            {
              "type": "process",
              "command": "/absolute/bin/agent-bridge",
              "args": [
                "desktop",
                "hook",
                "--engine",
                "zcode",
                "--inbox",
                "/absolute/private/hook-inbox"
              ],
              "enabled": true,
              "timeoutMs": 7000
            }
          ]
        }
      ],
      "Stop": [
        {
          "hooks": [
            {
              "type": "process",
              "command": "/absolute/bin/agent-bridge",
              "args": [
                "desktop",
                "hook",
                "--engine",
                "zcode",
                "--inbox",
                "/absolute/private/hook-inbox"
              ],
              "enabled": true,
              "timeoutMs": 7000
            }
          ]
        }
      ]
    }
  }
}
```

[Antigravity App workspace configuration](https://antigravity.google/docs/hooks/#stop) in `.agents/hooks.json`. This command example assumes paths without shell metacharacters or spaces.

```json
{
  "agent-bridge": {
    "Stop": [
      {
        "type": "command",
        "command": "/absolute/bin/agent-bridge desktop hook --engine antigravity --inbox /absolute/private/hook-inbox",
        "timeout": 7
      }
    ]
  }
}
```

The receiver discards raw messages. A ZCode prompt records a local Hook binding for the session, project path, agent and Bridge marker. Its separate `submitted` observation is an early delivery hint only. It neither binds the desktop task session by itself nor substitutes for a confirmed `sent`/`queued` report or wakes Codex. Read back the actual outgoing marker, report delivery immediately, and release desktop input before waiting for a model reply. Late submission hints cannot replace a newer Stop observation. The receiver records permission and stop observations, including continuation attempts. ZCode does not provide a unique Stop delivery ID. Repeated continuation signals are retained for reconciliation. Antigravity must supply a matching top-level conversation, the original marker and an idle flag. Background activity, cancellation, an error and a candidate stop are distinct observations. A hook never grants permission, proves an empty queue, closes a task or accepts a delivery. Use the existing guard and manual confirmation protocol for UI actions.

Assign one complete, independently accepted long outcome per executor. Include the
objective, allowed paths, fixed interface examples, registered acceptance commands,
constraints and required final evidence in the initial handoff. Let the executor
organize its internal steps. Ready independent outcomes may run concurrently; only
accepted predecessors unlock dependent work. Downstream baselines and workspace
reservations are delayed until activation. Activation still checks the preflight
checkout and HEAD, current shared inputs and accepted upstream deliveries.

Resource pressure puts affected claims and verifications into `waiting_resource`.
The local sampler requires consecutive normal readings before recovery. Unknown
readings do not clear a known warning. A recovered claim produces `resource-ready`;
the original coordinator must recheck its target, session, access, scope and workspace
before claiming. An already requested verification resumes automatically only if its
original configuration, shared inputs, dependencies and workspace snapshot remain
valid. Changed inputs require reconciliation. A long hold produces `resource-delayed`.
Cancellation stays available. A command that never started is not a failing test.

**2. Wait and acknowledge.** Use the original registered Codex controller. The CLI takes the coordinator identity from the host. In this example `AGENT_BRIDGE_CONFIG` already points at the private configuration. Substitute the real group and request identities.

```sh
printf '%s' '{"groupId":"team","waitMs":45000}' | agent-bridge desktop wait-decision --spec-file - --json
printf '%s' '{"groupId":"team","batchId":"BATCH_FROM_RESPONSE","requestId":"ack-1"}' | agent-bridge desktop ack --spec-file - --json
```

A normal empty wait returns `batch: null`. Stop waiting on `complete: true`. For more than 45 seconds, the plugin's bounded wait helper renews locally without asking a model for each interval. Only key changes produce a batch. An ordinary candidate can wait up to ten seconds for its peer. A blocker, read-only confirmation or dependency boundary is forwarded immediately. Ordinary file activity only updates the board.

`ack` claims responsibility for the exact returned batch using a stable requestId. The claimed decision keeps its identity and event snapshot; events arriving during its processing remain pending for the next batch. After handling it, finish that round with a separate stable requestId:

```sh
printf '%s' '{"groupId":"team","batchId":"BATCH_FROM_RESPONSE","requestId":"finish-1"}' | agent-bridge desktop finish-decision --spec-file - --json
```

Finishing the decision does not accept a delivery. Use the exact deliveryId for review. Do not repeat already applied feedback when a receipt is replayed. An uncertain write keeps its original request ID. Pending notification and decision state survive runtime restart. Unknown delivery is retained for reconciliation, rather than blindly resent. If hooks are absent, inspect the exact original desktop when the wait expires.

For an active tool call in the original Codex conversation, one CLI process can wait until a decision or group completion:

```sh
agent-bridge desktop listen --group team --json
```

`listen` has no default total deadline; `--timeout-ms N` sets an explicit upper bound. Host tool lifetimes still apply. The returned tool result resumes an already waiting conversation. It does not push into an idle thread. Reconnect to the same group if the host interrupts the wait.

**3. Optional Codex delivery.** Instead of a foreground waiter, an authorized host with the originating thread already loaded on its own local [Codex App Server](https://learn.chatgpt.com/docs/app-server#start-a-turn) can run a separate listener:

```sh
agent-bridge desktop wake --group team --socket /absolute/private/actual.sock --follow --timeout-ms 3600000 --json
```

Use the canonical socket path in an owner-only directory. The transport never starts, resumes or takes over another thread. It sends only a group and batch identifier via `turn/start.toolOutput`. Without `--follow`, wake attempts one batch. With `--follow`, it keeps listening until group completion by default. An explicit `--timeout-ms` sets an upper bound, up to one hour. A submitted result is not an acknowledgement. The coordinator must read the pending batch, acknowledge the exact identity and finish that decision after processing. A durable notification reservation prevents blind retries. After an uncertain send or a lost connection, reconcile the original group with `wait-decision` and the original thread. Use that same fallback if the desktop does not expose its own server. Never insert generated messages as human instructions.

**4. Read-only board.** In a separate process under the same controller:

```sh
agent-bridge desktop dashboard --group team --json
```

Open the returned `data.url` in the host's right-side browser panel. Its fragment contains a temporary observer secret. Keep it out of chat and shared logs. The local page keeps access for reloads in the same tab. The board subscribes to one group on loopback, reuses a single event stream and limits the view to the latest 50 observations. Use short non-sensitive objectives and criteria. Only registered checks count as verifications. The board includes notification state, pending events, wake count, last acknowledgement, listener heartbeat deadline and resource waits. A heartbeat proves a listener was recently waiting, not that a model processed a notification. Hook configuration alone does not prove native Hook delivery. Token usage without host measurements remains unknown. A disconnected view retains the last known state. Display-only acquisition suspends when there are no subscribers and resumes from current state on reconnect. Closing the page does not cancel tasks. Stop the dashboard process to revoke its URL.

### 桌面事件接入

1. 先检查实际 CLI 的 help 是否包含 hook、wait-decision、ack、finish-decision、listen、wake 和 dashboard。旧发行包不会自动具有本地新代码。在原受控配置中增加仓库外、权限 0700 的 desktopInbox，每个运行实例使用独立收件目录，启动后再派单。
2. 按上方两个 JSON 示例合并项目配置。ZCode 只启用需要的 UserPromptSubmit、PermissionRequest 和 Stop，逐条核对命令后再信任。Antigravity App 使用项目的 `.agents/hooks.json`。Hook 仅接收标准输入，不需要控制者凭据。临时实测后移除本次 Hook，保留原有配置。
3. 一次委派完整、可独立验收的长任务，一次给全目标、写入范围、接口样例、验收命令和约束，让执行者自行组织内部步骤。只在成果能够独立开发和验收时拆分。同引擎和同实际检出保持互斥，依赖只阻止下游，不阻止无关成果并行。下游激活时才建立基线和申请占用，仍须检查预检时记录的检出、HEAD、共享输入和已验收依赖。
4. 保持原有只读确认、完整草稿校验、编号回读和停止证明。ZCode UserPromptSubmit 写入独立 submitted 候选提示，不能单独绑定桌面会话、替代 sent/queued 或唤醒 Codex。确认实际发送后立即报告 sent/queued，释放输入占用，再等待回复。延迟的提交提示不能覆盖已收到的 Stop。Antigravity 要求顶层会话和本轮标记匹配，后台仍忙、错误、取消分别记录。Hook 不能放行权限或判定通过。
5. 原协调会话使用 wait-decision 一次等待最多 45 秒，插件可以在本地有界续等。普通候选最多等另一端十秒，阻塞、只读确认和依赖边界优先处理。空 batch 不表示失败，complete 为 true 才结束。使用准确 batchId 和稳定 requestId 调用 ack 领取，处理期间保持该决策身份，后续新事件留给下一批。处理后用新的稳定 requestId 调用 finish-decision。结束决策不等于验收，验收仍使用准确 deliveryId。重复回执不能触发重复纠偏。
6. 原会话有活跃工具调用时可运行 `agent-bridge desktop listen --group team --json`，默认等待首个决策或任务组完成，`--timeout-ms N` 设置显式期限。它通过正在等待的工具结果恢复原会话，不能向空闲线程推送。宿主工具中断时重新连接原组，不重派任务。
7. 已有原线程所属的受控 Codex App Server 时，可改用 wake 和真实本地套接字路径。默认只投递一批，`--follow` 默认跟随到组完成，显式 timeout 上限为一小时。只向已加载且归属匹配的原线程投递工具结果，不创建或接管其他线程。已提交、已领取、已处理和已验收分别确认。通知和决策持久化，重启后先核对原组；结果未知时保留待办，禁止盲重发或伪造用户消息。每组只选一种通知方式。
8. 内存警告或严重时，开发、纠偏和验证进入 waiting_resource。本地退避检测连续正常读数后，开发和纠偏发出 resource-ready，协调者重新核对原会话、项目、权限、范围和工作区再 claim。已请求的 verify 仅在原配置、共享输入、依赖和快照仍有效时自动重试，变化则转为需要对账。未知读数不解除已知警告。长时间未恢复会形成 resource-delayed 决策。等待期间可取消，命令未启动不能算测试失败，禁止降低保护来通过实测。
9. 独立启动 dashboard，在宿主右侧打开返回的本机页面。地址带临时只读密钥，不发到聊天或共享日志。看板展示任务、依赖、真实验证、资源等待、待处理通知、唤醒次数、最后领取时间和监听心跳期限。心跳只说明最近有监听，不能证明模型已处理；Hook 已配置也不证明已经收到原生回报。未知 Token 用量保持未知。无观察者时暂停纯展示采集，重新连接后读取当前状态。关闭页面不取消任务，停止服务后链接失效。

这些接口和文档不构成真实桌面验收。完整闭环须分别记录原 Codex 会话自动恢复、资源等待与恢复、两个客户端从派单到真实代码验收的证据，并绑定应用版本、会话与本次源码。受控模拟或已加载测试线程的成功不能替代原日常桌面会话证据。

The described interfaces do not establish real desktop acceptance. Record the original
Codex conversation resuming, resource hold and recovery, and both clients completing
real code changes and acceptance independently, bound to application versions,
sessions and the tested source. Mock transport or a separately loaded test thread does
not establish that the everyday desktop conversation can be woken.

## Background execution and Codex Queue

English | [简体中文](#后台执行与-codex-queue)

Background execution uses `quietMode: true`. Each slot has a dedicated native
conversation and worker identity. It never falls back to desktop clicks, keyboard
input, the clipboard or a phone remote-control connection. Give each worker one
complete outcome with scope, interface, tests and acceptance criteria. The worker
plans its internal investigation, implementation and tests.

The [complete configuration template](examples/quiet/bridge-config.example.json)
uses these trusted registration fields:

- `desktopProfiles[].workerRef` names a configured `clients[]` entry with
  `role: "worker"`, an exact `sessionId` and one `projectIds` entry.
- The worker and profile engines must match when the client specifies an engine.
  Profiles cannot share a worker or session. The coordinator has its own session.
- `transport` is `zcode-mcp` or `antigravity-sidecar`. The reserved `zcode-remote`
  mode requires a separately reviewed integration. It does not open a browser.
- `simulated: true` labels a mock slot. It grants no permissions and supplies no
  execution adapter. Never remove this label to claim real client acceptance.
- `desktopInbox` points to the private native Hook inbox outside every repository.
  Both background transports require it. Prepare the native hooks before work.
- Optional `codexQueue` contains the explicitly selected absolute `executable`
  path and the canonical, current-user-owned Codex `home` directory. `home` means
  the original session's `CODEX_HOME`, not its workspace or the operating system home.

The [group template](examples/quiet/group.example.json) sets `quietMode: true`,
`wakeTransport: "codex-queue"`, and `completionPolicy: "all-complete"`. Every task
must select at least one registered independent verification. The originating
Codex thread UUID comes from `CODEX_THREAD_ID`. CLI input must omit
`coordinatorSessionId`; a model-supplied identity does not replace host identity.

| Completion policy  | Decision behavior                                                                                                               |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------- |
| `all-complete`     | Gather independent ordinary results until the group is ready for joint review.                                                  |
| `dependency-ready` | Also surface an upstream result when its acceptance can unlock downstream work.                                                 |
| `exception-only`   | Surface exceptions and required upstream acceptance. Ordinary terminal results update the panel without waking the coordinator. |

An `exception-only` group can therefore await human review without an automatic
final wake. Use `all-complete` when automatic joint acceptance is the goal.
Upstream tasks must be accepted before downstream dispatch, including when the
completion policy suppresses ordinary final notifications.

Run preflight and create using the normal exact group and request identities:

```sh
agent-bridge --config /absolute/private/bridge.json desktop preflight --spec-file group.json --json
agent-bridge --config /absolute/private/bridge.json desktop create --spec-file create.json --json
```

`create.json` is the group input with a stable `requestId`. Retain it for an
uncertain retry. Runtime workers claim tasks automatically. Do not issue the
GUI `desktop claim` or `desktop report` flow for a quiet group.

ZCode's dedicated native conversation loads its worker MCP endpoint:

```sh
agent-bridge --config /absolute/private/bridge.json --caller-ref worker-z worker mcp --group team --slot Z
```

Ask that conversation once to wait with `bridge_worker_wait`. It receives one
complete task as a tool result and plans its work. Set the host's MCP timeout
above the requested wait (default 45 seconds, maximum 300000 ms). The adapter
renews empty local waits within that one tool call. Only the dedicated worker
stdio endpoint accepts both the desktop initialize handshake and modern MCP. A fully stopped ZCode conversation needs an
explicit startup through a supported host path. MCP waiting alone cannot start it.

Antigravity uses the [native Sidecar template](examples/quiet/sidecar.json):

```sh
agent-bridge --config /absolute/private/bridge.json --caller-ref worker-a worker sidecar --group team --slot A
```

This command belongs in the native Sidecar environment, where the App supplies
`agentapi`. Enable the plugin Sidecar explicitly using Antigravity settings. Its
exact bound conversation must also load `worker mcp` using `worker-a`. It exposes
`bridge_worker_status`, `bridge_worker_report` and `bridge_worker_finish`. Work is
delivered exclusively by the Sidecar.
A successful native `send-message` means submitted delivery, not completed work.
Unknown delivery exits and remains reserved for reconciliation. There is no blind
resend after restart. These [worker templates](examples/quiet/README.md) describe
the complete MCP and Hook setup boundary.

Both clients use `bridge_worker_report` for running, blocked or unknown states.
At completion, call `bridge_worker_finish` with the exact `actionId`, `marker`, a
stable `requestId`, `queueEmpty: true` and `toolsIdle: true`. All other tools must
have ended. Then immediately emit a final answer beginning with the exact
`[slot marker]` and stop the round. Finish and the matching native Stop are separate
required evidence. ZCode MCP-delivered input has no new `UserPromptSubmit`, so its
Stop payload must carry that final assistant marker. Antigravity must report the
same top-level session with `fullyIdle: true`. Neither Hook nor worker assertion
alone accepts the task. The runtime checks scope and snapshot, runs registered
verification, and exposes the delivery for coordinator review.

Background verification uses one local lane. Two workers may develop concurrently,
while their independent Bridge checks run sequentially. Worker commands that bypass
the Bridge cannot be resource-limited by that lane. macOS pressure holds new work
and verification; stable recovery resumes safe pending operations. Keep the host
apps and Bridge running. Closing a control connection does not cancel long tasks.

During a service restart, workers and the listener authenticate again with capped
backoff. Explicit stops and listener timeouts end the wait. A lost claim or send
receipt requires reconciliation. A changed registration keeps automatic pickup
disabled. Acknowledge only a current queued or dispatching notice within ten minutes.
If the result is unknown or `STALE_NOTICE` is returned, use `desktop get` on the
original group for read-only inspection.

At startup and before major work stages, use `bridge_worker_status` with the current
actionId and marker. A pending cancellation requires stopping work and draining all
tools and edits before reporting finish and emitting the bound final marker.
When a worker cannot report, the originating controller can reconcile after
`desktop cancel`. Verify the exact round independently. Only then report stopped
with the original action, session, marker, and all of `cancelled`, `stopped`,
`toolsIdle` and `queueEmpty` true. Cancellation never accepts work.

Report blocked while waiting for permission and running on resumption. The panel
counts observed work intervals and labels incomplete evidence. Unclaimed corrections
trigger one `feedback-overdue` reminder after 60 seconds or the shorter task timeout.
Restore the original worker wait without resending the task. Resource holds freeze
admission deadlines. On the first pressure warning, defer the remaining checks.
Resume only after stable recovery and validation of the original inputs.

Start one notification channel for the group:

```sh
agent-bridge --config /absolute/private/bridge.json desktop wake --group team --transport codex-queue --follow --json
```

This transport invokes the configured executable's `queue --thread <exact UUID>`
with a fixed, short machine notice. It does not put executor output or commands in
the message. `queue` records a user-role message, so enable this only for an
explicitly authorized original thread. Its notice grants no new authority.
Enqueue success records `queued`; only original-session pickup records receipt.
The native queue can service a loaded idle thread, but a successful exit does not
prove an unloaded thread resumed. This adapter never starts another daemon,
resumes an unrelated thread or automatically resends an ambiguous delivery.

On wake, read the bound group and current decision, match the notice's event ID
against `coordination.notificationId`, then acknowledge both identities:

```json
{
  "groupId": "team",
  "batchId": "BATCH_FROM_RESPONSE",
  "notificationId": "EVENT_UUID_FROM_NOTICE",
  "requestId": "pickup-1"
}
```

Pass this JSON to `desktop ack --spec-file - --json`. Read the returned event list,
which includes events merged before pickup. Resume `activeDecision` instead of
claiming twice. Inspect the exact delivery and use `desktop review` with its
`deliveryId`. After joint review or scoped correction, call `desktop finish-decision`
with the same `batchId` and a new stable request ID. Finishing a decision and accepting
a delivery are distinct operations. `--follow` waits until group completion by
default; explicit `--timeout-ms` limits that listener's lifetime.

### Recover a Queue notice after a delivery failure

Keep the group read-only on `STALE_NOTICE`. Read `desktop get` in the original
thread. If a decision already exists, resume it and finish the same decision.
For an unknown or expired notice, check the exact event in the original thread
and its queue. Stop the original sender and confirm no enqueue is in flight.
Only proceed with a human-confirmed outcome for that notice. An empty queue,
elapsed time or the machine message alone cannot establish the outcome.

- `received` claims the original batch without resending. Recheck the returned
  events, finish that decision and leave later events for the next batch.
- `not-sent` releases an unconfirmed attempt only when it provably never ran.
- `discarded` releases an expired notice or one with a missing receipt only after
  verifying it was queued and removed without delivery. A live listener can then notify about pending work.

Use a stable request ID and an opaque evidence reference, never private text.
If uncertain, keep the reservation. Check the original listener after recovery.

```json
{
  "groupId": "team",
  "batchId": "BATCH_ID",
  "notificationId": "EVENT_UUID",
  "requestId": "recover-1",
  "resolution": "received",
  "senderStopped": true,
  "evidenceRef": "user:42"
}
```

```sh
agent-bridge --config /absolute/private/bridge.json desktop reconcile-notice --spec-file recovery.json --json
```

The panel separates transport, simulation labels, work overlap, queued notifications,
pickup and review. It does not infer real Token savings or host compatibility from
mock execution. The optional [Remote DOM port](examples/quiet/remote.md) requires
trusted exclusive connection evidence and reviewed selectors. It is unavailable
without them and never takes a user's phone connection.

This source supports mock validation without ZCode credits. Mock workers, a local
model fixture and an isolated official Codex process do not establish real ZCode
execution, installed Antigravity Sidecar compatibility or wake of an everyday
Codex conversation. Record those separately, with source and host versions.
Remove trial Hook/MCP/Sidecar registration afterward; preserve ordinary sessions.

## 后台执行与 Codex Queue

[English](#background-execution-and-codex-queue) | 简体中文

设置 `quietMode: true` 后，每个执行端使用独立的原生会话和 worker 身份，后台领取
完整任务，不自动回退到窗口、键鼠、剪贴板或手机远控。一次给全目标、范围、接口、
测试与验收条件，由执行者自行安排内部步骤。

[完整配置示例](examples/quiet/bridge-config.example.json) 中，desktopProfiles 的
workerRef 对应 role 为 worker 的客户端。客户端必须绑定精确 sessionId 和唯一项目，
同一 worker 或会话不能在多个 profile 复用。协调者使用自己的会话身份。transport
选择 zcode-mcp 或 antigravity-sidecar。simulated 为 true 仅标记模拟，不能授予权限或
自动提供模拟执行器。zcode-remote 保留给经过复核的可选集成，不自动打开浏览器。

两端需提前配置原生 Hook，desktopInbox 指向仓库外的私有收件目录。
codexQueue.executable 是明确指定的 Codex 可执行文件绝对路径，home 是原会话实际
使用的 CODEX_HOME 绝对规范路径，要求归当前用户所有。不要填项目路径或系统用户目录。

[任务组示例](examples/quiet/group.example.json) 使用 quietMode、wakeTransport 为
codex-queue，completionPolicy 为 all-complete。每项必须有已登记的独立验证。
coordinatorSessionId 由 CLI 从 CODEX_THREAD_ID 注入，输入文件不能提供。

| 完成策略         | 行为                                             |
| ---------------- | ------------------------------------------------ |
| all-complete     | 汇总独立成果，准备完成后统一验收。               |
| dependency-ready | 上游结果达到验收点时可提前通知，验收后解锁下游。 |
| exception-only   | 仅通知异常和必要上游审批，普通终态只更新看板。   |

因此 exception-only 可能等待人工主动检查，不保证最终自动唤醒。要求全部完成自动
统一验收时选择 all-complete。无论策略如何，下游均须等待上游已验收。

使用原协调会话执行 preflight 和 create，create 输入增加稳定 requestId。后台组由
worker 原子领取作业，不调用 GUI 模式的 desktop claim/report。完整命令见英文段落。

ZCode 专用桌面会话加载 worker mcp，caller-ref 指向 worker-z，并固定 group 和 slot。
给它一次任务组目标并要求调用 bridge_worker_wait，宿主 MCP 超时应大于
请求的等待时长。默认 45 秒，最长 300000 毫秒，执行端在同一次工具调用内本地续等。
仅专用 Worker 标准输入输出端点兼容桌面 initialize 握手与新版协议。
已经完全停止的会话需要宿主支持的显式启动，MCP 本身无法主动启动它。

Antigravity 通过原生 Sidecar 启动 worker sidecar，使用宿主提供的 agentapi 向绑定会话
发送任务。需在原生设置显式启用；同一会话还需加载 worker-a 的 worker mcp。
它仅暴露状态、回报和完成工具。native send-message 成功仅说明候选送达；结果模糊时退出，
保留领取记录，先对账再继续，重启不能盲目重发。

执行者用 bridge_worker_report 回报运行、受阻或未知。其他工具全部结束、输入队列为空
后，调用 bridge_worker_finish，提供准确 actionId、marker、稳定 requestId，以及
queueEmpty 和 toolsIdle 为 true。随后最终回复以原 [slot marker] 开头并结束本轮。
完成声明与原生 Stop 必须同时匹配。ZCode 通过 MCP 领到任务不会触发新的
UserPromptSubmit，其 Stop 需包含最终回复标记。Antigravity 需原顶层会话和
fullyIdle 为 true。运行时复核范围和快照、执行登记验证后，由协调者审阅实际交付。

独立验证共用一个本地执行通道。两端可并行开发，Bridge 的验证错峰。执行者自行绕过
Bridge 发起的重型命令无法被该通道限制。内存压力保护和稳定恢复保持有效。长期工作
需保持客户端与 Bridge 运行，控制连接断开不等于取消任务。

运行服务重启后，监听和执行端退避重连并重新认证。手动停止或到达监听期限时退出等待。
领取或发送回执不明时先对账。登记变化时禁止自动接手。仅在通知仍处于 queued
或 dispatching 且未超过十分钟时确认领取。结果未知或返回 STALE_NOTICE 时，
仅通过 desktop get 只读核对原组。

执行端在开工和重要阶段边界用原 actionId 与 marker 调用 bridge_worker_status。
收到取消请求后停止工作，清空待处理输入，确认工具停止后再报告 finish 与原标记。
无法正常回报时，原协调者先请求 desktop cancel，独立核实原轮次、工具和队列，
再用原 actionId、sessionId 和 marker 报告 stopped。此时 cancelled、stopped、
toolsIdle 和 queueEmpty 均须为 true。取消不计入验收。

等待权限时报告 blocked，恢复时报告 running。看板按执行区间统计重叠，标记缺失证据。
纠偏在 60 秒内无人领取时通知一次 feedback-overdue，任务超时更短时取较短值。
恢复原会话等待，不重复派单。资源暂停期间冻结领取期限，首次压力警告即暂停剩余验证，
稳定恢复后先核对原始输入，再继续未完成的检查。

原协调会话启动 desktop wake --group team --transport codex-queue --follow --json，
使用同一私有配置。程序只投递固定简短通知，不携带执行者回复、代码或命令。
codex queue 写入用户角色消息，需要明确授权该原线程。机器通知不增加操作权限。
队列返回成功只记为 queued，原会话实际领取后才记为已接手。已加载的空闲线程可处理
队列；未加载线程的成功入队不能当作恢复成功。程序不另起 daemon、不恢复其他会话，
结果未知不自动重发。

唤醒后读取原组及待处理决策，将通知 event UUID 与 coordination.notificationId 比对，
把 groupId、batchId、notificationId 和稳定 requestId 提交给 desktop ack。核对返回的
合并事件列表，已有 activeDecision 时继续该轮，不重复领取。审查实际 deliveryId 后
调用 desktop review，处理完这一轮再用原 batchId 和新 requestId 调用
finish-decision。结束决策不代表交付通过。follow 默认持续至组完成，timeout-ms 可限时。

### Queue 投递故障恢复

收到 `STALE_NOTICE` 后先在原线程运行 `desktop get`，保持只读。已有 decisionId 时
继续并结束原决策。对未知或过期的通知，核对原线程与队列中的准确事件，停止原投递
进程并确认没有在途写入。仅在用户明确核实并授权本条通知的处理结果后继续。队列
为空、经过一段时间或仅有机器通知均不足以证明投递结果。

- 已收到时用 `received` 接手原批次，核对返回事件后结束本次决策。后来的事件保留给下一批。
- 已确认从未投递时用 `not-sent` 释放未确认的占位。
- 通知过期或回执丢失时，仅在确认原消息已入队、未送达且已移除后用 `discarded` 释放。监听器可再通知待处理事件。

使用稳定 requestId。evidenceRef 只填核实记录编号，不含私密正文。无法核实时保留占位。
恢复后检查原监听器是否在线。

```json
{
  "groupId": "team",
  "batchId": "BATCH_ID",
  "notificationId": "EVENT_UUID",
  "requestId": "recover-1",
  "resolution": "received",
  "senderStopped": true,
  "evidenceRef": "user:42"
}
```

```sh
agent-bridge --config /absolute/private/bridge.json desktop reconcile-notice --spec-file recovery.json --json
```

看板分别显示后台通道、模拟标签、实际重叠、已入队、领取和验收。未知 Token 保持未知。
[可选远控端口](examples/quiet/remote.zh-CN.md) 需要可信独占证明和经过审核的选择器，
缺少任一条件便拒绝，不占用手机连接。

ZCode 无额度时可先 Mock 验证，但模拟执行、隔离官方 Codex 及本地模型都不能证明
真实 ZCode、已安装 Antigravity Sidecar 或日常 Codex 原线程已通过验收。分别记录本次
源码、应用版本和证据，实测后移除临时 Hook、MCP 和 Sidecar 配置，保留普通会话。
