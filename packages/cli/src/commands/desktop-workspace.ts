import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { lstat, readFile, realpath } from "node:fs/promises";
import { extname, isAbsolute, join, sep } from "node:path";
import { homedir, uptime } from "node:os";
import type { Readable } from "node:stream";
import type { Socket } from "node:net";
import WebSocket, { WebSocketServer } from "ws";
import { localWebSocket } from "@linkshell/host/local-transport";
import { hostPaths } from "@linkshell/host/core";
import { gatewayStatusSchema, isMethodName, machineInfoSchema, type GatewayStatus, type MachineEntry, type MachineInfo } from "@linkshell/wire";
import { ACCOUNT_ANON_KEY, ACCOUNT_URL, drainAccountRefreshOnExit, getValidToken, loadAuth } from "../auth.js";
import { cachedMembership, cacheMembership } from "../pro-membership.js";
import { standaloneBundle } from "../utils/standalone.js";
import { lanEntry } from "../utils/lan-gateway.js";
import { fetchProMembership, fetchReferralSummary, MembershipError } from "../../../client-core/src/pro-membership.js";
import type { Locale } from "../../../client-core/src/i18n.js";
import { runLogin, type LoginResult } from "./login.js";
import { loginWithOAuth, loginWithPassword, openInBrowser } from "./sign-in.js";
import { LoginError } from "./login-error.js";
import { runLogout } from "./logout.js";
import { appendHostDiagnosticLog, findRecentMacCrashReport, isHostStarting } from "../utils/daemon.js";
import { parsePid } from "../utils/pid.js";
import { followAccountGateway, normalizeHostMode, readHostConfig, refreshGateway, resolveHostMode, restartHost, silenceSqliteWarning, startHost, type HostModeStatus } from "./host.js";
import { DesktopClientState, validStorageKey } from "./desktop-workspace-state.js";
import { HostControlWatcher, type HostLiveState } from "./desktop-host-watcher.js";
import { HostSelfHealer } from "./desktop-host-healer.js";
import { readHostLogTail, streamHostLog } from "./desktop-log-stream.js";

const MAX_REQUEST_BYTES = 1024 * 1024;
const MAX_PROXY_BYTES = 40 * 1024 * 1024;
export const ELECTRON_WORKSPACE_ORIGIN = "linkshell-app://workspace";
const WS_TICKET_TTL_MS = 30_000;
const MAX_WS_TICKETS = 64;
const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8", ".svg": "image/svg+xml", ".png": "image/png",
  ".jpg": "image/jpeg", ".webp": "image/webp", ".ico": "image/x-icon",
  ".woff": "font/woff", ".woff2": "font/woff2", ".json": "application/json",
};

interface LocalComputer {
  key: "desktop:local";
  gateway: "desktop:local";
  machine: MachineEntry;
  relayId?: string;
}

export interface DesktopWorkspace {
  url: string;
  stop(): Promise<void>;
}

class HttpError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

function json(response: ServerResponse, status: number, value: unknown): void {
  if (response.destroyed || response.writableEnded) return;
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store", "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer", "x-frame-options": "DENY",
  });
  response.end(JSON.stringify(value));
}

async function body(request: IncomingMessage): Promise<Record<string, unknown>> {
  if (request.headers["content-type"]?.split(";")[0]?.trim() !== "application/json") {
    throw new HttpError(415, "请求需要使用 JSON 格式");
  }
  if (Number(request.headers["content-length"]) > MAX_REQUEST_BYTES) throw new HttpError(413, "偏好内容过长");
  let length = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of request) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    length += bytes.length;
    if (length > MAX_REQUEST_BYTES) throw new HttpError(413, "偏好内容过长");
    chunks.push(bytes);
  }
  try {
    const value: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
  } catch { /* Request contents may contain private drafts; never echo them. */ }
  throw new HttpError(400, "无效的 JSON 请求");
}

/** POST bodies that may be empty: an empty body is `{}` (what older pages send). */
async function optionalBody(request: IncomingMessage): Promise<Record<string, unknown>> {
  if (request.headers["content-type"] === undefined && !Number(request.headers["content-length"] ?? 0) && !request.headers["transfer-encoding"]) {
    request.resume();
    return {};
  }
  return body(request);
}

type LoginMethod = "web" | "password" | "github" | "google";
const LOGIN_METHODS: readonly LoginMethod[] = ["web", "password", "github", "google"];

interface LoginRequest { method: LoginMethod; email?: string; password?: string }

function loginRequest(input: Record<string, unknown>): LoginRequest {
  const method = input.method ?? "web";
  if (typeof method !== "string" || !LOGIN_METHODS.includes(method as LoginMethod)) throw new HttpError(400, "不支持的登录方式");
  if (method !== "password") return { method: method as LoginMethod };
  const { email, password } = input;
  if (typeof email !== "string" || typeof password !== "string" || !email.trim() || !password) throw new HttpError(400, "请输入邮箱和密码。");
  if (email.length > 320 || password.length > 1024) throw new HttpError(400, "登录信息过长，请检查邮箱和密码");
  return { method: "password", email, password };
}

interface PendingLogin {
  method: LoginMethod;
  abort: AbortController;
  result: Promise<LoginResult | null>;
  /** The provider's authorize URL, once the loopback is listening (GitHub / Google only). */
  url?: string;
}

interface AssetStore {
  get(urlPath: string): Promise<Buffer | undefined>;
}

async function openAssetStore(directory: string): Promise<AssetStore> {
  if (!isAbsolute(directory)) throw new Error("桌面工作台资源目录必须使用绝对路径");
  const root = await realpath(directory);
  const rootPrefix = root.endsWith(sep) ? root : `${root}${sep}`;
  const indexStat = await lstat(join(root, "index.html")).catch(() => undefined);
  if (!indexStat || !indexStat.isFile() || indexStat.isSymbolicLink()) {
    throw new Error("桌面工作台资源缺失，请重新安装 LinkShell");
  }
  const cache = new Map<string, Buffer>();
  const inflight = new Map<string, Promise<Buffer | undefined>>();

  const loadOne = async (urlPath: string): Promise<Buffer | undefined> => {
    if (!urlPath.startsWith("/") || urlPath.length > 512 || urlPath.includes("\0") || urlPath.includes("\\")) {
      return undefined;
    }
    const segments = urlPath.slice(1).split("/");
    if (segments.length === 0) return undefined;
    for (const seg of segments) {
      if (!seg || seg === "." || seg === ".." || seg.includes("/") || seg.includes("\\")) {
        return undefined;
      }
    }
    let current = root;
    for (let i = 0; i < segments.length - 1; i++) {
      current = join(current, segments[i]!);
      if (!current.startsWith(rootPrefix)) return undefined;
      const dirStat = await lstat(current).catch(() => undefined);
      if (!dirStat || !dirStat.isDirectory() || dirStat.isSymbolicLink()) return undefined;
    }
    const target = join(current, segments[segments.length - 1]!);
    if (!target.startsWith(rootPrefix)) return undefined;
    const fileStat = await lstat(target).catch(() => undefined);
    if (!fileStat || !fileStat.isFile() || fileStat.isSymbolicLink()) return undefined;
    const realTarget = await realpath(target).catch(() => undefined);
    if (!realTarget || !realTarget.startsWith(rootPrefix)) return undefined;
    const buf = await readFile(realTarget);
    cache.set(urlPath, buf);
    return buf;
  };

  return {
    get(urlPath: string): Promise<Buffer | undefined> {
      const hit = cache.get(urlPath);
      if (hit !== undefined) return Promise.resolve(hit);
      const pending = inflight.get(urlPath);
      if (pending) return pending;
      const loading = loadOne(urlPath).finally(() => {
        if (inflight.get(urlPath) === loading) inflight.delete(urlPath);
      });
      inflight.set(urlPath, loading);
      return loading;
    },
  };
}

/**
 * Read-only fallback for the local Host's public signing ID (`identity.json`).
 * Keeps `localComputer.relayId` populated even before `gateway.status` or `machine.info` answers.
 */
function readDiskIdentityId(home: string): string | undefined {
  try {
    const parsed = JSON.parse(readFileSync(join(home, "identity.json"), "utf8")) as { id?: unknown };
    if (typeof parsed.id === "string") {
      const trimmed = parsed.id.trim();
      if (trimmed.length > 0 && trimmed.length <= 128) return trimmed;
    }
  } catch {
    // Fresh home before first Host startup: never create or mutate identity.json here.
  }
  return undefined;
}

async function localComputer(
  target: string,
  upstreams: Set<WebSocket>,
  home: string,
  timeouts: { handshakeMs: number; finishMs: number } = { handshakeMs: 1_500, finishMs: 2_500 },
): Promise<LocalComputer | undefined> {
  // Query the existing socket directly: discovering this computer never starts a host.
  return new Promise((resolve) => {
    const client = localWebSocket(target, timeouts.handshakeMs, { maxPayload: MAX_PROXY_BYTES });
    upstreams.add(client);
    let computer: LocalComputer | undefined;
    let gatewayRead = false;
    let relayId: string | undefined;
    let machineRelayId: string | undefined;
    let settled = false;
    const withRelayId = (result: LocalComputer | undefined): LocalComputer | undefined => {
      if (!result) return undefined;
      const resolvedRelayId = relayId ?? machineRelayId ?? readDiskIdentityId(home);
      return resolvedRelayId ? { ...result, relayId: resolvedRelayId } : result;
    };
    const finish = (result = computer) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      resolve(withRelayId(result));
      client.terminate();
    };
    const timeout = setTimeout(() => finish(), timeouts.finishMs);
    client.on("error", () => finish());
    client.on("close", () => {
      upstreams.delete(client);
      if (!settled) {
        settled = true;
        clearTimeout(timeout);
        resolve(withRelayId(computer));
      }
    });
    client.on("open", () => {
      client.send(JSON.stringify({ jsonrpc: "2.0", id: "desktop-info", method: "machine.info", params: {} }));
      // The gateway identifies this host by its signing key, not machine.info's local UUID.
      client.send(JSON.stringify({ jsonrpc: "2.0", id: "desktop-gateway", method: "gateway.status", params: {} }));
    });
    client.on("message", (raw) => {
      try {
        const response: unknown = JSON.parse(raw.toString());
        if (!response || typeof response !== "object" || !("id" in response)) return;
        if (response.id === "desktop-gateway") {
          const gateway = gatewayStatusSchema.safeParse("result" in response ? response.result : undefined);
          relayId = gateway.success ? gateway.data.machine?.id : undefined;
          gatewayRead = true;
          if (computer) finish();
          return;
        }
        if (response.id !== "desktop-info") return;
        const parsed = machineInfoSchema.safeParse("result" in response ? response.result : undefined);
        if (!parsed.success) { finish(); return; }
        const info = parsed.data;
        machineRelayId = info.relayMachineId;
        computer = {
          key: "desktop:local", gateway: "desktop:local",
          machine: {
            id: info.machineId, name: info.naming ? info.hostname : info.hostname.replace(/\.local$/, ""), platform: info.platform,
            ...(info.naming?.configured ? { namingConfigured: true } : {}),
            // Local transport uses the host's Unix socket or Windows named pipe.
            signKey: "", boxKey: "", online: true, via: "paired",
          },
        };
        if (gatewayRead) finish();
      } catch { finish(); }
    });
  });
}

async function account(signal: AbortSignal): Promise<{ userId?: string; email?: string; accessToken?: string }> {
  const before = loadAuth()?.userId;
  const accessToken = await getValidToken({ signal });
  const current = loadAuth();
  if (!current?.userId) {
    // The refresh found the session ended on the server: the host leaves the account now too.
    if (before) await accountChanged();
    return {};
  }
  return {
    userId: current.userId, email: current.email,
    ...(accessToken && current.accessToken === accessToken ? { accessToken } : {}),
  };
}

/** The running host follows a login or logout made here at once, as one made in the app does. */
async function accountChanged(plan?: "pro" | "free" | "unknown", options?: { startIfStopped?: boolean }): Promise<void> {
  try {
    if (plan && await followAccountGateway(plan, options)) return;
    await refreshGateway(5_000);
  } catch { /* The account itself changed; the host catches up on its next refresh. */ }
}

function proxyHost(
  client: WebSocket,
  target: string,
  upstreams: Set<WebSocket>,
  onHostDialFailed?: () => void,
): void {
  const host = localWebSocket(target, 3_000, { maxPayload: MAX_PROXY_BYTES });
  upstreams.add(host);
  let hostOpened = false;
  let pending: { text: string; bytes: number }[] = [];
  let pendingBytes = 0;
  const fail = (code: number, reason: string) => {
    if (client.readyState === WebSocket.OPEN) client.close(code, reason);
    host.terminate();
    pending = [];
    pendingBytes = 0;
  };
  const forward = (text: string, bytes: number) => {
    if (host.bufferedAmount + bytes > MAX_PROXY_BYTES) {
      fail(1013, "连接繁忙，请重试");
    } else host.send(text, (error) => { if (error) fail(1011, "本机连接已断开"); });
  };
  client.on("message", (raw, binary) => {
    if (binary) { fail(1008, "不支持此消息格式"); return; }
    const byteLength = Array.isArray(raw) ? raw.reduce((sum, part) => sum + part.length, 0) : raw.byteLength;
    if (byteLength === 0 || byteLength > MAX_PROXY_BYTES) {
      fail(byteLength === 0 ? 1008 : 1009, byteLength === 0 ? "无效的 RPC 请求" : "请求内容过长");
      return;
    }
    const text = raw.toString();
    let parsed: unknown;
    try { parsed = JSON.parse(text); }
    catch { fail(1008, "无效的 RPC 请求"); return; }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      fail(1008, "无效的 RPC 请求"); return;
    }
    const { jsonrpc, method, id } = parsed as { jsonrpc?: unknown; method?: unknown; id?: unknown };
    if (
      jsonrpc !== "2.0" ||
      typeof method !== "string" ||
      (id !== undefined && typeof id !== "string" && typeof id !== "number")
    ) {
      fail(1008, "无效的 RPC 请求"); return;
    }
    // Unix clients include privileged native-agent shims; this browser is only a normal client
    // (plus `desktop.openPath`, which is local-only and enforces explicit app targets on the host).
    const allowedNotification = method === "$/cancelRequest" && id === undefined;
    if (!allowedNotification && ((method.startsWith("desktop.") && method !== "desktop.openPath") || !isMethodName(method))) {
      if (id !== undefined && client.readyState === WebSocket.OPEN) {
        client.send(JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32601, message: "不支持此操作" } }));
      }
      return;
    }
    if (host.readyState === WebSocket.CONNECTING) {
      pendingBytes += byteLength;
      if (pendingBytes > MAX_PROXY_BYTES) { fail(1013, "连接繁忙，请重试"); return; }
      pending.push({ text, bytes: byteLength });
    } else if (host.readyState === WebSocket.OPEN) forward(text, byteLength);
  });
  host.on("open", () => {
    hostOpened = true;
    if (client.readyState !== WebSocket.OPEN) { host.terminate(); return; }
    for (const entry of pending) {
      if (host.readyState !== WebSocket.OPEN) break;
      forward(entry.text, entry.bytes);
    }
    pending = [];
    pendingBytes = 0;
  });
  host.on("message", (data, binary) => {
    if (client.readyState !== WebSocket.OPEN) return;
    const size = Array.isArray(data) ? data.reduce((total, part) => total + part.length, 0) : data.byteLength;
    if (client.bufferedAmount + size > MAX_PROXY_BYTES) { fail(1013, "连接繁忙，请重试"); return; }
    client.send(data, { binary }, (error) => { if (error) host.terminate(); });
  });
  host.on("error", () => {
    if (!hostOpened) onHostDialFailed?.();
    fail(1013, "本机服务未运行，请在本机服务中启动");
  });
  host.on("close", () => {
    upstreams.delete(host);
    pending = [];
    if (client.readyState === WebSocket.OPEN) client.close(1013, "本机服务已断开");
  });
  client.on("error", () => host.terminate());
  client.on("close", () => { pending = []; host.terminate(); });
}

interface HostSnapshotLive {
  machine: MachineInfo;
  gateway: GatewayStatus;
  accessPassword?: boolean;
}

/** Read-only PID check scoped to `home`: never mutates files in the state directory. */
function readHomeHostPid(home: string): number | null {
  try {
    const file = join(home, "host.pid");
    if (!existsSync(file)) return null;
    const pid = parsePid(readFileSync(file, "utf8"));
    if (pid === null) return null;
    if (statSync(file).mtimeMs < Date.now() - uptime() * 1000 - 60_000) return null;
    process.kill(pid, 0);
    return pid;
  } catch {
    return null;
  }
}

function readHomeHostOwner(home: string, pid: number): string | undefined {
  try {
    const saved = JSON.parse(readFileSync(join(home, "host-launch.json"), "utf8")) as { pid?: number; appBundle?: string };
    return saved.pid === pid && typeof saved.appBundle === "string" ? saved.appBundle : undefined;
  } catch {
    return undefined;
  }
}

async function hostSnapshotRpc(
  target: string,
  upstreams: Set<WebSocket>,
  timeouts: { handshakeMs: number; finishMs: number } = { handshakeMs: 1_500, finishMs: 5_000 },
): Promise<HostSnapshotLive | undefined> {
  return new Promise((resolve) => {
    const client = localWebSocket(target, timeouts.handshakeMs, { maxPayload: MAX_PROXY_BYTES });
    upstreams.add(client);
    let machine: MachineInfo | undefined;
    let gateway: GatewayStatus | undefined;
    let accessPassword: boolean | undefined;
    let accessDone = false;
    let settled = false;
    const finish = (result?: HostSnapshotLive) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      resolve(result);
      client.terminate();
    };
    const maybeDone = () => {
      if (machine && gateway && accessDone) finish({ machine, gateway, accessPassword });
    };
    const timeout = setTimeout(() => {
      finish(machine && gateway ? { machine, gateway, accessPassword } : undefined);
    }, timeouts.finishMs);
    client.on("error", () => finish(undefined));
    client.on("close", () => {
      upstreams.delete(client);
      if (!settled) finish(machine && gateway ? { machine, gateway, accessPassword } : undefined);
    });
    client.on("open", () => {
      client.send(JSON.stringify({ jsonrpc: "2.0", id: "snap-info", method: "machine.info", params: {} }));
      client.send(JSON.stringify({ jsonrpc: "2.0", id: "snap-gateway", method: "gateway.status", params: {} }));
      client.send(JSON.stringify({ jsonrpc: "2.0", id: "snap-access", method: "access.status", params: {} }));
    });
    client.on("message", (raw) => {
      try {
        const response: unknown = JSON.parse(raw.toString());
        if (!response || typeof response !== "object" || !("id" in response)) return;
        const payload = "result" in response ? response.result : undefined;
        if (response.id === "snap-info") {
          const parsed = machineInfoSchema.safeParse(payload);
          if (!parsed.success) { finish(undefined); return; }
          machine = parsed.data;
          maybeDone();
        } else if (response.id === "snap-gateway") {
          const parsed = gatewayStatusSchema.safeParse(payload);
          if (!parsed.success) { finish(undefined); return; }
          gateway = parsed.data;
          maybeDone();
        } else if (response.id === "snap-access") {
          if (payload && typeof payload === "object" && typeof (payload as { password?: unknown }).password === "boolean") {
            accessPassword = (payload as { password: boolean }).password;
          }
          accessDone = true;
          maybeDone();
        }
      } catch {
        finish(undefined);
      }
    });
  });
}

function localComputerFromLive(live: HostLiveState | undefined, home: string): LocalComputer | undefined {
  if (!live) return undefined;
  const info = live.machine;
  const relayId = info.relayMachineId ?? live.gateway.machine?.id ?? readDiskIdentityId(home);
  return {
    key: "desktop:local",
    gateway: "desktop:local",
    machine: {
      id: info.machineId,
      name: info.naming ? info.hostname : info.hostname.replace(/\.local$/, ""),
      platform: info.platform,
      ...(info.naming?.configured ? { namingConfigured: true } : {}),
      signKey: "",
      boxKey: "",
      online: true,
      via: "paired",
    },
    ...(relayId ? { relayId } : {}),
  };
}

const HOST_MODE_REUSE_MS = 1_000;
const hostModeQueries = new Map<string, { query: Promise<HostModeStatus>; settledAt?: number }>();

/**
 * Snapshots asked for within a second of each other (a launch asks for several) share one service-manager query.
 * An action can change the answer, so it forgets the last one (`forgetHostMode`).
 */
function currentHostMode(home: string): Promise<HostModeStatus> {
  const last = hostModeQueries.get(home);
  if (last && (last.settledAt === undefined || Date.now() - last.settledAt < HOST_MODE_REUSE_MS)) return last.query;
  const entry: { query: Promise<HostModeStatus>; settledAt?: number } = {
    query: Promise.resolve(resolveHostMode(home))
      .catch(() => ({ hostMode: "app" as const, serviceInstalled: false, serviceRunning: false }))
      .finally(() => { entry.settledAt = Date.now(); }),
  };
  hostModeQueries.set(home, entry);
  return entry.query;
}

function forgetHostMode(home: string): void {
  hostModeQueries.delete(home);
}

async function workspaceSnapshot(
  home: string,
  hostSocket: string,
  upstreams: Set<WebSocket>,
  version: string,
  revision: number,
  cachedLive?: HostLiveState | null,
) {
  let executable = process.argv[1] ?? "";
  try { if (executable) executable = realpathSync(executable); } catch { /* Retain launch path. */ }
  const auth = loadAuth();
  const account = auth?.userId
    ? { state: "signed-in" as const, email: auth.email, userId: auth.userId, ...cachedMembership(auth.userId, home) }
    : { state: "signed-out" as const };
  const pid = readHomeHostPid(home);
  const appBundle = standaloneBundle();
  const source = appBundle ? "standalone" : executable.includes(`${sep}Cellar${sep}linkshell${sep}`) ? "homebrew" : "npm";
  const hostOwner = pid ? readHomeHostOwner(home, pid) ?? "external" : "none";
  const [live, modeStatus] = await Promise.all([
    cachedLive === null ? Promise.resolve(undefined) : (cachedLive ? Promise.resolve(cachedLive) : hostSnapshotRpc(hostSocket, upstreams)),
    typeof resolveHostMode === "function"
      ? currentHostMode(home)
      : Promise.resolve({ hostMode: "app" as const, serviceInstalled: false, serviceRunning: false }),
  ]);
  let password = live?.accessPassword;
  if (typeof password !== "boolean") {
    try {
      const { AccessControl } = await import("@linkshell/host/core");
      password = new AccessControl(home).enabled;
    } catch {
      password = false;
    }
  }
  const lan = lanEntry(home);
  const base = {
    schema: 1 as const,
    revision,
    cliVersion: version,
    home,
    source,
    executable,
    hostOwner,
    appBundle,
    hostMode: modeStatus.hostMode,
    serviceInstalled: modeStatus.serviceInstalled,
    serviceRunning: modeStatus.serviceRunning,
    account,
    access: { password },
    ...(lan ? { lan } : {}),
  };
  if (live) {
    return { ...base, status: "running" as const, machine: live.machine, gateway: live.gateway };
  }
  if (pid) {
    return { ...base, status: isHostStarting(home, { expectedPid: pid }) ? ("starting" as const) : ("unreachable" as const) };
  }
  return { ...base, status: isHostStarting(home) ? ("starting" as const) : ("stopped" as const) };
}

/** A capability-protected UI server owned by the native application's lifetime. */
export async function startDesktopWorkspace(options: {
  assets: string;
  home?: string;
  hostSocket?: string;
  version?: string;
  autoHeal?: boolean;
}): Promise<DesktopWorkspace> {
  silenceSqliteWarning();
  const home = options.home ?? process.env.LINKSHELL_HOME ?? join(homedir(), ".linkshell");
  const version = options.version ?? "";
  // A standalone app's host reads the login shell's environment before it answers (half a second, up to 8 s on a
  // heavy profile). When this launch is the one that starts the host, read it here while the window loads: the
  // startup action spawns the host at once and passes it on its stdin. Memory only: it carries the user's API keys.
  let loginShellEnv: Promise<NodeJS.ProcessEnv | undefined> | undefined;
  if (options.hostSocket === undefined && process.platform === "darwin" && process.env.LINKSHELL_APP_BUNDLE &&
      !existsSync(join(home, "host.pid")) && normalizeHostMode(readHostConfig(home).hostMode) !== "service") {
    loginShellEnv = import("@linkshell/host/shell-env")
      // Unreadable, it is what the host would have ended with too (common install paths), after the same budget.
      .then(({ resolveLoginShellEnv }) => resolveLoginShellEnv(undefined, (message) => appendHostDiagnosticLog(home, message)))
      .catch(() => undefined);
  }
  // Not the host module itself: loading it takes longer than everything else before the window's first page.
  const [assets, state] = await Promise.all([
    openAssetStore(options.assets),
    DesktopClientState.open(home),
  ]);
  const paths = hostPaths(home);
  const hostSocket = options.hostSocket ?? paths.hostSocket;
  const autoHealEnabled = options.autoHeal ?? options.hostSocket === undefined;
  const capability = randomBytes(32).toString("base64url");
  const secret = Buffer.from(capability);
  const hasToken = (value: string | undefined): boolean => {
    const supplied = Buffer.from(value ?? "");
    return supplied.length === secret.length && timingSafeEqual(supplied, secret);
  };
  let workspaceOrigin = "";
  let workspaceHost = "";
  let previewOrigin = "";
  let previewHost = "";
  let login: PendingLogin | undefined;
  let stopping: Promise<void> | undefined;
  const peers = new WebSocketServer({ noServer: true, perMessageDeflate: false, maxPayload: MAX_PROXY_BYTES });
  const upstreams = new Set<WebSocket>();
  const sockets = new Set<Socket>();
  const sseClients = new Set<ServerResponse>();
  const accountAbort = new AbortController();
  let snapshotRevision = 0;
  const nextRevision = () => ++snapshotRevision;
  const wsTickets = new Map<string, number>();

  const isAllowedOrigin = (origin: string | undefined): boolean =>
    origin === workspaceOrigin || origin === ELECTRON_WORKSPACE_ORIGIN;

  const pruneWsTickets = (now = Date.now()) => {
    for (const [ticket, expiresAt] of wsTickets) {
      if (expiresAt <= now) wsTickets.delete(ticket);
    }
  };

  const issueWsTicket = (): { ticket: string; expiresAt: number; wsUrl: string } => {
    const now = Date.now();
    pruneWsTickets(now);
    while (wsTickets.size >= MAX_WS_TICKETS) {
      const oldest = wsTickets.keys().next().value;
      if (oldest === undefined) break;
      wsTickets.delete(oldest);
    }
    const ticket = randomBytes(32).toString("base64url");
    const expiresAt = now + WS_TICKET_TTL_MS;
    wsTickets.set(ticket, expiresAt);
    return {
      ticket,
      expiresAt,
      wsUrl: `${workspaceOrigin.replace(/^http:/, "ws:")}/desktop/host?ticket=${ticket}`,
    };
  };

  const consumeWsTicket = (supplied: string | undefined): boolean => {
    if (!supplied) return false;
    const now = Date.now();
    pruneWsTickets(now);
    const suppliedBuf = Buffer.from(supplied);
    for (const [ticket, expiresAt] of wsTickets) {
      const ticketBuf = Buffer.from(ticket);
      if (ticketBuf.length === suppliedBuf.length && timingSafeEqual(ticketBuf, suppliedBuf)) {
        wsTickets.delete(ticket);
        return expiresAt > now;
      }
    }
    return false;
  };

  const broadcastEvent = (event: string, data: unknown) => {
    if (sseClients.size === 0) return;
    const frame = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const client of sseClients) {
      if (client.destroyed || client.writableEnded) {
        sseClients.delete(client);
        continue;
      }
      client.write(frame);
    }
  };

  let statePushTimer: ReturnType<typeof setTimeout> | undefined;
  let pendingLivePush: HostLiveState | null | undefined;
  const pushStateNow = async (liveOverride?: HostLiveState | null) => {
    if (sseClients.size === 0) return;
    const rev = nextRevision();
    const live = liveOverride === undefined ? hostWatcher.currentLive() : liveOverride;
    const snap = await workspaceSnapshot(home, hostSocket, upstreams, version, rev, live);
    broadcastEvent("snapshot", snap);
    broadcastEvent("local", { revision: rev, computer: localComputerFromLive(live ?? undefined, home) ?? null });
  };
  const scheduleStatePush = (live: HostLiveState | undefined) => {
    if (sseClients.size === 0) return;
    pendingLivePush = live ?? null;
    clearTimeout(statePushTimer);
    statePushTimer = setTimeout(() => {
      statePushTimer = undefined;
      const next = pendingLivePush;
      pendingLivePush = undefined;
      void pushStateNow(next);
    }, 20);
  };

  const hasActiveUpdateOrTakeover = (): boolean => {
    if (existsSync(join(home, "desktop-update.json"))) return true;
    const lockFile = join(home, "takeover.lock");
    if (!existsSync(lockFile)) return false;
    try {
      const parsed = JSON.parse(readFileSync(lockFile, "utf8")) as { pid?: unknown };
      if (typeof parsed.pid === "number" && Number.isSafeInteger(parsed.pid) && parsed.pid > 0) {
        try {
          process.kill(parsed.pid, 0);
          return true;
        } catch (error) {
          return (error as NodeJS.ErrnoException).code === "EPERM";
        }
      }
    } catch {
      return false;
    }
    return false;
  };

  let hostWatcher!: HostControlWatcher;
  const hostHealer = autoHealEnabled
    ? new HostSelfHealer({
        isConnected: () => hostWatcher.isConnected,
        isHostStarting: () => isHostStarting(home),
        hasUpdateOrTakeoverInProgress: hasActiveUpdateOrTakeover,
        isHostAlive: () => readHomeHostPid(home) !== null,
        probeHostLive: async () => Boolean(await hostSnapshotRpc(hostSocket, upstreams)),
        requestFullDbCheck: () => {
          try {
            mkdirSync(paths.runDir, { recursive: true, mode: 0o700 });
            writeFileSync(join(paths.runDir, "db-full-check.flag"), `${new Date().toISOString()}\n`, { mode: 0o600 });
          } catch {
            // Best-effort escalation flag.
          }
        },
        recoverHost: async (kind) => {
          if (kind === "wedged") {
            await restartHost();
          } else {
            const { reapOrphans } = await import("@linkshell/host/core");
            await reapOrphans(paths.runDir, (msg) => appendHostDiagnosticLog(home, msg)).catch(() => undefined);
            await startHost();
          }
        },
        onRecovered: () => {
          hostWatcher.nudge(true);
          void pushStateNow();
        },
        log: (msg) => appendHostDiagnosticLog(home, msg),
      })
    : undefined;

  hostWatcher = new HostControlWatcher(hostSocket, upstreams, {
    onStateChange: () => scheduleStatePush(hostWatcher.currentLive()),
    onPairingDone: (device) => broadcastEvent("pairing.done", { device }),
    onOnline: () => hostHealer?.onHostOnline(),
    onDisconnect: ({ reason }) => {
      const pid = readHomeHostPid(home);
      const pidAlive = Boolean(pid);
      const crash = !pidAlive ? findRecentMacCrashReport() : undefined;
      const detail = pidAlive
        ? `pid=${pid} pidAlive=true (host event loop may be stalled)`
        : `pidAlive=false${crash ? ` crashReport=${crash.file}${crash.summary ? ` [${crash.summary}]` : ""}` : ""}`;
      appendHostDiagnosticLog(home, `[watcher] local host disconnected unexpectedly (reason=${reason}, ${detail})`);
      hostHealer?.onUnexpectedDisconnect(reason);
    },
  });

  const sseKeepalive = setInterval(() => {
    for (const client of sseClients) {
      if (client.destroyed || client.writableEnded) {
        sseClients.delete(client);
        continue;
      }
      client.write(": keepalive\n\n");
    }
  }, 25_000);
  sseKeepalive.unref();

  const startLogin = (request: LoginRequest): PendingLogin => {
    // One sign-in at a time: choosing another way ends the one still waiting on the browser.
    login?.abort.abort();
    const abort = new AbortController();
    const pending: PendingLogin = { method: request.method, abort, result: Promise.resolve(null) };
    const signal = abort.signal;
    broadcastEvent("login", { state: "pending", method: request.method });
    pending.result = (request.method === "web" ? runLogin({ signal })
      : request.method === "password" ? loginWithPassword({ email: request.email!, password: request.password!, signal })
      : loginWithOAuth({
          provider: request.method,
          signal,
          open: (url) => {
            pending.url = url;
            openInBrowser(url);
            broadcastEvent("login", { state: "authorize", method: request.method, url });
          },
        }))
      .finally(() => { if (login === pending) login = undefined; });
    login = pending;
    return pending;
  };

  const serve = async (request: IncomingMessage, response: ServerResponse) => {
    const host = request.headers.host;
    if (host !== workspaceHost && host !== previewHost) throw new HttpError(403, "来源不受信任");
    if (!request.url?.startsWith("/") || request.url.startsWith("//")) throw new HttpError(400, "无效的请求地址");
    const url = new URL(request.url, workspaceOrigin);
    const path = url.pathname;
    if (host === previewHost) {
      // A preview service worker can only ever own this other origin and /preview/ scope.
      if (!path.startsWith("/preview/")) throw new HttpError(404, "未找到资源");
    } else {
      const origin = request.headers.origin;
      if (origin !== undefined && !isAllowedOrigin(origin)) throw new HttpError(403, "来源不受信任");
      if (path.startsWith("/desktop/")) {
        if (!hasToken(request.headers.authorization?.replace(/^Bearer /, "")) ||
            !request.headers.authorization?.startsWith("Bearer ")) throw new HttpError(401, "桌面连接已过期，请重新打开工作台");
        // Same-origin GET fetches omit Origin. Mutations always send it in Chromium/WebKit or Electron main proxy.
        if (!["GET", "HEAD"].includes(request.method ?? "") && !isAllowedOrigin(origin)) throw new HttpError(403, "来源不受信任");
        if (request.method === "POST" && path === "/desktop/ws-ticket") {
          await optionalBody(request);
          json(response, 200, issueWsTicket());
          return;
        }
        if (request.method === "GET" && path === "/desktop/bootstrap") {
          json(response, 200, { ...state.snapshot(), localComputer: await localComputer(hostSocket, upstreams, home) }); return;
        }
        if (request.method === "GET" && path === "/desktop/local") {
          const computer = hostWatcher.isConnected
            ? localComputerFromLive(hostWatcher.currentLive(), home)
            : await localComputer(hostSocket, upstreams, home, { handshakeMs: 2_000, finishMs: 5_000 });
          json(response, 200, { revision: nextRevision(), computer }); return;
        }
        if (request.method === "GET" && path === "/desktop/snapshot") {
          const fresh = url.searchParams.get("fresh") === "1";
          const rev = nextRevision();
          json(response, 200, await workspaceSnapshot(home, hostSocket, upstreams, version, rev, fresh ? undefined : hostWatcher.currentLive())); return;
        }
        if (request.method === "GET" && path === "/desktop/events") {
          request.socket.setTimeout(0);
          response.writeHead(200, {
            "content-type": "text/event-stream; charset=utf-8",
            "cache-control": "no-store",
            "x-content-type-options": "nosniff",
            "x-accel-buffering": "no",
            "referrer-policy": "no-referrer",
            "x-frame-options": "DENY",
            connection: "keep-alive",
          });
          response.flushHeaders();
          sseClients.add(response);
          if (sseClients.size === 1) hostWatcher.start();
          const sendInitial = (event: string, data: unknown) => {
            if (!response.destroyed && !response.writableEnded) {
              response.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
            }
          };
          if (login) {
            sendInitial("login", {
              state: login.url ? "authorize" : "pending",
              method: login.method,
              ...(login.url ? { url: login.url } : {}),
            });
          }
          void (async () => {
            try {
              const rev = nextRevision();
              const live = hostWatcher.currentLive() ?? (await hostSnapshotRpc(hostSocket, upstreams)) ?? null;
              const [snap, acc] = await Promise.all([
                workspaceSnapshot(home, hostSocket, upstreams, version, rev, live),
                account(accountAbort.signal).catch(() => {
                  // Never fabricate a fake signed-out `{}` push on transient errors while auth.json is still signed in.
                  const disk = loadAuth();
                  return disk?.userId ? { userId: disk.userId, email: disk.email } : undefined;
                }),
              ]);
              sendInitial("snapshot", snap);
              sendInitial("local", { revision: rev, computer: localComputerFromLive(live ?? undefined, home) ?? null });
              if (acc !== undefined) sendInitial("account", { ...acc, revision: rev });
            } catch { /* Subsequent watcher push will populate. */ }
          })();
          await new Promise<void>((resolve) => {
            const detach = () => {
              sseClients.delete(response);
              if (sseClients.size === 0) hostWatcher.stop();
              resolve();
            };
            if (response.destroyed || response.writableEnded) detach();
            else response.once("close", detach);
          });
          return;
        }
        if (request.method === "GET" && path === "/desktop/log") {
          const tail = await readHostLogTail(home);
          json(response, 200, { text: tail.text, path: tail.path }); return;
        }
        if (request.method === "GET" && path === "/desktop/log/stream") {
          request.socket.setTimeout(0);
          await streamHostLog(home, response, accountAbort.signal);
          return;
        }
        if (request.method === "POST" && path === "/desktop/action") {
          const input = await body(request);
          const name = typeof input.name === "string" ? input.name : "";
          const params = input.input && typeof input.input === "object" && !Array.isArray(input.input)
            ? input.input as Record<string, unknown>
            : {};
          const { runDesktopSidecarAction } = await import("./desktop-actions.js");
          let actionResult;
          hostHealer?.beginAction(name);
          try {
            const hooks = name === "startup" ? { loginShellEnv } : {};
            if (name === "startup") loginShellEnv = undefined;
            actionResult = await runDesktopSidecarAction(version, name, params, hooks);
          } catch (error) {
            throw new HttpError(409, error instanceof Error ? error.message : String(error));
          } finally {
            hostHealer?.endAction(name);
          }
          if (actionResult.kind === "json") {
            json(response, 200, actionResult.payload); return;
          }
          const forceWatcherReconnect = new Set([
            "startup",
            "start",
            "stop",
            "restart",
            "takeover",
            "recover-update",
            "install-service",
            "uninstall-service",
            "set-host-mode",
            "quit-host",
            "quit-all",
          ]).has(name);
          hostWatcher.nudge(forceWatcherReconnect);
          forgetHostMode(home);
          const rev = nextRevision();
          const freshLive = (await hostSnapshotRpc(hostSocket, upstreams)) ?? null;
          const snap = await workspaceSnapshot(home, hostSocket, upstreams, version, rev, freshLive);
          broadcastEvent("snapshot", snap);
          broadcastEvent("local", { revision: rev, computer: localComputerFromLive(freshLive ?? undefined, home) ?? null });
          if (name === "account-refresh") {
            void account(accountAbort.signal).then((acc) => broadcastEvent("account", { ...acc, revision: nextRevision() })).catch(() => undefined);
          }
          json(response, 200, snap); return;
        }
        if (request.method === "GET" && path === "/desktop/account") {
          json(response, 200, await account(accountAbort.signal)); return;
        }
        if (request.method === "GET" && path === "/desktop/membership") {
          const current = await account(accountAbort.signal);
          if (!current.userId || !current.accessToken) throw new HttpError(401, "登录已失效，请重新登录");
          const expectedUserId = url.searchParams.get("userId");
          if (expectedUserId && current.userId !== expectedUserId) throw new HttpError(409, "账号已切换，请在当前账户下重新操作");
          const observedAt = Date.now();
          let membership;
          try {
            membership = await fetchProMembership({
              accountUrl: ACCOUNT_URL,
              anonKey: ACCOUNT_ANON_KEY,
              accessToken: current.accessToken,
              userId: current.userId,
              signal: accountAbort.signal,
            });
          } catch (error) {
            if (error instanceof MembershipError) {
              throw new HttpError(error.kind === "login" ? 401 : 503, error.message);
            }
            throw new HttpError(503, "暂时无法获取会员状态，请稍后重试");
          }
          if (loadAuth()?.userId !== current.userId) throw new HttpError(409, "账号已切换，请在当前账户下重新操作");
          try {
            cacheMembership(current.userId, {
              plan: membership.plan,
              planExpiresAt: membership.expiresAt ?? null,
              tier: membership.tier ?? null,
            }, observedAt);
          } catch { /* Preserve successful lookup even if cache write fails. */ }
          json(response, 200, membership); return;
        }
        if (request.method === "GET" && path === "/desktop/referral") {
          const current = await account(accountAbort.signal);
          if (!current.userId || !current.accessToken) throw new HttpError(401, "登录已失效，请重新登录");
          const expectedUserId = url.searchParams.get("userId");
          if (expectedUserId && current.userId !== expectedUserId) throw new HttpError(409, "账号已切换，请在当前账户下重新操作");
          const rawLocale = url.searchParams.get("locale");
          const locale: Locale | undefined = rawLocale === "zh" || rawLocale === "en" || rawLocale === "ja" ? rawLocale : undefined;
          let referral;
          try {
            referral = await fetchReferralSummary({
              accountUrl: ACCOUNT_URL,
              anonKey: ACCOUNT_ANON_KEY,
              accessToken: current.accessToken,
              userId: current.userId,
              locale,
              signal: accountAbort.signal,
            });
          } catch (error) {
            if (error instanceof MembershipError) {
              throw new HttpError(error.kind === "login" ? 401 : 503, error.message);
            }
            throw new HttpError(503, "暂时无法获取邀请信息，请稍后重试");
          }
          if (loadAuth()?.userId !== current.userId) throw new HttpError(409, "账号已切换，请在当前账户下重新操作");
          json(response, 200, referral); return;
        }
        if (request.method === "PUT" && path === "/desktop/storage") {
          const input = await body(request);
          if (!validStorageKey(input.key) || !Object.hasOwn(input, "value")) throw new HttpError(400, "无效的偏好内容");
          try { await state.set(input.key, input.value); }
          catch { throw new HttpError(507, "桌面偏好保存失败，请检查可用空间或缩短内容"); }
          json(response, 200, { ok: true }); return;
        }
        if (request.method === "POST" && path === "/desktop/login") {
          const wanted = loginRequest(await optionalBody(request));
          // A page that reloaded while the browser was open rejoins the same sign-in.
          const pending = login && login.method === wanted.method && wanted.method !== "password" ? login : startLogin(wanted);
          let result: LoginResult | null;
          try { result = await pending.result; }
          catch (error) {
            // Only our own messages reach the page; anything else may name paths or tokens.
            const message = error instanceof LoginError ? error.message : "登录未完成，请重试";
            broadcastEvent("login", { state: pending.abort.signal.aborted ? "cancelled" : "error", method: wanted.method, error: message });
            throw new HttpError(409, message);
          }
          if (!result?.success) {
            const message = pending.abort.signal.aborted ? "已取消登录。" : "登录未完成，请重试";
            broadcastEvent("login", { state: pending.abort.signal.aborted ? "cancelled" : "error", method: wanted.method, error: message });
            throw new HttpError(409, message);
          }
          await accountChanged(result.plan, { startIfStopped: true });
          hostWatcher.nudge(true);
          const currentAccount = await account(accountAbort.signal);
          broadcastEvent("login", { state: "done", method: wanted.method });
          broadcastEvent("account", { ...currentAccount, revision: nextRevision() });
          void pushStateNow();
          json(response, 200, currentAccount); return;
        }
        if (request.method === "GET" && path === "/desktop/login") {
          json(response, 200, { pending: login ? { method: login.method, ...(login.url ? { url: login.url } : {}) } : null }); return;
        }
        if (request.method === "DELETE" && path === "/desktop/login") {
          login?.abort.abort();
          broadcastEvent("login", { state: "cancelled" });
          json(response, 200, {}); return;
        }
        if (request.method === "POST" && path === "/desktop/logout") {
          const pending = login;
          pending?.abort.abort();
          await pending?.result.catch(() => undefined);
          // runLogout() already revokes the gateway binding and refreshes any running host;
          // avoid a second blocking refreshGateway(5_000) probe that stalls the sign-out spinner.
          await runLogout();
          hostWatcher.nudge();
          broadcastEvent("account", { revision: nextRevision() });
          void pushStateNow();
          json(response, 200, {}); return;
        }
        throw new HttpError(404, "未找到操作");
      }
      // Never install a preview service worker in the identity-bearing workspace origin.
      if (path.startsWith("/preview/")) throw new HttpError(404, "未找到资源");
    }
    if (!["GET", "HEAD"].includes(request.method ?? "")) throw new HttpError(405, "不支持此请求方法");
    const assetPath = path === "/" ? "/index.html" : path;
    const content = path === "/config.js"
      ? Buffer.from(`window.__LINKSHELL_CONFIG__ = ${JSON.stringify({ desktop: true, desktopPlatform: process.platform, deployment: "official", previewOrigin })};\n`)
      : await assets.get(assetPath);
    if (!content) throw new HttpError(404, "未找到资源");
    response.writeHead(200, {
      "content-type": MIME[extname(assetPath)] ?? "application/octet-stream", "content-length": content.byteLength,
      "cache-control": "no-store", "x-content-type-options": "nosniff", "referrer-policy": "no-referrer",
      // The page agents' HTML runs in is framed by the workspace, in a sandbox of its own.
      ...(assetPath === "/widget-frame.html" ? { "content-security-policy": "sandbox allow-scripts allow-forms" }
        : host === workspaceHost ? { "x-frame-options": "DENY", "content-security-policy": "frame-ancestors 'none'" } : {}),
    });
    response.end(request.method === "HEAD" ? undefined : content);
  };
  const server = createServer((request, response) => {
    void serve(request, response).catch((error: unknown) => {
      json(response, error instanceof HttpError ? error.status : 500,
        { error: error instanceof HttpError ? error.message : "桌面工作台暂时无法完成操作，请重试" });
    });
  });
  server.requestTimeout = 6 * 60_000;
  server.headersTimeout = 10_000;
  server.on("connection", (socket) => { sockets.add(socket); socket.on("close", () => sockets.delete(socket)); });
  server.on("upgrade", (request, socket, head) => {
    let url: URL;
    try { url = new URL(request.url ?? "", workspaceOrigin); }
    catch { socket.destroy(); return; }
    if (request.headers.host !== workspaceHost || !isAllowedOrigin(request.headers.origin) ||
        !request.url?.startsWith("/") || request.url.startsWith("//") || url.pathname !== "/desktop/host") {
      socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n"); return;
    }
    const ticket = url.searchParams.get("ticket") ?? undefined;
    const token = url.searchParams.get("token") ?? undefined;
    const authorized = ticket ? consumeWsTicket(ticket) : hasToken(token);
    if (!authorized) {
      socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n"); return;
    }
    peers.handleUpgrade(request, socket, head, (client) =>
      proxyHost(client, hostSocket, upstreams, () => hostWatcher.nudge(true)),
    );
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => { server.off("error", reject); resolve(); });
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("桌面工作台无法启动");
  workspaceHost = `127.0.0.1:${address.port}`;
  previewHost = `localhost:${address.port}`;
  workspaceOrigin = `http://${workspaceHost}`;
  previewOrigin = `http://${previewHost}`;
  return {
    url: `${workspaceOrigin}/#desktop=${capability}`,
    stop() {
      return stopping ??= (async () => {
        clearInterval(sseKeepalive);
        clearTimeout(statePushTimer);
        wsTickets.clear();
        hostHealer?.stop();
        hostWatcher.stop();
        login?.abort.abort();
        for (const client of sseClients) {
          if (!client.destroyed && !client.writableEnded) client.end();
        }
        sseClients.clear();
        for (const client of peers.clients) client.terminate();
        for (const upstream of upstreams) upstream.terminate();
        for (const socket of sockets) socket.destroy();
        await Promise.all([
          new Promise<void>((resolve) => server.close(() => resolve())),
          new Promise<void>((resolve) => peers.close(() => resolve())),
          state.flush(),
          drainAccountRefreshOnExit(2_000).finally(() => accountAbort.abort()),
        ]);
      })();
    },
  };
}

export async function runDesktopWorkspace(assets: string, input: Readable = process.stdin, version?: string): Promise<void> {
  let close!: () => void;
  const ended = new Promise<void>((resolve) => { close = resolve; });
  const onUnhandledRejection = (reason: unknown) => {
    process.stderr.write(`[desktop-workspace] unhandled rejection: ${reason instanceof Error ? (reason.stack ?? reason.message) : String(reason)}\n`);
  };
  process.on("unhandledRejection", onUnhandledRejection);
  // The app hands over stopping the host on its way out ("quit-host" / "quit-all" on stdin, then EOF), so it can
  // exit at once; this process finishes that after the app is gone.
  // The app says on stdin what its going away means before it closes it: "keep" (a restart of this process, an
  // update relaunch) or a quit. Silence means the app died without a word (Force Quit, a crash): that is a quit
  // too, so the host doesn't run on without its app.
  let handedOff: "quit-host" | "quit-all" | "keep" | undefined;
  let buffered = "";
  input.setEncoding?.("utf8");
  input.on("data", (chunk: string | Buffer) => {
    buffered = (buffered + String(chunk)).slice(-256);
    const line = /(?:^|\n)(quit-host|quit-all|keep)\n/.exec(buffered)?.[1];
    if (line === "quit-host" || line === "quit-all" || line === "keep") handedOff = line;
  });
  let appGone = false;
  input.once("end", () => { appGone = true; });
  input.once("close", () => { appGone = true; });
  input.once("end", close);
  input.once("close", close);
  input.once("error", close);
  process.once("SIGINT", close);
  process.once("SIGTERM", close);
  input.resume();
  if (input.readableEnded || input.destroyed) close();
  let workspace: DesktopWorkspace | undefined;
  try {
    workspace = await startDesktopWorkspace({ assets, version });
    // The window's first call is the startup action, which needs the host package: load it while the page loads.
    process.stdout.write(`${JSON.stringify({ url: workspace.url })}\n`, () => { void import("./desktop-actions.js").catch(() => undefined); });
    await ended;
  } finally {
    input.off("end", close); input.off("close", close); input.off("error", close);
    input.pause();
    process.off("SIGINT", close); process.off("SIGTERM", close);
    process.off("unhandledRejection", onUnhandledRejection);
    await workspace?.stop();
    const quitAction = handedOff === "keep" ? undefined : handedOff ?? (appGone ? "quit-host" : undefined);
    if (quitAction) {
      // A detached one-shot CLI does the stopping, so this process (and the app waiting on it) ends at once even
      // when the host is slow or hung.
      try {
        const { spawn } = await import("node:child_process");
        const child = spawn(process.execPath, [...process.execArgv, process.argv[1]!, "desktop", "--action", quitAction], {
          detached: true,
          stdio: "ignore",
          windowsHide: true,
          env: process.env,
        });
        child.on("error", () => undefined);
        child.unref();
      } catch {
        // The next launch takes the host over.
      }
    }
  }
}
