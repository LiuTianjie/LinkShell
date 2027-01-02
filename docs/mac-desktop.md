# LinkShell 独立 Mac App

独立桌面版同时提供工作台与本机管理：工作台用于控制本机或其他电脑、继续对话、处理审批、使用终端和远程桌面；本机管理负责 Host、权限、日志、用量及更新。它与手机 App 共用已有 Host / Gateway 协议。

## 桌面工作台

窗口是装在同一个 `LinkShell.app` 里的 Electron 44：打开 App 时 Swift 入口 `execv` 成 `LinkShell Desktop`，bundle id、签名和已授予的录屏 / 辅助功能权限都不变；Host 调用的 `Contents/MacOS/LinkShell`（屏幕、输入、权限检查）照旧。布局是半透明侧栏、46px 工具栏、实心主面板、浮动输入框；颜色和尺寸见[视觉规范](design/visual-system.md)，方案见[桌面版改用 Electron](design/desktop-electron-plan.md)。

- **侧栏：** 按项目分组的会话；子会话（Claude 桌面 App 启动的会话、分叉）缩进在父会话下，可折叠，已归档的不显示。会话和项目行有右键菜单（重命名、分叉、复制、在 Finder 中显示、归档、删除；在此项目中新建、复制路径、全部归档）。
- **这台 Mac / 其他电脑：** 连接本机运行中的 Host 不需要账号、会员或网关；其他电脑通过账号或配对码添加。
- **新建会话：** 选 Agent、模型、项目和分支。模型是 Agent 报给这台电脑的真实列表；ACP Agent（Gemini、Grok、Copilot、Antigravity 等）在这台电脑上用过一次后才有列表，之前显示「默认模型」。
- **对话：** 各 Agent 统一呈现：只给模型看的标签（`<system-reminder>`、IDE 状态等）不显示；其他会话发来的消息显示为「收到的消息来自「会话」」并可打开；子代理的回传、`!` 命令、CI 与定时任务事件各有自己的样式；Codex Desktop 附带的文件、粘贴内容和浏览器状态显示为气泡上方的标签。计划卡在本轮末尾逐步更新。运行中追加消息：Agent 支持插话（Steer）时直接送进当前一轮，否则按钮写明会先打断再发送。选中对话里的文字会浮出「在侧边问答中提问」（仅支持侧边问答的 Agent）和「引用到回复」。斜杠命令只列这个 Agent 自己有的。
- **检查器：** 变更、文件（可收起、可拖宽的文件列表，支持 `fs.rename` 重命名与 `fs.delete` 删除并带未保存修改保护）、终端、任务、端口预览；侧边问答只对有旁支对话的 Agent 开放（Codex 的 `/side`，Claude、Grok 的 `/btw`），不打断主任务，草稿按会话保留；插件（MCP Apps）只对报告支持的 Agent 显示，调用插件时自动打开。
- **远程桌面：** Mac 恢复原生 WebRTC → VideoToolbox 硬件解码 → 最新帧缓存 → Metal 呈现，Apple silicon 优先 H.265，Intel 优先 H.264；只协商本机支持硬件解码的格式。Electron 负责界面和加密信令；`LinkShell --desktop-media` 子进程独立加载 `WebRTC.framework`，通过 IOSurface Mach 端口把解码画面交给窗口内的 AppKit/Metal 视图，避免与 Chromium 的同名 Objective-C 类冲突。像素不经过 JavaScript、Canvas 或 Chromium `<video>`。AppKit 鼠标、键盘和输入法走原生 DataChannel；主线程不处理逐帧呈现。支持 ScreenCaptureKit 系统音频采集（`ScreenAudio.swift`，优先 Opus、回退 48 kHz PCM16）与接收端 `AVAudioEngine` 播放、工具栏静音开关、画面拖拽上传文件到远端、以及受辅助功能与焦点严格门控的 macOS 系统快捷键捕获（`SystemShortcutCapture.swift` `CGEventTap`；始终保留 `⌃⌘F` 与 `⌃⌥⌘Esc` 本地逃生键并在失焦/断开时立即销毁 tap 并释放按键）。共享画面直到 GPU 完成才释放，最多三个未释放帧和一个最新候选帧；隐藏、重连、页面崩溃及退出都会暂停或清理原生接收。Windows 保留 Chromium 接收器与 Web Audio/Opus 解码。
- **局域网发现与服务管理：** 主进程内置零依赖 UDP 多播 mDNS 浏览器（`mdns-browser.ts`）并在配对/登录弹窗展示同局域网 Host（`PureMdnsResponder` 无需 Avahi/Bonjour）；CLI 另提供 `linkshell host install-service [--dry-run]` / `uninstall-service` / `service-status` 管理 LaunchAgent / systemd user / Windows 计划任务；窗口融合另支持 `file-clipboard`（50 MiB 总量、512 KiB 分块）双向文件剪贴板。
- **本机管理：** 总览、设备、访问密码、用量统计、日志、更新、设置。「网关」一行的「更改…」可在官方网关、自建网关（填 `wss://` 地址）和关闭之间切换。

界面资源随 App 一起构建和签名，通过 Electron 特权自定义协议 `linkshell-app://workspace` 加载（端口预览严格隔离在 `http://localhost:<port>/preview/`，不暴露原生桥；排障时可设 `LINKSHELL_DESKTOP_ORIGIN=loopback` 回退到本机环回来源）。渲染进程与子进程崩溃会以 `0600` 权限脱敏写入 `desktop-crash.log`（自动轮转）；排查故障可通过 `linkshell support-bundle` 一键打包脱敏日志、配置、`last-takeover.json` 与崩溃记录。`desktop-client.json` 保存独立的客户端身份、配对、草稿与偏好，使用 `0600` 权限；不会把 Host 的机器身份用于客户端。本机 Host 的生命周期由 `config.json` 中的显式 `hostMode`（`app` 或 `service`）统一管理：默认为 `app` 模式，退出 App（⌘Q 或托盘退出）会先保存工作区，再停止当前数据目录的 Host 并清理孤儿进程；若已安装并启用 OS 用户服务（`service` 模式，通过 `launchd` 7×24 托管），⌘Q 与托盘默认退出仅关闭桌面窗口与工作台进程、保留后台 Host，同时托盘与菜单额外提供「停止后台服务并退出」（`quit-all`）。

## 下载与首次使用

- [Apple Silicon（M 系列）](https://github.com/LiuTianjie/LinkShell/releases/download/desktop-v0.10.80/LinkShell-0.10.80-arm64.dmg)
- [Intel](https://github.com/LiuTianjie/LinkShell/releases/download/desktop-v0.10.80/LinkShell-0.10.80-x64.dmg)

需要 macOS 13 及以上。把 DMG 中的 `LinkShell.app` 拖入 Applications，再从 Applications 打开；不要长期从只读 DMG 内运行。已内置 Node、CLI、Host，无需预装 npm 或 Homebrew。

1. 在总览或设置点击“登录 / 注册”，在系统浏览器完成 iTool 登录。完成后 App 自动更新账号状态。
2. 使用官方网关需要 iTool 会员。手机登录同一账号后即可发现这台电脑。账号登录状态与网关连接状态分别显示；登录成功不代表网关一定在线。网关关闭或连接失败时可在「网关」一行点「更改…」，选官方网关并查看错误原因。
3. 在设置打开权限引导，授权“屏幕录制”和“辅助功能”，供手机查看、控制 Mac。不要更改 App 的 bundle id 或签名身份。
4. Codex、Claude 等 Agent 仍需要你在电脑上自行安装并登录；LinkShell 不打包这些 Agent 的账户凭据。随后可从手机创建会话。

“取消登录”会结束本轮登录等待。“退出登录”退出本机的 LinkShell 账号并刷新网关连接，本机会话和配对记录保留。自建网关在「网关」的「更改…」里填地址即可，手机扫码或输入配对码连接，不需要账号；部署见[部署说明](deploy.md)。

也可通过「邀请好友」链接邀请好友互赠免费会员时长。普通账户看到「开通 iTool 会员」按钮，按界面语言在系统浏览器打开对应的 itool.tech 会员页面，用同一账号付款；回到 App 时会自动刷新会员状态，也可以点刷新按钮。详见[会员](v2/pro-redemption.md)。已有会员显示 LinkShell 会员与有效期；会员读取失败时可手动刷新。会员状态由内置 CLI 用账户令牌直接读取自托管 iTool Core（`api.itool.tech`）的会员接口，桌面不再有激活码输入。

## App 与 CLI 的关系

App 内的 CLI、Host 和 Node 是配套版本。设置里的“安装到 ~/.local/bin”是可选项：它创建指向 App 的命令入口，供终端使用 `linkshell`。需要把 `~/.local/bin` 加入 shell 的 PATH；已有同名入口不会被静默覆盖。

以前通过 npm / Homebrew 安装的 CLI 是另一套安装。App 不会改写你的全局 npm/Homebrew 包，但在独立 App 启动、版本更新或检测到跨通道旧 Host / 重复进程 / 双重 bundle（`~/.linkshell/LinkShell.app` 与 `/Applications/LinkShell.app` 并存）时，会自动执行四阶段 **Clean-Takeover** 彻底接管：先优雅关闭并按需强制清理旧版 Host、侧车、菜单栏与屏幕/融合辅助进程，清理过期锁/socket 与 `~/.linkshell/LinkShell.app` 副本，再由当前版本启动并强校验版本、机器身份与零残留旧进程，最后写入脱敏后的 `last-takeover.json`。

本机 Host 生命周期遵循单一权威契约 `hostMode: "app" | "service"`（持久化于 `config.json`，首次运行若检测到已安装且启用的 `launchd` 用户服务则推断为 `service`，否则为 `app`）：

- **`app` 模式（桌面默认）**：关闭窗口只收起到菜单栏，手机仍可连接；托盘菜单或 ⌘Q「退出 LinkShell」会保存工作区，停止当前数据目录的 Host、清理残留子进程、断开远程连接并移除菜单栏图标。再次打开会重新启动服务。
- **`service` 模式（24/7 OS 托管）**：界面启动 / 停止 / 重启全部经由 `launchctl` 执行，不会绕过系统托管直接杀进程。关闭窗口收起到菜单栏；⌘Q 与托盘默认动作显示为「退出桌面窗口（保持后台服务运行）」，仅关闭桌面窗口与界面侧车、保持后台 Host 24/7 在线；托盘与菜单另提供显式操作「停止后台服务并退出」（`quit-all`）用于一并停服并退出。

自建网关服务器不随桌面 App 更新或重启。

设置中的“登录 Mac 时自动启动”控制系统登录项，首次安装不会自动开启。开启后，在登录 macOS 时打开桌面版（不是登录前的系统服务）；若系统要求批准，设置中会提供登录项设置入口。

设置中的“保持唤醒”提供三种模式，默认为**智能（Smart）**：在智能模式下，Host 后台守护进程会在有运行中的 Agent 会话、终端或活跃远程连接时自动阻止系统因闲置而休眠（包括仅运行 CLI 守护进程而未打开桌面窗口的场景），空闲时自动释放电源断言，显示器仍可正常熄屏；选择**始终（Always）**时，桌面版额外通过 Electron 的 `powerSaveBlocker`（`prevent-app-suspension`）持续保持系统唤醒；选择**关闭（Off）**则释放保持唤醒断言，恢复系统原有休眠策略。不修改 `pmset` 全局持久电源配置。

保持唤醒不能绕过手动睡眠、低电量保护或 MacBook 合盖睡眠。合盖继续使用需要满足 macOS 支持的外接显示器及供电条件；LinkShell 不提供绕过合盖睡眠的驱动或系统改写。远程观看期间，屏幕 helper 原有的显示器唤醒断言继续独立按观看生命周期管理。

独立桌面版每次启动时先执行更新恢复与 Clean-Takeover 检查（处理未完成的 `desktop-update.json` v1/v2 标记、版本不一致、跨通道旧 Host、重复进程或 `~/.linkshell/LinkShell.app` 双 bundle 残留），再按 `hostMode` 自动启动已停止的 Host 并连接网关。冷启动期间若 Host 已拉起且仍在 25 秒启动窗口内（`run/host-launch.json`），快照报告 `starting` 而非报错；登录 shell 环境变量解析受 8 秒硬预算保护（`-ilc` 5 秒 + `-lc` 3 秒，超时清理整个进程组）。手动停止服务后，状态轮询不会再次启动它，下次重新启动桌面版才会自动启动。屏幕采集仍按远程查看请求启动，权限仍需事先授予。

## 外观与用量统计

设置中的“外观”提供跟随系统、浅色和深色，默认保持原有深色；同时支持选择或自定义代码与终端等宽字体及字号（10–24 px，默认 13 px，统一作用于边栏文件预览/编辑、对话代码块与 Diff、集成终端）。选择立即作用于窗口、设置和菜单栏弹出面板，并在下次打开时保留。

桌面侧栏和手机“电脑”页均提供“用量统计”。支持今天、近 7 天、近 30 天及全部已注册 Agent 筛选（含自定义 ACP Agent），使用现有品牌 Logo，展示 Token、用量记录、会话数、缓存读取占比、每日趋势和模型明细。两端从当前连接的 Host 读取同一份统计，按电脑时区划分日期。

Host 按需读取 `CODEX_HOME` 下的 `sessions` / `archived_sessions` 和 `CLAUDE_CONFIG_DIR` 下的 `projects`，未设置时使用 `~/.codex`、`~/.claude`。包括本地终端及子代理产生的用量，不限于 LinkShell 创建的会话；最多每分钟重新扫描一次，未变化的文件复用内存缓存。Codex 累计计数转为增量，Claude 重复回复按消息去重；原始对话和日志路径不会传到统计页面。缺失日志无法补算，超出 256 MB 的单文件或读取失败会提示统计不完整。

统计来自工具日志，展示按公开 API 单价折算的估算价值（Estimated API Value）以及通过手机/远程端完成的对话轮次与审批统计，直观反映远程协作收益；估算值不等同于订阅剩余额度或实际账单。旧 Host 不支持该接口时客户端会提示更新。统计只读本地日志，不接管代理、不管理凭据。

## 更新

“更新”页优先通过阿里云 ESA 加速源（`downloads.itool.tech/linkshell/appcast-{arch}.xml`）检查独立 App 的版本，网络异常时自动回退到 GitHub Pages 备用源，提供稳定版 / 测试版通道。自动检查只查版本，不会静默安装。测试版通道可接收标记为 beta 的发布，也会接收稳定版；切换通道不会强制降级。

点击“更新并重启”后，会先弹出标准软件更新确认窗口，展示版本变化、发布日期与本次更新内容。确认后才开始下载（支持 Sparkle 增量 Delta 包，显著减小下载体积；若增量校验失败会自动回退全量 DMG），下载期间后台服务保持在线。下载与签名校验完成后，App 写入 `desktop-update.json`（v2，兼容从旧版 `0.10.135` 写入的 v1 升级）、按 `hostMode` 优雅停止运行中的 Host（含跨通道 npm/Homebrew Host），交由 Sparkle 验证签名并替换 App。新版打开后通过 Clean-Takeover 恢复并启动新版 Host，强校验版本、本地 `machineId` 与 `identityId` 且确认零残留旧进程，同时移除冗余的 `~/.linkshell/LinkShell.app` 副本。网关暂时离线或配对设备变动仅记录软告警而不再造成恢复标记死锁；超过 24 小时的过期标记自动归档至 `desktop-update.stale.json`。取消或失败会尝试恢复；更新期间正在执行的 Agent 轮次、终端或远程连接可能中断，请先完成重要操作。

远程升级会中断当前画面。屏幕助手与桌面使用同一个 App，Sparkle 可能在屏幕助手退出时提前完成替换。桌面收到提前退出请求时会停止菜单栏助手的自动重启，等待 Host 停机流程结束。独立恢复进程最多等待 120 秒，确认旧桌面退出且目标版本已安装后，再给正常启动留出 5 秒。如果本次更新标记仍未被接管，恢复进程会从原安装路径重新打开桌面，沿用原状态目录。恢复进程不会直接启动 Host。

**只改 CLI 或 Host 也会发布新版独立 App。** 用户一次更新即可，不需要分别运行 npm。由 App 安装的 `linkshell upgrade` 会打开 App 更新器；外部 npm/Homebrew 安装继续走自己的升级流程。

## 数据和权限

数据默认位于 `~/.linkshell`，不在 App bundle 内，包括账号、机器身份、配对、会话数据库及日志；`LINKSHELL_HOME` 可指定隔离目录。更新或替换 App 不删除这些数据。屏幕权限仍属于 `com.bd.linkshell.host` 与原 Developer ID 签名身份。

要做全新安装测试，先退出 LinkShell，并备份后移走旧数据目录；仅删除 App 不会清空账号与历史。不要同时删除 Agent 自己的 `~/.codex`、`~/.claude` 数据。

## 验证边界

本轮工作台验证（2026-10-20）：Web 100 项与 Swift 150 项测试通过；包括实际 H.264 / HEVC 硬件解码属性检查、IOSurface 到 Metal 纹理绑定和原生 WebRTC 回环。实际 App 已显示本机桌面，状态确认为 H.264 硬件解码 / Metal，验证了窗口内铺满与控制授权状态。双架构开发包通过签名和解包校验。首次 Host 延迟发现与退出中止账号请求有隔离进程回归覆盖。测试不代表生产 OAuth、真实 Agent、Intel 真机、公网远程桌面或长时间性能已经验收。

既有独立桌面版的验证还覆盖双架构签名包、精简运行时的 SQLite / PTY / 图片处理检查、隔离旧版经 Sparkle 更新并恢复 Host、真实浏览器登录回调和官方网关在线。Intel 二进制可在 Rosetta 运行，不等于 Intel 真机屏幕采集或性能验收。屏幕媒体行为与已知限制见[屏幕架构说明](v2/screen-realtime.md)。

开发打包与公证命令见 [Mac 开发说明](../apps/mac/README.md#standalone-desktop-distribution)，发布顺序见[发版 SOP](release-sop.md#独立-macos-app桌面界面--内置-cli--host)。品牌资源规范见[图标交付规格](design/brand/图标交付规格.md)。


桌面总览和“设备”页均可生成配对二维码与六位配对码，显示有效期，并在新设备配对后提示成功。账号登录与配对入口相互独立；官方网关要求 iTool 会员，自建网关支持免账号配对。生成配对码前必须已有运行中的 Host 和在线网关。

其他 Agent 通过 LinkShell 接收到的 ACP 用量事件参与统计；Copilot 使用会话累计差值，Antigravity transcript 使用原始 step 时间。没有可靠数据的 Agent 保留在筛选中并显示“暂无可用数据”，不表示零消耗。接入前的独立 Agent 历史不会统一补算。详见[用量统计口径](v2/session-recovery.md#agent-用量统计)。
