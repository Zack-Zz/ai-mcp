# 可选的 ZCode 远控 DOM 端口

[English](remote.md) | 简体中文

`src/quiet/remote.ts` 导出 `sendZCodeRemote(job, options)`，默认禁用，未作为
CLI 自动回退。它接受可信集成提供的已配对专用后台网页，不包含浏览器依赖、
登录、配对、导航、凭据读取和接管手机连接。

`RemotePage` 提供 `url()` 与 `locator(selector)`，定位器提供 count、textContent、
inputValue、fill、click 和 isEnabled。只能使用后台 DOM，不能传入系统输入包装器。
示例 selector 都是占位符，不表示官方真实 HTML。先检查获授权网页，再审核选择器，
每项必须恰好匹配一个元素。

目前仅允许 `https://zcode.z.ai`，该域名来自官方文档，真实配对端点可能使用其他域名。
其他 origin 会拒绝，需要官方依据和代码复核后扩展。不得把配对链接或凭据公开。

可信连接管理器必须实现 `acquireExclusive()`。租约绑定准确设备、会话、有效期及
实时 `verify()`，证明不会挤掉手机连接。模型参数中的布尔值或页面文字不能作为证明。
当前没有原生连接所有权提供器，未接入该证明时必须拒绝，因此真实远控兼容仍待验证。
程序不会根据外部参数动态导入 Playwright 或任意模块。

`reserve(actionId)` 由 Bridge 持久化领取记录实现，同一动作只允许一次。填入后未能
精确回读时需对账。点击后断线或缺失明确回执返回 DELIVERY_UNKNOWN，禁止自动重试。
成功要求输入框清空、最后送出的消息正文与完整任务单逐字一致。

可调用示例见 [英文说明](remote.md)。官方远控文档确认手机选择任务不会强制切换
桌面任务，但同一连接只允许一个手机控制端。
[官方说明](https://zcode.z.ai/cn/docs/remote-control)

Mock 测试只验证拒绝条件与绑定，不能宣称真实网页、独占租约和投递延迟已验收。
