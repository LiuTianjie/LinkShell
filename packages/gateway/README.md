# @linkshell/gateway

LinkShell 网关：手机和电脑之间的中继。它用密钥认证两端，在允许互相访问的手机和电脑之间转发**端到端加密**的数据帧（网关读不了内容），并负责配对（二维码或 6 位配对码）。

官方网关（`gateway.itool.tech`）和自建网关运行的是同一份代码。区别只在配置：自建网关没有账号，靠配对；官方网关另外校验账号和 iTool 会员。

需要 Node.js 22.13 或更新版本（数据用 Node 自带的 SQLite 保存）。完整的自建步骤（HTTPS、反向代理、连接手机）见[部署指南](https://github.com/LiuTianjie/LinkShell/blob/main/docs/deploy.md)。

内置网页工作台的「我的电脑」使用网格卡片展示 CPU 与内存方点趋势。负载由 Host 0.4.83 或更新版本提供，通过现有加密连接读取，网关不解密这些数据。

## 屏幕与网关流量

Mac 屏幕视频轨道由 LinkShell.app 直接发送给原生 iOS 接收器或网页播放器；网关继续负责会话与信令，视频直连成功时不承载画面。Host 与客户端另有一条通用 WebRTC DataChannel，可承载端口预览及屏幕兼容字节流，不能用它的连通状态推断视频轨道状态。

视频优先直连，配置 TURN 后可经 TURN 中继。视频轨道建立失败时，兼容画面可通过端到端加密 RPC 走网关。中继带宽取决于实际码率、观看时长和并发数。详见[远程桌面架构](../../docs/v2/screen-realtime.md)。

## 运行

### 用 CLI

```bash
npm i -g linkshell-cli
linkshell gateway --port 8787 --daemon
linkshell gateway status
linkshell gateway stop
```

数据保存在 `~/.linkshell/relay.db`，日志在 `~/.linkshell/gateway.log`。

### 用 Docker

```bash
docker run -d --name linkshell-gateway --restart unless-stopped \
  -p 8787:8787 -v linkshell-gateway:/data \
  nickname4th/linkshell-gateway:latest
```

数据在容器里的 `/data/relay.db`，所以要挂载卷。镜像目前只有 `linux/amd64`。

从源码构建镜像：在仓库根目录运行 `docker compose up -d`。

### 从源码

```bash
pnpm install
pnpm --filter @linkshell/wire build
pnpm --filter @linkshell/gateway build
PORT=8787 RELAY_DATA_PATH=./data/relay.db node packages/gateway/dist/gateway/src/main.js

pnpm dev:gateway     # 开发：tsx 直接运行 src/main.ts
```

### 作为库

```ts
import { startGateway } from "@linkshell/gateway";

const gateway = await startGateway({ port: 8787, databasePath: "./relay.db" });
// gateway.port；结束时 await gateway.close()
```

`linkshell gateway` 就是这样启动它的。

## 环境变量

| 变量 | 默认值 | 说明 |
|------|--------|------|
| `PORT` | `8787` | 监听端口 |
| `LOG_LEVEL` | `info` | 日志级别：debug / info / warn / error |
| `RELAY_DATA_PATH` | `./data/relay.db` | 数据文件（SQLite）。Docker 镜像里是 `/data/relay.db` |
| `REQUIRE_NON_EMPTY_DB` | `false` | 设为 `true` / `1` 时，启动前若 `relay.db` 不存在或 `peers` 与 `links` 均为空则快速失败退出（防止误挂空卷导致全员解绑） |
| `EXPECTED_MIN_LINKS` | - | 可选非负整数；设置后启动前校验 `relay.db` 的 `links` 记录数不低于该值，否则快速失败退出 |
| `WEB_CLIENT_DIR` | 内置目录 | 覆盖 `/` 静态网页工作台目录：`off` / `false` 关闭 `/`（返回 404）；传入绝对路径则托管外部构建产物 |
| `LUMA_EYE_URL`、`LUMA_EYE_KEY` | - | 可选：向 `/config.js` 注入公开只写的 Luma Eye 采集配置；两项均合法时启用，否则关闭 |
| `LUMA_EYE_PROJECT` | `linkshell-desktop` | 可选：网页端上报使用的 Luma Eye 项目标识 |
| `TRUSTED_PROXIES` | 空 | 反向代理的 IP（网关看到的来源地址），逗号分隔；IPv4 可以写成网段，如 `172.16.0.0/12`。只有连接来自这些地址时才采信 `X-Forwarded-For`；留空则一律按直接连接的地址计算限流 |
| `WS_CONNECT_RATE_LIMIT_MAX` | `20` | 每个 IP 在一个时间窗口内允许的连接次数（本机回环地址不限） |
| `WS_CONNECT_RATE_LIMIT_WINDOW_MS` | `60000` | 上面的时间窗口 |
| `ITOOL_CORE_URL` | - | iTool 账号 API 地址。设置后优先用于账号与权益校验 |
| `ITOOL_CORE_ANON_KEY` | `itool-core` | iTool Core 的公开请求标识 |
| `ITOOL_CORE_BILLING_KEY` | - | 官方网关查询 LinkShell 权益的服务端密钥 |
| `SUPABASE_URL`、`SUPABASE_ANON_KEY` | - | 原有 Supabase 账号部署的兼容配置 |
| `AUTH_REQUIRED` | `false` | 设为 `true`：电脑必须登录账号并且订阅有效才能接入（手机不受影响） |
| `SUPABASE_SERVICE_ROLE_KEY` | - | Supabase 账号部署查询权益使用的服务端密钥 |
| `MEMBERSHIP_REVALIDATION_ENABLED` | `false` | 显式启用已连接电脑的周期权益复检、TURN 发证复检及有限故障宽限。默认保持原有仅连接时检查策略 |
| `MEMBERSHIP_FAILURE_GRACE_SECONDS` | `3600` | 启用复检时的故障宽限，单位秒，最小 `300`；不改变会员套餐和到期时间 |
| `TURN_SECRET`、`TURN_URLS` | - | 两个都设置后，给电脑签发 TURN 临时凭证，屏幕视频在直连不通时经这台 coturn 中继。`TURN_SECRET` 与 coturn 的 `static-auth-secret` 相同；`TURN_URLS` 是逗号分隔的 `stun:`/`turn:`/`turns:` 地址。部署见 `deploy/turn/` 和 docs/deploy.md |
| `TURN_TTL_SECONDS` | `28800` | TURN 凭证有效期（秒） |
| `TURN_MAX_KBPS` | `3000` | 经中继的画面码率上限，电脑端按它限制编码 |

自建网关一般只需要 `PORT` 和 `RELAY_DATA_PATH`。网关前面有反向代理时要留意连接限流按谁的地址算：

- 没有设置 `TRUSTED_PROXIES`：所有连接都算作来自代理的地址。代理在另一台机器或另一个容器里时，所有用户共用一份限额（每分钟 20 次连接）；代理在本机（`127.0.0.1`）时则完全不限流。
- 设置为代理的地址（代理在本机时是 `127.0.0.1,::1`）：按 `X-Forwarded-For` 里每个用户自己的地址分别限流。
- 代理在容器网络里、地址每次部署都会变：写成它所在的网段（如 `172.16.0.0/12`）。
- 前面有多层代理（CDN 再到 nginx）：每一层都要列出来。用户的地址取的是 `X-Forwarded-For` 里**从右往左第一个不属于代理的地址**：最左边那一段是调用方自己写的，不能信。
- 不确定代理的地址是什么：先不设置，看网关日志。收到带 `X-Forwarded-For` 却不在名单里的连接时，日志会写出它的地址（每个地址只说一次）。

### 带账号和订阅校验的部署

官方网关使用 iTool Core（`ITOOL_CORE_URL=https://api.itool.tech`），并通过 `ITOOL_CORE_BILLING_KEY` 查询 LinkShell 权益。配对模式可直接运行，无需账号变量。下面是已有 Supabase 账号部署的兼容配置。

官方网关是这样配置的（见仓库根目录的 `luma-gateway.yml`）：

```bash
AUTH_REQUIRED=true
SUPABASE_URL=https://<project>.supabase.co
SUPABASE_ANON_KEY=...
SUPABASE_SERVICE_ROLE_KEY=...
```

- 账号令牌通过所选账号后端的 `/auth/v1/user` 校验。
- 会员查的是 iTool 的 `itool_entitlement_for(uid, 'linkshell')`（service-role key）：`active` 为 true 才算有效。月度、年度会员都包含 LinkShell，在 https://www.itool.tech/zh/pro?from=linkshell 开通。
- 默认仍只在电脑连接时检查一次，查询失败时保持现有放行行为。仅更新代码不会主动复检或踢掉已有连接。
- 经单独启用 `MEMBERSHIP_REVALIDATION_ENABLED=true` 后，电脑连接时、每 5 分钟以及签发 TURN 凭证前检查权益；同账号查询合并，并缓存 1 分钟。已明确到期时断开官方网关连接。
- 启用复检后，查询失败时保留有限宽限：最近一次确认有效后的默认 60 分钟内可继续使用；网关启动后的前 60 分钟也允许首次查询故障。连续失败、重连或清理闲置缓存不会重置宽限；同一网关进程中已确认到期的账号不会因后续网络故障放行。网关重启会重新开始启动宽限，恢复查询后按真实权益处理。可用 `MEMBERSHIP_FAILURE_GRACE_SECONDS` 调整此窗口。
- `linkshell logout` 会请求解除电脑在网关上的账号绑定，并清除本地凭据。即使显式配置了官方网关地址，退出后的 Host 刷新或重启也不会自动恢复旧账号连接。离线时会显示远端解绑尚未确认；已有明确配对记录不随账号解绑删除。
- 旧 Host 不支持退出 RPC 时，CLI 用本机原有设备密钥短连网关解除绑定，既有 Host 连接被替换，会话进程不停止。旧网关也不支持机器解绑时，CLI 明确显示远端未确认，并不重新唤醒已被替换的旧 Host 连接；需升级网关或从账号设备列表移除离线电脑完成解绑。

启用复检前先保持开关关闭，验证现有客户端/Host 的正常登录与配对、权益接口的成功率和新旧版本退出兼容；之后再单独启用并观察。此前已签发的 TURN 凭据仍遵循原有效期，不因代码更新立即失效。

## 接口

| | 路径 | 说明 |
|------|------|------|
| `WS` | `/v2/connect` | 电脑（host）和手机 App 的连接 |
| `GET` | `/healthz` | 健康检查 |

`/` 提供新版网页客户端，`/assets/*` 提供静态资源，`/config.js` 返回公开部署配置。未配置 Supabase 时自动使用当前网关配对；官方配置启用账号入口。`WEB_PREVIEW_ORIGIN` 可指定独立端口预览来源。其他路径返回 404。

```bash
curl http://localhost:8787/healthz
# {
#   "ok": true, "version": "0.6.x", "relay": 2, "memoryMb": 61,
#   "uptimeSec": 3600, "peers": { "machines": 1, "devices": 1 },
#   "pollSessions": 0, "bufferedBytes": 0,
#   "rateLimitedCount": 0, "backpressureDrops": 0,
#   "db": { "peersCount": 4, "pairedLinksCount": 2, "walBytes": 0 },
#   "turnEnabled": true, "authRequired": true, "webClientMode": "bundled"
# }
```

保留原有 `{ ok, version, relay, memoryMb }` 探针字段（`relay` 为当前在线连接总数，`memoryMb` 为进程 RSS 内存），并附带运维指标：进程运行秒数 `uptimeSec`、按角色拆分的在线对端 `peers`、长轮询会话 `pollSessions`、发送缓冲字节 `bufferedBytes`、限流与背压丢弃计数 `rateLimitedCount` / `backpressureDrops`、SQLite 计数与 WAL 体积 `db`、以及 `turnEnabled` / `authRequired` / `webClientMode`。

## 数据文件

全部数据就是一个 SQLite 文件：每台电脑、每台手机的公钥、名称和所属账号，以及哪台手机和哪台电脑配对。没有任何会话内容。

**这个文件丢了，所有手机都要重新配对。** 迁移或升级时带上它（Docker 就是保留那个卷）；备份时连同旁边的 `-wal`、`-shm` 文件一起，或者先停掉网关。

## 从 0.5.x 升级

0.6.0 去掉了 1.x 的那一半，只保留中继：

- 1.x 的接口没有了：`/ws`、`/pairings*`、`/sessions*`、`/tunnel/*`，以及根路径上的网页控制台。1.x 的 App 和 `linkshell start` 不能再连接这个网关。
- 这些环境变量不再读取，可以删掉：`PAIRING_TTL_MS`、`PAIRING_RATE_LIMIT_*`、`CLAIM_FAILURE_RATE_LIMIT_*`、`SUPABASE_GATEWAY_TOKEN_TABLE`、`SUPABASE_GATEWAY_PAIRING_TABLE`、`SUPABASE_STATE_TIMEOUT_MS`、`WEB_DIST`。
- 数据文件和格式没有变：沿用原来的 `relay.db`（Docker 沿用原来的卷），已配对的手机不用重新配对。2.x 的 CLI 和 App 不需要任何改动。
- 作为库使用时：`@linkshell/gateway/embedded` 的 `startEmbeddedGateway` 换成 `startGateway`；`@linkshell/gateway-v2` 已并入本包，不再单独发布。

## 代码入口

1. `src/relay.ts`：`Gateway`，认证、路由、配对、背压
2. `src/store.ts`：SQLite 里的两张表（`peers`、`links`）
3. `src/serve.ts`：`startGateway`，HTTP 服务、`/healthz`、连接限流
4. `src/main.ts`：可执行入口，读环境变量后调用 `startGateway`
5. `src/accounts.ts`、`src/subscription.ts`：账号令牌和订阅

`/v2/connect` 这个路径和 `store.ts` 里的表结构不能改：已安装的每一台电脑和手机都依赖它们。

## License

MIT
