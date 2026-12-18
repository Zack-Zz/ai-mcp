# 后台执行端适配

[English](README.md) | 简体中文

示例要求本地构建具备 `worker mcp` 和 `worker sidecar`。先替换所有路径与身份，
使用客户端原生配置入口导入。程序不会写全局宿主配置，实测后移除临时配置。

ZCode 使用启用了执行端 MCP 的独立桌面会话。先给一次完整任务组目标，要求调用
`bridge_worker_wait`，等待在本机完成。已经完全停止的会话无法由该 MCP 主动启动。
宿主 MCP 超时应大于请求的等待时长。默认 45 秒，最长 300000 毫秒，本地续等。
接收任务后由执行端自行组织实现、测试和内部复审。

Antigravity 在宿主原生 Sidecar 环境运行示例，使用 App 提供的 `agentapi`。
通过宿主设置显式启用，预先绑定已有会话 ID，不创建其他会话或切换前台。
同一会话还需配置 `worker mcp`，使用 Antigravity 执行端身份，只提供状态、回报与完成工具。

Sidecar 领取持久化作业，使用 `agentapi send-message` 发送完整任务。
只有执行端在真正开工后使用 `bridge_worker_report` 回报 `running`。
超时或结果不明确时记录 unknown 并结束进程。重启不能重放已领取的任务，
继续派发前需对账原会话。调用成功仅表示候选送达，不表示任务完成。

执行阶段切换时用 actionId 和 marker 调用 `bridge_worker_status`。收到取消后停止新操作，
清空待处理输入并停止工具。中断时由原协调者对账，纠偏继续使用原会话领取。

两端确认其他工具均已结束、待处理输入队列为空后，调用 `bridge_worker_finish`。
提供原 actionId、marker、稳定 requestId，以及 `queueEmpty: true` 和 `toolsIdle: true`。
随后最终回复以准确的 `[slot marker]` 开头并停止本轮。执行者声明、原生 Stop 回报和
独立验证分别核对。

适配器不会激活应用、模拟鼠标键盘、读写剪贴板或占用手机远控。
ZCode 远控不作为自动回退，需要时单独配对并核查是否已有手机占用连接。

原生协议参考 [ZCode MCP](https://zcode.z.ai/cn/docs/mcp-services) 和
[Antigravity Sidecars](https://antigravity.google/docs/sidecars/)。Mock 测试不能证明
已安装宿主加载了这些配置，真实调用需要单独验收。
