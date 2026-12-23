# 融合模式：架构与协议（v2）

> Fusion v2 于 2026-11-15 开始实施。消息以 `packages/wire/src/fusion.ts` 的 schema 与 `packages/wire/test/fixtures/fusion/` 的样例为准；协议常量（版本、端口、PSK 名、密码套件、各项上限）只在 `packages/wire/src/fusion-constants.ts` 定义。Node 版控制连接（TLS-PSK 与分帧）的源文件是 `packages/host/src/fusion/wire.ts`；桌面主进程只随编译产物发布、加载不了 workspace 包，所以 `apps/desktop/src/main/fusion/` 下的 `wire.ts` 与 `constants.ts` 是由 `apps/desktop/scripts/sync-fusion-wire.mjs` 写出的副本，副本与源文件不一致时桌面端测试失败。Host 与桌面端的测试都用上面的样例验证编解码。使用当前桌面版时，两端会协商平台和功能。

## 1. 目标

一台电脑（**本地端**）把另一台电脑（**远端**）上的应用窗口显示成自己的窗口：每个远端应用在本地的 Dock / 任务栏、⌘Tab / Alt-Tab 里是一个独立应用。

### 平台支持

| 本地端 \ 远端 | macOS | Windows |
| --- | --- | --- |
| macOS（LinkShell.app hub + 每应用 Stub） | 支持 | 预览，曾在 0.10.106 的 Windows 发送链路验证窗口显示 |
| Windows（Electron 窗口） | 预览 | 预览 |

平台能力由握手中的 `platform` 和 `features` 表达。跨平台剪贴板、多个显示器和新版 Windows 媒体路径的设备验证范围见 §8.4 和 §8.5。

## 2. v1 的问题（2026-11-15 盘点）

协议层：

- 约 50 种消息只存在于 Swift 的 `[String: Any]` 里，没有规格和版本协商；`apps` 发两次只为兼容 0.10.102。
- 标识是 macOS 的：`bundle`、`pid`、AX 菜单路径、红绿灯 `buttons`。
- `sig` 信封不对称：远端发 `{rtc:{t:"offer"}}`，本地发 `{t:"rtc.answer"}`。
- 死代码：`dragzone`（`evaluateDragZone` 无调用者，Stub 也不处理）、`onWindowHover`、`refreshFusionFilter`、`displays[].visible` / `id`、`layout[].pid` / `z`、`wclose.bundle`、`style.bundle`、`close` 别名。
- 剪贴板上限 8 MB 按原始字节算，base64 后超过接收端 8 MiB 帧上限，对端直接断开（`protocol`）。

媒体层：

- 每个窗口（以及每块虚拟屏幕的弹出层）是一整套 `ScreenSession`：独立的 `RTCPeerConnectionFactory`（一组线程）、PeerConnection、`SCStream`、编码器、4 条 DataChannel、socketpair 和读线程。窗口多了，ICE/DTLS 握手、TURN 分配、拥塞控制都是 N 份，并互相抢带宽。
- 窗口身份只靠「是哪条 PeerConnection」隐含；输入消息里没有窗口 id。
- 融合把 `ScreenSession` 塞满了 `fusion*` 分支，普通屏幕共享和融合互相牵制。
- 每关一个窗口泄漏一个 fd（socketpair 的 `pair[0]` 从不关闭），读线程可能也不退出。

生命周期：

- 连接一断，本地 hub 就向所有 Stub 发 `app.exited` 并退出：任何网络抖动都会让本地窗口全部消失，靠 UI 重新拉起。
- 远端会话结束时不把窗口放回原位（只记了 `moved` 集合，没有原始位置和大小）。
- 远端 Mac 上没有任何提示和「结束融合」入口。
- 两个停止入口行为不同：融合页「断开」调用远端 `fusion.stop`，⌘K「结束融合模式」不调用。
- 隧道模式的字节中转在渲染进程里，页面重载后 hub 5 秒看门狗超时退出，新页面不会自动接上。

平台：

- host 的 `FusionShare` 写死 `open -n -g -a` 和 unix socket；桌面主进程 `startFusionMode`、`queryFusionSocket` 写死 `MAC`；UI 的能力判断是硬编码的平台矩阵。

## 3. 组件

```
本地端                                              远端
┌──────────────────────────┐                ┌────────────────────────────┐
│ 桌面窗口（Electron）       │  fusion.start  │ host（Node）                │
│  fusion-store（渲染进程）  │──── RPC ──────▶│  FusionShare                │
│  main: fusion/ 模块        │◀── 端口+token ─│   └ 平台启动器 (mac / win)  │
│   ├ FusionHubDriver        │                │        │ 0600 socket / 管道  │
│   │  mac: LinkShell        │                │        ▼                    │
│   │       --fusion-local   │   控制连接      │ FusionRemote（每台一个进程）│
│   │  win: Electron 内置    │◀══ TLS-PSK ═══▶│   FusionRemoteSession       │
│   └ 隧道（直连失败时）      │  （直连或隧道） │    ├ 虚拟屏幕 / 窗口追踪     │
│ hub                       │                │    ├ 放置 / 窗口外观 / 菜单  │
│  ├ Stub（每个远端应用）     │   一条 PC       │    └ FusionMedia           │
│  └ FusionMediaReceiver    │◀══ WebRTC ═════│       N 个视频发送 + 4 条通道 │
└──────────────────────────┘                └────────────────────────────┘
```

- **host** 只做三件事：检查远端权限、启动远端进程、经端到端隧道发一次性 token。它不解析融合协议。
- **控制连接** 承载 §4 的全部消息。直连（局域网 / Tailscale）优先，否则经 host 的 `proxy.*` 流隧道。
- **媒体** 是一条 PeerConnection，每个窗口一个视频发送端（§5）。

## 4. 控制协议 v2

### 4.1 传输

TCP + TLS 1.2 PSK（identity `linkshell-fusion-v1`，key = HMAC-SHA256(token, `linkshell-fusion-psk-v1`)），帧 = `[u32 BE 长度][JSON 对象]`。套件按顺序提供：`ECDHE-PSK-CHACHA20-POLY1305`、`ECDHE-PSK-AES128-CBC-SHA`、`PSK-AES128-GCM-SHA256`、`PSK-AES128-CBC-SHA`。Electron 的 BoringSSL（Windows 上的桌面端）没有 PSK-AES-GCM，所以 v1 唯一的 GCM 套件不够用；前两个带 ECDHE，有前向保密。2026-11-15 在一台 Mac 上实测：Network.framework、OpenSSL 3.5（Node）、Electron 44 两两之间都能谈成。

- 帧上限从 8 MiB 提高到 **16 MiB**；剪贴板原始数据仍限 8 MB，base64 后不会超帧。
- 所有矩形是 `{x, y, w, h}`（数字）。坐标空间写在字段说明里：**本地全局点**（本地主屏左上角为原点，向下为正）、**窗口内点**（窗口左上角为原点）。
- 应用标识 `app` 是不透明字符串：macOS 上是 bundle id，Windows 上是 AppUserModelID。接收方不得解析它。
- 窗口标识 `id` 是非负整数：macOS 上是 CGWindowID，Windows 上是 HWND 的低 32 位。

### 4.2 握手

```
本地                                   远端
 ── TLS 握手（PSK）───────────────────▶
 ── hello {proto, token, platform, features, displays, resume?} ─▶
 ◀─ welcome {proto, platform, features, session, resumed} ──────
 ◀─ apps {apps}                                     （<150 ms）
 ◀─ ready {displays}                       （虚拟屏幕建好之后）
 ◀─ rtc {config} / rtc {offer} …                 （§5）
 ◀─ wopen … / layout …
```

- `proto` 是整数，本版为 `2`。远端收到的 `hello` 没有 `proto` 或不等于 2 时，回 `bye {reason:"proto"}` 并关闭。本地在收到 `welcome` 之前收到任何其他消息（旧版远端会先发 `apps`），按「远端版本过旧」处理。
- host 的 `fusion.start` 结果也带 `proto` 和 `platform`，桌面端在拉起 hub 之前就能拒绝版本不匹配的远端。
- `features` 是字符串数组，表示发送方**能提供**的功能，见 §4.6。
- `resume`：本地断线重连时带上次 `welcome.session`。远端在宽限期内（30 秒）保留上次会话的虚拟屏幕和窗口状态，匹配就接回（`resumed: true`），并重发全部 `wopen`；否则开新会话。
- token 一次性：每次 `fusion.start` 发新的，`hello` 用掉即作废。

### 4.3 生命周期

- 心跳：本地每 1.5 秒 `ping {ts}`，远端回 `pong {ts}`。本地 5 秒、远端 8 秒没收到任何帧即判定断开。
- 主动结束：任一方发 `bye {reason, message?}` 后关闭连接。`reason`：`user`（用户结束）、`stopped`（host 停止）、`replaced`（另一台本地端连入）、`proto`、`token`、`error`。
- 远端收到 `bye` 或宽限期过后才真正结束会话：把每个被挪动过的窗口放回会话开始时记下的位置和大小，删除虚拟屏幕，恢复 Dock。
- 非主动断开（无 `bye`）：远端进入 30 秒宽限期；本地 hub 不退出、不关 Stub，窗口显示「正在重连」，由桌面端重新 `fusion.start` 后以 `resume` 接回。本地通常先发现断线（5 秒对 8 秒），所以远端在旧连接还没超时时也接受同一会话的 `resume`。断线期间关掉的窗口在接回后由远端补发 `wclose`，退出的应用补发 `app.exited`。
- 远端在会话期间显示菜单栏状态项（「融合中：<本地电脑>」），提供「结束融合」，等同 `bye {reason:"user"}`。

### 4.4 消息

方向：L = 本地 → 远端，R = 远端 → 本地。

| `t` | 方向 | 字段 |
| --- | --- | --- |
| `hello` | L | `proto`、`token`、`platform`、`features`、`displays[]`（§4.5）、`resume?` |
| `welcome` | R | `proto`、`platform`、`features`、`session`、`resumed` |
| `bye` | 双向 | `reason`、`message?` |
| `ping` / `pong` | L / R | `ts` |
| `displays` | L | `displays[]`：本地显示器变化（0.8 秒防抖） |
| `apps` | R | `apps[]`：`{app, name, category, system}`，`system` 为布尔 |
| `ready` | R | `displays[]`：`{index, frame}`，`frame` 为该显示器在本地全局点下对应的区域（含远端菜单栏条带） |
| `launch` | L | `app` |
| `quit` | L | `app`、`force` |
| `app.exited` | R | `app` |
| `app.hidden` | R | `app`、`on` |
| `icon` | L 请求 / R 回复 | 请求：`app`、可选 `size`（要的边长，像素；Mac 的 Dock 要 1024，Windows 任务栏 256）；回复：`app`、`png`（base64），没有图标时不带 `png`。本地一次只请求一个，收到回复（或 2 秒没回）再请求下一个：一次请求上百个会把控制连接堵住几秒到几分钟，经网关中转时接收方落后 4 MB 还会被网关断开 |
| `wopen` | R | `id`、`app`、`title`、`activate`、`frame`（本地全局点）、`chrome`（§4.7）、`stream` |
| `wclose` | R | `id` |
| `wstyle` | R | `id`、`title?`、`chrome` |
| `layout` | R | `windows[]`：`{id, app, own, layer, title, frame, ack?, parent?, offset?}`，前到后排序；`own=false` 为弹出窗口，`offset` 为相对父窗口的偏移 |
| `place` | L | `id`、`seq`、`frame`（本地全局点）、`resize` |
| `wclose.req` | L | `id` |
| `focus` | L | `id` |
| `prewarm` | L | `id`（0 = 不确定哪个窗口） |
| `app.active` | L | `on`：本地没有任何融合应用在前台时为 `false` |
| `fullscreen` / `minimize` | R | `id`、`on` / `id` |
| `menu.fetch` / `menu` / `menu.press` | L / R / L | `app`、`path[]`；`menu` 回 `items[]` 或 `error` |
| `dockmenu` / `dockmenu.press` | R / L | `app`、`items[]` / `app`、`path[]` |
| `clip` | 双向 | `text?`、`rtf?`（base64）、`png?`（base64） |
| `alert` | R | `kind`、`subject?`、`message` 或 `clear: true` |
| `rtc` | 双向 | `m`：§5.2 |

`menu*` 与 `dockmenu*` 只在对方声明了对应 feature 时发送。

### 4.5 显示器描述（`hello.displays[]` / `displays.displays[]`）

`{frame, visible, scale, hz}`：`frame` 为该显示器在本地全局点下的区域；`visible` 为可用区域（去掉菜单栏、Dock、任务栏）；`scale` 为像素/点，可为小数（Windows 的 1.25、1.5）；`hz` 为最高刷新率。远端按这些建同样布局的虚拟屏幕：虚拟屏幕只有 1x 和 2x，`scale` 大于 1 一律按 2x 建（`FusionProtocol.backingScale`）。`visible` 目前远端只记录，窗口仍限制在虚拟屏幕内。

### 4.6 features

| feature | 含义 |
| --- | --- |
| `menubar` | 远端能提供应用菜单（`menu.fetch`）；Windows 远端没有，菜单在窗口里 |
| `dockmenu` | 远端能提供 Dock 菜单项 |
| `clipboard` | 剪贴板同步 |
| `virtual-displays` | 远端用虚拟屏幕复刻本地布局 |
| `keys` | 远端接受物理键码（输入通道的 `keydown/keyup`） |

### 4.7 窗口外观 `chrome`

```
{ style: "mac" | "windows" | "none",
  toolbar: boolean,          // 有工具栏（mac：圆角更大）
  radius?: number,           // 圆角，点
  buttons?: { close?, minimize?, zoom? },   // 窗口内点矩形
  hitrects?: [rect, …] }     // 标题栏区域内可点的控件，窗口内点
```

`style: "mac"` 时本地端用 `buttons` 截获红绿灯；`"windows"` 时窗口自绘标题栏，`buttons` 是最小化/最大化/关闭按钮。

## 5. 媒体

### 5.1 一条 PeerConnection

每个融合会话一条 PeerConnection，远端是发起方（offer）。

- **视频**：每个「流」一个 send-only 视频 transceiver。流是一个窗口（`w<id>`）或一块虚拟屏幕的弹出层（`d<index>`）。窗口关闭时 transceiver 置为 inactive 并回收给下一个窗口，避免 SDP 无限增长。
- **数据通道**：整条连接只有 4 条，标签与普通屏幕共享相同：`input`（可靠有序）、`pointer`（无序、不重传）、`cursor`（无序，融合不使用，保留以与屏幕共享一致）、`shape`（可靠）。每条输入消息带 `stream`（流键）和整条连接共用的序号 `i`；`shape` 带 `k`，发给用户最近操作的那个窗口。流键不能放在 `k`：`key` 事件的 `k` 是键名，0.10.106 把流键写进 `k`，回车、退格、方向键和所有快捷键到了远端都成了名叫 `w12` 的键。为兼容 0.10.106 的远端，自身没有 `k` 的事件仍在 `k` 里再放一份流键；远端先读 `stream`，没有时读 `k`。
- **映射**：`wopen.stream` 和 `rtc {t:"streams"}` 给出 `{k, mid}`，本地按 transceiver 的 `mid` 把解码帧交给对应窗口。
- **重协商**：流增减时远端重新 offer（合并 50 ms 内的变化）。本地只回 answer，从不主动 offer。
- **码率**：所有流共享一个带宽估计；每个发送端按焦点设置 `maxBitrateBps`、`maxFramerate` 和 `networkPriority`（聚焦窗口 60/120 fps 高优先级，其他 30 fps，弹出层空闲时 2 fps）。
- **静止窗口。** Windows 原生发送端在连接就绪时补发最新帧。旧 werift 路径保留从关键帧开始的一段访问单元，在接收端刚连上或请求恢复时重发。
- **编码协商。** 当前 Windows 使用原生 libwebrtc。Mac 接收端也会规范旧 Windows Host 的 `h264` SDP 编码名，使其能找到对应解码器。
- **裁剪元数据。** 窗口位置、裁剪和 `ack` 放在视频 SEI 中。v2 在数组末尾加了窗口 id（第 15 个元素），本地据此识别 transceiver 回收前残留的帧。

### 5.2 `rtc` 消息

`{t:"rtc", m:{…}}`，`m.t`：

| `m.t` | 方向 | 字段 |
| --- | --- | --- |
| `config` | R | `iceServers[]` |
| `offer` / `answer` | R / L | `sdp` |
| `ice` | 双向 | `candidate`、`sdpMid`、`sdpMLineIndex` |
| `streams` | R | `streams[]`：`{k, mid}`，每次 offer 之前发 |
| `control` | L 请求 / R 回复 | 回复：`available`、`trusted` |
| `state` | R | `connection`：仅用于日志 |
| `restart` | L | 本地的 PC 失败而控制连接还在：远端新建一条 PC，重新挂上所有流（每分钟最多几次） |

### 5.3 与普通屏幕共享的关系

融合不再使用 `ScreenSession`。远端用 `FusionMedia`（一条 PC，每个流一个 `ScreenCapturer` + 视频源），本地用 `FusionMediaReceiver`；`ScreenSession` 与 `DesktopScreenReceiver` 去掉所有融合分支，只服务普通屏幕共享。两者共用的是 `ScreenCapturer`、`Engine`、编码器、`Control` 和 `InputEvent`。

## 6. 代码结构

远端（`apps/mac/Sources/LinkShell/Fusion/Remote/`）：

| 文件 | 职责 |
| --- | --- |
| `FusionRemote.swift` | 进程入口、与 host 的 socket、token、监听器、当前会话 / 挂起会话 / resume |
| `FusionRemoteSession.swift` | 协议分发、握手、宽限期与 resume、`finish` / `end`、窗口还原 |
| `FusionDisplays.swift` | 虚拟屏幕的创建、重建与释放；远端 Dock 的隐藏与恢复（`FusionDock`） |
| `FusionWindowTracker.swift` | 窗口追踪（`track`）、弹出窗口、屏幕外窗口救回、记录窗口原始位置、聚焦 |
| `FusionPlacement.swift` | `place` 队列、seq / ack、采样器（`FusionSampler`，SEI 内容） |
| `FusionAccessibility.swift` | 窗口外观测量、菜单栏与 Dock 菜单镜像 |
| `FusionApps.swift` | 应用目录、图标、启动、退出 |
| `FusionStreams.swift` | 截取钩子；会话与 `FusionMedia` 之间：开关窗口流、弹出层 |
| `FusionMedia.swift` | 一条 PC、每个流一个视频发送端、共享输入通道、码率策略、重协商 |
| `FusionStatusItem.swift` | 远端菜单栏状态项 |

本地（`apps/mac/Sources/LinkShell/Fusion/Local/`）：

| 文件 | 职责 |
| --- | --- |
| `FusionLocal.swift` | 进程入口、控制连接、握手、`bye`、断线保持与 resume、退出原因 |
| `FusionHubSocket.swift` | 本机 socket：Stub 注册、桌面端控制请求（`StubClient`） |
| `FusionStubBundles.swift` | Stub `.app` 生成、图标合成、清理 |
| `FusionFrames.swift` | 窗口记录、解码帧裁剪、交给 Stub、弹出窗口（`FusionOutput`） |
| `FusionMediaReceiver.swift` | 一条 PC、按 mid 分流、输入发送 |

共享：`Fusion/FusionWire.swift`（传输）、`Fusion/FusionProtocol.swift`（版本、features、消息类型表、显示器签名、`chrome` 编解码）、`Fusion/FusionMetadata.swift`（SEI）。hub 与 Stub 之间的本机 IPC 不属于本协议，沿用原来的消息名。

`ScreenSession` 已去掉全部融合分支，只服务普通屏幕共享。

Host 用 `fusion.ts` 的 `fusionPlatform()` 识别远端平台，`fusion.start` 返回 `proto` 与 `platform`。Windows 实现见 §8。

桌面端的 `fusion-store` 在拉起 hub 前检查协议版本。断线后重新调用 `fusion.start` 获取 token，通过 `resume` 将连接交回正在运行的 hub。平台实现由 `FusionHubDriver` 管理。

### 停止

融合页「断开」与 ⌘K「结束融合模式」走同一条路径：桌面端让本地 hub 退出，hub 先发 `bye {reason:"user"}`，远端立即还原窗口、删除虚拟屏幕、恢复 Dock。hub 若已不在，远端在 30 秒宽限期后自行结束。远端菜单栏的「结束融合」发 `bye {reason:"user"}` 给本地，本地 hub 退出并显示原因。

## 7. 初版实施记录（2026-11-15）

1. 协议规格、schema 与样例 —— 完成。
2. Swift 拆文件 —— 完成。
3. Swift 接入 v2：握手、`app` 标识、`chrome`、`bye`、去掉死代码与兼容补丁、帧上限 —— 完成。
4. 生命周期：窗口还原、远端状态项、宽限期与 resume、本地断线不关窗口、统一停止入口 —— 完成。
5. 一条 PeerConnection：`FusionMedia` / `FusionMediaReceiver`，`ScreenSession` 去掉融合分支 —— 完成。
6. host 返回 `proto` / `platform`，桌面端检查版本并驱动 resume —— 完成；主进程 `FusionHubDriver` 留到第 7 步。
7. Windows 本地端与远端已接入。当前实现见 §8.1 和 §8.2。

第 2–5 步只做了单元测试（协议样例、纯逻辑、传输）和编译，**没有两台 Mac 的端到端验证**：一条 PC 的重协商与 transceiver 回收、resume、窗口还原、远端状态项都要实机确认。

## 8. Windows

应用永远在自己的系统上运行：传的只是窗口画面、对窗口的输入和窗口信息。下面两部分各自独立，Windows 本地连 Windows 远端在两部分都完成后即可用。

### 8.1 Windows 本地端（Electron，显示 Mac 或 Windows 的应用）

- **主进程**（`apps/desktop/src/main/fusion/`）：`wire.ts` 是 Node 版控制连接（与 `FusionWire` 同一套 TLS-PSK 与分帧；它和 `constants.ts` 是副本，改动请改源文件后运行 `sync-fusion-wire.mjs`）；`hub-driver.ts` 定义 `FusionHubDriver`（启动、状态、启动/退出应用、停止），`MacHub` 是现在的 `--fusion-local` 进程，`ElectronHub` 在主进程里实现同样的协议状态机：握手、目录、窗口记录、`bye`、断线保持与 `resume`。
- **窗口**：每个远端窗口一个无边框 `BrowserWindow`。位置由本地决定（拖动、缩放后发 `place`，带递增的 `seq`），尺寸在远端确认（`ack`）后采纳远端的实际大小。Windows 上用 `setAppDetails` 给每个远端应用一个 AppUserModelID（`LinkShell.Fusion.<slug>.<hash>`）、图标（PNG 内嵌的 ICO）与重新启动命令，于是每个应用在任务栏、Alt-Tab 里独立；用过的应用在开始菜单 `LinkShell\<电脑>\` 下生成快捷方式（`shell.writeShortcutLink`），Windows 搜索能找到。
- **画面**：每台远端一个隐藏的渲染窗口加载 `fusion.html`（desktop-ui 的第二个入口），持有那条 RTCPeerConnection；远端窗口的 `BrowserWindow` 由它 `window.open` 打开，与它同一进程，可以直接把轨道放进子窗口的 `<video>`。裁剪元数据用 encoded insertable streams 从 H.264 SEI 读出，按 RTP 时间戳与 `requestVideoFrameCallback` 对上，每一帧调整 `<video>` 的位置与缩放。
- **输入**：子窗口里的鼠标、键盘带上流键 `stream` 发到 `input` / `pointer` 通道（§5.1）。远端是 Mac 时 Ctrl 映射为 ⌘。
- **光标**：远端在 `shape` 通道上说光标的样子，子窗口用它作为 CSS 光标（`image-set(… 2x)`：PNG 两个像素一个点，按远端的点数大小画）。
- **标题栏**：Mac 窗口的红绿灯在画面里：关闭发 `wclose.req`，最小化、缩放在本地做；标题栏空白处是拖动区（`-webkit-app-region: drag`），`hitrects` 是非拖动区。Mac 应用的菜单：标题栏右键弹出原生菜单（`menu.fetch`）。
- **弹出菜单**：显示层流 `d<i>` 里的每个弹出窗口一个不抢焦点、置顶的子窗口。
- 这套也能在 Mac 上跑（`LINKSHELL_FUSION_HUB=electron`），用来在单机上测试。

### 8.2 Windows 远端（被 Mac 或 Windows 使用）

- **控制与窗口信息。** Host 提供 TLS-PSK 控制连接。`LinkShell.Screen.exe --fusion` 通过标准输入输出交换窗口列表、应用目录、图标、位置、输入、光标与剪贴板。它运行在用户的交互式桌面。普通远程桌面的可选系统服务另见 [Windows 桌面说明](../windows-desktop.md#屏幕与控制)。
- **窗口归属。** 助手优先匹配窗口的 AppUserModelID，随后检查已融合的进程及其子进程、已知的可执行文件映射和启动时学到的别名。应用目录排除 LinkShell 自身和已生成的 Fusion 快捷方式。
- **原生媒体。** `LinkShell.Media.exe` 用 WGC 或 DXGI 采集，通过 Media Foundation 与 libwebrtc 发送。每个会话一条 PeerConnection，窗口和显示器各用一个视频 transceiver。弹出菜单和提示使用显示器流的 SEI 元数据裁剪。旧 FFmpeg/werift 路径留给使用该运行时的兼容环境。
- **输入与光标。** 键鼠事件按流键送到远端交互窗口，光标形状通过 `shape` 通道更新。本地移动窗口时会同步目标尺寸；Windows 远端窗口保留在自己的显示器上。原生窗口流同时最多六路。
- **剪贴板。** 两端协商 `clipboard`（文本和 PNG）及 `file-clipboard`（文件）。用户聚焦融合窗口后开始同步。Windows 文件列表使用系统剪贴板格式，接收端将文件放在隔离暂存目录。文本与图片受 8 MiB 上限约束，文件传输总量上限为 50 MiB。跨机组合仍以 §8.4 的验证范围为准。

### 8.3 Mac 本地端显示 Windows 窗口

- `chrome.style == "windows"`：Stub 不画红绿灯、不做 macOS 圆角；Windows 的最小化 / 最大化 / 关闭按钮区域映射成本地操作。
- 远端 `platform == "windows"` 时，⌘ 映射为 Ctrl，Option 映射为 Alt。
- 远端没有 `menubar`：Stub 只显示自己的最小菜单（退出、窗口）。

### 8.4 验证

- **模拟对端**：TS 写的参考实现能扮演远端或本地，单机跑握手、窗口、画面、输入。Windows 本地端在 Mac 上就能对着它测。
- **Windows CI。** 桌面发布包含 x64、ARM64 的原生组件编译和媒体引擎自检。真实窗口的目录、启动、尺寸和关闭由 Windows Fusion 测试覆盖。
- **实机**：两台电脑的组合（Mac↔Windows、Windows↔Windows）、多显示器与缩放、输入法、快捷键、断线恢复、结束后窗口状态。

### 8.5 状态（2026-11-15）

实机首测（Mac mini 远端 + MacBook Pro / Surface Go 本地，0.10.106）之后修正的问题：
- Mac 远端每次 `fusion.start` 重建监听时，旧监听还没释放端口就监听同一端口，约一半失败（`Address already in use`）。现在等旧监听 `.cancelled` 再开，端口仍被占时重试 1 秒，再不行用任意端口。
- Windows 本地端的回车、退格、方向键、快捷键全部丢失：流键覆盖了键名（§5.1）。
- Mac 本地端连 Windows 远端从未出画面：编码名大小写（§5.1）；另有静止窗口不再出关键帧、offer 要等 ICE 收集完才发（在网卡多的电脑上要等 5 秒）。
- 窗口在后台自己关掉：远端用 `NSRunningApplication` 判断应用是否退出，它会短暂查不到活着的进程，于是把应用的窗口全部关闭（日志里随后同一个 pid 又被融合）。现在以进程表为准（`kill(pid, 0)`）。另外 ping 与 pong 都在主线程上，主线程忙时（大量图标、Accessibility 不应答的应用）对端 5 秒收不到就断开；现在都在连接自己的队列上。
- 本地 Mac 自己也是别人的融合远端时，把那些虚拟屏幕也报给了远端，对方一开一关它就要重建屏幕；重建期间的媒体重启被拒绝，画面断掉。现在不报 LinkShell 自己的虚拟屏幕，重建期间的重启等重建完成再做。
- 远程桌面里 Mac 的光标在 Windows 上大一倍：CSS 光标按 PNG 的像素画了，现在用 `image-set` 带上倍率。


已验证：
- Mac 本地端（本次构建）经网关隧道连 Windows 远端实机（Surface Go，0.10.106 host）：控制连接稳定、视频 2 秒内连通、记事本两个窗口出现在 Mac 上、退出与结束正常。
- Mac 本地端对 host 的模拟远端（同一台 Mac）：握手、媒体连通、首帧解码。
- `apps/desktop/scripts/fusion-e2e.mjs`：真实 Electron 里的 `FusionElectronHub` + `fusion.html`，对着 host 的模拟远端（同一台 Mac）：窗口打开、画面按 SEI 裁剪、点击送到远端窗口、缩放、关闭、回收的 transceiver 上的新窗口，8 项通过。
- `packages/host/test/fusion-remote.test.ts`、`test/windows-fusion.test.ts` 与 Electron/Mac 单测：覆盖 `file-clipboard` 协商（50 MiB 上限、`512 KiB` 分块 `clip.file.start`/`clip.file.chunk`/`clip.file.end`、路径穿越防护与临时目录清理）、Windows 融合侧基于 `GetCursorInfo`/`GetIconInfo` 的光标形状同步与 STA 文件列表剪贴板，以及 Mac `NSPasteboard` 文件读写和 Swift `FusionProtocolTests`。
- TLS-PSK 套件：Network.framework、OpenSSL 3.5、Electron 44 两两握手（每个套件逐一）。

后续实机验收包括新版原生媒体下的 Windows 双机与 Mac/Windows 跨机、光标和文件剪贴板、多显示器缩放、输入法和窗口关闭后的恢复。旧 0.10.106 的窗口显示结果是该版本的实机记录。

Electron 本地端的剪贴板（`apps/desktop/src/main/fusion/clipboard.ts`）：除文字与 PNG 外，现支持 `file-clipboard`（读写 macOS `NSFilenamesPboardType` plist / `public.file-url` 与 Windows `CF_HDROP` / `FileNameW`）并隔离暂存接收文件；Electron 没有剪贴板变化计数，仍沿用窗口获焦检查与驻留摘要对比。Windows 两侧的 RTF 仍未支持。

Windows 融合中的快速缩放可能短暂出现裁剪错位。一个会话同时提供最多六路窗口流，达到上限会在工作台提示。

