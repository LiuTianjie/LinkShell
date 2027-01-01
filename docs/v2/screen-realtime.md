# 远程桌面架构：采集、接收与回退

> 现状核对日期为 2026-11-29。当前链路根据源码和桌面发布版本整理。各平台的构建及实机验证记录保留在文末。
>
> macOS 和 Windows 通过硬件 H.264/HEVC 及 WebRTC 发送画面。iOS 和 Android 优先走各自的原生接收器，界面由透明 WebView 提供。原生失败后依次尝试 WebView WebRTC 和 RPC 兼容流。

## 1. 组件与完整链路

Windows 安装包内置 `LinkShell.Media.exe`。常规链路用 WGC 或 DXGI 采集，经 D3D11 和 Media Foundation 硬件 H.264/HEVC 编码，再由原生 libwebrtc 发送。旧 FFmpeg/werift 路径保留给显式配置了外部 FFmpeg 的环境。视频不可用时可通过 `LinkShell.Screen.exe` 提供 JPEG 兼容画面。安装可选系统控制服务后可在锁屏、UAC 安全桌面和高权限窗口上操作。详见 [Windows 桌面说明](../windows-desktop.md)。

远程桌面有两条独立的 WebRTC 连接，不能把通用流的 `direct` 状态等同于视频轨道已经直连：

| 连接 | 两端 | 承载内容 | 协商入口 |
|---|---|---|---|
| 通用数据连接 | Node Host（werift）↔ 客户端 | 端口预览、观看页 HTTP/WebSocket、兼容 H.264 字节流 | RPC `direct.offer`，客户端发 offer |
| 屏幕媒体连接 | LinkShell.app 或 LinkShell.Media.exe ↔ 原生接收器或网页播放器 | 视频、输入、光标及协商后的屏幕音频 | 观看服务 `/stream` 转发 SDP / ICE，由发送端发 offer |

```mermaid
flowchart TB
  subgraph SIGNAL["连接、认证与信令"]
    CLIENT["手机 App / Web 客户端"] <-->|"端到端加密 RPC"| GATEWAY["Gateway：认证、配对、密文转发"]
    GATEWAY <-->|"端到端加密 RPC"| HOST["Node Host：screen.start、proxy.*、观看服务"]
    HOST <-->|"命令、SDP、ICE"| APP["Mac 或 Windows 原生媒体组件"]
    CLIENT <-.->|"独立 WebRTC DataChannel：通用字节流"| HOST
  end
  subgraph VIDEO["首选：屏幕媒体直连"]
    CAPTURE["Mac ScreenCaptureKit / Windows WGC、DXGI"] --> ENCODE["VideoToolbox 或 Media Foundation：H.264 / HEVC"]
    ENCODE --> RTC["原生 libwebrtc：带宽估计、发送节奏、恢复"]
    RTC ==>|"DTLS-SRTP 视频，直连优先"| NATIVE["iOS / Android 原生接收器"]
    NATIVE --> DISPLAY["iOS Metal / Android SurfaceView"]
    RTC ==>|"P2P 视频轨道 / DTLS-SRTP"| WEB["浏览器与移动端 WebView 回退"]
    UI["WebView / 网页：手势、键盘、工具栏、光标"] <-->|"输入和光标 DataChannel"| INPUT["主机输入与光标同步"]
  end
  subgraph FALLBACK["兼容字节流"]
    SOURCE["Mac H.264 / Windows JPEG / Linux H.264 或 JPEG"] --> PACER["Host：帧序号、ACK、丢帧、降档"]
    PACER --> TRANSPORT["通用数据直连或加密 RPC 经网关"] --> CANVAS["WebCodecs 或 JPEG → Canvas"]
    CANVAS -.->|"ACK 与输入经 Host"| PACER
  end
  APP -.->|"启动采集与协商"| CAPTURE
  RTC -.->|"视频路径失败"| SOURCE
```

视频走 ICE 选出的直连或 TURN 路径。网关配置 TURN 且客户端声明兼容时，TURN 中继 DTLS-SRTP 视频。视频轨道建立失败后，客户端可通过加密 RPC 接收兼容字节流。

本功能与 [Computer Use 窗口预览](computer-use.md) 不同：后者用独立 helper 捕获目标窗口、传输可独立解码的图片，不提供这里的整屏视频轨道和人工控制。

## 2. 从打开屏幕到开始播放

1. 客户端通过已配对设备或同账号身份连接 Host。Gateway 认证双方，Host 再检查设备授权。
2. `screen.start` 枚举显示器，返回 `{port, token, displays}`。Host 只在 `127.0.0.1` 上提供观看 HTML 和 `/stream` WebSocket；每次 start 生成新的随机 token，旧 URL 不再通过授权。
3. 手机用 `forwardPort` 在自己的回环地址提供入口。App 内置观看页面，校验 token 后在本地响应页面请求，只把 `/stream` 经 `HostStreams` 转到 Host。工具栏和手势随 App 更新。Web 客户端仍通过 `proxy.*` 读取 Host 提供的页面，装入隔离 iframe，用限于该端口的 WebSocket 桥接转发。
4. 原生接收器或网页播放器请求 `/stream?video=1`。Host 联系 macOS 或 Windows 媒体组件，媒体发送端发 offer，接收端发 answer，双方交换 ICE 候选。
5. 媒体连接建立后，视频走加密轨道；输入与光标走该连接旁的四条 DataChannel。观看服务 socket 继续负责信令、控制授权状态和生命周期。
6. 支持会话配置的 Host 和媒体组件 在切换显示器、视频宽度或帧率上限时保留媒体连接，只调整采集。客户端离开屏幕页后暂停采集与输入，最多保留两分钟；期间返回复用同一接收器与连接。断线、后台、换电脑或换账号等情况会释放，详见下节。屏幕由后来的观看者接手，不支持多人同时观看同一服务会话。

信令仍然依赖 Host 连接；已经打通视频并不意味着可以永久脱离 Host/Gateway 的会话管理。

### 2.1 切屏与短暂离开的连接复用

复用保留的是实际的 WebView / iframe、iOS 原生接收器、PeerConnection、视频轨道、DataChannel、信令 WebSocket 和端口转发，不只是缓存观看 URL。App 的 `ScreenSessionProvider` 在路由外持有观看层，Web 的 `ScreenSessionSlot` 在稳定的 DOM 位置持有 iframe。初始 URL 包含当时选择的显示器和清晰度，后续配置通过现有信令发送，不再因这些设置改变而替换页面或原生视图。通用字节流从中继升级为 direct，也不会单独触发健康媒体连接重建。

| 操作或条件 | 当前行为 |
|---|---|
| 切换显示器、视频宽度、`maxFps` | 带内配置；Mac 串行停止/重建采集，保留 PC、source、track 和数据通道。重新出帧仍有短暂等待，但不重新协商穿透 |
| 在 App / Web 工作区内离开屏幕页 | 隐藏并禁用观看层，暂停采集与重复帧定时器，释放按键/鼠标和保持唤醒的资源；iOS 同时暂停呈现 |
| 两分钟内返回同一电脑的屏幕页 | 取消到期清理，在同一连接恢复采集；只有当前配置确认生效后才恢复输入 |
| 暂停报错或两秒内没有暂停确认 | 客户端释放保留的观看层与转发，避免不可见页面继续采集 |
| 离开达到 120 秒 | 客户端释放观看层与转发；Host 也独立限制暂停保留期，重复暂停请求不延长它 |
| App 进入后台、Web 文档隐藏、Host / 屏幕 socket 断开、换电脑、换账号或退出登录 | 释放保留的会话；再次观看重新建立 |
| 手动重试、切换 codec 或进入另一种播放回退路径 | 可以重新建立会话 |

两分钟仅覆盖同一应用进程内的页面往返，不跨进程退出、系统杀后台或真正断网。保持原有 Web iframe 隔离、消息来源验证和 Host token 授权；socket 关闭仍立即清理，不能凭旧 token 复活连接。

### 2.2 能力协商、配置确认与输入代次

Host 在已经授权的 `/stream` socket 上发送 `{session:{t:"capabilities",…}}`：版本 1、`configure`、`pause` 和 `retainMs:120000`。视频路径在媒体组件报告 `videoReconfigure:true` 时声明支持。客户端通过 `screen.configure` 发送完整目标状态：`requestId`、`display`、`width`、`maxFps` 和 `paused`；`maxFps` 可省略。宽度接受 640–3840 的整数或数字字符串，`native` 仍受 3840 上限约束。

Host 验证、合并并串行应用配置。Mac 用 `rtc.configure` 调整采集与控制目标，完成后返回 `rtc.configured`；Host 才向客户端发送 `{session:{t:"configured",…}}`，包含实际宽高、帧率上限、暂停状态与 `generation`。快速连续切换以最新目标为准，过时异步回调不能重新启动采集或恢复输入。无效设置返回关联请求的错误，不要求拆掉仍健康的 PC。

配置走 WebSocket，而鼠标、键盘可能走 DataChannel，两者没有共同的消息顺序。因此每次应用新配置都旋转输入代次；观看页等待当前请求确认后，在所有输入消息上带 `screenGeneration`。Mac 与 Host 兼容路径拒绝旧代次或缺少代次的输入，配置中和暂停时也拒绝输入，防止前一显示器上迟到的点击落到新显示器。旧客户端只有发送新的 `screen.configure` 后才启用这项检查。

旧 Host / helper 没有对应能力时保留原有重连行为：切屏或改清晰度重新建立，离开页面即释放。兼容字节流可以保留 socket 与页面，但配置变化会重启其采集/解码；Linux 只有取得实际 X11 显示尺寸后才声明配置能力。`window.linkshellSession({active,display,width,maxFps})` 是共享观看页供外层 App / Web 使用的入口，确认和错误经既有消息桥返回。

## 3. Mac 发送端

### 3.1 采集与像素缓冲

`ScreenCapturer.swift` 使用 ScreenCaptureKit，输出 IOSurface 支撑的 `CVPixelBuffer`，格式为 8 位 NV12（Y + UV）、BT.709 视频范围，色彩空间为 sRGB。完整源帧和时间戳交给 libwebrtc；采集运行在独立的 `userInteractive` 队列。

- 视频路径 `showsCursor=false`，指针单独传输；兼容路径的 `StreamCapture` 则把指针采进画面。
- 会话内自动帧率适配不重启采集。采集请求给目标帧率留 1.1 倍余量，后续管线限制实际输出。
- 外部 `screen.configure` 可更换采集实例，但保留已协商的媒体连接。编码器工厂预留最高 120 fps 的能力，实际采集仍遵守当前请求与源显示器限制。
- 静止画面停止产生新帧时，短期每 0.1 秒、随后每 0.5 秒重送最后画面，给关键帧和画质恢复留机会；这些重复帧不是新源内容。
- `captureQueueDepth=5` 是采集可用表面的配置，不能直接解释成固定排队五帧。

原生缓冲贯通减少应用层全帧 CPU 拷贝和格式转换，但缩放、裁剪、编码、封包仍可能涉及复制；没有全链路 trace 不能宣称绝对零拷贝。

### 3.2 默认低延迟 H.264 编码

`Engine.ownEncoder=true`：默认使用 `LowLatencyH264Encoder` 适配自有 `VideoCompressor`，底层仍是 Apple VideoToolbox 硬件编码。当前不是以 stock 编码器为默认。

| 设置或机制 | 当前作用 |
|---|---|
| `EnableLowLatencyRateControl` | 请求硬件低延迟码率控制 |
| `RealTime=true` | 实时编码 |
| `AllowFrameReordering=false` | 禁止帧重排 |
| 最多两个待完成的 VT 输入 | 编码器繁忙时跳过新原始帧，限制过时画面积压；保留关键帧请求，不丢已编码参考帧 |
| WebRTC `setBitrate` → VT 属性更新 | 编码码率随传输反馈调整 |
| 请求关键帧 | 由 WebRTC 恢复请求驱动，不依赖固定帧数间隔 |
| Annex B / RTP 时间戳 / 采集时间 / QP | 适配器把编码结果连同元信息交回 libwebrtc |

初始化、运行错误或需要裁剪等不适合自有编码器的输入，会切换到 `H264ScreenEncoder`，以关键帧接续。`--encoder stock` 保留对照；上游编码器的 H.264 level 会按实际画面和会话帧率上限修正。

H.264 能力同时提供 Constrained High（`640c`）和 High（`6400`），均使用现有 High 编码实现。ObjC 工厂原本只列出前者，而 Chrome 的接收能力列出后者；libwebrtc 将两者视为不同 profile，只有前者时 Chrome 会退到 Baseline。新增 High 能力保留原生 profile 的优先顺序以及 Baseline 兼容选项，不改写 offer/answer，不调整采集、码率或帧率策略。网页连接信息显示实际协商的 codec/profile 和接收码率；诊断模式另外记录浏览器愿意提供的解码器信息，缺失时不推断是否硬解。

`MaxFrameDelayCount=0` 只是尝试设置；历史硬件检查不支持该属性的设置/读取，不能据此声称编码零排队。移动端（iOS / Android）原生接收端通过自研 Rust UDP + 纯 Rust RFC 5766 TURN（`?transport=native&turn=1&codec=hevc`）直接接收低延迟 HEVC / H.264（支持硬件 10-bit 4:4:4 时协商 HEVC Main44410，不支持时保留 4:2:0 / H.264）；浏览器兼容 WebRTC 路径由 Mac 端独立的 `apps/mac/Sources/LinkShell/HEVCDecoder.swift` 与 `libwebrtc M154` 承担。旧主机或不提供原生通道的主机会通过 `native.off` / `rtc.offer` 自动回退到兼容模式。

### 3.3 网络、恢复与播放等待

Mac 使用未修改上游的 stasel/WebRTC M154 预编译框架。libwebrtc 负责媒体带宽估计、发包节奏、反馈、NACK/RTX 和关键帧恢复。视频经 DTLS-SRTP 加密；数据通道使用 WebRTC 自身的加密传输。

- 默认启用 `WebRTC-ForceSendPlayoutDelay=min_ms:0,max_ms:0`，提示接收端尽快呈现；提示不消除组包、参考帧依赖、解码和系统呈现时间。
- 不发送 FlexFEC（`WebRTC-FlexFEC-03-Advertised` 与 `WebRTC-FlexFEC-03` 固定为 `Disabled`）。丢包恢复使用 NACK/RTX。
- ICE 持续收集候选，可尝试已配置的 TURN。Wi-Fi 与蜂窝切换后的恢复效果仍需设备测试。

## 4. 移动端原生接收与显示（iOS / Android）

`apps/client/modules/link-screen` 已完全移除 `react-native-webrtc`、`WebRTC-lib` 与 `org.jitsi:webrtc` 依赖，两端均直接链接自研 Rust 传输核心（`packages/transport-rs`：Noise_KK + XChaCha20-Poly1305、BBRv2 混合拥塞控制、SIMD RS-FEC、LTR + `decode_ok=2` 软恢复、Global IPv6 / PCP / NAT-PMP / UPnP / Dual-STUN 及纯 Rust RFC 5766 TURN）。iOS 通过静态 `LinkShellTransport.xcframework` + `NativeVideoDecoderIOS`（VideoToolbox H.264 / HEVC 4:2:0 / 10-bit 4:4:4）+ `ScreenMetalView` 渲染；Android 通过 JNI `liblinkshell_transport_jni.so` + 零拷贝硬件 `MediaCodec` + 原生 `SurfaceView` 渲染。WKWebView / Android WebView 仅保留兼容回退与控制层。

### 4.1 解码、最新帧与 Metal

1. `ScreenConnection` 通过本机转发器上的 WebSocket 收发 `native.*` 信令（含 `turnServers`、`native.candidate` trickle 与 `native.path`），由自研 Rust UDP 通道承载视频、音频、虚拟麦克风与紧凑二进制输入。
2. iOS `NativeVideoDecoderIOS` 通过 VideoToolbox 直接输出 `CVPixelBuffer`（支持 10-bit `x444` / 8-bit `444v` / `420v` / `32BGRA`），经 24 帧 / 150 ms 解码邮箱保留最新 KEY/LTR 锚点；Android `NativeVideoDecoderAndroid` 直接解码至 `SurfaceView` 的 GPU `Surface`。
3. `ScreenMailbox` 只保留最新的待呈现已解码帧，避免渲染积压；网络与参考帧恢复由 Rust 传输层（NACK / RS-FEC / LTR 刷新）与接收端 `decode_ok`（`1` 成功 / `2` 软不连续 / `0` 硬解错误）闭环驱动。
4. `CVMetalTextureCache` 将 10-bit / 8-bit YUV 平面直接映射为 Metal 纹理（`.r16Unorm` / `.rg16Unorm` 或 `.r8Unorm` / `.rg8Unorm`），一次 Metal 绘制完成色彩矩阵转换、Catmull-Rom / CAS 锐化与呈现。
5. 纹理和画面保持存活直到 GPU 完成读取。帧不进入 WebView JS 或 React Native JS，也不先转换成 UIImage。

### 4.2 按显示时机提交

- iOS 17+：`CAMetalDisplayLink`，`preferredFrameLatency=1`，使用目标呈现时间。
- 更早的受支持 iOS：`CADisplayLink` 的 `targetTimestamp`；模块最低 iOS 16.4。
- `maximumDrawableCount=2`；应用同时最多提交一笔 GPU 工作。
- 提交前比较剩余时间与估计 GPU 耗时，至少留 `max(0.5 ms, GPU耗时 × 1.25)`；错过预算或 GPU 忙时暂缓，保留最新候选供下次显示机会使用。
- DisplayLink、纹理映射和 GPU 提交运行在独立渲染线程。UIView 只发布布局、缩放、光标的值快照；绘制不读取 UIView，也不依赖主线程处理事件。显示调度的创建、切换和释放在同一线程串行执行，回到 UI 的尺寸/失败通知检查会话代次。

这些是本地显示调度与队列约束，不是物理扫描线控制，也不是“端到端只有一帧”的保证。发送端目前还没有使用 iOS 显示期限反馈来协同调度整条链路。

### 4.3 控制层仍是原来的 WebView

透明 RN WebView 覆盖在原生画面上，继续拥有悬浮工具栏、收起圆球、模式菜单、连接信息/清晰度弹层、键盘、快捷操作、文字框、手势和光标。画面布局通过 WebKit 消息交给 Metal，保留缩放和旋转的同一坐标系。

输入由网页识别，经公开的 `WKScriptMessageHandler` 直接送入 Swift，再发送到媒体 DataChannel；指针消息绕过 RN JS。当前集成设置 `showsPointer=false`，光标由网页绘制，不能把 Metal 中存在的可选光标代码描述成已经启用的产品路径。原生接收失败后复用同一套页面控件，不另做模式选择器。

## 5. 分辨率、帧率与适配

| 项目 | 当前值与边界 |
|---|---|
| 视频宽度 | 默认 1920；UI 可选 1280 / 1920 / 2560 / 原生；原生最多宽 3840，且不超过源显示器 |
| 原生 iOS 请求 | 默认最高 120 fps；显示能力、低电量模式、严重/临界温控把请求限制到 60 |
| Mac 自动帧率 | 按接收上限与源显示器能力选档；最高可 120，向 60 / 30 调整；源能力更低时进一步受限 |
| 旧接收端 | 未传 `maxFps` 时保留最高 60、降至 30 的路径 |
| `maxFps` | 接收能力上限，30 / 60 / 120；仍允许自动适配 |
| 显式 `fps` | 内部固定帧率请求，1–120；覆盖自动帧率选择，不能作为产品保证 |
| 码率 | 初始带宽估计 2 Mbps；上限按像素与帧率计算，限制在 2–30 Mbps；不是恒定发送速率 |

例如 1920×1080 的视频上限在 30 / 60 / 120 fps 下分别为 8 / 12 / 24 Mbps。高于 1080p 的像素增长按平方根缩放；实际码率由网络和内容决定。

`maintainFramerate` 允许 WebRTC 在资源不足时缩小画面。同时，编码器不提供 QP 缩放阈值，避免仅因桌面压缩程度就缩小分辨率；自有 `FrameRate` 每秒判断是否需要降帧，照顾文字清晰度。

持续 3 秒出现发送像素不足源画面的 90%，或活跃采集下编码吞吐不足、平均发包等待超过 50 ms，就尝试降档。低带宽估计本身不再触发降帧。画面完整、无受限、编码正常且平均发包等待不超过 10 ms 持续 10 秒后，尝试升一档；不再以最高码率的固定比例作为恢复门槛。缺少统计不算恢复证据。恢复后很快又降档时，下一次等待翻倍，上限 160 秒。启动和每次切档后有 4 秒观察期。丢包率本身和单帧编码耗时不是单独的降帧条件；静止画面偶发大帧不降低帧率上限。

50/10 ms 是持续拥堵的判定阈值，不是单包等待的硬上限；已经进入 WebRTC 的压缩参考帧不会由该策略随意删除。

### 5.1 跟随查看端的屏幕分辨率（Mac 被看时）

桌面端（Mac 与 Windows）看一台 Mac 时，默认请这台 Mac 把桌面换成查看端屏幕的分辨率，像远程桌面会话采用客户端的分辨率那样：`/stream` 的查询参数带 `match=宽x高@倍率`（查看端屏幕的点数与每点像素，如 Surface Go 是 `1280x853@1.5`），host 原样放进 `rtc.open` 的 `match`，旧版 LinkShell.app 忽略它。画面设置里的「桌面分辨率」可以改回「保持远端原样」。手机不发这个参数。

LinkShell.app（`ScreenMatch.swift`）建一块同样点数的虚拟屏幕（查看端每点 ≥ 1.25 像素且宽不超过 2560 点时用 2 倍），放在被看的那块屏幕的位置，让那块屏幕镜像它，然后采集虚拟屏幕：桌面按查看端的形状排布，查看端全屏时没有黑边；坐在 Mac 前的人看到同一个桌面，黑边在他那边。

- 一次只有一块，属于提出要求的那个查看端；它离开（或屏幕被别的查看端接手）时取消镜像、释放虚拟屏幕。
- 显示配置用「仅限本 App」（`.forAppOnly`）：LinkShell.app 异常退出时系统自己撤销。
- `Display.all` 用被看的屏幕顶替这块虚拟屏幕，`screen` 编号在查看前后不变。
- **没接屏幕的 Mac（如无头的 Mac mini）**：它只有系统的占位显示器，任何别的显示器一出现占位显示器就消失，镜像无从谈起。这时虚拟屏幕不镜像谁，它就是桌面（`alone`），`Display.all` 把它算作它自己；查看端离开后占位显示器以新的编号回来。0.10.107 没有处理这种情况：一直等一个不会发生的镜像，期间到达的 `rtc.configure` 去采集已经消失的显示器，查看端报「屏幕设置未能应用」，远程桌面打不开（开着融合时因为跳过匹配而正常）。
- 虚拟屏幕建立期间到达的 `rtc.configure` 先留着，画面有了显示器再应用。匹配不成功时等虚拟屏幕离开列表后重新按 `screen` 找显示器，画面退回原样，不会因此打不开。
- 不做的情况：这台 Mac 正在当融合远端（屏幕已为另一台电脑排布）；查看端屏幕是竖的或小于 800×500 点；尺寸与被看的屏幕相同。虚拟屏幕建不出来或镜像不成功时退回原样，写一行日志。
- 查看端在虚拟屏幕还没建好时离开，这块屏幕随会话一起结束；镜像只要发起过，结束时就撤销，不看系统是否已经报告。没接屏幕的 Mac 上，前一个查看端刚走、占位显示器还没回来时到达的查看端等它最多 3 秒，而不是报「没有显示器 0」。别的进程（融合远端）看到这块虚拟屏幕时把它当普通显示器，不从列表里去掉。
- 状态（2026-11-16）：尺寸规则、请求解析、查询参数有单元测试。无屏幕 Mac 的占位显示器会消失、编号会变，是从实机日志和显示器列表确认的；修正后的建屏、独立成桌面与镜像都还没有在实机上跑过（开发用的 Mac 当时正在做融合远端）。

## 6. 输入与光标

| 通道 | 方向 | 传输语义 |
|---|---|---|
| `input` | 接收端 → Mac | 可靠、有序；按下、松开、文字、快捷键和有顺序依赖的事件 |
| `pointer` | 接收端 → Mac | 无序、零重传；可替代的移动和部分滚动 |
| `cursor` | Mac → 接收端 | 无序、零重传；位置与事件序号 |
| `shape` | Mac → 接收端 | 可靠、有序；光标图片、热点、缩放和缓存 ID |

拖拽、按钮按住时的移动、与具体位置绑定的滚动等走可靠通道。Mac 的 `Control` 把显示器归一化坐标映射为系统坐标，用 CGEvent 注入鼠标与键盘。切换显示器会重新建立控制坐标边界并清空光标形状缓存；配置、暂停或会话结束都会释放持有的按钮和修饰键。支持复用的会话同时检查输入代次，见 §2.2。

本地光标可即时响应，远程窗口和文字变化仍需真实输入处理及返回视频。当前手势在 WebView、Mac 输入处理在主线程；没有实现完全独立于 UI 线程的输入系统。辅助功能未授权时只能观看。

**Mac 桌面版的按住键（Mac helper 0.1.49+，Host 在 capabilities 中声明 `keys`）。** 原生接收端改用 `keydown` / `keyup`（W3C `code`，按键盘位置）发送修饰键、方向键等功能键、空格和 ⌘/⌃ 组合键：修饰键单独按住会保持（⌥ 悬停、按住 ⇧/⌘ 点选、按住空格拖动画布），本机键盘的自动重复带 `r:true` 转为对端的重复事件；字母和输入法组成的文字仍按原方式以文本发送，保留本机输入法。新增鼠标中键。离开画面、失去焦点、暂停或断开时，由接收端和 Mac `Control.releaseAll` 两侧释放所有按住的键。旧 Host / helper 不声明 `keys` 时保持逐次按下的旧行为；经 Host 转发的兼容输入不接受这些新类型。⌘Tab、⌘Space 等被本机系统先处理的快捷键仍到不了对端（需要本机事件拦截，尚未实现）。

## 7. 回退与平台支持

| 接收端 | 起始路径 | 后续回退 |
|---|---|---|
| iOS，原生模块可用 | 原生 WebRTC → Metal | WKWebView WebRTC → 强制 RPC 字节流 → WebCodecs / Canvas |
| iOS，原生模块不可用 | WKWebView WebRTC | 强制 RPC 字节流 → WebCodecs / Canvas |
| Android，原生模块可用 | 原生 WebRTC → MediaCodec / SurfaceView | WebView WebRTC → 强制 RPC 字节流 → WebCodecs / Canvas |
| Android，原生模块不可用 | WebView WebRTC | 强制 RPC 字节流 → WebCodecs / Canvas |
| Web | 隔离 iframe 内 WebRTC | 原通用转发路径上的 WebCodecs / Canvas |
| Mac 桌面版（Electron） | 独立原生 WebRTC / VideoToolbox 进程 → IOSurface Mach 共享 → 窗口内 Metal | 静默重试两次；仍因直连 / 网络失败时改用工作台页面内接收端（WebRTC `<video>`，再退到同一 socket 上的 H.264 / JPEG）；其余错误报错并提供重试 |
| Windows 桌面版（Electron） | 工作台页面内的接收端，`<video>` 直接播放视频轨道 | 同一 socket 上的 H.264 / JPEG → WebCodecs / Canvas |

iOS 和 Android 最后一步用 `direct:false` 重新建立该屏幕转发并关闭视频轨道请求，不再依赖通用 DataChannel；其他流不受影响。经网关连接时这一步走加密中继，开发直连 Host 时则走其 RPC 连接。两分钟内返回保留的会话会继续当前播放路径；手动重试或更换 Host 连接重新选择起始路径，过时失败回调不会跳过下一条路径。原生首次无画面等待为 25 秒，之后尝试记录 ICE 诊断并失败回退；持续断开超过 4 秒会失败。主动暂停期间不计算首次无画面的等待。

Mac / Linux 的 H.264 字节流回退在 WebCodecs 不可用时会提示升级系统，不能承诺所有浏览器均可完成兼容回退。Windows 标准查看器直接使用 JPEG / Canvas，不要求 WebCodecs；移动端原生接收按上表先回退到 WebView。

| 主机 | 采集与编码 | 控制 |
|---|---|---|
| Apple silicon / Intel Mac，macOS 13+ | 主路径与回退均由 LinkShell.app 完成，无需 ffmpeg | 录屏权限 + 辅助功能权限 |
| Linux | 首选原生单进程媒体引擎 `apps/linux/screen`（`linkshell-screen --engine`，零编译期 SDK 依赖，运行期 `dlopen`）：Wayland 经纯 Rust `zbus` 走标准 XDG Desktop Portal（`ScreenCast` + `RemoteDesktop`，带 `restore_token` 复用）或 Mutter D-Bus 接入 PipeWire `DMA-BUF` + `SPA_META_VideoDamage` + `SPA_META_Cursor`；X11 走 `MIT-SHM` + `XDamage` + `XFixes` 光标与形状 + `XRandR`。进程内编码按 NVENC（CUDA/EGL DMA-BUF 零拷贝、H.264/HEVC、YUV 4:4:4、2-slot 硬件 LTR、无限 GOP、即时 IDR 与零重启码率调节）→ VA-API（`DRM_PRIME_2` DMA-BUF + GPU VPP）→ 进程内 `libx264` 优先级自动选择，并原生支持 PipeWire 桌面音频回环；同时驱动移动端 `linkshell-transport` 自研 Rust UDP 直连（含 TURN）与零延迟 length-framed Unix Socket 流供浏览器 WebRTC（`werift`）及兼容路径使用。未安装原生引擎时回退到 GStreamer（`nvh264enc` / `vah264enc` / `vaapih264enc` / `x264enc`）、`wf-recorder` 或 FFmpeg | 原生引擎在独立输入线程直接注入：Wayland Portal `RemoteDesktop` → X11 `XTest` → `/dev/uinput`，完整支持物理键 `keydown`/`keyup`（`keys: true`）与中键，无需每次事件 fork 子进程。原生引擎不可用或受限时平滑回退至 Host 输入后端（`xdotool` / `dotool` / `ydotool` / `wtype`） |
| Windows 10 1809+ / Windows 11，x64 或 ARM64 | WGC/DXGI → Media Foundation H.264/HEVC → 原生 WebRTC，失败时可回退 JPEG / Canvas | 常规交互桌面通过 DataChannel 与 SendInput 控制。可选系统控制服务支持锁屏、UAC 和高权限窗口 |

Mac 安装包采用 Universal Binary：主程序与 WebRTC 同时包含 `arm64` 和 `x86_64`，npm 接受 `arm64` / `x64`，macOS 自动选择本机架构。Intel 与 Apple silicon 使用相同的视频直连及中转回退路径；低延迟编码不可用时回退标准 H.264 编码器，不因此强制中转。Intel 的采集、硬件编码、输入控制与端到端性能仍需真机验收；x86_64 编译和 Rosetta 测试不替代这一步。

Mac 兼容路径使用 `StreamCapture` / `StreamSession`，光标在画面里，编码帧经第二条 Unix Socket 送到 Host。Linux 按上表选择采集后端。Host 再加关键帧标记和序号，客户端解码到 Canvas 后回 ACK；解码跳过的帧也会确认已消费，避免 Host 永久等它。拥堵时在发送前丢弃后续帧，恢复从关键帧开始，持续问题触发降档。

| 档位 | 最大宽度 | fps | 目标码率 | 码率 ceiling |
|---|---:|---:|---:|---:|
| 0 | 1600 | 20 | 3 Mbps | 4 Mbps |
| 1 | 1440 | 15 | 1.5 Mbps | 2 Mbps |
| 2 | 1280 | 12 | 900 Kbps | 1.3 Mbps |
| 3 | 1024 | 10 | 500 Kbps | 700 Kbps |
| 4 | 854 | 8 | 260 Kbps | 380 Kbps |

`q=low` 只标记网关回退路径。直连和中继都从档位 0 开始，根据解码确认和拥塞情况自动降档或恢复。会话配置中的视频宽度和 `maxFps` 仍限制采集上限。

## 8. 安全、部署与配置

- Gateway 挑战由 Ed25519 签名；设备经配对或同账号授权。Host 校验已配对设备的键，或接受登录状态下网关确认的同账号设备。
- 客户端与 Host 通过 X25519 派生会话密钥，以 XChaCha20-Poly1305 加密 RPC 和中继流；Gateway 只见密文。SDP/DTLS 指纹通过已认证的信令路径传递。
- Host 观看端口只监听回环地址并校验 token。它不直接对公网开放。
- Mac 录屏与辅助功能权限绑定 `com.bd.linkshell.host` 和 Developer ID 签名身份；身份、bundle id 和安装路径须稳定。
- iOS 原生模块需包含在新的 App 二进制中，Metro 重载不能添加它；随正常 App / TestFlight 流程交付，没有独立预览应用。

| 配置 | 精确作用 |
|---|---|
| `LINKSHELL_ICE_SERVERS` | Host 的 STUN URL 列表，也传给 Mac 屏幕媒体会话 |
| `LINKSHELL_ICE_SERVERS=off` | 禁用通用 DataChannel 能力并让屏幕会话收到空 STUN 列表；不阻止视频会话尝试局域网候选 |
| `LINKSHELL_SCREEN_VIDEO=off` | Host 不提供屏幕视频轨道；用于兼容路径对照/排障 |
| `LINKSHELL_TURN=off` | Host 不向网关要 TURN 凭证，视频只走直连或回退 |
| `LINKSHELL_SCREEN_IDLE_SECONDS` | 经 TURN 或经网关回退的画面无人操作多久断开（默认关闭，正数按秒设置，最短 5 秒）；直连不受限 |
| `?ice=relay`（观看页地址） | 观看页只用中继候选，用来在能直连的网络里实测 TURN |
| `LINKSHELL_SCREEN_FPS=1..120` | Host 给 Mac 视频会话传固定 `fps`；内部对照用途 |
| `LINKSHELL_SCREEN_CLOCK=1` | 开启时间码测量入口；不要用诊断运行冒充普通播放性能 |

## 9. 性能证据与验收

已实现的性能手段包括原生像素缓冲、低延迟硬件 H.264、WebRTC 传输闭环、最新已解码帧缓存、Metal 映射与按显示时机提交。它们减少转换或等待，不自动证明端到端领先，也不等于零拷贝、零缓冲或物理扫描控制。

### 已有记录的边界

- 2026-10-10 的原生构建、签名与安装启动检查属于交付验证；没有证明完整手势正确性、持续帧率和公网性能。
- **更正（2026-11-16）**：实机上的周期性卡顿最后查到是 Wi-Fi 信道问题，换信道后没有再出现；下面的回环排查说明的是 0/0 播放延迟对抖动敏感，不是那次卡顿的原因。
- 已记录原生与网页/兼容路径约每秒或更短间隔出现短暂停顿。2026-11-03 的回环排查（见下）排除了发送端每秒读取统计这一原因，定位到编码之后的抖动（Wi-Fi 下还有射频暂停）在 0/0 播放延迟下直接显示为停顿。自适应缓冲能消除大部分停顿，但 Wi-Fi 下延迟约多 50 ms，因此默认仍为 0/0；Mac 桌面版提供“流畅优先”选项。一次原生诊断快照为 120 编码 fps、116 解码 fps、解码到呈现 p95 30.6 ms；这些平均吞吐和局部耗时不能证明显示节奏稳定。
- 稳定 120 fps、稳定 4K/60 仍未通过验证。

### 2026-11-03：周期性停顿排查与 Mac 桌面端对齐手机

M3 Max 内屏 120 Hz、1920×1246、固定 120 fps、动态内容，每轮 30 s，取第 8 秒后的逐帧时间（`loopback.mjs --frame-trace`，采集、编码输入、编码输出、解码完成与每次统计读取同一时钟）。“停顿”指相邻解码帧间隔超过 25 ms。

| 条件 | 解码停顿 / 约 25 s | 其中编码之后产生 | 玻璃 → 解码 p50 / p95 |
|---|---:|---:|---:|
| 默认 0/0 播放延迟 | 34 | 21 | 13 / 29 ms |
| 接收端拒绝 playout-delay 扩展（`--loopback-smooth`，即 Mac “流畅优先”） | 17 | 6 | 31 / 38 ms |
| 发送端不带扩展（`--no-playout-delay`） | 8 | 7 | 31 / 38 ms |
| `max_ms` 16 / 33 | 34 / 10 | — / 4 | 76 / 72 ms |
| 类 Wi-Fi 抖动（`jitter-check.mjs`：每约 1 秒射频暂停 40–80 ms），0/0 | 72（其中 >50 ms 24） | — | 21 / 53 ms |
| 同上，接收端拒绝扩展 | 15（>50 ms 2） | — | 72 / 76 ms |

- **统计读取不是原因。** 每次读取耗时中位 1.5 ms、不在媒体线程；34 次停顿中只有 3 次落在读取后 60 ms 内，与随机分布的 6% 相当，按读取周期分十段的分布也均匀。把间隔改为 5 秒（`--stats-interval 5`）不能作为修复。
- **编码输出是均匀的**（p99 13 ms），停顿主要产生在打包、发送节奏、接收与解码之间；0/0 下每一点抖动都会直接显示为“停一下再跳过去”。libwebrtc 的自适应抖动缓冲把编码后停顿降到约三分之一；干净回环上代价约 +18 ms，但在类 Wi-Fi 抖动下缓冲会长到覆盖射频暂停，中位延迟从 21 ms 升到 72 ms。这正是当初选择 0/0 的理由（Safari 默认缓冲约 68 ms，见历史存档），复核后仍然成立。设置 `max_ms` 上限反而更差。
- 另有一部分停顿来自 ScreenCaptureKit 本身晚到的帧（各轮 1–14 次），与播放延迟无关。
- 回环在同一台机器上同时编码和解码，比例不能直接外推到手机或公网；Wi-Fi 下的停顿还会叠加射频暂停等网络抖动。

据此 Mac 桌面版改为与手机一致的会话处理，并加入接收端节奏选择：

- **画面节奏**：默认“延迟优先”（0/0）；可选“流畅优先”，原生接收端在应答中拒绝 playout-delay 扩展（`ScreenPacing.swift`），适合只观看。手机端见下方“手机端画面节奏”。
- **帧率上限**：按本机窗口所在显示器的最高刷新率，以及低电量/严重温控，限制在 30/60/120，与 iOS 相同；接 60 Hz 外接屏时不再请求 120。
- **切屏、清晰度、帧率、离开页面**：带内 `screen.configure`，保留 PeerConnection、轨道和数据通道；切换显示器不再报错重连。离开屏幕页时暂停采集并隐藏原生画面，工作台保留两分钟内返回即恢复；两秒内未确认暂停则释放。旧 Host / helper 仍按原来的重建方式。
- **“随窗口”清晰度**：窗口大小或全屏变化稳定 0.4 秒后重新取档并带内应用。
- **失败处理**：可恢复的错误静默重试两次；仍因直连 / 网络失败时改用页面内接收端（可经加密中继）；不支持或缺权限的错误直接显示。
- **合成**：有画面时 Metal 图层设为不透明；原生画面运行期间窗口不使用毛玻璃背景。

验证：Web 单测（会话策略）、Swift 全量测试、`LINKSHELL_NATIVE_SCREEN_LOOPBACK=1` 的原生回环（扩展被拒绝、切换显示器后继续出帧）。Electron 窗口内的完整交互、公网与 Intel 仍需真机验收；手机端的流畅优先收益需要真机对比。

### 手机端画面节奏

观看页“连接信息”里在清晰度下方加了“画面节奏”：默认“延迟优先”（0/0），可选“流畅优先”。只在视频轨道上显示（字节流画面由页面自己排帧，没有这个缓冲）。

- **选择与保存**：App 把选择存在 `screen.pacing`，在观看页地址里带 `pacing=smooth`。改选项要重新协商，App 会以同一种播放方式（原生 / 标准 WebView）重建观看页；只有在 chrome 里说了 `canPace` 的 App 才显示这个选项，旧 App 看不到它。普通浏览器存在 `localStorage` 并重新加载页面；网页控制台的 srcdoc 页面不提供这个选项。
- **iOS 原生接收端**（`link-screen` 的 `ScreenConnection.swift`）：与 Mac 相同，设置远端 offer 之后、生成应答之前把 playout-delay 扩展设为 stopped。需要新的 iOS 二进制。
- **网页 / Android / iOS 标准 WebView**：从远端 offer 里去掉 playout-delay 的 `a=extmap` 行再生成应答（`withoutPlayoutDelay`），并且不再把 `jitterBufferTarget` / `playoutDelayHint` 设为 0。这部分随 Host 更新生效。
- 旧发送端不带这个扩展时没有可拒绝的内容，行为不变。

验证：Host 单测（offer 去掉的只是该扩展行、默认路径仍保留扩展并设零缓冲、按钮只对 `canPace` 的 App 发出 `pacing` 消息）、App 类型检查与测试、`link-screen` Swift 源码对模拟器 SDK 的类型检查。尚未在真机上对比停顿次数和延迟，也未在手机上看过新按钮的排版。

### 2026-10-19：连接复用与暂停检查

本轮功能检查覆盖切屏、改清晰度、暂停与恢复时是否保留连接，未把本机结果当作公网速度保证：

| 检查环境 | 已观察到的结果 | 证据边界 |
|---|---|---|
| Mac 真实 ScreenCaptureKit 采集、原生 WebRTC 回环，两个显示器 | 全程只有一次 offer；切屏和改宽度后解码尺寸更新；暂停排空已编码帧后解码计数不再增长；拖拽释放、暂停和旧代次输入被拒绝；本机一次恢复观测约 752 ms | 使用干运行输入检查控制映射；恢复值含测试轮询等待，不是手机出光或公网端到端延迟 |
| 真实浏览器、共享 viewer 与 React iframe 保留层；canvas 视频、模拟 Host 信令 | 解码约 28 fps；离开/返回、宽度 1920→1280、显示器 0→1 后 iframe、contentWindow 和接收 PC 身份相同；`screen.start`、HTTP、socket、offer、iframe load 均只有一次 | 证明浏览器会话持有与带内配置，未连接真实 Host / Mac 采集，不证明 NAT 穿透或真实桌面性能 |
| iOS Core 单元测试与独立模拟器 renderer / connection 检查 | 13 项 Core 测试及呈现暂停/恢复检查通过；连接 fixture 在暂停/返回和配置后只建立一个 connection / socket | 模拟器与 fixture 不代替正常 App 的真机页面布局、输入、解码或 WAN 验收 |

Mac 检查入口为 `apps/mac/tools/screen-reuse-check.mjs`。本轮仍需区分新源码与已安装版本；上述记录本身不表示组件已经发布。iOS / Android 真机完整页面往返、长时保留、公网与网络切换效果仍需验收。

### 2026-10-12：Chrome 的 H.264 profile 协商

本机 macOS / Chrome 155 的实际接收对照：原实现 offer 包含 `640c1f`，Chrome 的 High 能力为 `64001f`，answer 最终选择 `42e01f`（Baseline）。原实现在 Chrome 已能解出内屏的 3024×1964，未观察到固定 1080p 的解码上限。

补充 High 能力后，Chrome answer 与 inbound codec 均为 `64001f`，实际解码验证覆盖 3024×1964、3840×2160 和 1920×1080；stock 编码器另验证了 1920×1080 的 High 播放。M154 原生回环仍选择 `640c1f`，并通过 VideoToolbox 解出画面。`ScreenCodecTests` 检查真实 sender capabilities 的顺序及能力去重；这轮未重新跑 iOS 真机。

这些结果证明协商兼容性及解码尺寸，不是同画面、同码率下的画质增益测量，也不证明稳定 4K/60 或用户局域网现场的清晰度已经改善。没有据此更换网页的 `<video>` 渲染器或增加 WebCodecs 二次解码。

### 2026-10-11：发送等待与编码积压排查

以下是 M3 Max、内屏 3600×2338 / 120 Hz、Mac M154 发送与回环解码的对照。基线为已发布 `@linkshell/mac@0.1.5`，改动版包含新的帧率判定与两个 VT 输入上限。每轮使用独立 helper，以下对照数据采集期间未并发构建；未安装新 iOS App，也没有手机出光、公网、长时热稳定或画质验收。

| 条件 | 基线 | 改动版 | 能得出的结论 |
|---|---|---|---|
| 1920×1246、固定 120、普通回环 | 编码约 119 fps；编码 10.2 ms、发送包等待 0.17 ms、接收 jitter buffer 0.84 ms | 用于正常路径归因的基线 | WebRTC 正常路径没有固定额外 20–50 ms 等待；这些阶段均值不是端到端延迟 |
| 1920×1246、自动帧率，将 BWE 限到 5 Mbps | 按旧阈值降到约 60 fps | 约 119.6 fps、4.37 Mbps，未降档 | 低估计值本身不应强制降帧；这只是估计钳制，不是实体弱网或同画质证明 |
| 2560×1662、请求固定 120、动态内容 | 同分辨率、自有编码器样本：编码约 85.9 fps、耗时 57.2 ms | 编码约 88 fps、耗时 18.4 ms | 原始编码积压是确认的瓶颈；上限降低了等待，仍没有达到该分辨率稳定 120 fps |

2560 基线后段出现降分辨率与 stock 编码接管，表中排除了这些样本，不能把全程平均拿来比较同分辨率。区间取暖机三秒后的统计；不同长度运行与内容变化仍会影响数值，不能把单轮差值视为普遍收益。

另用独立 UDP 代理做 48 秒拥塞场景：20 Mbps（8 秒）→ 0.7 Mbps（16 秒）→ 20 Mbps（24 秒），单向传播 10 ms，路由排队上限 200 ms，溢出丢包。SRTP 媒体、RTX 和 FEC 共享容量；没有更改系统网络。基线窄带阶段的每秒平均发送等待最大约 1.80 秒，改动版仍出现约 2.24 秒，说明前述修改没有解决拥塞时的媒体队列。这里的“最大”是每秒均值的最大值，既不是最慢单包，也不是端到端 p99。

检查匹配的 M154 源码可见：pacer 的默认期望队列长度是 2000 ms，拥塞窗口默认配置为 `QueueSize:350,MinBitrate:30000,DropFrame:true`。前者用于调整排出速度，并非两秒到期就丢帧。对照实验中的 `max_delay:50ms`、`QueueSize:30`、`DropFrame:false/true` 都未同时解决排队、连续出帧和恢复；部分设置降低了排队却造成长段极低帧率。因此没有将这些实验参数改为默认值，也没有据此声称底层传输问题已修复。

复现入口：`apps/mac/tools/loopback.mjs --screen 1 --maxFps 120 --motion --narrow 5000000:6:14 --seconds 30 --expect-steady`；真实发包限速用 `apps/mac/tools/network-check.mjs --screen 1 --maxFps 120 --json <临时输出>`。显示器索引必须按实际设备选择。UDP 代理依赖 Node 定时器，适合验证拥塞和恢复行为，不是微秒精度网络测量器。

当前保留 WebRTC 作为默认媒体链路，同时保留修改其底层的选项。下一层应以帧依赖和显示期限共同决定编码准入、过期帧处理、关键帧预算与重传预算，再与同画面、同质量、同网络下的默认 RTP 路径比较。简单把 H.264 搬进无序 DataChannel 仍然经过 SCTP 拥塞控制，不自动获得裸 UDP 的时延；直接丢参考帧也会让新帧无法解码。是否采用自有媒体传输，要由完整对照结果决定。

### 2026-10-11：独立渲染线程与传输替代实验

**本轮已采用独立渲染线程，未采用自定义 UDP、HEVC 或新的 WebRTC 默认参数。** 改动仍需正常 App 二进制交付与手机验收。

iOS 27.1 模拟器用同一合成 NV12 动画对照 `f23b1c9` 的主线程实现：主线程阻塞 600 ms，取阻塞内部五个 100 ms 样本，旧实现均为 0 次 GPU 提交，新实现持续提交。阻塞前后都能绘制；停止、重启、缩放和销毁重建检查通过。此处数的是 command-buffer 提交，不是实际出光；模拟器没有被当作手机呈现延迟测量。复现：`python3 apps/client/modules/link-screen/tools/renderer-check.py --reference f23b1c9`，工具自行创建并删除模拟器和临时 App。

Mac 回环新增按帧匹配的编码输入→解码观测：诊断模式在 H.264 的自定义 SEI 中携带本机单调时钟，接收端解码前读取，避免 RTP 随机时间戳偏移造成错误匹配。普通模式不插入 SEI，也不采样画质。直接回环的逐秒均值约 13–16 ms，说明正常链路没有 WebRTC 固定增加数十毫秒的证据；这个范围不含采集前等待、网络传播和显示出光。

自定义 UDP 实验复用相同采集、VT H.264 和原生解码器，增加逐包认证加密、过期帧依赖管理、真实解码 ACK、LTR 恢复、独立探测包和有界发包调度。使用全屏固定动态素材排除其他桌面内容干扰，同一实验二进制、1920×1246、最高 120 fps、自动降帧、同一个 20→0.7→20 Mbps 代理场景；UDP 本轮使用 300 ms 普通帧期限、800 ms 恢复帧期限。两条路径的保护方式不同：RTP 有 NACK/RTX/FEC，UDP 原型没有；不能只比较路由丢包数。

| 不采样画质的单轮结果 | 默认 WebRTC | 加密 UDP + LTR 原型 |
|---|---:|---:|
| 宽带阶段第 4–7 秒，平均解码 fps | 117.75 | 112.28 |
| 同区间编码输入→解码平均 | 26.49 ms | 27.54 ms |
| 窄带阶段第 10–23 秒，平均解码 fps | 0.64 | 0.29 |
| 同区间匹配帧数 | 7 | 4 |
| 同区间最老的已解码画面 | 4467.93 ms | 400.85 ms |
| 全程最长解码间隔 | 8.40 s | 12.99 s |

期限控制确实限制了原型收到的画面年龄，但以更少更新和更长冻结为代价，不能称为性能胜出。解码间隔在报告间隔内归档；UDP 还报告正在持续的空窗，上表使用最终已恢复的完整运行最大值，不用某个阶段的未结束空窗对比另一端已结束间隔。

画质另跑一组，约每 31 帧和恢复帧抽取 256×160 亮度网格，先统一视频/全范围，再匹配同一帧。宽带亮度 PSNR 约 28 dB；窄带 UDP 仅 4 个样本、约 23.95 dB，WebRTC 仅 3 个样本、约 30.03 dB。它们不是相同已交付帧集合，也不涵盖色度和文字可读性，不能作为严格同画质结论。关闭 LTR 的原型在窄带观测区间没有新解码帧，全程最大间隔 17.74 秒，说明 LTR 有恢复价值，但不足以使当前控制器成为可用替代方案。

另外检查了两个分支：

- 关闭 `WebRTC-FrameDropper` 并限制恢复关键帧预算的组合，窄带更新增至约 5.14 fps，但已解码画面最老达 5.34 秒；仍未解决交互时效，而且这是组合实验，不能把变化独立归因于某个开关。保持默认不变。
- 绕过 RTP 的编码器对照，同一 M3 Max、1920×1246、5 Mbps、请求 120 fps、最多两个 VT 输入，暖机五秒后：H.264 约 119.49 fps / 10.04 ms，HEVC 约 79.68 fps / 20.52 ms。两者都确认硬件编码；H.264 使用低延迟模式，HEVC 使用实时无重排模式。这里没有 HEVC 解码、同画质或远端测量；当前预编译 WebRTC 的 HEVC 编码能力也不足以构成产品链路。

完整的聚合条件、样本数和实验二进制指纹见 [实验记录](screen-realtime-experiments.json)。WebRTC 一侧的复现工具见 [Mac README](../../apps/mac/README.md#media-experiments)；自定义 UDP 原型和绕过 RTP 的编码器对照未被采用，其代码与工具不在当前代码库中，复现需检出当时的提交。本次 Swift 单元测试、原生编译与模拟器检查是功能证据；Mac 回环和人工限速不是手机、公网或长时热稳定验收。

### 2026-10-12：HEVC 经 WebRTC、发送节奏与采集队列

同一 M3 Max 回环（`--loopback`，经 UDP 代理），1920 宽、最高 120 fps，每项 30 s。

| 场景 | H.264 | HEVC | 说明 |
| --- | --- | --- | --- |
| 无断档 | 解码 119–120 fps；延迟 p50 15 ms、每秒 p95 中位 24–25 ms；约 20 Mbit/s | 116 fps；p50 18 ms、p95 中位 25 ms；14–19 Mbit/s | HEVC 编码约 13.8 ms（H.264 10.8 ms），p50 多约 3 ms；码率在同一估计下更低 |
| 80 ms / 524 ms 周期断档 | p95 中位 77 ms，最差 256 ms；发送等待最差 37 ms | p95 中位 80 ms，最差 85 ms；发送等待最差 3.5 ms | 本轮单次：HEVC 的突变帧更小，排队更少 |
| 20→0.7→20 Mbps | 三次：恢复到满帧 4–13 s | 两次（`--quality`）：4 s、8 s | 次间差异大于两者差异；不能据此说 HEVC 恢复更快 |

否决：`WebRTC-ProbingScreenshareBwe=2.5,250,80,40,-60,3`（无断档 p95 27→22 ms，但收窄时队列丢包 1949→7580、恢复后停在 30 fps）；SCK `queueDepth` 3（与 5 在噪声内）。HEVC 不加 LTR：M154 的 H.264/H.265 接收端按序号找参考，补不回的丢包后一直扣帧直到关键帧，LTR 刷新帧送不到解码器。

### 测量口径

分别记录采集新帧率、重复帧、编码/解码吞吐、真实新画面的显示间隔、冻结/恢复、画面年龄 p50/p95/p99、输入到真实结果、分辨率、码率和热状态。不能用降低画质或大量跳帧掩盖另一维度的退化。

原生诊断默认关闭；连接信息弹层只在打开时请求普通 WebRTC 统计。内部 `diagnostics=1` 约每 31 帧抽样、每 5 秒汇总；新增解码完成→原生 renderer、renderer→Metal 提交、提交→呈现三段耗时，用于区分 WebRTC 交付等待和本地显示调度。接收端同时记录 WebRTC 的区间平均 jitter buffer / decode 耗时、累计丢帧与冻结数。解码与解码到呈现耗时不是采集到出光的端到端延迟，各段的 p95 也不能直接相加。正常模式与诊断模式需用相同外部方法分别测量开销。

时间码 `measure=sync` 用最小 RTT 估计时钟偏移，信令与媒体可能走不同路径；公网非对称会影响结果。报告需给样本数、校时 RTT、误差和配置。软件呈现时间也不能替代高速摄影同拍两端的出光测量。

### 更改屏幕代码后的检查

按 [原生接收模块](../../apps/client/modules/link-screen/README.md#validation) 和 [发布 SOP](../release-sop.md) 执行构建/静态检查与相关测试，再用正常 App 真机验证：输入、拖拽、滚动、文字、缩放、旋转、切屏、前后台与重连，分别覆盖原生、网页视频和 RPC 回退。用相同源内容比较 60/120 档，至少 30 分钟检查热稳定性；另测公网、丢包、带宽骤降与网络切换。文档更新本身不产生新的性能证据。

## 10. 各阶段的边界与下一步

“理论极限”取决于源显示器、画质、网络容量与传播、接收器和功耗约束。不能用与这些条件无关的统一毫秒数表达，也不能把各段 p95 相加当作端到端 p95。

| 阶段 | 当前证据与硬约束 | 下一步应解决的问题 |
|---|---|---|
| 源画面/采集 | 120 Hz 每次刷新约 8.33 ms；输入可能落在任意刷新相位。NV12/IOSurface 已贯通，但不证明无内部复制 | 用同拍出光与采集时间关联区分源刷新等待、采集等待和重复帧；按新内容而非提交次数算吞吐 |
| 编码 | 1920 宽 H.264 本轮约 10 ms，两个在途输入可流水并行；单帧耗时与每秒吞吐不同 | 保持积压上限，验证同文字清晰度下的码率与编码耗时；HEVC 当前配置没有延迟优势 |
| 发包/恢复 | 窄带大恢复帧需要真实传输时间；例如 128 KB 在 0.7 Mbps 已约 1.46 秒，尚未算重传 | 将参考恢复、编码预算、发送期限联合控制；仅降低 pacer 等待或丢掉参考帧不能同时保证可解码与新鲜度 |
| 解码 | Mac 回环本轮约 3 ms，不代表 iOS 芯片、M124 框架或高温表现 | 在目标设备把组包/参考等待和 VT 解码分开测量；公开 API 未证明可以按 slice 直接呈现 |
| 呈现 | 已独立渲染线程、最新帧缓存、一个在途 GPU 提交；仍受显示时机与扫描约束 | 测真实呈现节奏，再考虑接收端期限反馈和跨端时钟误差；模拟器提交不能替代出光 |
| 输入 | WebKit 直入 Swift，但网页手势和 Mac 主线程仍在路径上 | 把本地光标即时反馈与远端实际操作结果分别测量，定位后再拆线程 |

§9 的传输原型只在本机回环上运行过：只监听 `127.0.0.1`，每次运行生成新密钥，没有远端握手、NAT 穿透、手机接入或生产部署，也没有经过生产网络或安全审计。它未被采用，代码不在当前代码库中；产品的原生传输是 `packages/transport-rs`。

以下仍属于后续研究，不能画进当前默认链路：

- 将实验中的真实解码 ACK / LTR 恢复接到产品会话，处理跨设备时钟、代次与过期参考；当前仅在本机实验中完成闭环。
- ScreenCaptureKit dirty rects 与局部块更新：需统一版本、依赖、补齐和拥塞预算，防止漏更新与撕裂。
- iOS 显示期限反馈到 Mac：需跨端时间映射、误差界与过期回退；当前仅有 iOS 本地呈现预算。
- HEVC 已接通 WebRTC（见 §3.2 与下方 2026-10-12 记录），仍缺 iPhone 真机的解码耗时、画质和弱网对比。AV1、HDR/4:4:4、slice 级流水线、输入线程进一步隔离：均需单独验证公开 API、兼容性与完整链路收益。
- UPnP/PCP/NAT-PMP 与 TURN：当前均未接入；先测直连覆盖率，再决定是否改变网络路线。

音频、自动双向剪贴板同步、桌面文件拖放和多人观看未实现。已有“发送文字”可读取手机剪贴板供用户确认后发送，这不等于剪贴板同步；会话文件上传是另一个功能。

### 10.1 全链路复查（2026-11-16）

读代码，并对照一台被看的 Mac（无屏幕的 Mac mini，M4）`host.log` 里的全部历史记录。日志里多数会话是 Wi-Fi 信道有问题的那段时间留下的，数字说明的是机制，不是换信道之后的现状。

**现场日志里最大的短板：发送队列**

- 局域网上码率下限（`LanFloor`）设了 100 次，被取消 78 次：往返时间升高 36 次、丢包 13 次（这两类是 Wi-Fi 本身），**发送等待超过 50 ms 26 次**（54–263 ms），离开局域网 3 次。
- 因「发包等待」降帧 57 次，等待的中位数约 135 ms，有 6 次在 1.5–2.1 秒：包在发送端排了两秒才出去，这是 libwebrtc pacer 默认 2 秒队列上限的样子。降到 30 fps 后十几秒升回 60，再降，反复。
- 机制：pacer 按带宽估计的倍数匀速发，一帧的大小没有上限（WebRTC 这条路径上 `setRates` 不给 `DataRateLimits`，关键帧预算只在 `--budget-keyframes` 下才有），所以一个大帧（切窗口、PLI 之后的关键帧）要排「帧大小 ÷ pacer 速率」这么久，后面的帧都排在它后面。下限在时 pacer 至少 20 Mbit/s，一个 400 KB 的帧要 160 ms；下限取消、估计掉到 1–2 Mbit/s 之后，同一个帧要一秒以上。
- 值得注意的一点：发送等待是发送端自己的队列，一个大帧就能让一秒的平均值过 50 ms，`LanFloor` 把它当成「网络不接受这个速率」而取消下限（两次之后整通电话不再设），反而让之后的大帧排得更久。
- §9 的窄带实验已经确认过「拥塞时媒体队列没有解决」；这里补充的是它在真实局域网 Wi-Fi 上出现的频率，以及下限被自己的大帧取消这条路径。

**编码器实测（`EncoderSpeedBenchTests`，M4、macOS 26、低延迟模式、1080p60、一页密集文字，每半秒换一页）**

| | H.264 | HEVC |
|---|---|---|
| 换页那一帧，8 Mbit/s | 260–308 KB | 269–388 KB |
| 关键帧，8 Mbit/s | 468 KB | 480 KB |
| 关键帧，2 Mbit/s | 368 KB（一秒半的码率） | 386 KB |
| 2 Mbit/s 下 240 帧里被编码器自己丢掉的 | 209 | 180 |

- 帧的大小由内容决定，几乎不随码率变小；码率低时编码器靠**之后丢帧**来还账。这就是日志里「only 1 of 60 frames a second were sent」和一两秒排队的来历：估计一掉，一个关键帧或一次换页就是一两秒没有画面。
- `DataRateLimits`（0.1 秒窗口的硬上限）在低延迟模式下完全不起作用，开与不开输出逐字节相同。所以换页那一帧没法在编码前限制大小。
- 对非关键帧逐帧改量化值范围（`MinAllowedFrameQP` / `MaxAllowedFrameQP`）让 `VTCompressionSessionEncodeFrame` 卡死过一次，没有再用；关键帧上按现有做法（编码前设、出帧后在另一个队列恢复）两种编码都正常。

**已做（2026-11-16，都没有在实机网络上对比过，发版后实测）**

1. **下限不被单个大帧取消**：因发送等待而取消，要求连续 3 秒（`lanFloorLiftSendDelaySeconds`）都超过 50 ms；往返时间和丢包仍然立刻取消。日志行是 `packets waited N ms to be sent, for 3 s running`。
2. **关键帧预算默认开启**（`Tuning.keyFrameBudget`：编码器码率的五分之一秒，按 pacer 的 2.5 倍速率是 80 ms 发完）。原来只有 `--budget-keyframes` 才有，而且只对 H.264 有效。HEVC 的量化值读不出来，所以把计划内的关键帧固定在一个量化值上，这个值就是已知的；会话的第一个关键帧不限制（按猜的值固定时比编码器自己的还大，随后丢了一秒的帧），之后第一次超预算时用最粗的 46，再往后按上一次的大小推算。基准里 8 Mbit/s、预算 200 KB：H.264 468 → 279 → 204 KB，HEVC 480 → 192 KB，都没有丢帧。代价是丢包恢复后的那一帧先粗后细。每个关键帧在日志里有一行 `key frame: N KB, for a budget of M KB`。
3. **编码前按发送队列准入**（`SendQueue`）：编码器把出帧的字节数记进一个漏桶，按「给编码器的码率 × 2.5」流出；估算还有超过 50 ms（`sendQueueAdmitMs`）没发完时，新来的画面不编码，等队列空出来再编当时的屏幕。在编码前跳过，不破坏参考链；期间被请求的关键帧记着，有空位再做。换页那一帧（上表的 260–388 KB，8 Mbit/s 下约 105–155 ms）之后会少编三五帧，换来后面的帧不再排在它后面。跳过的帧数每几秒在日志里汇总一行 `N pictures were not encoded while earlier ones waited to be sent (up to M ms, reckoned)`。
   - 这是估算：pacer 实际可能更快（探测、队列超过两秒时加速），不会慢很多，所以偏向多跳一帧而不是让队列留着。跳得多了会被 `FrameRate` 当作「帧没发出去」而降档，这是持续过载时本来就该有的反应。
   - 要对照的话：`defaults write com.bd.linkshell.host screenQueueAdmission -bool NO`、`screenKeyBudget -bool NO`（或启动参数 `--no-queue-admission`、`--no-key-budget`），重启 LinkShell.app 生效；删掉这两项即恢复默认。
- 实测时看 `host.log`：`floor lifted: packets waited` 和 `frame rate 60 → 30: packets waited` 的次数、等待的毫秒数是否下降；`pictures were not encoded` 是否只在换页或网络差时出现；关键帧大小是否接近预算；文字在丢包恢复后的那一下模糊是否可以接受。

**桌面端默认多一段缓冲**：桌面查看端默认「流畅优先」（`screen-client.ts` 的 `pacing: "smooth"`），应答里去掉 playout-delay 扩展，走 libwebrtc 的自适应抖动缓冲。日志里 Mac → Mac 的会话都是「playout-delay extension dropped by the answer」。按 §9 的测量，这在干净链路上约多 18 ms，类 Wi-Fi 抖动下中位延迟 21 → 72 ms。这是产品选择，要低延迟需在画面设置里改成「延迟优先」。

**读代码确认、影响较小的**

- **裁剪过的帧（已改，2026-11-16）**：libwebrtc 自己降分辨率时会裁掉一行或一列。原来自有编码器遇到就退出：H.264 整通电话换成 stock 编码器，HEVC 直接停止（日志里 `the HEVC encoder stopped (a frame that is not a whole pixel buffer)`，出现过 1 次）。现在自己把那一块裁出来（`RTCCVPixelBuffer.cropAndScale`，缓冲池复用）继续编码；有单元测试（两种编码、裁出的像素位置），没有在真的降分辨率场景下跑过。
- **旧 Windows FFmpeg 链路每帧多等一帧（2026-11-16，历史记录）**：原始 Annex-B 只说一帧从哪里开始，`H264AccessUnits` 要等到下一帧的分隔符才交出这一帧，60 fps 下固定约 16.7 ms，最后一帧永远交不出。现在 host 给助手程序 `LINKSHELL_VIDEO_FRAMED=1`，助手程序让 FFmpeg 写 AVI（`-bsf:v h264_metadata=aud=insert,setts=ts=N -f avi`）：同样的 Annex-B 字节，每帧一个带长度的 `00dc` 块，编出来就写；host 读到一帧的最后一个字节就交出。
  - 选 AVI 的原因：IVF 和 multipart 拒绝 H.264；分片 MP4 要等下一帧才知道时长，自己就晚一帧；FLV、Matroska 要把参数集放到带外，会改变对硬件编码器的要求。AVI 不要求带外参数集，编码器的输出和原来逐字节相同。
  - `setts=ts=N`：AVI 用空块填时间上的空缺，空缺太长会报错退出，而窗口截取在画面不变时本来就不出帧。
  - 流的前四个字节是 `RIFF` 才按块读，所以旧助手程序配新 host、新助手程序配旧 host（不带这个环境变量）都照旧。容器的其余部分不解析：不在块上时就找下一个以分隔符开头的 `00dc`。
  - 助手程序判断「这个编码器出画面了」改为看到 `movi` 之后的字节：AVI 的头在第一帧之前就写出，不能算。
  - 本机实测（FFmpeg 7.1、libx264、每秒 2 帧）：原来每帧在 FFmpeg 写出后约 470 ms（一个帧间隔）才交出，8 帧只交出 7 帧；改后写出即交出，8 帧都交出。1.76 GB 经管道连续写出，没有分段、没有杂字节。融合的单机端到端测试（模拟远端改用同样的输出）8 项通过。**没有在 Windows 上跑过**：四种硬件编码器配 AVI 的实际输出、C# 的改动都没有验证。
- 旧 FFmpeg 兼容链路每秒一个关键帧（`-g fps` 加 `force_key_frames`）、250 ms 码率缓冲、不带 playout-delay 扩展。
- Mac 查看端按显示链接每个刷新周期取最新一帧呈现，平均多等半个刷新周期（120 Hz 约 4 ms）；这是防撕裂的常规做法，不算短板。

**观看页的剪贴板按钮（已改，2026-11-16）**：「粘贴到电脑」「从电脑复制」在手机 App 和直接打开观看页的浏览器里没有接收方：页面发 `clipboard.write` / `clipboard.read`（或告诉 App `clipboardWrite` / `clipboardRead`），host 的 `/stream` 和 App 都不处理，按钮提示「已同步」而什么都没发生（网页控制台走 RPC，是好的）。现在 host 在 `/stream` 上应答（`answerClipboard`：只对有控制权的查看端，文字，最多 10 万字符），页面不经桥接时一律走这条连接并按应答提示成功或失败；App 新增 `setDeviceClipboard`，把电脑的剪贴板写进手机。旧版 App 上「粘贴到电脑」随 host 升级即可用，「从电脑复制」要等新版 App（页面会先试浏览器自己的写入，多半不被允许）。有 host 与页面的单元测试，没有在手机上点过。

**查过、不成立或待验证的**

- `PrioritizeEncodingSpeedOverQuality`（Apple 头文件里「超低延迟」推荐配置的一项，代码里没设过）：实测无效。M4、macOS 26、低延迟模式下，H.264 与 HEVC、1920×1080@120 与 2560×1440@60，开与不开的编码耗时、码率、量化值完全一样（`EncoderSpeedBenchTests`，`LINKSHELL_ENCODER_BENCH=1` 运行；测量时这台 Mac 的编码器还在给一个融合会话用，绝对值偏高，对比有效）。`VideoCompressor.Setup.speedFirst` 留着，默认关，给别的机型复测用。
- 「60 fps 档每秒丢约 2 帧」：采集按 1.1 倍要帧、`maxFramerate` 等于目标，这个组合读代码确认；但只有采集实际给出多于目标的帧时 libwebrtc 才会丢，120 Hz 源按 60 发时采集正好是 60。是否真的在丢，要看有运动时统计里的 `captureFps` 与编码 `fps`，没有测。
- iOS 在 120 fps 请求 HEVC：§9 的数据是 HEVC 编码多约 3 ms，没有新测量。

## 11. 源码与技术参考

| 范围 | 入口 |
|---|---|
| Host 观看服务、信令、回退 | [screen.ts](../../packages/host/src/screen.ts)、[screen-session.ts](../../packages/host/src/screen-session.ts)、[input.ts](../../packages/host/src/input.ts)、[screen-pacer.ts](../../packages/host/src/screen-pacer.ts) |
| 通用数据直连与转发 | [direct.ts](../../packages/host/src/direct.ts)、[streams.ts](../../packages/client-core/src/streams.ts)、[preview.ts](../../apps/client/src/lib/preview.ts) |
| Mac 协议、采集、编码、适配 | [Mac README](../../apps/mac/README.md)、[ScreenSession.swift](../../apps/mac/Sources/LinkShell/ScreenSession.swift)、[Tuning.swift](../../apps/mac/Sources/LinkShell/Tuning.swift) |
| iOS 原生接收与 Metal | [模块 README](../../apps/client/modules/link-screen/README.md)、[ScreenConnection.swift](../../apps/client/modules/link-screen/ios/ScreenConnection.swift)、[ScreenMetalView.swift](../../apps/client/modules/link-screen/ios/ScreenMetalView.swift) |
| 网页控件与手机会话/回退 | [screen-viewer.ts](../../packages/host/src/screen-viewer.ts)、[screen-session.tsx](../../apps/client/src/lib/screen-session.tsx)、[screen-playback.ts](../../apps/client/src/lib/screen-playback.ts)、[screen-screen.tsx](../../apps/client/src/screens/screen-screen.tsx) |
| Web 与 Windows 桌面版统一接收端（`apps/desktop-ui`） | [RemoteScreenWorkspace.tsx](../../apps/desktop-ui/src/features/remote/RemoteScreenWorkspace.tsx)、[WebRtcScreenStage.tsx](../../apps/desktop-ui/src/features/remote/WebRtcScreenStage.tsx)、[screen-client.ts](../../apps/desktop-ui/src/core/screen-client.ts)、[screen-input.ts](../../apps/desktop-ui/src/core/screen-input.ts)、[screen-audio.ts](../../apps/desktop-ui/src/core/screen-audio.ts) |
| Mac Electron 原生 Metal 接收桥 | [NativeMetalStage.tsx](../../apps/desktop-ui/src/features/remote/NativeMetalStage.tsx) |

- [Apple ScreenCaptureKit](https://developer.apple.com/documentation/screencapturekit/capturing-screen-content-in-macos)：采集与 IOSurface 缓冲。
- [Apple 低延迟 VideoToolbox](https://developer.apple.com/videos/play/wwdc2021/10158/)：硬件低延迟模式、码率适应与帧重排。
- [Apple CVMetalTextureCache](https://developer.apple.com/documentation/corevideo/cvmetaltexturecache-q3j)：Core Video / Metal 纹理映射。
- [Apple CAMetalDisplayLink](https://developer.apple.com/documentation/quartzcore/cametaldisplaylink)、[preferredFrameLatency](https://developer.apple.com/documentation/quartzcore/cametaldisplaylink/preferredframelatency)：显示调度及请求值边界。
- [WebRTC 媒体传输标准 RFC 8834](https://www.rfc-editor.org/rfc/rfc8834.html)：重传、纠错、媒体适配。
- [WebRTC playout-delay](https://webrtc.googlesource.com/src/+/main/docs/native-code/rtp-hdrext/playout-delay/README.md)：尽力满足的呈现延迟提示。
- [M154 pacer 配置](https://webrtc.googlesource.com/src/+/refs/branch-heads/8037/modules/pacing/pacing_controller.h)、[拥塞窗口配置](https://webrtc.googlesource.com/src/+/refs/branch-heads/8037/rtc_base/experiments/rate_control_settings.cc)：上述实验匹配的默认值。
- [W3C totalPacketSendDelay](https://www.w3.org/TR/webrtc-stats/#dom-rtcoutboundrtpstreamstats-totalpacketsenddelay)：RTP 封包到交给系统 socket 的累计等待，除以同期发送包数得到区间均值，不是网络 RTT。
- [DataChannel RFC 8831](https://www.rfc-editor.org/rfc/rfc8831.html)：SCTP 传输与拥塞控制语义。

### 网页观看与全屏恢复补充

- 网页工作台默认「随窗口大小」与最高 60 fps，可选 1280 / 1920 / 2560 / 原生及 30 / 60 / 120 帧上限；已有的显式偏好保留。「随窗口」在每次开流时量一次舞台宽度（`clientWidth × devicePixelRatio`，倍率按 2 截断）并解析到 1280 / 1920 / 2560 之一，窗口缩放不会重新协商正在观看的画面。改默认的依据是固定码率下像素越多每像素越少，而 Mac 端 `maintainFramerate` 在压力下先缩分辨率：请求超过舞台可显示的宽度会先被缩小再被放大。实际帧率仍受源显示器、编码器和网络约束。
- 视频框按整数设备像素取整（宽高与平移），避免合成器为不足一个像素的精度重采样文字。这是布局层的消除，不改变画面在页面上的位置，控件与指针的度量不变。
- Chromium 上改由页面自取解码帧呈现：`MediaStreamTrackProcessor` 取 `VideoFrame`，只保留最新一帧（旧帧立即 `close()`，不排队），`importExternalTexture` 零拷贝进 WebGPU，按 `requestAnimationFrame` 一次在途提交绘制。`<video>` 仍然建立并作为回退；缺少任一能力（Safari、Firefox）、WebGPU 取不到设备、绘制失败或轨道结束时退回 `<video>`，并以 `rtc.diagnosis` 记录原因。`?noGpu=1` 可强制走 `<video>`。观看栏在此路径显示「视频直连 · 自绘」。解码本身在两条路径上都是浏览器的硬件解码器，自绘消除的是解码之后的合成与缩放，不是解码。
- 自动编码以 `RTCRtpReceiver.getCapabilities("video")` 的 H.265 RTP 能力为依据请求 HEVC，保留 H.264 协商和手动兼容档。不能用文件播放支持推断 WebRTC 能力。
- 观看栏每两秒接收一次实际视频统计，隐藏页面暂停采样；帧不进入 React。专注观看只调整布局，不重建 iframe 或视频连接。浏览器全屏保留外层工具栏，选择菜单挂到全屏容器。
- 手机进入全屏时保存当时的界面方向，退出或离开观看页时恢复。iOS 使用一次性的场景方向请求；Android 的临时请求在下一次物理转动或进入后台时释放，保留原方向策略。此修复需要新的 App 原生二进制。
- 本轮完成工作区构建、类型检查、Web lint/测试、屏幕相关 Host 测试及 iOS/Android 原生编译。浏览器本地联调已收到 2560×1440 H.265，并验证专注观看前后播放时间连续；没有将其作为长时性能或公网效果证明。按用户要求不进行真机验收。
- 自绘路径与宽度/取整改动（2026-10-14）的验证范围：Host 84 项屏幕测试覆盖取整后仍落在整数设备像素、自绘画布拿到与 `<video>` 相同的位置、邮箱丢弃未被显示的帧且每帧都 `close()`、能力缺失/绘制失败/轨道结束三种回退与去重的停止；Web 49 项测试覆盖「随窗口」解析与默认值。生成的观看页脚本做了语法解析校验。这些是单元层面的证据：**没有**在真实浏览器里验证自绘路径的画面、帧率或延迟，也没有测量它相对 `<video>` 的实际收益；Safari/Firefox 的回退未在真实浏览器中走过；`docs/v2/screen-realtime.md` §10 要求的分段延迟测量仍未做，因此无法说明合成环节在端到端延迟中占多少。

### 桌面版接收端（2026-11-01）

此阶段曾将 Electron 桌面窗口（Mac 与 Windows）改成工作台页面内的接收端。Mac 已由下方的原生接收恢复方案替代；以下浏览器接收逻辑仅用于 Windows：

- **连接**：`ScreenReceiver`（`screen-receiver.ts`）照观看页的协议直接打开 Host 的 `/stream`（经 `HostStreams` 的加密流），接收 Mac / Windows 发来的 WebRTC 视频轨道和四条 DataChannel；视频进 `<video>`，不进 React。没有直连路径时，同一 socket 上的 H.264（Mac / Linux）或 JPEG（Windows）解码到 Canvas。HEVC 按 `RTCRtpReceiver` 的 H.265 能力请求；应答里去掉 FlexFEC，与手机和原 Mac 原生接收端一致。
- **配置与输入代次**：`ScreenGate` 跟踪 `capabilities` / `screen.configure` / `configured`，只有带着已确认代次（`screenGeneration`）的输入才发出；暂停期间不发。轨道失败回退到 socket 时 Host 会再次发送能力并以新代次重放上一次配置，接收端等待这次确认后才恢复输入。
- **清晰度跟随显示尺寸**：「随窗口」按画面实际显示的设备像素在 1280 / 1600 / 1920 / 2560 / 3200 / 3840 中取最窄的一档，尺寸停止变化 400 ms 后用同一连接重新配置（不重连）。窗口中约 2560 宽，全屏时取到显示器原生宽度。
- **控制**：默认直接控制（不再从「只看」开始），鼠标、滚轮、键盘直接发送；远程电脑的光标形状变成本机光标，只在本机不移动时画出远程光标位置。文字走隐藏的输入框，支持输入法；快捷键按物理键位发送，Mac 与 Windows 之间互换 ⌘ / Ctrl。画面获得键盘时，窗口菜单快捷键（⌘W、⌘Q、⌘H 等）交给远程电脑（`setIgnoreMenuShortcuts`），⌃⌘F 保留在本机用于退出全屏。本机系统会截下的组合键（⌘Tab、⌘Space、调度中心、截图）从「发送快捷键」菜单发出。
- **全屏**：只有窗口真的进入全屏后才只显示画面（`screen-fullscreen.ts`）；窗口自己的绿色按钮或菜单在远程桌面页进入全屏时也归画面所有。主进程记住页面最新的全屏意愿，每次进入/退出动画结束后再对齐，动画期间连续切换不会丢失（`main.ts` 的 `reconcileFullScreen`）。全屏中工具栏收起，指针移到顶部边缘时滑出；Esc 交给远程电脑。

**验证范围（2026-11-01，同一台 M3 Max，回环，开发版 Electron + 临时 Host，输入 dry-run）**：窗口内 H.265 2560×1662、60 帧/秒、8 秒内 0 丢帧、每帧解码约 2.2 ms、抖动缓冲约 1 ms；全屏后同一连接重新配置为 3024×1964，静态画面下约 52 帧/秒、0 丢帧、每帧解码约 2.8 ms。移动、左右键、滚轮、⌘C、回车、中文文本均以正确的事件到达 Host（dry-run 日志）。全屏按钮、⌃⌘F、退出全屏按钮、窗口自身进入/退出全屏、动画期间 150 ms 间隔的连续切换，结束时窗口与页面状态一致；窗口隐藏 4 秒后恢复不重连。`LINKSHELL_SCREEN_VIDEO=off` 下回退到 socket H.264（1600×1040、20 帧/秒），点击和 ⌘V 仍可送达。Web 单元测试覆盖键位/修饰键映射、画面几何、宽度选择、配置代次与全屏状态。

**没有验证**：真实输入（dry-run 之外）、跨网络 / 公网 / 中继、Windows 桌面版窗口、Intel Mac、用户机器上的已签名正式版；未测 120 帧/秒。


### 2026-11-01：Mac Electron 恢复原生接收

Mac 桌面恢复 `DesktopScreen.tsx` 的界面与信令桥接。`LinkShell --desktop-media` 独立运行原生 WebRTC 和 VideoToolbox 硬件解码，`LinkShellNative.node` 只加载 AppKit/Metal、权限和更新集成，不加载 WebRTC。两进程通过 IOSurface Mach rights 共享解码后的缓冲；内核 audit trailer 验证帧发送者是启动的子进程。控制与状态使用继承的管道，帧和纹理均不经过 Node/React/Chromium 视频管线。

共享渲染器保持最新帧 mailbox 和一个在途 GPU 提交。解码进程最多持有三个导出帧及一个最新待发帧，接收视图和 GPU 都释放后才允许解码器复用缓冲；色彩矩阵随元数据传递。原生视图按 DOM 矩形与页面缩放定位，菜单/模态层覆盖时隐藏。结束会话、切页、页面崩溃和退出销毁视图、Mach 端口与子进程，父进程异常退出时管道 EOF 也会结束子进程。

本轮已通过真实本机采集 → 独立原生接收进程 → Electron 窗口内 Metal 的冒烟检查，确认 H.265 硬件解码、实际呈现和隐藏后恢复。该证据不代表成都远端、公网弱网、长期稳定性或实际端到端延迟已验收。

### 2026-11：全端屏幕音频、Android 原生接收、Windows 光标、Wayland 与局域网发现补齐

- **屏幕音频传输（`audio` DataChannel + `?audio=1`）**：共享 `@linkshell/wire` `screen-audio.ts`（8 字节大端头，支持 Opus 与 48 kHz 立体声 PCM16）。Mac 端由 `ScreenCaptureKit` 采集并通过 `ScreenAudio.swift` 编码（优先 Opus、回退 PCM16）并在桌面原生端以 `AVAudioEngine` 播放；Windows 原生引擎用 WASAPI loopback 采集，经 `audio` DataChannel 发送；Host `screen-viewer`（已按模块拆分为 `packages/host/src/screen-viewer/`）、`apps/desktop-ui` 通过 WebCodecs `AudioDecoder` + Web Audio API 播放并提供静音开关；iOS 与 Android `link-screen` 原生模块分别通过 `AVAudioEngine` 与 `MediaCodec` + `AudioTrack` 解码播放。
- **Android 原生 `link-screen` 与三层回退**：`apps/client/modules/link-screen` 补齐 Android Kotlin 实现（`SurfaceViewRenderer` + `MediaCodec` 硬件解码 + 透明控制 `WebView`），`apps/client/src/screens/screen-screen.tsx` 对 Android 开放与 iOS 一致的「原生 WebRTC → WebView WebRTC → 强制 RPC 中继（`direct: false`）」三层自动回退。
- **Windows 光标形状与 macOS 系统快捷键捕获**：Windows 原生组件捕获指针图形并同步至 `shape` DataChannel；macOS 桌面版新增受辅助功能、钥匙窗口与控件焦点门控的 `CGEventTap` 系统快捷键捕获开关（`SystemShortcutCapture.swift`），始终放行本地 `⌃⌘F` 与 `⌃⌥⌘Esc`，并在失焦/断开时立即销毁 tap 与释放修饰键。
- **Linux Wayland 与纯 Node mDNS**：`packages/host/src/linux-screen.ts` 新增 Wayland 检测（`wf-recorder` / `gst-launch-1.0`）与 `xdotool` / `ydotool` / `dotool` / `wtype` 输入映射；`packages/host/src/mdns.ts` 内置零依赖 UDP 多播 `PureMdnsResponder`（Windows/Linux 原生，macOS 异常回退），移动端（iOS `NWBrowser` / Android `NsdManager`）与桌面端（`mdns-browser.ts`）可自动发现同局域网主机。
- **验证边界（本轮仅完成单测与本地编译，以下仍待真机验收）**：Windows 多硬件 GPU/WASAPI/ARM64 实机、Android `expo prebuild` 后的完整 Gradle 构建与真机 MediaCodec/AudioTrack/NsdManager、iOS 真机屏幕音频与 `NWBrowser`/本地审批通知、Linux Wayland 实机捕获与输入、以及 Intel Mac 真机链路均尚未在物理目标设备上端到端实测。

### 2026-11-26：全链路低延迟重构、移动端连接体验修复与实机回环对照

对照前序退化排查（桌面端默认改为 `smooth` 导致多 18–72 ms 抖动缓冲、FlexFEC 默认开启占用发包配额、旧 `SendQueue` 50 ms 无上限跳过导致掉帧与 GCC 饿死、初始 2 Mbps + 8 Mbps 局域网下限导致前 5 秒低码率糊屏、桌面/手机编码与解码路径存在多处额外拷贝与三缓冲排队、以及移动端连接态回跳与退出被遮挡问题），全端完成以下架构级优化：

- **传输与码率控制（Mac `Tuning.swift` / `LowLatencyEncoder.swift` / `VideoCompressor.swift` 与 Windows `apps/windows/media/` 同步对齐）**：
  - 关闭 `WebRTC-FlexFEC-03`（Mac 发送端固定为 `Disabled`；iOS/Android/Web 接收端均过滤 `flexfec-03`），消除低丢包局域网下约 15–30% 的无谓冗余发包与 pacer 排队。
  - 初始带宽估计 `startBitrate` 提至 `6 Mbps`，局域网下限 `lanFloor` 提至 `16 Mbps`（收敛窗口 `2 s`、冷静期 `20 s`、最多抬升 `6` 次），分辨率码率上限按 `10 / 16 / 32 Mbps`（1080p30/60/120 & 4K60）扩展至最高 `50 Mbps`。
  - `SendQueue` 准入阈值经实机回环标定为 `75 ms` 且增加 `sendQueueMaxConsecutiveSkips = 2` 硬上限：正常局域网爆发不误跳帧，突发 10× 带宽骤降时立即泄压而不进入多帧死锁。
  - Mac `VideoCompressor` 在罕见关键帧超预算锁 QP 时改用 `VTCompressionSessionCompleteFrames(..., untilPresentationTimeStamp:)` 同步排空该帧并在编码线程立刻恢复 `Min/MaxAllowedFrameQP = 1..51`，消除后续 P 帧被误锁粗 QP 的竞态且不阻塞 VT 回调线程；关键帧最粗 QP 从 `46` 收紧至 `36`，预算窗口设为 `0.16 s`；连接就绪瞬间主动 `resendLatest()` 消除静态桌面首帧等待；静止补帧周期由 `0.5 s` 缩短至 `0.25 s`，光标采样频率升至 `120 Hz`。
  - Windows 原生 C++20 `LinkShell.Media.exe`（`mf_encoder.cpp`、`capture_source.cpp`、`screen_session.cpp`）同步对齐上述全部常量，并为 1 帧预热的异步 MFT 引入 FIFO `pending_meta_` 队列修复时间戳与 Fusion SEI 错配，设置无限 GOP（`CODECAPI_AVEncMPVGOPSize = 0xFFFFFFFFu`）消除每 10 秒周期性 IDR 卡顿，VBV 缓冲收紧为 `bitrate / 8`，WGC 节拍升级为微秒时钟并在 `kConnected` 时立刻补发首帧。
- **接收、解码、呈现与输入低延迟**：
  - **桌面端默认节奏回归极速直出**：`apps/desktop-ui` 默认 `pacing` 由 `"smooth"` 改回 `"immediate"`（保留 `"smooth"` 手动选项），并将 `pacingChoice` 透传到 `WebRtcScreenStage` → `ScreenReceiver`。
  - **单遍零中间拷贝解码**：iOS `HEVCDecoder.swift` 与 Mac `DesktopScreenDecoder.swift` 改为单遍扫描 Annex-B NALU 范围后直接写入 `CMBlockBufferGetDataPointer`，每帧省去两次整帧内存拷贝。
  - **双缓冲透明合成消除**：iOS `ScreenMetalView.swift` 与 Mac `DesktopScreenSurface.swift` 统一采用 `maximumDrawableCount = 2`、单在途 GPU 信号量（`inFlight = 1`），iOS 设 `isOpaque = true` 并以 `expectedPresentation ?? deadline` 精确对齐 `CAMetalDisplayLink`，`CVMetalTextureCacheFlush` 移至 `command.commit()` 之后。
  - **Android 原生能力校验**：`ScreenConnectionAndroid.kt` 在请求 `?codec=hevc` 前检查 `DefaultVideoDecoderFactory(eglContext).supportedCodecs`，避免无 H.265 硬解的机型回退软解，并完整解析 `pacing=smooth` 与过滤 `flexfec-03`。
  - **首动零等待输入**：`packages/host/src/screen-viewer/controls-script.ts`、`apps/desktop-ui/src/core/screen-client.ts` 与 `apps/web/src/live/screen-receiver.ts` 将实时指针移动升级为「首动立即发送 + rAF 尾沿合并」，首动延迟最多减少 16 ms，同时保持点击前定位单包走可靠通道。
- **移动端连接状态机与退出阻塞彻底修复**：
  - 删除 `apps/client/src/lib/screen-session.tsx` 中 `path === "connecting"` 时的 3000 ms 人工死等；原生 iOS/Android `link-screen` 在设置 URL/挂载后立即并行启动 WebRTC 协商，不再串行阻塞等待 WebView 加载完成，提前到达的统计和画面状态排队回放。
  - 建立单调推进的阶段状态机（`connecting` → `receiving` → `live`，`advanceScreenConnectStage`），由 `ScreenSessionProvider` 统一持有唯一加载遮罩直至首帧真正渲染，移动端的三条播放路径均带 `nativeLoading=1`。Host 为这类请求生成的观看页只保留错误和播放授权提示，不生成加载动画、步骤栏，也不启动第二个慢连接计时器。网页 `ready` 只表示控制界面可用，旧 Host 缺少首帧通知时由 App 监听原观看页的 `#note` 状态。独立浏览器仍自行显示进度。
  - `screen-screen.tsx` 通过 `resolveScreenHeaderInset`（至少 `safeTop + 56`）避免 iOS 26 透明导航栏高度偏小导致覆盖层遮挡返回按钮，移除 iOS 透明栏冲突底色，放开连接中的右滑返回手势（`screenGestureEnabled`），并在加载卡片上提供常驻可用的「返回」按钮（立即调用 `cancel()` 并退出页面）。

**实机回环对照（2026-11-26，同一台 Mac，5120×2880 显示器采集 1920×1080@60 fps 动态画面，`apps/mac/tools/loopback.mjs`）**：

| 场景与指标 | 优化前基线 | 优化后（`sendQueueAdmitMs=75 ms`） |
|---|---|---|
| H.264 正常动态：发送码率 / 估计带宽 | `7.71` / `11.19 Mbit/s`（爬坡 5 s） | **`15.50` / `22.18 Mbit/s`**（3 s 达 `11.55`、5 s 满载 `16.00`） |
| H.264 正常动态：编码 / 解码耗时 | `10.1` / `2.7 ms/frame` | **`9.6` / `2.6 ms/frame`** |
| H.264 正常动态：时钟条清晰可读率 | `72.6%`（304/419） | **`89.8%`**（430/479，画质锐度显著提升） |
| H.264 正常动态：glass → decoded 延迟 / CPU | `p50 4 ms, p95 13 ms` / `ps 30.0%` | **`p50 4 ms, p95 16 ms`**（空载试跑低至 `p50 1 ms, p95 11 ms`）/ **`ps 22.4%`** |
| H.264 正常动态：FlexFEC / 丢帧 / 冻结 | `negotiated` / `0` / `0` | **`not-offered`** / `0` / `0` |
| 10× 带宽骤降（→1.8 Mbps）：6s 延迟 / 发包排队 | 基线低码率起跑 `p50 2.9 ms` | `180 ms` 试跑骤降瞬间 `unsent 143 ms / p50 172 ms` → **收紧至 `75 ms` 后降至 `unsent 34 ms`（-76%）、6s `p50 4 ms`（-98%）、全程 `p50 3.0 ms`、`60.0 fps` 零丢帧** |
| HEVC 单遍零中间拷贝动态（1920×1080@60） | 未作本轮基线 | **`15.47 Mbit/s`，`LinkShellHEVC` 解码仅 `1.4 ms/frame`，`0 dropped / 0 freezes`** |

- **验证范围与诚实边界**：全工作区 `pnpm build`（含 Universal `LinkShell.app`）、`pnpm typecheck`、`@linkshell/client` lint、全量 JS/TS 单元测试、`apps/mac` 247 项 Swift 单测、`link-screen` 18 项 Swift 单测及上述 Mac 实机回环均已通过；Windows 原生 C++20 `LinkShell.Media.exe`（x64 + ARM64）已完成 CI 编译与 `--selftest`，并在无显示器 RTX 4060 真机（`Kosuke-Win`，提交 `e4a3934f`）通过端到端实测（GPU 零拷贝 NV12、NVIDIA H.264/HEVC MFT 关键帧编码 1–5 ms、同连接 `rtc.configure` 1080p↔720p 热切换、pause/resume、Fusion 窗口采集 + SEI 与 5 条 DataChannel 全通）。物理 iPhone（ProMotion 120 Hz、iOS 26 导航栏手势与退回、公网弱网）、物理 Android 真机（MediaCodec H.265 探测与 `LinkScreenView` 并行建连）、Intel Mac、Windows ARM64 真机以及 AMD/Intel Windows 显卡仍待目标设备验收。
