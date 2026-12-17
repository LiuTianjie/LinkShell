# LinkShell 模块与 Agent 协议审查 · 2026-12-04

审查基线：[LinkShell `9daa16f0`](https://github.com/LiuTianjie/LinkShell/tree/9daa16f049a051a9abd35b7f87deb927762b97fe)。七条并行审查线：Codex、Claude Code、通用 ACP、网关与隧道、客户端、原生屏幕、Live Activities / Watch；主审串起 Host、SQLite、共享 RPC、MCP Apps、CLI 和 CI。代码链接固定在审查提交。本文是静态审查，不是线上事故报告，也不是各平台的兼容性认证；没有运行测试或构建，没有启动被审查的 Agent CLI、网关或设备。

## 先读结论

**保留三条适配路线，不建议为“统一协议”重写。** Codex 共用 app-server、Claude 转交写入权、通用 ACP 按握手协商，解决的是三个不同的问题。最有影响的缺口发生在两层给同一件事赋了不同含义：连接断开不代表进程退出，审批关闭不代表用户允许，Host 已排队也不代表 Agent 已收到。

| 建议先处理 | 为什么 | 涉及条目 |
|---|---|---|
| **让用户按下的「允许 / 停止 / 接管」含义保持不变** | Codex 审批少展示权限范围；Claude 超时仍可移交写入权，且可能丢失临时限制；ACP 单独停止子代理后，旧审批仍可能被回答。 | X2、C1/C2、A1/A2 |
| **防止丢工作、重复执行或操作错屏** | Git 状态未知时不应自动删工作树；忙时排队与手动重试分别存在丢失、重复窗口；Windows 双屏恢复需要用实际画面验证输入目标。 | H2、H1/U1、S1 |
| **把连接故障限制在连接内** | Host 的一条 Codex 控制连接与网关的一条 WebSocket 都有把故障扩大给其他用户 / 会话的路径。两者根因不同，应各自隔离。 | X1、G1 |

**优先级口径：** P1 指有错授权、数据丢失、错误执行或故障扩散后果，建议优先修复或安排实机确认；P2 指触发条件较窄的兼容、恢复或呈现错误。评级按后果和源码证据给出，不代表已知线上发生率。

## Agent 协议：对齐与差异

| 用户做同一件事 | Codex app-server | Claude Code | 通用 ACP |
|---|---|---|---|
| 电脑和手机打开同一会话 | 支持的 app-server 可多客户端加入；其他进程持有的会话另走观察 / 兼容路径。 | 桌面 TUI 与远程适配器接力；同一原生记录应只有一个写入者。 | 客户端初始化后按 Agent 宣告的能力操作；不是接管任意现有 CLI 窗口。 |
| 重连后找回上下文和消息 | 原生 thread 历史、实时事件与 Host 缓存分工。 | 原生 transcript 负责历史，远程操作使用 ACP；会话 ID 相同不代表启动策略全部相同。 | v1 的 `loadSession` 可回放；只有 `resume` 时不承诺历史。实验 v2 另走带游标的回放，不当作 v1 稳定保证。 |
| 忙时发消息 / 判断完成 | 原生 steer 和 turn 事件；不是 `turn/start` 一返回就结束。 | 受当前写入方和适配器能力约束；桌面已让位与手机已受理是两个动作。 | v1 的 prompt 最终结果与实验 v2 的状态更新是不同完成依据；不应统一按请求已回包收尾。 |

本地定义：[Codex](https://github.com/LiuTianjie/LinkShell/blob/9daa16f049a051a9abd35b7f87deb927762b97fe/packages/host/src/drivers/codex/driver.ts#L259-L276)、[Claude](https://github.com/LiuTianjie/LinkShell/blob/9daa16f049a051a9abd35b7f87deb927762b97fe/packages/host/src/drivers/claude/driver.ts#L228-L241)、[ACP](https://github.com/LiuTianjie/LinkShell/blob/9daa16f049a051a9abd35b7f87deb927762b97fe/packages/host/src/drivers/acp/behavior.ts#L5-L23)。版本锚点：[原生 CI 固定 Codex 0.163.0、Claude Code 2.1.301](https://github.com/LiuTianjie/LinkShell/blob/9daa16f049a051a9abd35b7f87deb927762b97fe/packages/host/test/real-agents/package.json#L7-L10)；[Host 固定 ACP SDK 1.8.0、Claude ACP 0.91.0、Claude Agent SDK 0.3.301](https://github.com/LiuTianjie/LinkShell/blob/9daa16f049a051a9abd35b7f87deb927762b97fe/packages/host/package.json#L47-L54)。以下把厂商约定、开源实现和本地缺口分别列出。官方网页可能随版本滚动；采用当前公开规范判断互操作边界时，不反推旧版也有同一承诺。

### X1 · P1：Codex 控制连接断开，不等于 app-server 进程退出

条件限定在 macOS / Linux 上 **LinkShell 自建**的 app-server：Host 的 Unix WebSocket 握手成功后关闭，但子进程还活着。[连接关闭回调](https://github.com/LiuTianjie/LinkShell/blob/9daa16f049a051a9abd35b7f87deb927762b97fe/packages/host/src/drivers/codex/app-server.ts#L68-L75)进入[驱动故障路径](https://github.com/LiuTianjie/LinkShell/blob/9daa16f049a051a9abd35b7f87deb927762b97fe/packages/host/src/drivers/codex/driver.ts#L2209-L2245)，活跃回合先被标记为错误，再[停止自建子进程](https://github.com/LiuTianjie/LinkShell/blob/9daa16f049a051a9abd35b7f87deb927762b97fe/packages/host/src/drivers/codex/app-server.ts#L268-L277)。其他共用此进程的 TUI 或回合可能一并被中断。**普通手机掉线和 Codex 自己的共享 daemon 不属于这个条件。** [OpenAI 的双客户端用例](https://github.com/openai/codex/blob/2d42293d1d32079068f1e4ed8aa70fdbf146ec01/codex-rs/app-server/tests/suite/v2/connection_handling_websocket.rs#L535-L550)区分连接关闭与服务退出；它不承诺无人订阅的 thread 永久保活。建议先重连原进程、核对实际回合状态；仅在确认进程退出或无法恢复时重启。

### X2 · P1：权限卡片没有显示即将批准的具体范围

[本地审批映射](https://github.com/LiuTianjie/LinkShell/blob/9daa16f049a051a9abd35b7f87deb927762b97fe/packages/host/src/drivers/codex/mapper.ts#L1210-L1226)优先展示 `reason`，没有理由时也仅显示顶层类别；选允许后回传的是完整权限对象及本回合 / 本会话期限。用户可能在没看见具体路径、读写或网络范围时作决定。这是**知情不足，不是授予超出请求的权限**。[OpenAI 的 schema](https://github.com/openai/codex/blob/2d42293d1d32079068f1e4ed8aa70fdbf146ec01/codex-rs/app-server-protocol/src/protocol/v2/permissions.rs#L846-L858)区分理由与权限；[官方 TUI](https://github.com/openai/codex/blob/2d42293d1d32079068f1e4ed8aa70fdbf146ec01/codex-rs/tui/src/bottom_pane/approval_overlay.rs#L795-L807)分别显示；[社区维护的 codex-acp 适配器](https://github.com/agentclientprotocol/codex-acp/blob/dc65c0e2fb02d43ab98cb34dbb15c6cbff255c56/src/permissions/CodexApprovalHandler.ts#L100-L122)也把结构化权限传给工具卡，把 `reason` 放在说明里。建议在选择期限前显示实际规则；规范不规定 UI 必须长成官方 TUI 的样子。

**旧版本边界（X3 · P2）：** 选择非最后一轮分叉时，[LinkShell 发送 `lastTurnId` 并接受成功响应](https://github.com/LiuTianjie/LinkShell/blob/9daa16f049a051a9abd35b7f87deb927762b97fe/packages/host/src/drivers/codex/driver.ts#L503-L523)。[Codex 0.142.0 的服务端](https://github.com/openai/codex/blob/3a76f3ac68c8949d1cac6ea769b6ec7b8953a415/codex-rs/app-server/src/request_processors/thread_processor.rs#L3387-L3396)沿用全部历史，而 [0.143.0](https://github.com/openai/codex/blob/c4d748f586a84a3ed5b6aceb82e9a1db4abb1cda/codex-rs/app-server/src/request_processors/thread_processor.rs#L3452-L3459)才按截点裁剪。若支持前一版，不要仅凭 RPC 成功推断截点生效；可用[现有 Host 回放分叉](https://github.com/LiuTianjie/LinkShell/blob/9daa16f049a051a9abd35b7f87deb927762b97fe/packages/host/src/hub.ts#L871-L880)并标明不是原生完整分叉。此项不是对 CI 所固定 0.163.0 的缺陷指控。

**值得保留：** [OpenAI App Server 官方文档](https://developers.openai.com/codex/app-server/)中的初始化顺序与 `turn/steer` 的 `expectedTurnId` 在本地均有对应；而且[另一客户端已解决审批时会撤回本地请求](https://github.com/LiuTianjie/LinkShell/blob/9daa16f049a051a9abd35b7f87deb927762b97fe/packages/host/src/drivers/codex/driver.ts#L2406-L2419)。以上 OpenAI 源码示例主要来自 [0.174.0](https://github.com/openai/codex/releases/tag/rust-v0.174.0)，与本项目 CI 安装版本分列。

### C1 / C2 · P1：Claude 接力须保住写入权和工具边界

1. **C1：超时不是桌面已让位。** [CLI](https://github.com/LiuTianjie/LinkShell/blob/9daa16f049a051a9abd35b7f87deb927762b97fe/packages/cli/src/commands/host.ts#L759-L776)正常会等原 Claude 子进程退出才回执；[Host](https://github.com/LiuTianjie/LinkShell/blob/9daa16f049a051a9abd35b7f87deb927762b97fe/packages/host/src/rpc/server.ts#L974-L984)却把回执和 15 秒超时都当作成功，随后[驱动继续接管并 resume](https://github.com/LiuTianjie/LinkShell/blob/9daa16f049a051a9abd35b7f87deb927762b97fe/packages/host/src/drivers/claude/driver.ts#L1330-L1359)。如果旧进程仍在写，同一 transcript 可能有两个写入者。[Anthropic 会话文档](https://code.claude.com/docs/en/sessions#branch-a-session)明确说明并行恢复同一记录可能在后续恢复时缺消息；[退出钩子的等待预算可调](https://code.claude.com/docs/en/hooks#sessionend)。建议只在收到退出回执或另有可靠证据证明旧写入者已退出后接管；超时保留旧所有权，提示可重试。
2. **C2：启动时的临时工具限制没有随接力传递。** 对普通 resume，[Anthropic 要求重传工具访问等 CLI 参数](https://code.claude.com/docs/en/sessions#flags-to-pass-again-when-you-resume)。[社区适配器 0.91.0](https://github.com/agentclientprotocol/claude-agent-acp/blob/c0af592d252e6bd072b53407f618a9dd4cd02797/src/acp-agent.ts#L10789-L10802)在无显式工具集时选默认集，而 LinkShell [远程恢复参数](https://github.com/LiuTianjie/LinkShell/blob/9daa16f049a051a9abd35b7f87deb927762b97fe/packages/host/src/drivers/claude/driver.ts#L1350-L1359)、[路由元数据](https://github.com/LiuTianjie/LinkShell/blob/9daa16f049a051a9abd35b7f87deb927762b97fe/packages/host/src/drivers/claude/driver.ts#L1578-L1584)和[交还桌面参数](https://github.com/LiuTianjie/LinkShell/blob/9daa16f049a051a9abd35b7f87deb927762b97fe/packages/host/src/drivers/claude/driver.ts#L1129-L1134)不保留桌面命令行的工具白 / 黑名单。结果是原先仅由启动参数排除的工具，接力后可能重新可用；这**不等于**持久化或托管拒绝规则失效。应保留有效限制，不能等价表达时不要静默接管。

**值得保留：** [Anthropic 权限回调是请求决定，不是执行完成的证明](https://code.claude.com/docs/en/agent-sdk/permissions#how-permissions-are-evaluated)；[开源适配器把仍到达的审批交给客户端](https://github.com/agentclientprotocol/claude-agent-acp/blob/c0af592d252e6bd072b53407f618a9dd4cd02797/src/acp-agent.ts#L9790-L9803)。LinkShell [无法映射审批时取消而非放行](https://github.com/LiuTianjie/LinkShell/blob/9daa16f049a051a9abd35b7f87deb927762b97fe/packages/host/src/drivers/acp/driver.ts#L1317-L1338)。UI 如何展示没有结果的审批是另一层的问题（U2）。

### A1 / A2 · P1；A3 · P2：ACP 的行为必须跟随实际协商结果和被取消的会话

| 项 | 官方约定 / 开源对照 | LinkShell 偏差、影响与建议 |
|---|---|---|
| **A1 · P1　原生 v2 的本机服务边界** | [v2 迁移规范](https://agentclientprotocol.com/protocol/v2/migration#client-file-system-and-terminal-execution-removed)删除客户端文件系统和终端执行能力；Agent 自有终端的显示是另一回事。[Claude ACP 的 v2 实现](https://github.com/agentclientprotocol/claude-agent-acp/blob/c0af592d252e6bd072b53407f618a9dd4cd02797/src/v2/initialize.ts#L19-L29)也明确区分。 | [入站服务分派](https://github.com/LiuTianjie/LinkShell/blob/9daa16f049a051a9abd35b7f87deb927762b97fe/packages/host/src/drivers/acp/driver.ts#L1303-L1315)未按协商版本收窄。对用户已经配置、已建会话的远程 Agent，真正协商到 v2 以后，Host 仍可能提供只属于 v1 的本机服务。按**协商后的有效版本和授权**拒绝不适用的方法，区分真正 v2 和已识别的 v1 兼容实现。这个发现不意味着未配置的公网对端可以访问 Host。 |
| **A2 · P1　单独取消子代理** | 子代理功能可选；一旦选择取消该会话，[v1 规范明确要求（MUST）对其待处理权限请求回 `cancelled`](https://agentclientprotocol.com/protocol/v1/subagents#pending-requests)，并不要求一并关闭其他会话的审批。[CodeCompanion.nvim](https://github.com/olimorris/codecompanion.nvim/blob/73404a126d54ed337b2f78d4309a2103f9329d9c/lua/codecompanion/acp/subagents.lua#L131-L158)按子会话撤回。 | [根会话取消会清理审批，子会话分支只发取消通知](https://github.com/LiuTianjie/LinkShell/blob/9daa16f049a051a9abd35b7f87deb927762b97fe/packages/host/src/drivers/acp/driver.ts#L793-L812)；[现有夹具甚至保留了停止后再回答原审批的预期](https://github.com/LiuTianjie/LinkShell/blob/9daa16f049a051a9abd35b7f87deb927762b97fe/packages/host/test/acp-extensions.e2e.test.ts#L119-L130)。用户停止子代理后仍能产生旧批准响应，**不代表工具已实际执行**。应只让目标子会话的待批请求失效，保留父会话、兄弟会话的审批。 |
| **A3 · P2　双方没有共同版本** | [v2 初始化规范](https://agentclientprotocol.com/protocol/v2/initialization#version-negotiation)规定返回 `-32022` 及支持版本；[上游 SDK 路由实现](https://github.com/agentclientprotocol/typescript-sdk/blob/89a878b2319725fba8542b10e37d42c08d86a824/src/protocol-router.ts#L241-L255)就是这样处理。 | 默认 v1 连接仅支持 v2 的 Agent 时，[仅成功响应中的版本不匹配被映为不兼容](https://github.com/LiuTianjie/LinkShell/blob/9daa16f049a051a9abd35b7f87deb927762b97fe/packages/host/src/drivers/acp/connection.ts#L195-L208)。标准错误会进入[可重试失败](https://github.com/LiuTianjie/LinkShell/blob/9daa16f049a051a9abd35b7f87deb927762b97fe/packages/host/src/drivers/acp/driver.ts#L972-L979)和[最高 30 秒的退避重启](https://github.com/LiuTianjie/LinkShell/blob/9daa16f049a051a9abd35b7f87deb927762b97fe/packages/host/src/drivers/acp/driver.ts#L998-L1007)。应停止自动尝试，显示双方版本，待用户改配置再握手，不自动升 v2。 |

**版本与覆盖边界：** 对照了[官方版本化 schema](https://github.com/agentclientprotocol/agent-client-protocol/tree/33f8407acb03ce09ae5cb933d386a128b3b0c613/schema)与[本仓采用的 SDK 1.8.0 schema](https://github.com/agentclientprotocol/typescript-sdk/tree/f4ea219505fcafcb3fa63e00f1c24559755c4b6b/schema)。[LinkShell 的默认值和对部分 v1 形态实现的识别](https://github.com/LiuTianjie/LinkShell/blob/9daa16f049a051a9abd35b7f87deb927762b97fe/packages/host/src/drivers/acp/connection.ts#L186-L208)不是“所有 Agent 都支持完整 v2”。抽查[本地注册表](https://github.com/LiuTianjie/LinkShell/blob/9daa16f049a051a9abd35b7f87deb927762b97fe/packages/host/src/drivers/registry.ts#L16-L28)的 Gemini、OpenCode 启动参数与[社区注册表 Gemini](https://github.com/agentclientprotocol/registry/blob/ef3374c31a0d86792030289ba26796c2ac2592d2/gemini/agent.json#L13-L18)、[OpenCode](https://github.com/agentclientprotocol/registry/blob/ef3374c31a0d86792030289ba26796c2ac2592d2/opencode/agent.json#L15-L21)相符。这是启动参数抽查，不是全清单的端到端认证。

### M1 · P2：MCP Apps 的 UI 握手把请求版本原样当成支持版本

手机和桌面的桥都把本地协议标作 `2026-01-26`，但只要插件传来字符串，`ui/initialize` 的结果就返回该字符串。如果插件要求另一版，它会收到 Host 并没有实现过的版本确认；只有用到了不同语义才会表现为故障。**这是 App View ↔ UI Host 的扩展握手，不是 ACP 版本，也不代表所有 MCP 工具调用都错误。**

[移动端响应](https://github.com/LiuTianjie/LinkShell/blob/9daa16f049a051a9abd35b7f87deb927762b97fe/apps/client/src/lib/mcp-app.ts#L382-L397)与[桌面响应](https://github.com/LiuTianjie/LinkShell/blob/9daa16f049a051a9abd35b7f87deb927762b97fe/apps/desktop-ui/src/core/mcp-bridge.ts#L337-L353)行为相同。[发布版扩展规范](https://github.com/modelcontextprotocol/ext-apps/blob/87bcdc8cb626d214917f7485595169d1540db61d/specification/2026-01-26/apps.mdx#L489-L512)定义初始化；[开源参考 SDK 的 AppBridge](https://github.com/modelcontextprotocol/ext-apps/blob/87bcdc8cb626d214917f7485595169d1540db61d/src/app-bridge.ts#L1623-L1651)用支持列表选择响应版本，未知时返回 Host 自己支持的版本。建议共享这一小段协商逻辑，不必因此整体替换两端渲染器；已知和未知版本应得到可解释的不同结果。

## 交付语义：Host、工作目录与客户端

### H1 · P1：手机收到「已排队」，Host 重启后仍可能既不执行、也不接受原样重试

- **条件与后果：** 当前回合忙，消息进入 Host 自己的等待队列，尚未交给驱动。Host 先在 SQLite 占用消息 ID，正文只放在内存，然后返回 `queued`。进程重启后等待队列从空开始；用同一 ID 重发会被判为 `duplicate`。客户端收到排队回执即移出待发箱。这不是「手机短暂断网会丢消息」，也不是要求所有原生 Agent 都提供 exactly-once，而是 Host 已经接手、但尚未交付的窗口。
- **证据：** [先占 ID、后入队](https://github.com/LiuTianjie/LinkShell/blob/9daa16f049a051a9abd35b7f87deb927762b97fe/packages/host/src/hub.ts#L1323-L1336)；[去重表不存正文或投递阶段](https://github.com/LiuTianjie/LinkShell/blob/9daa16f049a051a9abd35b7f87deb927762b97fe/packages/host/src/store.ts#L79-L84)；[内存队列初值](https://github.com/LiuTianjie/LinkShell/blob/9daa16f049a051a9abd35b7f87deb927762b97fe/packages/host/src/hub.ts#L1803-L1814)；[客户端处理回执](https://github.com/LiuTianjie/LinkShell/blob/9daa16f049a051a9abd35b7f87deb927762b97fe/packages/client-core/src/store.ts#L599-L613)。
- **建议与验收：** 先把「在 Host 排队」的正文、顺序、消息 ID 作为一笔事务落盘，再确认接收。重启后，只恢复确定尚未交付的记录；已经尝试交付但结果未知的记录要单列，不能盲目重放。验收标准是：排队后、交给驱动前重启，原 ID 的消息仍可见且最终只交付一次。

### H2 · P1：Git 无法确认工作树状态时，非强制清理仍可能删除用户的修改

- **条件与后果：** 删除最后一个使用某工作树的会话，或非强制移除工作树时，`git status` 失败被翻译成「干净」，提交计数失败被翻译成 `0`。Git 拒绝移除时底层还有直接删除目录的回退；上层即便清理失败也可能删除管理记录。工作树搬过位置、Git 元数据失效或读取暂时出错时，用户没有选择「丢弃改动」，文件仍可能丢失。这里不是指用户已明确确认强制删除的情况。
- **证据：** [状态探测与删除回退](https://github.com/LiuTianjie/LinkShell/blob/9daa16f049a051a9abd35b7f87deb927762b97fe/packages/host/src/worktrees.ts#L131-L149)；[非强制移除与管理记录](https://github.com/LiuTianjie/LinkShell/blob/9daa16f049a051a9abd35b7f87deb927762b97fe/packages/host/src/hub.ts#L943-L973)；[删会话后的自动清理](https://github.com/LiuTianjie/LinkShell/blob/9daa16f049a051a9abd35b7f87deb927762b97fe/packages/host/src/hub.ts#L1571-L1575)；[桌面弹窗也依赖同一份状态](https://github.com/LiuTianjie/LinkShell/blob/9daa16f049a051a9abd35b7f87deb927762b97fe/apps/desktop-ui/src/core/session-actions.ts#L93-L117)。
- **建议与验收：** 用「干净 / 有改动 / 无法判断」表达保护条件；自动清理只接受证实干净，探测或删除失败就保留目录和记录、反馈原因。未经明确授权不绕过 Git 的拒绝。验收看目录、未提交文件和可重试的管理记录是否都还在，而不只看 RPC 返回值。

### U1 · P1：桌面手动重发可能让 Agent 执行同一指令两次

这是 H1 的另一面，但**可以独立发生，不需要 Host 重启**：Host 已受理，客户端尚未收到回执或消息回显，连接断开。共享核心允许投递进入失败状态；手机点「重试」沿用原 ID，桌面 / 浏览器主输入框保留草稿、丢弃失败项。用户原样再次发送时，输入框生成新 UUID，Host 的按 ID 去重自然挡不住第二次。不是一断网就会自动执行两次。

[桌面发送与失败分支](https://github.com/LiuTianjie/LinkShell/blob/9daa16f049a051a9abd35b7f87deb927762b97fe/apps/desktop-ui/src/features/session/SessionComposer.tsx#L374-L389) · [手机重试入口](https://github.com/LiuTianjie/LinkShell/blob/9daa16f049a051a9abd35b7f87deb927762b97fe/apps/client/src/screens/session-screen.tsx#L315-L325) · [共享重试](https://github.com/LiuTianjie/LinkShell/blob/9daa16f049a051a9abd35b7f87deb927762b97fe/packages/client-core/src/store.ts#L761-L765) · [Host 去重](https://github.com/LiuTianjie/LinkShell/blob/9daa16f049a051a9abd35b7f87deb927762b97fe/packages/host/src/hub.ts#L1312-L1326)。建议草稿保留「这一次提交」的 ID：未编辑即重试复用，实质编辑 / 明确发新消息才生成新 ID。验收应数真实交给驱动的次数，而非只数本地气泡。

### U2 · P2：审批关闭不是允许，Agent 离线也不是任务完成

| 实际证据 | 当前呈现 | 建议 |
|---|---|---|
| 重启清理遗留审批只写 `requestId`，没有用户选项；共享状态保留 `allowed: undefined`。[Host](https://github.com/LiuTianjie/LinkShell/blob/9daa16f049a051a9abd35b7f87deb927762b97fe/packages/host/src/store.ts#L569-L582) / [归约器](https://github.com/LiuTianjie/LinkShell/blob/9daa16f049a051a9abd35b7f87deb927762b97fe/packages/client-core/src/timeline.ts#L913-L936) | 普通审批在[移动端](https://github.com/LiuTianjie/LinkShell/blob/9daa16f049a051a9abd35b7f87deb927762b97fe/apps/client/src/components/timeline/items.tsx#L570-L582)显示「已允许」，[桌面 / 浏览器](https://github.com/LiuTianjie/LinkShell/blob/9daa16f049a051a9abd35b7f87deb927762b97fe/apps/desktop-ui/src/features/session/TimelineView.tsx#L1880-L1888)显示勾号。是历史展示错误，**不等于实际授权**。 | 分开「允许、拒绝、已关闭但结果未知」；没有决定就不画批准标记。 |
| 已在运行的顶层会话报告 `offline` 或 `unknown`，没有待办，且观察器仍在线收到摘要。 | [移动端](https://github.com/LiuTianjie/LinkShell/blob/9daa16f049a051a9abd35b7f87deb927762b97fe/apps/client/src/lib/turn-activity.ts#L49-L58)区分离线和未知；[Electron 通知分类](https://github.com/LiuTianjie/LinkShell/blob/9daa16f049a051a9abd35b7f87deb927762b97fe/apps/desktop-ui/src/core/attention.ts#L23-L65)归入 `idle`，满足通知条件时可报「已完成」。[普通浏览器不走该观察器](https://github.com/LiuTianjie/LinkShell/blob/9daa16f049a051a9abd35b7f87deb927762b97fe/apps/desktop-ui/src/core/attention.ts#L106-L143)。 | 只有明确终态才报完成；未知和失联不合并成成功。 |

### F1 · P2：同一份文件分两次预览，手机可能把两个版本拼成一个

- 手机在「加载更多」时只检查当前游标，没有核对后续分片的版本；桌面检查类型、路径、大小、修改时间和游标前进，发现变化会要求重载。在 Agent 恰好重写所读文件时，手机可以显示磁盘上从未存在过的组合。影响是**预览内容**，不是下载文件被改写；原文件下载已经校验 revision。
- **证据与建议：** [移动端拼接](https://github.com/LiuTianjie/LinkShell/blob/9daa16f049a051a9abd35b7f87deb927762b97fe/apps/client/src/screens/file-screen.tsx#L243-L256)、[桌面已有的检查](https://github.com/LiuTianjie/LinkShell/blob/9daa16f049a051a9abd35b7f87deb927762b97fe/apps/desktop-ui/src/features/inspector/FileViewerTabPanel.tsx#L247-L265)、[原始下载校验](https://github.com/LiuTianjie/LinkShell/blob/9daa16f049a051a9abd35b7f87deb927762b97fe/packages/host/src/fs.ts#L264-L281)。把桌面这条判定下沉到 `client-core`；两次读取之间文件发生变化时，两端都应提示重载而非追加。

## 网关、原生屏幕与系统通知

### G1 · P1：一条 WebSocket 的错误可能扩展成整实例中断

[WS 升级路径](https://github.com/LiuTianjie/LinkShell/blob/9daa16f049a051a9abd35b7f87deb927762b97fe/packages/gateway/src/relay.ts#L184-L186)将连接直接交给共享处理器；其中有 `pong`、`message` 和 [close 清理](https://github.com/LiuTianjie/LinkShell/blob/9daa16f049a051a9abd35b7f87deb927762b97fe/packages/gateway/src/relay.ts#L405-L418)，没有为真实 WebSocket 注册连接级 `error` 处理。按 [Node EventEmitter 的错误语义](https://nodejs.org/api/events.html#error-events)和[仓库锁定的 ws 8.22.0 实现](https://github.com/websockets/ws/blob/297202cdae9b0590629821373b3b679c407f3431/lib/websocket.js#L1215-L1233)，在默认独立进程中，未消费的连接错误可能让网关退出。影响是该实例上的**中继连接**，不是电脑上的 Agent 被杀掉；没有对部署做故障复现。建议在真实 WS 接入点处理单连接错误并复用已有清理，验收要求其他健康连接和网关进程均继续工作。

### G2 · P2：配对和撤销缺少两端对账

[Host 先保存并通知配对成功，撤销也先改本地，两处都忽略网关请求失败](https://github.com/LiuTianjie/LinkShell/blob/9daa16f049a051a9abd35b7f87deb927762b97fe/packages/host/src/gateway.ts#L330-L361)；[网关落库后已有 `pair.done`](https://github.com/LiuTianjie/LinkShell/blob/9daa16f049a051a9abd35b7f87deb927762b97fe/packages/gateway/src/relay.ts#L792-L802)，[Host 重连刷新的是在线设备](https://github.com/LiuTianjie/LinkShell/blob/9daa16f049a051a9abd35b7f87deb927762b97fe/packages/host/src/gateway.ts#L478-L485)。断在两侧提交之间，用户可能看到「已配对」却连不上，或撤销后对方仍看见机器。**不等于撤销后仍获授权**：[仅凭配对建立新隧道时，Host 校验本地设备；同账号是另一条独立授权路径](https://github.com/LiuTianjie/LinkShell/blob/9daa16f049a051a9abd35b7f87deb927762b97fe/packages/host/src/gateway.ts#L440-L449)。把成功提示放到网关确认之后；撤销仍应本地立即生效，再可重试地同步网关。

### S1 · P1：Windows 暂停配置同时换屏，恢复后的画面与输入可能指向不同显示器

条件是新的显示器 B **首次**随暂停请求下发，而不是已成功切到 B 后才暂停。[Host 下发包含目标与暂停标记的完整配置](https://github.com/LiuTianjie/LinkShell/blob/9daa16f049a051a9abd35b7f87deb927762b97fe/packages/host/src/screen.ts#L1162-L1169)；[Windows helper](https://github.com/LiuTianjie/LinkShell/blob/9daa16f049a051a9abd35b7f87deb927762b97fe/apps/windows/media/src/screen_session.cpp#L489-L542)先记录 B 并重定向输入，再仅暂停原采集。以相同 B 恢复时，比较的是已记录的 B，因此未重建仍持有 A 的[采集线程](https://github.com/LiuTianjie/LinkShell/blob/9daa16f049a051a9abd35b7f87deb927762b97fe/apps/windows/media/src/capture_source.cpp#L219-L229)，却可以确认 B 并重新开放输入。建议分开「请求目标」和「实际采集目标」，直到目标画面与输入代次一致才开放操作；需要在 Windows 双屏真机上核对首帧内容与光标落点，本次没有实测。

### S2 · P2：Mac 桌面把可降级的「无原生视频轨」当作终止错误

例如 Linux Host 进入字节流模式时，Host [发出 `rtc.off` 并开始回退](https://github.com/LiuTianjie/LinkShell/blob/9daa16f049a051a9abd35b7f87deb927762b97fe/packages/host/src/screen.ts#L1234-L1249)；[Mac 接收器转成「暂不支持原生视频直连」](https://github.com/LiuTianjie/LinkShell/blob/9daa16f049a051a9abd35b7f87deb927762b97fe/apps/mac/Sources/LinkShell/DesktopScreenReceiver.swift#L184-L190)，[桌面策略](https://github.com/LiuTianjie/LinkShell/blob/9daa16f049a051a9abd35b7f87deb927762b97fe/apps/desktop-ui/src/core/screen-client.ts#L586-L599)先命中「不支持」并显示错误。若此错误先返回，明明可解兼容流的页面播放器不会接手。建议用结构化原因区分「媒体路径不支持，可降级」与「权限 / 会话不允许，应停止」，不要靠中文文案决定重试或回退。

**平台边界：** [Host 分流](https://github.com/LiuTianjie/LinkShell/blob/9daa16f049a051a9abd35b7f87deb927762b97fe/packages/host/src/screen.ts#L728-L755)与 [Linux 工具采集](https://github.com/LiuTianjie/LinkShell/blob/9daa16f049a051a9abd35b7f87deb927762b97fe/packages/host/src/linux-screen.ts#L146-L166)区别于 Mac / Windows 原生视频轨；[移动端有原生 → WebView → RPC 的接收回退](https://github.com/LiuTianjie/LinkShell/blob/9daa16f049a051a9abd35b7f87deb927762b97fe/apps/client/src/lib/screen-playback.ts#L30-L60)。字节流不意味着一定经网关，`direct` 通也不意味着媒体已出画。实际验收应同时看画面、输入和 W3C 的 [selectedCandidatePairId](https://www.w3.org/TR/webrtc-stats/#dom-rtctransportstats-selectedcandidatepairid)、[framesDecoded](https://www.w3.org/TR/webrtc-stats/#dom-rtcinboundrtpstreamstats-framesdecoded)。

### N1 · P2：旧锁屏卡结束与新审批相遇时，新卡可能没有发起

当 iPhone 挂起、push-to-start 授权仍有效，新审批恰好落在旧活动的结束请求已发出、尚未收到回执之间，Host [看到旧活动注册而跳过新卡](https://github.com/LiuTianjie/LinkShell/blob/9daa16f049a051a9abd35b7f87deb927762b97fe/packages/host/src/live-activities.ts#L346-L360)；[结束回执删除旧注册](https://github.com/LiuTianjie/LinkShell/blob/9daa16f049a051a9abd35b7f87deb927762b97fe/packages/host/src/live-activities.ts#L514-L531)，但[新卡发送只消费已排队的启动请求](https://github.com/LiuTianjie/LinkShell/blob/9daa16f049a051a9abd35b7f87deb927762b97fe/packages/host/src/live-activities.ts#L555-L565)。审批若不再变化，桌面仍有待办，锁屏可能不开新活动。建议结束成功后用当前待办重算一次，而不是只依赖状态变化的那一瞬间。

Apple 将[远程启动、更新、结束](https://developer.apple.com/documentation/activitykit/starting-and-updating-live-activities-with-activitykit-push-notifications)视为不同事件；[本项目的私有 APNs 服务不在网关仓库内](https://github.com/LiuTianjie/LinkShell/blob/9daa16f049a051a9abd35b7f87deb927762b97fe/docs/v2/live-activity-push.md#L35-L47)。这里判定的是 Host 是否安排请求，不是承诺系统一定显示，也不代表其他通知入口全部失效。腕表还有一项单独的端差：仅终端忙时，手机同步的 [runningCount 含终端](https://github.com/LiuTianjie/LinkShell/blob/9daa16f049a051a9abd35b7f87deb927762b97fe/packages/wire/src/watch.ts#L674-L680)，[Watch 独立快照只数会话](https://github.com/LiuTianjie/LinkShell/blob/9daa16f049a051a9abd35b7f87deb927762b97fe/apps/client/plugins/watch/WatchSnapshotBuilder.swift#L849-L855)，[表盘](https://github.com/LiuTianjie/LinkShell/blob/9daa16f049a051a9abd35b7f87deb927762b97fe/apps/client/plugins/watch/WatchComplications.swift#L118-L126)可显示「空闲」；这不是刷新延迟，应先统一计数口径。

## 哪些设计值得保留，哪些证据不能外推

| 模块 | 源码能支持的结论 | 尚不能据此断言 |
|---|---|---|
| Host、Wire、SQLite | [每会话事件与序号同事务追加](https://github.com/LiuTianjie/LinkShell/blob/9daa16f049a051a9abd35b7f87deb927762b97fe/packages/host/src/store.ts#L1033-L1064)；[历史导入期间缓存实时更新、按原生条目 ID 去重](https://github.com/LiuTianjie/LinkShell/blob/9daa16f049a051a9abd35b7f87deb927762b97fe/packages/host/src/hub.ts#L1833-L1882)。RPC [校验参数并限制本机专属方法](https://github.com/LiuTianjie/LinkShell/blob/9daa16f049a051a9abd35b7f87deb927762b97fe/packages/host/src/rpc/server.ts#L1118-L1132)。 | `seq` 让客户端重放历史，并不保证用户新发的命令已交给 Agent（见 H1）。[JSON-RPC 2.0](https://www.jsonrpc.org/specification)定义请求、响应和通知，不定义 LinkShell 的持久队列、重连游标或忙时插话。 |
| 网关 / 加密与会话恢复 | [握手签名绑定通信双方与通道](https://github.com/LiuTianjie/LinkShell/blob/9daa16f049a051a9abd35b7f87deb927762b97fe/packages/wire/src/relay.ts#L196-L235)，[双向密钥分离，解密认证成功才推进接收计数](https://github.com/LiuTianjie/LinkShell/blob/9daa16f049a051a9abd35b7f87deb927762b97fe/packages/wire/src/crypto.ts#L356-L393)。两端共享的客户端[按视图游标重新订阅并检查订阅是否仍有效](https://github.com/LiuTianjie/LinkShell/blob/9daa16f049a051a9abd35b7f87deb927762b97fe/packages/client-core/src/host-link.ts#L514-L529)。 | 加密与重放保护不等于网关错误不会影响其他用户；「已重连」也不证明上一条业务请求是否执行。 |
| 终端、文件、端口 | [终端可按游标增量恢复，否则回到快照](https://github.com/LiuTianjie/LinkShell/blob/9daa16f049a051a9abd35b7f87deb927762b97fe/packages/host/src/terminals.ts#L207-L216)；[文件下载绑定 revision](https://github.com/LiuTianjie/LinkShell/blob/9daa16f049a051a9abd35b7f87deb927762b97fe/packages/host/src/fs.ts#L263-L281)；[端口转发根据传输背压暂停读取](https://github.com/LiuTianjie/LinkShell/blob/9daa16f049a051a9abd35b7f87deb927762b97fe/packages/host/src/ports.ts#L374-L401)。 | 恢复显示内容不等于恢复已退出的 shell 进程。下载的一致性也不能外推到移动端分页预览（F1）。 |
| CLI、Electron | CLI 升级会[对比机器身份、网关密钥与原有配对](https://github.com/LiuTianjie/LinkShell/blob/9daa16f049a051a9abd35b7f87deb927762b97fe/packages/cli/src/commands/upgrade-host.ts#L15-L21)，并[确认新 Host 版本与网关状态](https://github.com/LiuTianjie/LinkShell/blob/9daa16f049a051a9abd35b7f87deb927762b97fe/packages/cli/src/commands/upgrade-host.ts#L67-L85)；桌面窗口启用[上下文隔离和沙箱，禁用 Node 集成](https://github.com/LiuTianjie/LinkShell/blob/9daa16f049a051a9abd35b7f87deb927762b97fe/apps/desktop/src/main/main.ts#L363-L372)。 | 升级后仍可登录、仍有配对，不等于升级前的在途任务或消息都已恢复。桌面壳也不能替浏览器或移动端证明运行结果。 |
| CI、打包与交付 | [Linux 工作流](https://github.com/LiuTianjie/LinkShell/blob/9daa16f049a051a9abd35b7f87deb927762b97fe/.github/workflows/test.yml#L19-L28)做包构建、类型、lint 和测试；[固定版本真实 Agent 工作流](https://github.com/LiuTianjie/LinkShell/blob/9daa16f049a051a9abd35b7f87deb927762b97fe/.github/workflows/real-agents.yml#L18-L52)在 Linux 与 macOS 上运行，模型 HTTP 用本地夹具。[Windows](https://github.com/LiuTianjie/LinkShell/blob/9daa16f049a051a9abd35b7f87deb927762b97fe/.github/workflows/windows.yml#L38-L71)覆盖 x64 / ARM64，两项 x64 端到端检查只在手动触发时执行。 | [现有原生兼容用例及边界](https://github.com/LiuTianjie/LinkShell/blob/9daa16f049a051a9abd35b7f87deb927762b97fe/packages/host/test/real-agents/README.md#L15-L48)不覆盖任意厂商版本、真实账号、手机真机或 WAN；本次没有检查线上 CI 运行结果、分支保护、签名、商店或部署状态。 |
| 官网、公开镜像与官方部署 | [站点脚本](https://github.com/LiuTianjie/LinkShell/blob/9daa16f049a051a9abd35b7f87deb927762b97fe/scripts/build-site-pages.py#L2-L17)将多语言源转成独立页面；[Pages 工作流](https://github.com/LiuTianjie/LinkShell/blob/9daa16f049a051a9abd35b7f87deb927762b97fe/.github/workflows/pages.yml#L18-L26)上传已生成的目录。[Docker 工作流](https://github.com/LiuTianjie/LinkShell/blob/9daa16f049a051a9abd35b7f87deb927762b97fe/.github/workflows/docker-publish.yml#L34-L44)推公开镜像，[官方网关脚本](https://github.com/LiuTianjie/LinkShell/blob/9daa16f049a051a9abd35b7f87deb927762b97fe/scripts/deploy-luma.sh#L4-L9)用选定提交触发独立 Builder。 | Pages 成功不证明源页面已重新生成；镜像发布不证明官方网关已更新。交付证据应分别记录站点版本、公开镜像和实际部署提交，本次均未触发。 |

## 建议的修复与验收顺序

1. **先堵住不可逆的操作。** Host / 驱动负责人先处理工作树探测失败仍删除、Claude 无回执仍接管及临时限制不继承、ACP 版本与子会话审批边界；UI 同步使 Codex 权限范围可见。验收看：未知状态的目录仍在；没有第二个写入者；用户停止的子会话没有可生效的旧审批，父会话审批不受影响。
2. **把投递结果与连接状态分开。** Host 与 `client-core` 共同约定「未交付 / 已交付 / 结果未知」以及消息 ID 的寿命。用同一条指令分别看“排队后 Host 重启”和“Host 受理后回执丢失、用户重发”；前者不能静默失踪，后者不能重复执行。Codex 和 Gateway 的连接恢复要分别检查同进程的其他客户端仍能工作。
3. **用设备补齐只能实测的结论。** Windows 双屏检查恢复第一帧与实际输入落点；Mac 桌面查看仅支持字节流的 Linux Host；iPhone 后台检查新审批与旧活动结束重叠时的实际表现。对 WAN 记录实际视频候选对和解码帧，不把 loopback、CI 绿灯或 APNs 受理回执当成验收通过。

以上是后续验收建议，不是本次已运行的用例。
