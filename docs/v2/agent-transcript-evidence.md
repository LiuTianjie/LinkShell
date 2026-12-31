# 会话适配证据表

[回到验收清单](agent-transcript-checklist.md) · 2026-12-31 · LinkShell `2189ff12`。本轮查阅了公开文档、公开仓库与社区报告，静态检查了本机 macOS 安装包、已安装 SDK、导出的 app-server schema 和本仓库源码。没有采集用户的私人会话、启动真实 Agent 任务或做四端画面对照。

| 证据 | 可用于判断 | 仍需补齐 |
|---|---|---|
| 官方产品说明、图片、发布记录 | 有哪些成品交互，哪类产品或视图适用 | 当前版本、账号、工作区的实际开放情况 |
| 官方协议、类型、源码及公开用例 | 可能的载荷、引用、时序和边界 | LinkShell 所用入口是否会收到，实时和历史是否相同 |
| 本机安装包 | 具体版本包含的符号、资源、样式与组件线索 | 当前会话实际启用的分支、尺寸、可操作状态 |
| LinkShell 源码 | 数据传到哪一层、已存在的处理和疑似缺口 | 实际重放、原厂同场景截图、跨端操作回执 |
| 社区反馈 | 可复现问题的候选场景 | 是否仍存在、是否适用于当前平台及是否影响 LinkShell |

<a id="visualization"></a>
## Codex 的正文可视化

**结论**　能交互的内容可以直接出现在正文段落之间。至少要检查正文引用、MCP 工具关联页面和原生请求卡三条路径。仅凭外观无法判断某一次输出属于哪条。

| 证据 | 观察与边界 | 清单 |
|---|---|---|
| [OpenAI Visualizations](https://learn.chatgpt.com/docs/visualizations) | 官方列出图表、地图、计算器和仿真等交互结果。支持范围受平台、账号、工作区及分批开放影响。文档区分 ChatGPT 桌面、Web、CLI 和 IDE | V01、V06–V09 |
| [官方变更记录](https://learn.chatgpt.com/docs/changelog) 与 [控件变更 #58436](https://github.com/openai/codex/pull/58436) | 有标签切换、键盘操作、轮播、触摸提示、表单、进度及查看器样式的公开变更。具体桌面控件仍需实测 | V06–V07、D05 |
| [官方终端回退实现](https://github.com/openai/codex/blob/main/codex-rs/tui/src/inline_visualization.rs) 和 [对应边界用例](https://github.com/openai/codex/blob/main/codex-rs/tui/src/inline_visualization_tests.rs) | 可见独立行 `::codex-inline-vis{file="chart.html"}` 及另一种 `visualize` 内容引用，后者以 U+E200、U+E202、U+E201 分隔并可携带路径。文件本体可独立于正文。缺失、越界、扩展名不合适及不完整引用均有专门处理 | V01–V05、V09 |
| [历史与流式差异 #68327](https://github.com/openai/codex/pull/68327/files) | 已完成的普通文字、语法讲解、代码围栏与真实引用要分流。实时消息可能跨多个增量才收到完整引用 | S04、V02 |
| 本机 `ChatGPT.app/Contents/Resources/webview.asar` | 同时可检索到 `codex-inline-vis`、`VisualizationDirectiveRenderer`、`getVisualizationSandboxHtml`、`visualizationSandboxBroker`、`initialWidgetState`、`widgetStatePersistence`、`visualization.render.outcome`、`visualization.widget_ref_to_first_paint_ms`。还见 `inline-visualization`、加载、展开、复制、不可用与失败的资源。包中有多种产品界面的共同资源 | V01、V04–V09 |
| 本机两版 `ServerNotification.json` 的 `ThreadRealtimeItem` | 实验性 `bemItemPromoted` 关联 `turn_id` 与 `item_id`，其中 `ThreadRealtimeBemItemPresentation` 有 `wholeItem / inlineMarkdown / inlineVisualization`，最后一种还带 `index`。这是对已有项的呈现引用，字段中没有完整 HTML。实验版 `ThreadTimelineListResponse.json` 也有此定义 | V03 |
| 本机包其它线索 | `CODEX_VISUALIZATION_TYPE_INLINE / LIVE`、`widget_ref_id`、`CodexLearningBlockAction`、`::code-comment`、`::browser-complete`、`::created-thread`、`::scheduled-task-receipt`、`::writing`。存在这些名称不足以确定协议、展示规则或授权范围 | V08、V22、C24 |

**容易混淆的边界**　公开终端代码说明能识别指令并提供查看器回退。它不能证明终端能直接呈现桌面中的同款交互界面。桌面包有渲染器也不能保证普通 app-server 订阅一定带出所需文件。常规 `ThreadItem` 枚举没有一个名为 `inlineVisualization` 的独立顶层类型。只做该枚举的穷举仍会漏掉正文中的组件。

**最小判别记录**　同一次生成保留渲染前后的脱敏文本片段、引用类型与序号、是否有文件及访问范围、是否伴随 MCP 调用、是否有待回答请求、最终项与重开后的变化。只看到图片时检查能否实际改变图内数据。单纯缩放预览不能证明存在应用。

<a id="mcp"></a>
## MCP Apps 与已有桥接

[Codex App Server 的 Items](https://developers.openai.com/codex/app-server/) 说明 `mcpToolCall` 可能带 `appContext`、`mcpAppUi` 及旧字段。`mcpAppUi` 包含 `resourceUri` 与 `preferredModelDisplayMode`，后者为 `inline / fullscreen`。旧记录可能为空。`dynamicToolCall` 指客户端执行的动态工具。两者分别取证。

[MCP Apps 概览](https://modelcontextprotocol.io/extensions/apps/overview)说明工具描述、资源读取、隔离容器和双向通信的关系。[OpenAI 界面集成](https://developers.openai.com/plugins/build/chatgpt-ui)、[字段参考](https://developers.openai.com/plugins/reference)、[安全与隐私](https://developers.openai.com/plugins/guides/security-privacy)及 [AppBridge](https://apps.extensions.modelcontextprotocol.io/api/classes/app-bridge.AppBridge.html) 可用于核对结果投递、页面私有数据、宿主能力和隔离。各宿主支持集合可能不同。

| 本仓库位置 | 静态查到的行为 | 需要实证 |
|---|---|---|
| [Codex mapper](../../packages/host/src/drivers/codex/mapper.ts) 的 `mcpPage / mcpRawOutput` | 按调用上下文、`mcpAppUi`、工具描述、结果元数据、旧字段找第一个 `ui://`。支持 `ui.resourceUri`、`ui/resourceUri` 和旧模板提示。`structuredContent`、`_meta` 各自按序列化字符串长度 `256 × 1024` 限制，内联 data / blob 按 `16 × 1024` 限制。有 `truncated / omitted` | 页面指向正确连接器，历史能恢复原结果。限制按字符串长度判断，不能直接当作字节上限 |
| [Codex 页面服务](../../packages/host/src/drivers/codex/mcp-apps.ts) 和 [Claude 页面服务](../../packages/host/src/drivers/claude/mcp-apps.ts) | 已有发现、读取、调用等基础设施 | 分别核实可用会话、资源归属、只读状态、历史权限和原调用身份 |
| [Wire](../../packages/wire/src/updates.ts) 的 `toolDetailSchema` | MCP 的 `app` 可保存资源 URI、显示模式及 connector。支持描述符晚到 | 两端在收到补充信息后升级同一条消息 |
| [共享桥](../../packages/client-core/src/mcp-bridge-core.ts) 的 `handleRequest` | 处理初始化、工具、资源、外链和可选消息。显示模式请求当前固定返回 `fullscreen`。更新模型上下文的分支直接返回空结果 | 内嵌协商和真正的上下文更新仍需验证，不能用成功响应推断已生效 |
| [桌面 McpAppPanel](../../apps/desktop-ui/src/features/inspector/McpAppPanel.tsx#L256) 和 [手机 McpAppScreen](../../apps/client/src/screens/mcp-app-screen.tsx#L250) | 独立入口使用 iframe / WebView。页面就绪时以空参数调用所选工具，再发输入和结果通知 | 原调用回放必须与主动打开分流。现有入口直接移入时间线会有重复调用风险 |
| [桌面时间线](../../apps/desktop-ui/src/features/session/TimelineView.tsx) 与 [手机工具行](../../apps/client/src/components/timeline/tool-call.tsx) | 所查消息行未找到按 `detail.app` 挂载本次结果页面的逻辑，也未找到 Codex 正文可视化专用渲染路径 | 构造一条带页面和非空参数的真实调用，对比实时、历史和跨端。同步检查纯组件消息的可见条件 |

<a id="codex"></a>
## Codex Desktop 与 app-server

- 本机 `/Applications/ChatGPT.app`，标识 `com.openai.codex`，版本 `26.1218.102019`，构建 `49173`。包内 CLI 位于 `Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex`。应用名称和包标识需要一起记录。
- 本机 PATH 下的 Codex CLI 为 `0.177.4`，包内为 `0.180.0-alpha.5.1`。用两份 CLI 各自的 `app-server generate-json-schema` 默认及 `--experimental` 输出作静态比对，检查 `ServerNotification.json → definitions.ThreadItem.oneOf`。四份都是 19 类，逐类见 C01–C19。
- 对照直接属性集合，桌面内置版比本机 PATH 版多 `agentMessage.fileEnvironment`、`functionCallOutput.kind` 与 `functionCallOutput.isSteer`。`kind` 可区分 `toolResult / delegation / automation`。这个结论只覆盖顶层属性，不说明所有嵌套结构或运行行为一致。
- [官方 app-server](https://developers.openai.com/codex/app-server/) 用于核对回合、增量、最终快照、审批和历史读取。文档出现 `collabToolCall`，本机 schema 为 `collabAgentToolCall`。记录实际输入名称及版本，避免按名称近似直接套用。参见[应用功能](https://developers.openai.com/codex/app/features)、[审阅](https://developers.openai.com/codex/app/review)、[子代理](https://developers.openai.com/codex/subagents)。
- 桌面包 `webview.asar` 中还能找到 `workedFor`、`turn-diff`、`partial_answer`、`final_answer`、`request_user_input_async`、`commandActions`、`subAgentActivity`、`reasoningSummary`、`hookPrompt`、`functionCallOutput` 等线索。样式资源存在多个正文宽度与气泡候选值，例如 `--thread-content-compact-max-width` 的 `40rem`、`--user-chat-width` 的 `70%` 或 `min(456px,100%)`。实际命中哪条需按 D01–D03 实测。

| 对照入口 | 已定位的差异或风险 |
|---|---|
| [mapper](../../packages/host/src/drivers/codex/mapper.ts) 的 `itemToHistory / toolStart` | 19 类中有 16 类能在这两个入口找到显式类型分支。未见 `hookPrompt / functionCallOutput / sleep` 的独立分支。此处仅统计分支，不能当作功能支持率。已有 hook 起止通知也不能证明历史片段完整 |
| [userContent](../../packages/host/src/drivers/codex/mapper.ts#L208) 与 [dynamicOutput](../../packages/host/src/drivers/codex/mapper.ts#L450) | schema 的用户输入有文本、图片、本地图、音频、本地音频、技能、提及。动态工具返回可有 `inputText / inputImage / inputAudio`。两处均未见按上述音频类型转换的分支 |
| [itemToHistory](../../packages/host/src/drivers/codex/mapper.ts#L730) 与 [mapNotification](../../packages/host/src/drivers/codex/mapper.ts#L898) | `plan` 和 `agentMessage` 共用文本路径。历史文本为空会提前返回，此后才解析问题。历史 reasoning 优先取 summary，缺失时可能取 content。实时摘要与内容均可进入 thought 通道，需要核查可见范围 |
| 同文件 `describeCommand / webSearchInfo / toolStart` | 复合命令的多个动作、网页结果、审阅结论的可见层级需复核。`subAgentActivity` 仅 started 创建卡片，后续状态要结合其它路径取证 |
| [驱动](../../packages/host/src/drivers/codex/driver.ts) 与[历史恢复约定](session-recovery.md) | 完整度还取决于线程读取、订阅、回退和外部会话观察。历史、实时与接管单列记录 |

<a id="claude"></a>
## Claude Code Desktop

[Claude Code 桌面说明](https://code.claude.com/docs/en/desktop#switch-view-modes)给出了三种消息视图。Normal 折叠工具，保留完整回答。Thinking 在此基础上展示可用的思考信息，当前会话产生相应内容后才出现。Verbose 还展开工具和过程。旧版 Summary 已有迁移说明。桌面文档同时覆盖审阅、评论、后台任务等界面。

- [AskUserQuestion 选项预览](https://code.claude.com/docs/en/agent-sdk/user-input#option-previews-typescript)与本机 SDK 的 `previewFormat` 声明区分 Markdown 和 HTML。检查 [Host 表单映射](../../packages/host/src/questions.ts) 的 `_claude/askUserQuestionOption`，历史工具则从 `questions[].options[].preview` 读取。缺少字段时保持原有选项。
- 本机 `/Applications/Claude.app`，标识 `com.anthropic.claudefordesktop`，版本 `20.10192.1`。`Contents/Resources/ion-dist.asar` 可检索到 `transcript_view`、`tool_use_summary`、`tool_use_id`、`tool_result`、`AskUserQuestion`、`TaskCreate / Update / List / Stop`、`tool_progress`、`task_progress`、`EnterPlanMode / ExitPlanMode`、`redacted_thinking`、`compact_boundary` 和 L12 的桌面工具名。应用包有多个界面共用的资源，逐个确认 Code 会话能否触发。
- 样式候选有 `--transcript-measure` 的 `768 / 960 / 1280px`，以及 `--chat-turn-gap`、`--cds-assistant-message-text-inset`、`.code-transcript-padding`。这些值作为测量入口，不能直接指定为 LinkShell 宽度。
- 本机 Claude Code CLI `2.1.353`，项目安装的 `@anthropic-ai/claude-agent-sdk` 为 `0.3.352`。从 `packages/host/node_modules/@anthropic-ai/claude-agent-sdk/sdk.d.ts` 的 `SDKMessage` 联合类型提取下表，省略统一的 SDK 前缀。它是排查遗漏的目录。每项还要分别核对桌面 JSONL、ACP 和 LinkShell 事件，不能推断每种消息都应在正文独立成行。

| 类别 | 本机 SDK 类型 | 核对入口 |
|---|---|---|
| 消息与流 | AssistantMessage、PartialAssistantMessage、UserMessage、UserMessageReplay、SystemMessage、ResultMessage、LocalCommandOutputMessage、ToolUseSummaryMessage、ThinkingTokensMessage | L01–L05、[流式输出](https://platform.claude.com/docs/en/agent-sdk/streaming-output) |
| 工具与任务 | ToolProgressMessage、TaskNotificationMessage、TaskStartedMessage、TaskUpdatedMessage、TaskProgressMessage、BackgroundTasksChangedMessage、WorkerShuttingDownMessage、ControlRequestProgressMessage | L06、L09–L11、[子代理](https://platform.claude.com/docs/en/agent-sdk/subagents)、[团队](https://code.claude.com/docs/en/agent-teams) |
| 状态与历史 | CompactBoundaryMessage、StatusMessage、SessionStateChangedMessage、FilesPersistedEvent、ConversationResetMessage、SessionWritesLostMessage、MirrorErrorMessage | L13–L14、[检查点](https://code.claude.com/docs/en/checkpointing) |
| 环境与通知 | HookStartedMessage、HookProgressMessage、HookResponseMessage、PluginInstallMessage、CommandsChangedMessage、NotificationMessage、MemoryRecallMessage、PromptSuggestionMessage、InformationalMessage | L12、L15、[TypeScript SDK](https://platform.claude.com/docs/en/agent-sdk/typescript) |
| 授权与异常 | APIRetryMessage、ModelRefusalFallbackMessage、ModelRefusalNoFallbackMessage、AuthStatusMessage、RateLimitEvent、ElicitationCompleteMessage、PermissionDeniedMessage | L08、L15、I01–I04、[用户输入](https://code.claude.com/docs/en/agent-sdk/user-input) |

项目入口有[驱动与所有权](../../packages/host/src/drivers/claude/README.md)、[桌面会话](../../packages/host/src/drivers/claude/app-sessions.ts)、[记录转换](../../packages/host/src/drivers/claude/transcript.ts)、[子会话](../../packages/host/src/drivers/claude/children.ts)、[任务](../../packages/host/src/drivers/claude/tasks.ts)、[未知格式计数](../../packages/host/src/drivers/claude/unknowns.ts)和[活动说明](claude-activity.md)。优先对齐 UUID、父关系、`tool_use_id`、迟到记录和接管所有权。已有工具与任务映射，三种视图与原厂时序需单独验收。

<a id="antigravity"></a>
## Antigravity 与 agy

Google 的[产品迁移公告](https://developers.googleblog.com/an-important-update-transitioning-gemini-cli-to-antigravity-cli/)和[迁移指南](https://antigravity.google/docs/cli/gcli-migration/)说明了 Gemini CLI 到 Antigravity CLI 的迁移关系。LinkShell 仍分别识别 `gemini`、`agy`、`antigravity` 三种来源。Gemini CLI 与 agy 可复用 ACP 的消息和工具组件，Antigravity 桌面驱动还从原生步骤还原任务与产物。两种 Antigravity 入口共享一组展示规则，具体内容以各自能提供的字段为准。见[实施记录](agent-transcript-checklist.md#实施记录)。

| 官方依据 | 能确认的交互 | 清单 |
|---|---|---|
| [Artifacts](https://antigravity.google/docs/artifacts)、[Implementation Plan](https://antigravity.google/docs/implementation-plan/) | 计划卡、侧栏、评论、反馈与修订。策略和入口影响是否出现 Proceed。即使没有按钮，用户也可能仍需回复 | A03–A06 |
| [Walkthrough](https://antigravity.google/docs/walkthrough/)、[Review Changes](https://antigravity.google/docs/review-changes/) | 完成后的说明和可审阅的变更。Walkthrough 是结果说明，不能套上计划的阻塞审批 | A07–A08 |
| [Browser](https://antigravity.google/docs/browser/)、[Screenshots](https://antigravity.google/docs/screenshots/) | 浏览器子代理可能生成 WebM，CLI 也可能生成 MP4。完成说明通过 Markdown 引用产物目录的媒体。只加载明确引用的文件 | A07、A10 |
| [Subagents](https://antigravity.google/docs/subagents/)、[Swarm](https://antigravity.google/docs/swarm/) | 活动、空闲、重新唤醒、停止、协作看板与成员状态 | A11–A12 |
| [MCP Apps](https://antigravity.google/docs/mcp-apps/) | 官方展示内嵌、侧栏、完整页面和文件查看器等形态。这些形态需要分别判断当前数据入口能否支持 | V14、V18、A13 |
| [ACP](https://antigravity.google/docs/ide/extensions/acp/)、[权限](https://antigravity.google/docs/permissions/) | CLI / IDE 集成与桌面应用的能力应分别确认 | A01、A14 |

本机 `/Applications/Antigravity.app`，标识 `com.google.antigravity`，版本 `2.43.1`。`Contents/Resources/app.asar` 有远端资源相关入口。下表主要来自包内 `Contents/Resources/bin/language_server` 的静态符号，省略 `CORTEX_STEP_TYPE_` 前缀。语言服务包含的步骤可能只供内部使用，不能据此声称存在同名 UI 或公开协议。

| 取样方向 | 代表符号 |
|---|---|
| 消息、过程和边界 | USER_INPUT、SYSTEM_MESSAGE、PLANNER_RESPONSE、GENERIC、ERROR_MESSAGE、CHECKPOINT、TASK_BOUNDARY、NOTIFY_USER |
| 问答、计划与审阅 | ASK_QUESTION、PLAN_INPUT、PROPOSAL_FEEDBACK、CODE_ACKNOWLEDGEMENT、TOOL_CALL_PROPOSAL、TOOL_CALL_CHOICE、START_CODE_REVIEW、FINDINGS |
| 工具与产物 | FILE_CHANGE、RUN_COMMAND、COMMAND_STATUS、SEND_COMMAND_INPUT、GENERATE_IMAGE、SEARCH_WEB、MCP_TOOL、READ_RESOURCE |
| 子代理与浏览器 | INVOKE_SUBAGENT、BROWSER_SUBAGENT、OPEN_BROWSER_URL、BROWSER_GET_DOM、CAPTURE_BROWSER_SCREENSHOT、CAPTURE_BROWSER_CONSOLE_LOGS |

项目[桌面驱动](../../packages/host/src/drivers/acp/antigravity.ts)可从规划器步骤及通用返回恢复工具，`update_steps` 更新计划，`exit_plan_mode` 能产出 Markdown 计划，另有 focus、工作流和[协作看板](../../packages/host/src/drivers/acp/antigravity/swarm.ts)处理。需对照上游原始样本确认哪些产物标识、修订和评论仍能取到。[agy 驱动](../../packages/host/src/drivers/acp/agy.ts)是另一入口。本机 agy 为 `1.6.5`，项目[基线样本](../../packages/host/test/real-agents/snapshots/agy.json)与[本地数据说明](../../packages/host/src/drivers/acp/antigravity/README.md)记录的是较早版本。私有存储读不到时不能把记录标为已删除。

<a id="linkshell"></a>
## LinkShell 当前链路

| 层 | 源码位置 | 已有与疑点 |
|---|---|---|
| 来源 | [注册表](../../packages/host/src/drivers/registry.ts)、[行为契约](agent-behavior.md) | 已有 Codex、Claude、Antigravity、agy 等不同驱动或适配。握手、控制权、读取方式不能由显示名称推断 |
| 事件 | [updates.ts](../../packages/wire/src/updates.ts)、[content.ts](../../packages/wire/src/content.ts) | 共用 ACP 风格的 `SessionUpdate`，有 `ls_` 扩展、工具详情、计划、消息阶段和问答。接收未知类型和能展示它是两件事 |
| 状态与分组 | [timeline.ts](../../packages/client-core/src/timeline.ts)、[steps.ts](../../packages/client-core/src/steps.ts)、[tool-labels.ts](../../packages/client-core/src/tool-labels.ts)、[activity.ts](../../packages/client-core/src/activity.ts) | `foldTurnTimeline` 有默认路径和 `nativeTurnRows`。Codex 能折叠最终回答前的工作并处理耗时，Claude 保留正文并能合并连续两个以上工具步骤。其它 Agent 多用通用分组 |
| 可见性 | [isHiddenItem](../../packages/client-core/src/steps.ts#L293) 与 [isVisibleAgentMessage](../../packages/client-core/src/steps.ts#L412) | 默认隐藏 thought 等条目。判断回答可见时看非空文字或附件，只有问题或未来只有组件的项存在遗漏风险。先检查源端是否提供可见内容 |
| 桌面与浏览器 | [工具行](../../apps/desktop-ui/src/features/session/TimelineView.tsx#L3714)、[输出尾部](../../apps/desktop-ui/src/features/session/TimelineView.tsx#L3775)、[MarkdownView](../../apps/desktop-ui/src/features/session/MarkdownView.tsx)、[MermaidBlock](../../apps/desktop-ui/src/features/session/MermaidBlock.tsx)、[问答](../../apps/desktop-ui/src/features/session/ApprovalQuestionCards.tsx)、[搜索](../../apps/desktop-ui/src/features/session/session-search.ts) | 共用工作台。简略工具会跳过详情区，同一工具有 diff 时该行的输出尾部为空。应核对能否从其它入口查看。已有 Mermaid 图文切换 |
| 手机 | [行缓存](../../apps/client/src/lib/timeline-rows.ts)、[时间线](../../apps/client/src/components/timeline/timeline.tsx)、[步骤组](../../apps/client/src/components/timeline/steps.tsx)、[工具](../../apps/client/src/components/timeline/tool-call.tsx)、[附件](../../apps/client/src/components/timeline/attachments.tsx)、[子代理](../../apps/client/src/components/timeline/subagent.tsx) | 工具行参数预览最多 8 项，每项约 600 字符，输出尾部 80 行，内嵌 diff 60 行。先核查其它入口能否拿到完整记录，不能把预览限制直接判为数据丢失 |
| 运行与恢复 | [会话恢复](session-recovery.md)、[后台任务](background-tasks.md)、[计算机操作](computer-use.md)、[问题](agent-questions.md) | 历史、实时状态和运行中请求分开处理。避免只对照最终回答而漏掉执行过程、转交和过期回执 |

<a id="acp"></a>
## ACP 与默认显示

参照官方 [Prompt Turn](https://agentclientprotocol.com/protocol/v1/prompt-turn)、[Tool Calls](https://agentclientprotocol.com/protocol/v1/tool-calls)、[Content](https://agentclientprotocol.com/protocol/v1/content)、[Elicitation](https://agentclientprotocol.com/protocol/v1/elicitation)、[Session Setup](https://agentclientprotocol.com/protocol/v1/session-setup)及仓库[已支持范围](acp-support.md)。ACP 2 及实验功能以实际协商为准。

[注册表](../../packages/host/src/drivers/registry.ts)含 2 个独立厂商驱动及 18 个 ACP 规格。已有的 [Gemini](../../packages/host/src/drivers/acp/agents/gemini.ts) 模式更新、[Copilot](../../packages/host/src/drivers/acp/agents/copilot.ts) 累计用量、[Cursor](../../packages/host/src/drivers/acp/agents/cursor.ts) 问答、[Grok](../../packages/host/src/drivers/acp/agents/grok.ts) 表单与授权说明厂商差异已出现在 Host。另见 [Copilot ACP 文档](https://docs.github.com/en/copilot/reference/copilot-cli-reference/acp-server)。其它供应商尚未完成逐一实包与原厂画面的比对，见 F04–F08。

<a id="field"></a>
## 社区复现索引

以下是公开报告或讨论，按问题归类。它们用于选择样本，未在本机复现，也不能据此断言当前版本仍有同一故障。

| 原厂与样本 | 值得复核的边界 | 清单 |
|---|---|---|
| Codex [查看器能力 #65818](https://github.com/openai/codex/issues/65818)、[显示原始标记 #68192](https://github.com/openai/codex/issues/68192)、[Windows #67504](https://github.com/openai/codex/issues/67504) | Chat、Work、平台和查看器能力不一致时如何降级 | V01、V09、D04 |
| Codex [桌面滚动白屏 #45414](https://github.com/openai/codex/issues/45414)、[iOS 空白占位 #54931](https://github.com/openai/codex/issues/54931) | 长列表重挂载、动态高度和返回位置 | V07、D06、D08 |
| Codex [计划标签 #60982](https://github.com/openai/codex/issues/60982)、[插话与分叉 #19975](https://github.com/openai/codex/issues/19975)、[空回答 #45562](https://github.com/openai/codex/issues/45562)、[工具结果 #32653](https://github.com/openai/codex/issues/32653)、[异步交互 #69593](https://github.com/openai/codex/issues/69593) | 围栏示例、历史对齐、缺少最终文本和请求时序 | C01、C05、C20–C22、I02 |
| MCP [Codex 显示模式讨论 #56069](https://github.com/openai/codex/discussions/56069)、[Claude 版本协商 #88370](https://github.com/anthropics/claude-code/issues/88370)、[跨宿主渲染 #671](https://github.com/modelcontextprotocol/ext-apps/issues/671) | 工具调用成功但 UI 缺失，用户询问某模式不代表该宿主已实现 | V10、V14–V18 |
| Claude Code [过程正文 #104512](https://github.com/anthropics/claude-code/issues/104512)、[思考与正文 #94354](https://github.com/anthropics/claude-code/issues/94354)、[审批 diff #85648](https://github.com/anthropics/claude-code/issues/85648)、[活动指示 #119935](https://github.com/anthropics/claude-code/issues/119935) | 切换显示模式后丢失正文、错误分类、变更不可见和运行反馈 | L01、L04、L07、I07 |
| Antigravity [计划确认](https://discuss.ai.google.dev/t/antigravity-proceed-button-is-not-working-in-implementation-plan-screen-in-agent-section-it-is-working/121053)、[IDE 中 Markdown 打开方式](https://discuss.ai.google.dev/t/antigravity-ide-selecting-default-editor-for-md-files-breaks-implementation-plan-presentation-features/178737)、[桌面与 CLI 历史](https://discuss.ai.google.dev/t/bug-desktop-2-43-1-conversations-also-present-in-antigravity-cli-are-missing-from-the-sidebar-but-search-still-opens-them/219261) | 多入口确认、计划退化成普通文件、历史从一个入口消失。IDE 现象需要另在桌面验证 | A01、A04–A06、A14 |
