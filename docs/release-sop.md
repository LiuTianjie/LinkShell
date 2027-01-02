# LinkShell 发版 SOP

## 常规发版：先看这四步

1. **定范围**：按下表选这次实际变化的发布渠道及其依赖；一次确定目标版本、tag 和提交。没改移动端就不重打 App。
2. **构建和发布**：用下文现有脚本走对应渠道。iOS 默认命令行上传；Xcode 提示登录过期时，先通知发布人重新登录，保留归档和 IPA，不自行切换上传方式。
3. **官方网关**：沿用 `scripts/deploy-luma.sh`。如果 Luma 报 workflow 差异，先列出前后值；发布人已明确确认**同一差异**时直接执行，不重复询问。不要把 `--accept-workflow-change` 做成默认参数；节点、鉴权和数据卷等意外差异必须停下核对。
4. **验收、再改下载链接**：桌面升级看实际运行的 `machine.info.hostVersion`，而不只看 App 的显示版本。网关重连逻辑未变时，核对生产 `/healthz`、在线连接数和已有 Host 的自动重连记录即可，不主动断开用户连接做实验。对应架构的远端安装包、摘要和更新源确认后再更新官网，最后清理本次临时产物。

## 包、版本号和 tag

| 发布物 | 目录 | 版本号 | 依赖 |
|---|---|---|---|
| `@linkshell/wire` | `packages/wire` | `package.json` | — |
| `@linkshell/mac`（LinkShell.app） | `apps/mac` | `package.json` | — |
| `@linkshell/linux-x64` / `@linkshell/linux-arm64`（`linkshell-screen`） | `apps/linux/x64`、`apps/linux/arm64` | `package.json` | — |
| `@linkshell/host` | `packages/host` | `package.json` | wire；mac（可选依赖，macOS arm64/x64）；linux-x64 / linux-arm64（可选依赖，Linux glibc x64/arm64） |
| `@linkshell/gateway` | `packages/gateway` | `package.json` | wire |
| `linkshell-cli` | `packages/cli` | `package.json` | wire、host、gateway |
| Docker 镜像 `nickname4th/linkshell-gateway` | `packages/gateway/Dockerfile` | tag `gateway-vX.Y.Z` | — |
| App（iOS / Android） | `apps/client` | 本机发布脚本的 `X.Y.Z` 参数；发布 tag `vX.Y.Z` | — |

发布顺序就是依赖顺序：**wire → mac → linux-x64 / linux-arm64 → host → gateway → cli**。没改的包跳过，但要注意：`workspace:*` 在发布时会被写成当时的**确切版本号**，所以上游发了新版本，下游也要跟着发一版才会用上它（改了 wire，就要发 host、gateway、cli；改了 `apps/mac`，就要发 mac、host、cli；改了 `apps/linux/screen` 或首次发布 Linux 原生画面引擎，就要发 linux-x64、linux-arm64、host、cli）。

**只有 Host 驱动或会话恢复逻辑变化时，仍需发布 host → cli 两个包**，并同步根 `package.json` 的 CLI 版本。CLI 的发布依赖固定了 Host 的确切版本，只发 Host 不会让已安装的 CLI 自动使用它。没有 wire、网关、屏幕原生组件或移动端改动时，不发布这些组件。CLI 0.10.40 起，`linkshell upgrade` 会自动重启旧 Host 并验证重新连接；更早的升级器安装完成后需再运行一次该命令。最后用 `machine.info` / `linkshell host status` 核对运行版本；只看到 `linkshell --version` 变了不算完成。[会话恢复验证范围](v2/session-recovery.md)。

`@linkshell/client-core` 和 `apps/client` 是私有包，不发 npm。`@linkshell/protocol`、`@linkshell/gateway-v2` 是已经删除的 1.x / 过渡包，不再发布。

**只有 `apps/desktop-ui` 改动时，发布 mac → host → gateway → cli，并更新独立桌面 App。** 统一工作台静态资源同时由 Gateway 的 npm 包与 Docker 镜像内置（Gateway 的 `prepack` 会构建并打包 `web-client/`），以及由桌面构建打包进签名 App 的 `Contents/Resources/Workspace`（macOS）与 Windows 安装包。Host 固定依赖 Mac helper，CLI 固定依赖 Host 和 Gateway，因此这些包需要一起递增版本。同步根 CLI 和 Windows 版本、Homebrew、Gateway Docker tag 与官方网关部署，按下文流程交付 macOS 和 Windows 桌面包；没有移动端改动时不触发移动端发版。上线后核对 `/healthz`、首页引用的新 Web 资源和桌面包内的工作区资源；构建成功不等于线上页面或已安装的桌面 App 已更新。

四种 tag，各管各的：

- `cli-vX.Y.Z`：标记一次 CLI 发版，不触发 CI。
- `gateway-vX.Y.Z`：触发 CI 构建并推送 Docker 镜像。
- `desktop-vX.Y.Z`：标记独立 macOS / Windows 桌面 Release；制品按下文构建并上传，不由这个 tag 自动构建。
- `vX.Y.Z`：标记 App 的移动端 Release。iOS / Android 在本机 macOS 构建；当前没有移动端 Actions runner，推送 `v*` 不会自动构建或上传。**只给 App 用**，不要拿它标记 CLI 版本。

## 1. 发版前检查

在新 Mac 上先确认当前 shell 选中了 Node 22.13+、仓库 `packageManager` 指定的 pnpm 和 Rust 工具链。使用 Homebrew 的 `node@22` / `rustup` 时，可以只在发布 shell 中执行 `export PATH="$(brew --prefix node@22)/bin:$(brew --prefix rustup)/bin:$PATH"`，不必更改全机默认 Node。Android 构建要让 `JAVA_HOME` 指向本机的 JDK（也可使用 Android Studio 自带的 `Contents/jbr/Contents/Home`）。

```bash
git status                # 干净
pnpm install
pnpm build                # 全量：CLI 会一并编译 host 和 gateway 的源码，单包检查发现不了的问题在这里暴露
pnpm typecheck
pnpm test                 # Mac 上包含 apps/mac 的 swift test
```

桌面更新有一项必须单独验收：在隔离的 `LINKSHELL_HOME` 和测试网关上，让同一测试账号的设备**不配对**，通过网关对旧 Host 调用 `machine.info`；更新后不登录、不配对，再从同一设备调用并确认返回新版 Host。只看到新版进程、原机器 ID 或配对列表都不算通过。旧版更新标记不记录账号，尤其不能仅凭它显示成功就推送更新源。不要复制用户的 `auth.json` 做验收。

再按改动范围做真实验证：

```bash
# CLI / host：从源码跑一遍
cd packages/cli && npx tsx src/index.ts doctor

# host 的 Agent 驱动有改动（需要本机装好并配置好对应的 Agent 认证；API Key/provider 均可；live:claude 要在自己的终端里跑）
pnpm --filter @linkshell/host live:codex
pnpm --filter @linkshell/host live:claude
# Codex API 认证回归：真实 CLI + 本地 Responses 测试服务，不需要真实凭据或付费调用
pnpm --filter @linkshell/host live:codex-api

# apps/mac 有改动
pnpm --filter @linkshell/mac check

# gateway 有改动：本地构建镜像，跑起来
docker build -f packages/gateway/Dockerfile -t linkshell-gateway:dev .
docker run -d --name gw-dev -p 18787:8787 -v gw-dev:/data linkshell-gateway:dev
curl -s http://127.0.0.1:18787/healthz
```

然后用一个临时的 host 连上去（`LINKSHELL_HOME` 指向临时目录，不碰 `~/.linkshell`，也不带账号）：

```bash
# 终端 A：前台运行 host
export LINKSHELL_HOME=$(mktemp -d); echo $LINKSHELL_HOME
cd packages/cli && npx tsx src/index.ts host --gateway ws://127.0.0.1:18787

# 终端 B：同一个 LINKSHELL_HOME
export LINKSHELL_HOME=<终端 A 打印的目录>
cd packages/cli && npx tsx src/index.ts pair        # 应该出现二维码和 6 位配对码

# 结束后
docker rm -f gw-dev && docker volume rm gw-dev
```

> ⚠️ **网关的数据兼容性**。`packages/gateway/src/store.ts` 的表结构一旦有改动，必须验证旧数据还能读：用线上正在跑的那个镜像版本在一个新卷上启动、配对一次，再换成新镜像挂**同一个卷**，确认配对还在：直接用 sqlite 查 `links` 表，或者让配对过的那台手机不重新配对就连上。只看 `linkshell devices` 的列表不算数：那份列表来自 host 本地的 `paired-devices.json`，网关的数据丢了它也照样列出来。`/v2/connect` 这个路径和握手里的挑战串 `linkshell-gateway-v2:${nonce}` 不能改：所有已安装的电脑和手机都依赖它们。

正式发布标签从已通过 CI 的 `main` 提交创建。允许提前在发布分支构建候选，但合并后必须核对候选和标签的 Git tree 完全相同，否则重建。移动端验收要分清 App Store 正式版、TestFlight 构建和 GitHub APK；跨端功能还要核对实际连接的 Host 是否声明对应能力。

## 2. 更新版本号

```bash
# 按依赖顺序改各自的 package.json：
#   packages/wire → apps/mac → packages/host → packages/gateway → packages/cli
# 根 package.json 的 version 跟 CLI 保持一致，方便在仓库层面追踪
```

App 的版本号由本机发布脚本的显式 `X.Y.Z` 参数写入临时构建配置（见 §8），`vX.Y.Z` 标记同一版本的发布。`release-mobile.sh` 会备份并恢复调用前的 `app.json`；直接调用 `release.mjs` 时要自行保留原配置。

## 3. 构建

```bash
pnpm build
```

每个包的 `build` 都会先删掉 `dist/` 再编译，`prepack` 会在 `pnpm publish` 时自动再构建一次，所以发出去的包里不会带上已删除源码留下的旧文件。

## 4. 发布 npm 包

> ⚠️ **必须使用 `pnpm publish`，绝不能用 `npm publish`**。
> 这个仓库 workspace 里的内部依赖写的是 `workspace:*`（见 `packages/cli/package.json`、`packages/host/package.json`、`packages/gateway/package.json`）。
> `pnpm publish` 在打 tarball 时会把 `workspace:*` 重写成具体版本号；`npm publish` 不会，发出去的包到了用户机器上 `npm install` 会直接报 `EUNSUPPORTEDPROTOCOL "workspace:"`，整个 `linkshell upgrade` 链路就坏了。这种情况发生过一次（v0.4.0），当场只能 deprecate + bump 0.4.1 抢救。

```bash
cd packages/wire          && pnpm publish --access public   # 如有改动
cd ../../apps/mac         && pnpm publish --access public   # 如有改动（见下）
# 若改了 apps/linux/screen 或首次发 Linux 原生画面包，先在仓库根目录拉取并校验 CI 产物：
# node scripts/stage-linux-packages.mjs
cd ../../apps/linux/x64   && pnpm publish --access public   # 如有改动（prepack 校验 ELF/x64/权限）
cd ../arm64               && pnpm publish --access public   # 如有改动（prepack 校验 ELF/arm64/权限）
cd ../../../packages/host && pnpm publish --access public
cd ../gateway             && pnpm publish --access public   # 如有改动
cd ../cli                 && pnpm publish --access public
```

> ⏱ **npm 要过几分钟才看得到新版本**。刚发完就 `npm view`、`npm i -g linkshell-cli@latest` 或跑 `update-brew.sh`，可能拿到旧版本甚至 404。等几分钟；安装验证时写明版本号并加 `--prefer-online`：`npm i -g linkshell-cli@X.Y.Z --prefer-online`。

> 🖥 **LinkShell.app 在 `@linkshell/mac` 这个包里（源码在 `apps/mac`）**。它是 Mac 上的画面引擎：采集屏幕、编码、WebRTC 发送、注入鼠标键盘，并持有两项系统权限（录屏、辅助功能）。`@linkshell/host` 把它列为可选依赖（`os: darwin`），所以**改了 `apps/mac` 就要先发 `@linkshell/mac`，再发 host、cli**：
> ```bash
> cd apps/mac && pnpm publish --access public   # prepack 会重新构建、签名、打成 build/LinkShell.app.tar.gz
> ```
> - **必须在装有 `Developer ID Application` 证书的 Mac 上发布**。`prepack` 以 `LINKSHELL_REQUIRE_SIGNED=1` 构建：没有证书或签名失败，发布直接中止。签名身份和 bundle id（`com.bd.linkshell.host`）决定了权限记在谁名下，换掉等于让所有用户重新授权，不要换。
> - 包里装的是**压缩包**而不是 .app 本身：npm 包带不了 framework 里的符号链接，也保不住可执行权限。host 第一次用到时把它解到 `~/.linkshell/LinkShell.app`（`unpackedApp`），升级时原地替换。
> - 发布前抽检：`cd apps/mac && pnpm pack`，解开 tgz 再解开里面的 `build/LinkShell.app.tar.gz`，`codesign --verify --deep --strict --all-architectures LinkShell.app` 应无输出；`pnpm --filter @linkshell/mac check` 应全部通过。
> - Mac 上不再需要 ffmpeg（Linux 主机仍然用它）。
> - 支持 Apple 芯片和 Intel Mac（npm `cpu: arm64, x64`），macOS 13 及以上。程序与 WebRTC 框架都必须包含 `arm64 x86_64`，由 macOS 自动选择本机架构。发布前验证双架构及签名；Intel 真机采集、控制、直连和回退另行验收，不能把 Rosetta 测试等同于真机测试。

iOS 与 Android 原生屏幕接收在 `apps/client/modules/link-screen`，与 Mac helper 分开交付。修改原生接收、Metal / SurfaceView 或 WebKit 桥接后必须走正常移动端二进制发布；Metro 重载或只发 CLI 都不会把模块装进已有 App。两端均直接链接自研 Rust UDP + 纯 Rust RFC 5766 TURN 引擎（iOS `LinkShellTransport.xcframework` + VideoToolbox/Metal，Android JNI `liblinkshell_transport_jni.so` + 零拷贝 MediaCodec/SurfaceView），零 `react-native-webrtc` / `WebRTC-lib` / `org.jitsi:webrtc` 依赖。协议或能力协商改动要同时检查新旧 Host/App 的兼容回退，详见[屏幕技术架构](v2/screen-realtime.md)。

### 4.1 发布后立即抽检 tarball

每发完一个包，等它在 npm 上出现后下载下来检查，确认没有任何 `workspace:` 字面量泄漏：

```bash
# 替换成刚发的版本号
VERSION=0.10.0
GATEWAY_VERSION=0.6.0

cd "$(mktemp -d)"
npm pack linkshell-cli@$VERSION
tar -xzf linkshell-cli-$VERSION.tgz
grep -n "workspace:" package/package.json && echo "❌ workspace: leaked, DO NOT release; deprecate this version" || echo "✅ deps look clean"

# CLI 的包里不应该再有 web/（1.x 的网页控制台已经删除）
test -e package/web && echo "❌ web/ is back in the tarball: check files in packages/cli/package.json" || echo "✅ no web/"
rm -rf package

# 其他包同理：@linkshell/host → linkshell-host-X.Y.Z.tgz，@linkshell/gateway → linkshell-gateway-X.Y.Z.tgz，@linkshell/wire → linkshell-wire-X.Y.Z.tgz
npm pack @linkshell/gateway@$GATEWAY_VERSION
tar -xzf linkshell-gateway-$GATEWAY_VERSION.tgz
grep -n "workspace:" package/package.json && echo "❌ workspace: leaked" || echo "✅ deps look clean"
```

发现 `workspace:` 就立刻：

```bash
npm deprecate linkshell-cli@$VERSION "broken: workspace:* deps not rewritten; use next patch"
```

（哪个包泄漏就 deprecate 哪个包的那个版本。）然后 bump patch、改用 `pnpm publish` 重发。

最后装一遍真的：

```bash
npm i -g linkshell-cli@$VERSION --prefer-online
linkshell --version
linkshell doctor
```

## 5. 发布 Docker 镜像

Docker 镜像通过 GitHub Actions（`.github/workflows/docker-publish.yml`）构建发布。只需打 tag：

```bash
# 格式：gateway-vX.Y.Z，和 packages/gateway/package.json 的版本一致
git tag gateway-v0.6.0
git push origin gateway-v0.6.0
```

CI 会构建镜像并推送到 Docker Hub：`nickname4th/linkshell-gateway:0.6.0`、`:0.6`、`:latest`。

构建完成后验证镜像本身：

```bash
docker pull --platform linux/amd64 nickname4th/linkshell-gateway:0.6.0
docker run --platform linux/amd64 -d --name gw-check -p 18787:8787 -v gw-check:/data nickname4th/linkshell-gateway:0.6.0
curl -s http://127.0.0.1:18787/healthz     # {"ok":true,"version":"0.6.0","relay":0,…}
docker rm -f gw-check && docker volume rm gw-check
```

**打 tag 只是构建镜像，不会更新任何正在运行的网关。** 自建用户自己 `docker pull`；官方网关见下一节。

### Docker Hub 首次配置

1. 在 [Docker Hub](https://hub.docker.com/) 创建 `nickname4th/linkshell-gateway` 仓库
2. 在 GitHub repo Settings → Secrets 添加：
   - `DOCKERHUB_USERNAME`: Docker Hub 用户名
   - `DOCKERHUB_TOKEN`: Docker Hub Access Token（在 Docker Hub → Account Settings → Security 创建）

## 6. 部署官方网关（Luma）

官方网关 `gateway.itool.tech` 由 Luma 部署，清单是仓库根目录的 `luma-gateway.yml`，其中 `build:` 指向网关 Dockerfile；独立 Builder 将指定提交构建到 ACR。所有 Pro 用户的电脑和手机都连着它：部署会断开所有连接（两端会自动重连），所以挑人少的时候做，做之前和之后都要看。

**部署前**

```bash
curl -s https://gateway.itool.tech/healthz
# 记下 version 和 relay（当前在线的连接数）

luma builder status
# 发布版本必须已经推送；Docker Hub 镜像继续服务自建用户。
```

确认 `luma-gateway.yml` 里这三处没有被动过：

- `volumes: - linkshell-gateway-relay:/data`
- `RELAY_DATA_PATH: /data/relay.db`
- `AUTH_REQUIRED: "true"`、`ITOOL_CORE_URL` 和 `ITOOL_CORE_BILLING_KEY` 的密钥引用

> ⚠️ **`/data/relay.db` 所在的卷绝不能丢、不能改名、不能换路径**。里面是每台电脑和手机的公钥、所属账号和配对关系：没了它，所有配对过的手机都要重新配对。入口不能换成一个读别的路径的程序，`RELAY_DATA_PATH` 也不能改：网关会在一个空数据库上正常启动，`/healthz` 一切正常，而所有人已经被解除配对。

**部署**

```bash
# 指定已推送的版本；省略 LUMA_REF 时脚本使用当前 HEAD。
LUMA_REF=gateway-vX.Y.Z bash scripts/deploy-luma.sh
```

`ITOOL_CORE_BILLING_KEY` 使用 `${…}` 占位符，由 Luma 的密钥库在服务端填入；普通发版不需要读取或更换密钥。

**部署后**

```bash
curl -s https://gateway.itool.tech/healthz
# version 是新版本；relay 在一两分钟内回到部署前的水平（两端断线后会自动重试，间隔最长约 30 秒）
# 网关的启动日志里应该有一行：pairings and keys in /data/relay.db

linkshell host status      # 自己这台电脑：Gateway 一行是 online，账号正确
```

再拿一台**之前就配对好/登录好**的手机打开 App：电脑在线，能进会话，**没有被要求重新配对**。这一条是数据没丢的证明，`/healthz` 证明不了它。

**回滚**

通过 `luma app versions linkshell-gateway` 选择已验证版本后执行 `luma app rollback linkshell-gateway --to-version N`，再做一遍“部署后”的检查。旧 Registry 退役前，必须保留仍用于回滚的镜像。数据卷不动：只要表结构没变，旧镜像读的是同一个 `relay.db`。回滚时同样不要删卷、不要改 `RELAY_DATA_PATH`。

## 7. 更新 Homebrew Formula

npm 上能下载到新版本的 CLI 之后（脚本要下载 tarball 算 sha256），运行：

```bash
# 版本号取自 packages/cli/package.json，下载 tarball、算 sha256、更新 tap 仓库并推送
./scripts/update-brew.sh

# 或指定版本号
./scripts/update-brew.sh X.Y.Z
```

tap 仓库是 `LiuTianjie/homebrew-linkshell`，脚本每次都会重写其中的 `Formula/linkshell.rb`。用户安装：`brew install LiuTianjie/linkshell/linkshell`。

## 8. 移动端发版（apps/client）

发布的 App 是 `com.bd.linkshell`（App Store / APK 上的 LinkShell）。开发版用 `APP_VARIANT=development`（`pnpm --filter @linkshell/client ios|android` 已带上），装成 `com.bd.linkshell.v2`，与正式版并存。见 `apps/client/app.config.js`。

iOS 正式版默认打开实时活动远程推送（`LINKSHELL_LIVE_ACTIVITY_PUSH=1`，服务 `https://push.itool.tech`）：没有它，App 在后台时审批、提问不会出现在锁屏和灵动岛上。`release.mjs` 在归档后检查 `Info.plist` 的 `LinkShellLiveActivityPushURL` 和 `aps-environment=production`，缺任何一项就中止发版。只有明确不要推送的构建才设 `LINKSHELL_LIVE_ACTIVITY_PUSH=0`。

移动端构建全部在本机 macOS 上执行（GitHub Actions 无移动端 runner）：

```bash
./scripts/release-mobile.sh 2.3.58 --yes
```

或分步执行：

```bash
(
  set -e
  cd apps/client
  release_config_snapshot="$(mktemp -t linkshell-release-config)"
  cp app.json "$release_config_snapshot"
  trap 'cp "$release_config_snapshot" app.json; rm -f "$release_config_snapshot"' EXIT
  node scripts/release.mjs ios 2.3.58        # prebuild、archive、上传 TestFlight
  node scripts/release.mjs android 2.3.58    # 输出 build/release/LinkShell-2.3.58.apk / .aab
  gh release create v2.3.58 build/release/LinkShell-2.3.58.apk build/release/LinkShell-2.3.58.aab --target "$(git rev-parse HEAD)" --title "LinkShell 2.3.58"
)
```

- 版本号：`version = X.Y.Z`，`buildNumber / versionCode = MAJOR*10000 + MINOR*100 + PATCH`。
- 每次都是从干净的 prebuild 开始的完整构建，没有“快速”版本。
- 在不是自己登录 shell 的环境里构建（脚本、后台任务）要补上环境变量，否则 CocoaPods / Gradle 一上来就失败：`LANG=en_US.UTF-8 LC_ALL=en_US.UTF-8 ANDROID_HOME=$HOME/Library/Android/sdk`。
- Android release 用 Expo 模板的 `debug.keystore` 签名，和之前发布的所有版本相同，所以 APK 可以直接覆盖安装。
- iOS 需要本机 Xcode 登录了 team `L95PYLFT86`；上传后在 App Store Connect 处理完成才会出现在 TestFlight。如果 `xcodebuild` 提示 `Your session has expired`，请发布人在 Xcode → Settings → Apple Accounts 中重新登录原发布账号。待发布人确认后，核对同一版本及构建号是否已交付；若未交付，使用保留的归档继续命令行上传，不重新构建。只有发布人明确选择备用方式时才用 Transporter。
- 本地构建会重新生成 `ios/`、`android/`（正式版）；之后跑开发版需要 `APP_VARIANT=development npx expo prebuild --clean`。
- `vX.Y.Z` 不触发移动端构建。先完成本机归档和上传，再核对 TestFlight 处理状态、GitHub Release 的 APK/AAB 和对应 tag；只推 tag 不能算移动端发版完成。

README 和官网上的 Android 下载链接指向 GitHub 的 `releases/latest`：**最新的 Release 必须是带 APK 的 App 版本**。

### 同步 Android 下载与官网

已公开并上传 APK 后，批量发版脚本会更新官网的 Android 版本并重新生成页面。手动发版时，先在 Release 确认 APK 可下载，再在仓库根目录运行 `python3 scripts/build-site-pages.py --android-version X.Y.Z`。重跑旧版本会保留在线下载配置中的较新版本。

提交并推送生成的 `docs/site` 文件后，GitHub Pages 默认自动部署。只归并不发版时，在进入 `main` 的合并提交消息中注明 `[hold-pages]`；Pages 跳过这次部署，其他 CI 照常运行。候选 Sparkle feed 放在 `docs/release-candidates/`，不进入网站目录，直到完成签名安装包与账号升级验收。正式域名另外执行 `LINKSHELL_REPO="$(git rev-parse --show-toplevel)" ~/seos/deploy.sh linkshell`，它会使用同一份 APK 版本生成 Windows/WSL2、Watch 等专题页。验收中英文主站和专题页的 APK 链接。iPhone 正式版使用美区 App Store，TestFlight 使用单独的邀请和版本。

## 9. 提交 & 打 Tag

```bash
git add -A
git commit -m "release: cli X.Y.Z, host X.Y.Z, gateway X.Y.Z"    # 发了哪些写哪些
git tag cli-vX.Y.Z
git push origin main cli-vX.Y.Z
```

- tag 按名字推，不要用 `--tags`，避免将无关或尚未完成发布的本地 tag 一起推送；`gateway-v*` 会触发镜像构建，`v*` 不会触发移动端构建。
- CLI 发版只打 tag，不建 GitHub Release（原因见上一节末尾）。确实要建的话加 `--latest=false`：`gh release create cli-vX.Y.Z --latest=false --title "cli X.Y.Z" --notes "…"`。

## 10. 发版后验证

```bash
# npm
npm view linkshell-cli version
npm view @linkshell/host version
npm view @linkshell/gateway version

# 升级路径：在一台装着上一个版本的机器上
linkshell upgrade
# 从 0.10.40 之前的 CLI 首次升级后，再执行一次 linkshell upgrade；之后一次即可
linkshell doctor                                    # Host 一行的版本号和 CLI 一致，Gateway 一行 online
linkshell host status

# 全新安装
curl -fsSL https://liutianjie.github.io/LinkShell/install.sh | sh
brew update && brew upgrade linkshell

# Docker（如果发了 gateway）
docker pull --platform linux/amd64 nickname4th/linkshell-gateway:latest
curl -s https://gateway.itool.tech/healthz          # 如果部署了官方网关
```

改了屏幕相关代码时，按[原生模块验证说明](../apps/client/modules/link-screen/README.md#validation)运行相应测试；Mac helper 改动还需 `pnpm --filter @linkshell/mac check`。`linkshell screen --check` 只证明权限/可用性，不能证明视频、输入和性能。

用正常 App 二进制在真机分别检查原生视频、WebView 视频与 RPC 字节流回退，覆盖点击/拖拽/滚动/文字、缩放、横竖屏、切换显示器、前后台与重连。原生层使用原工具栏，不能留下独立预览应用或验收入口。记录 Mac/iOS 版本、所用编码器、实际协商和路径。

涉及性能的发布说明必须区分请求上限、编码 FPS、解码 FPS、实际新画面显示节奏及端到端延迟；稳定 120 fps、4K/60 或弱网恢复不能由构建或平均吞吐推出。对照正常/诊断模式并做至少 30 分钟热稳定性、网络变化和输入到真实结果检查；没有取得的数据明确列为待验收。已记录的周期性短卡顿尚未定位，不能随文档或构建更新宣布修复。

## 快速发版 Checklist

- [ ] `pnpm build`、`pnpm typecheck`、`pnpm test` 全部通过
- [ ] 版本号已更新（wire、mac、host、gateway、cli 中改动过的，以及它们的下游；根 package.json 跟 CLI 一致）
- [ ] 改版本号之后重新 `pnpm build`
- [ ] **使用 `pnpm publish`（不是 `npm publish`）**，顺序 wire → mac → host → gateway → cli
- [ ] `@linkshell/mac` 是在有 Developer ID 证书的 Mac 上发的
- [ ] 独立 Mac App 已通过下述真实首次打开、重复打开、关窗重开及 helper 共存的 Dock / 单实例验收
- [ ] 抽检 tarball：没有 `workspace:`；CLI 包里没有 `web/`（见 §4.1）
- [ ] `npm i -g linkshell-cli@X.Y.Z --prefer-online` 能装上，`linkshell doctor` 通过
- [ ] 如果发了 gateway：`gateway-vX.Y.Z` tag 已推送，镜像本地跑过 `/healthz`
- [ ] 如果要更新官方网关：`luma-gateway.yml` 已改并部署；`/healthz` 是新版本、`relay` 回升；一台已配对的手机不用重新配对就能连上
- [ ] Homebrew formula 已更新
- [ ] `cli-vX.Y.Z` tag 已推送（按名字推，没有用 `--tags`）
- [ ] App 有改动时：本机 iOS / Android 完整构建已完成，TestFlight 处理成功，`vX.Y.Z` GitHub Release 的 APK/AAB 可下载；没有依赖 `v*` 触发移动端 CI
- [ ] 下载页版本、安装包 URL 和桌面更新 feeds 只在远端对应资产可下载、大小和摘要核对完成后更新，不提前指向尚不存在的制品
- [ ] README、README_CN、docs/site（改 `index.src.html` 后跑 `python3 scripts/build-site-pages.py`，再执行 `LINKSHELL_REPO="$(git rev-parse --show-toplevel)" ~/seos/deploy.sh linkshell` 更新 linkshell.itool.tech）、包级 README 已同步新功能

## 仅准备制品（不发布）

需要先准备制品、延后正式发布时，可以使用下面的独立流程：

- `Prepare release artifacts` 工作流执行构建、类型检查、lint、测试，生成 wire、host、gateway、cli 四个 npm tarball 与 iOS / Android JavaScript bundle，只上传到 Actions artifacts，不执行 npm publish、不创建 Release、不上传商店。
- 包含 Mac 组件改动时，需先在有 Developer ID 证书的 Mac 上执行 `pnpm --filter @linkshell/mac pack --pack-destination <制品目录>`，一起交付与本次 `apps/mac/package.json` 版本一致的签名包。Linux 流水线不会生成这个包。
- 原生包在有签名环境的 Mac 上，从仓库根目录执行 `node apps/client/scripts/release.mjs ios 2.3.58 --prepare-only` 和 `node apps/client/scripts/release.mjs android 2.3.58 --prepare-only`。必须在独立干净检出里执行，因为 prebuild 会重新生成原生目录。iOS 导出 IPA，不上传 App Store Connect；Android 只生成 AAB / APK。
- 准备流程不运行正式上传或 `gh release create`，也不推送正式发布 tag；当前 `v*` 不触发移动端构建，推 tag 本身同样不能证明制品已发布。
- `python3 scripts/check-release-packages.py <tarball目录>` 核对版本依赖和 workspace 重写。完成正式发布并核验远端状态后，才能称为已上线。

## 独立 macOS App（桌面界面 + 内置 CLI / Host）

独立 App 不依赖用户安装 Node、npm 或 Homebrew；可选命令行入口指向 App 内置 CLI。App、CLI、Host 和 Node 必须作为同一签名包交付，不在用户机器上分别执行 npm 更新。只修改 CLI / Host 时，也要构建并发布新版独立 App，旧 App 才能收到这些改动。外部 npm/Homebrew 安装继续走原有升级渠道。

1. 按上述包版本规则递增版本；独立 App 默认以 CLI 版本作为显示版本与 `CFBundleVersion`。重打同一显示版本时传递严格递增的 `--build`，不要覆盖已发布的同名归档。
2. `pnpm build`、`pnpm typecheck`，执行 CLI / Host / Swift 相关测试。
3. 先 `pnpm --filter @linkshell/mac build` 和 `pnpm --filter @linkshell/gateway build:web`，再分别运行 `LINKSHELL_NOTARY_PROFILE=<已配置名称> node apps/mac/scripts/build-standalone.mjs --arch arm64` 和 `--arch x64`。构建器检查 Node 下载 SHA-256、嵌套签名和架构，再用 `apps/desktop/scripts/package.mjs` 把该架构的 Electron 装进同一个 App 并整体签名（另一架构的 Electron 由 `electron-dist.mjs` 下载，按 electron 包自带的 SHA-256 校验），最后提交 App 和 DMG 公证并 staple。正式发布必须确认两份 `release.json` 的 `notarized` 为 true。输出目录不要放在 `/tmp` 下（它是 `/private/tmp` 的链接，运行时符号链接检查会误判越界），默认的 `artifacts/mac/<arch>` 即可。
4. 验证全新数据目录的登录入口、浏览器回调、启动服务、权限入口；验证旧版本通过 Sparkle 安装最终 DMG 后，App / Host 版本一致，机器身份与配对信息保留。Intel 的 Rosetta 运行检查不等于 Intel 真机屏幕验收。

   使用最终 Developer ID 签名、生产 bundle id 不变的同一 App，实际检查首次打开、连续重复打开 10 次、Cmd+W 关窗重开，并覆盖带 `--connect` 参数的屏幕 helper 与 GUI 均已运行、仅 helper 存活两种启动状态。观察启动瞬态和稳定状态：待发布 App 最多一个 GUI / Dock 入口，重复打开或关窗重开激活、恢复同一 GUI PID；仅 helper 存活时首次打开允许创建新的 GUI PID。helper 不进入 Dock、不抢前台。记录进程路径、参数、PID、activation policy 与实际 Dock / 窗口影像；静态 plist、签名或构建检查不能替代这些行为验收。仅 helper 存活的分支使用隔离实例，不停止或重启承担活跃会话的生产 Host。

5. 使用 `apps/mac/scripts/appcast.mjs` 与 Keychain 中 `linkshell-desktop` 私钥，为两个架构生成带增量更新（`--prev` 传入前 1–3 个已公证同架构 DMG、`--deltas-out` 输出架构隔离的 `LinkShell-<ver>-from-<prev>-<arch>.delta`）和更新日志（`--notes`）的独立 appcast；下载前缀指向 `https://downloads.itool.tech/linkshell/<version>/`。公钥、bundle id 和 Developer ID 保持不变，最终签名后不要再修改 DMG。
6. 使用 `scripts/windows-manifest.mjs` 与同一 Ed25519 签名密钥为 Windows `x64` / `arm64` 安装包生成带更新日志与签名的 `latest-win-x64.json`、`latest-win-arm64.json`。
7. 使用 `/opt/homebrew/bin/uv run --script scripts/publish-desktop-release.py` 将同一份签名制品（Mac DMG、Delta、Windows 安装器/ZIP/`.sha256`）双传至 GitHub Release `desktop-v<version>`（`--github-sync`、`--latest=false`）和阿里云 OSS（`oss://itool-release/linkshell/<version>/`，继承私有 Bucket 权限，一年 `immutable` 缓存）；脚本先通过 `https://downloads.itool.tech/linkshell/<version>/...` 全量下载核对字节数、SHA-256、Range 与 Ed25519 签名，全部通过后才激活 ESA 更新源（`linkshell/appcast-{arm64,x64}.xml` 与 `linkshell/latest-win-{x64,arm64}.json`，60 秒缓存）、同步旧版 GitHub Pages 兼容 feed（`--sync-pages` → `docs/site/updates/mac/`），并按需通过 `scripts/purge-desktop-cdn.py` 刷新 LinkShell 的四个可变清单 URL（`--purge`）。如需先预传与核验再择机切流，使用 `--prepare`。
8. 核对线上 ESA 清单的 URL、长度、签名、增量包与 SHA-256，以及 GitHub 回退链路；新版 App 内验证“检查更新 → 更新日志弹窗 → 下载/重启/登录态保留”；归档公证后的 DMG 供后续版本生成 Delta，清理本轮临时安装和测试数据。

### macOS 无人值守发版：不要依赖个人桌面的解锁状态

本地默认仍使用 Developer ID、`LINKSHELL_NOTARY_PROFILE` 和 Sparkle 的登录钥匙串。读不到 profile 不代表它被删除；先在**实际运行发版任务的用户和会话**预检。独立的发版 runner 可以使用以下入口，不需要修改个人 `login.keychain`、关闭锁屏或导出/更换用户端信任的身份：

- **代码签名**：凭据管理员一次性为专用 runner 配置原 Developer ID 证书及私钥。在任务开始时由密钥管理器准备并解锁任务专用钥匙串，设置 `LINKSHELL_SIGN_KEYCHAIN` 为其绝对路径，`LINKSHELL_SIGN_IDENTITY` 为原证书标识，`LINKSHELL_REQUIRE_SIGNED=1`。开发者的登录钥匙串无需加入搜索列表，也不应设置为永不锁定。
- **Apple 公证**：提供 `LINKSHELL_NOTARY_KEY_FILE`（受保护的 App Store Connect `.p8` 文件）和 `LINKSHELL_NOTARY_KEY_ID`，团队密钥还要提供 `LINKSHELL_NOTARY_ISSUER`，个人密钥不传 issuer。明确提供的 API 凭据优先于 shell 默认 profile，两种不混用。也可用 `LINKSHELL_NOTARY_PROFILE` + `LINKSHELL_NOTARY_KEYCHAIN` 指向已解锁的**专用**钥匙串。正式发行设置 `LINKSHELL_REQUIRE_NOTARIZED=1`，缺失配置立即退出。
- **Sparkle**：将原更新签名密钥作为 `LINKSHELL_SPARKLE_KEY_FILE` 文件提供；必须与仓库中 `publicEDKey` 相符，不生成新密钥。敏感文件用 0400/0600，放在工作区外，由 runner 在退出时清除；不传给来自 PR 的脚本，不写入仓库、日志或构建产物。

构建前执行 `node scripts/check-mac-release-credentials.mjs /path/to/sign_update`。它实际试签一个临时文件、检查 Developer ID 团队、只读访问 Apple 公证服务，并用已发布的 Sparkle 公钥验证样本。它**不提交公证，不发布**，也不把预检算作生产 DMG 验收。首次开通必须在目标 runner **不解锁个人 Mac** 的条件下跑预检和一次候选包全流程，才可以宣称无人值守通路已验收。

重复打开、Cmd+W、截图和辅助功能权限的验收仍需可用的图形会话，可由隔离的 GUI 测试机对同一签名候选包执行。签名/公证与 GUI 验收是两道独立门槛；两者通过后再推广自动更新源。Apple 时间戳服务超时不是钥匙串错误，重试正式签名，不能去掉正式包的时间戳。

缺少公证凭据时只能交付明确标注的本地测试包，不能宣称已完成正式外部分发。App 内账号通过系统浏览器登录 iTool；账号已登录与网关已连接分别显示，官方网关仍要求 Pro。Codex / Claude 等代理本身需要用户安装和登录，App 不打包这些代理的账号凭据。

## Windows 桌面端（未签名安装器与便携包）

Windows 当前按未签名方式发布，无需等待 Authenticode 证书。发布说明必须明确未签名及可能出现的“未知发布者”或 SmartScreen 提示；macOS 的 Developer ID 签名、公证和 Sparkle 签名要求保持不变。

1. `apps/windows/package.json` 与 CLI 版本保持一致，避免安装器显示版本与内置运行环境不一致。
2. 对已推送的发布 tag 运行 `gh workflow run windows.yml --ref cli-vX.Y.Z`，确认该次运行的提交与发布提交一致，全部 CI 步骤通过。
3. 自动更新或原生菜单改动必须在同一发布提交的 Windows workflow 中完成对应实际 E2E；打包 smoke 不能替代安装确认、校验失败保护、故障回滚、重试安装和身份/历史保留，也不能替代原生复制、剪切、粘贴、撤销。harness 失败时保留通过的具体场景，修复后重跑，不能将部分通过写成完整更新通过。
4. 按架构下载 `LinkShell-Windows-x64-unsigned`、`LinkShell-Windows-arm64-unsigned`；分别核对安装器 EXE、便携 ZIP 及各自的 `.sha256`，并核对 ZIP 中 `standalone.json`、`resources/app/package.json` 和内置 CLI 的版本。界面有改动时看一眼 `LinkShell-Windows-window-shots-<arch>` 的三张截图（深色、浅色、本机管理）：打包 smoke 真实启动了 Electron 窗口，但只检查 DOM，看不出排版。
5. 将每个通过验收的架构的四个文件与 macOS 制品一起通过 `scripts/windows-manifest.mjs` 生成签名清单，并由 `scripts/publish-desktop-release.py` 双传至 `desktop-vX.Y.Z` GitHub Release（`--latest=false`，带 APK 的移动版继续作为 latest）和阿里云 OSS（`downloads.itool.tech/linkshell/X.Y.Z/`），通过 ESA 全量下载校验后再激活 `latest-win-{x64,arm64}.json`。
6. 核对 ESA 与 GitHub 双端文件大小、摘要、签名及实际下载可用性后，清理本轮下载、解压及构建临时目录，保留最终制品与校验记录。原生 ARM64、手机真机与公网屏幕性能不属于 CI 构建或更新 E2E 证明。

Use Luma CLI 0.2.79 or newer. The independent Builder owns the ACR
registry host, namespace and push credentials; application manifests keep `build:`.
The Builder's GitHub credential must have access to this repository. Control's
saved Git Provider alone does not configure the independent Builder.
`--env` supplies runtime scoped secrets, not Docker build arguments.
On the first migration, review the workflow difference and pass
`--accept-workflow-change` explicitly for that deployment; it is not a CI default.
Existing applications keep their names, runtime nodes, routing and storage.
Source/CI changes do not migrate running images or historical rollback images;
that happens only in a subsequent authorized release.
