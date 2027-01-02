import { readCodexVisualization } from "../drivers/codex/visualization.js";
import { readSystemArtwork } from "../machine-artwork.js";
import { readMachineHardware } from "../machine-form-factor.js";
import { UsageStatistics } from "../usage.js";
import { execFile } from "node:child_process";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { accessSync, chmodSync, constants as fsConstants, existsSync, mkdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import net from "node:net";
import { homedir } from "node:os";
import { basename, delimiter, dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import WebSocket, { WebSocketServer } from "ws";
import {
  RPC_INVALID_PARAMS,
  RPC_METHOD_NOT_FOUND,
  RpcError,
  RpcPeer,
  isMethodName,
  methods,
  type GatewayStatus,
  type MachineInfo,
  type MachineKeepAwake,
  type MachineUpgradeStatus,
  type MethodName,
  type MethodResult,
  type NotificationName,
  type NotificationParams,
} from "@linkshell/wire";
import type { GatewayLink } from "../gateway.js";
import type { DesktopYieldOutcome } from "../drivers/types.js";
import type { SessionHub, Subscriber } from "../hub.js";
import { coalesceWireEvents, isImmediateWireEvent } from "../hub-helpers.js";
import { deletePath, downloadFile, listDirectory, listProjectFiles, makeDirectory, readFile, renamePath, searchDirectories, uploadFile, writeTextFile } from "../fs.js";
import { gitCommit, gitDiff, gitPush, gitRevertFile, gitRevertHunk } from "../git-diff.js";
import { isNamedPipe } from "../local-transport.js";
import { readClipboard, writeClipboard } from "../clipboard.js";
import type { KeepAwakeManager } from "../keep-awake.js";
import { listPorts, ProxyStreams } from "../ports.js";
// The screen, Fusion, the direct channel and Dive load on first use (see Lazy): a host serving sessions never needs their
// WebRTC, codec and model code. Their types are all this file takes at startup.
import type { ScreenShare } from "../screen.js";
import type { FusionShare } from "../fusion.js";
import type { DirectPeer } from "../direct.js";
import { reapOrphanCaptures } from "../screen-orphans.js";
import { ComputerPreviewServer } from "../computer-preview.js";
import { parseBlobUri } from "../blob-store.js";
import { imageOf, parseImageUri, slimEvent } from "../slim.js";
import type { OutputListener, TerminalManager } from "../terminals.js";
import type { LiveActivityRelay } from "../live-activities.js";
import type { AccessControl } from "../access.js";
import { mcpHandlers } from "./mcp.js";
import { liveHandlers } from "../live/rpc.js";
import type { LiveSessionManager } from "../live/session.js";
import { defaultHome } from "../paths.js";
import { inputApp, macAppSupported } from "../input.js";
import { MachineMetricsSampler } from "../machine-metrics.js";

// How a development client names this machine: loopback, or the Android emulator's alias for its host's loopback.
const DEVELOPMENT_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]", "10.0.2.2"]);

/**
 * Whether a WebSocket handshake on the development port comes from a development client and not from a web
 * page. Browsers let any page open a socket to 127.0.0.1, and this API runs commands. A page can't hide its
 * Origin, so one from elsewhere is refused; the Host must be this machine by address, so a name the page's
 * site has pointed at 127.0.0.1 (DNS rebinding) is refused too. Native clients send no Origin, or their own
 * server's (React Native on Android).
 */
export function isLocalDevelopmentClient(headers: { host?: string; origin?: string }): boolean {
  const host = headers.host?.toLowerCase();
  if (!host || !DEVELOPMENT_HOSTS.has(host.replace(/:\d+$/, ""))) return false;
  if (headers.origin === undefined) return true;
  try {
    return new URL(headers.origin).host === host;
  } catch {
    return false;
  }
}

const execFileAsync = promisify(execFile);
const DEFAULT_HEARTBEAT_MS = 30_000;
const DEFAULT_HANDOFF_YIELD_MS = 20_000;

function defaultHandoffYieldMs(): number {
  const raw = process.env.LINKSHELL_HANDOFF_YIELD_MS;
  if (!raw) return DEFAULT_HANDOFF_YIELD_MS;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? Math.trunc(parsed) : DEFAULT_HANDOFF_YIELD_MS;
}

export type DesktopOpenApp = "default" | "reveal" | "cursor" | "vscode" | "zed" | "terminal";

const LINUX_TERMINAL_CANDIDATES = [
  "gnome-terminal",
  "konsole",
  "xfce4-terminal",
  "kitty",
  "alacritty",
  "wezterm",
  "x-terminal-emulator",
] as const;

function defaultHasCommand(command: string, env: NodeJS.ProcessEnv = process.env): boolean {
  if (!command) return false;
  if (command.includes("/")) {
    try {
      accessSync(command, fsConstants.X_OK);
      return true;
    } catch {
      return false;
    }
  }
  const pathEnv = env.PATH ?? "";
  for (const dir of pathEnv.split(delimiter)) {
    if (!dir) continue;
    try {
      accessSync(join(dir, command), fsConstants.X_OK);
      return true;
    } catch {
      // Continue searching PATH.
    }
  }
  return false;
}

function linuxTerminalArgs(command: string, dirTarget: string): string[] {
  const name = basename(command).toLowerCase();
  switch (name) {
    case "konsole":
      return ["--workdir", dirTarget];
    case "kitty":
      return ["--directory", dirTarget];
    case "wezterm":
      return ["start", "--cwd", dirTarget];
    case "gnome-terminal":
    case "xfce4-terminal":
    case "alacritty":
    case "x-terminal-emulator":
    default:
      return ["--working-directory", dirTarget];
  }
}

export function resolveLinuxTerminalCommand(
  dirTarget: string,
  options?: { env?: NodeJS.ProcessEnv; hasCommand?: (cmd: string) => boolean },
): { command: string; args: string[] } {
  const env = options?.env ?? process.env;
  const hasCommand = options?.hasCommand ?? ((cmd: string) => defaultHasCommand(cmd, env));
  const envTerminal = env.TERMINAL?.trim();
  if (envTerminal && hasCommand(envTerminal)) {
    return { command: envTerminal, args: linuxTerminalArgs(envTerminal, dirTarget) };
  }
  for (const candidate of LINUX_TERMINAL_CANDIDATES) {
    if (hasCommand(candidate)) {
      return { command: candidate, args: linuxTerminalArgs(candidate, dirTarget) };
    }
  }
  return { command: "x-terminal-emulator", args: ["--working-directory", dirTarget] };
}

export function buildDesktopOpenCommand(
  resolvedPath: string,
  isDirectory: boolean,
  app: DesktopOpenApp = "default",
  platform: NodeJS.Platform = process.platform,
  options?: {
    env?: NodeJS.ProcessEnv;
    hasCommand?: (cmd: string) => boolean;
    line?: number;
    column?: number;
  },
): { command: string; args: string[] } {
  const dirTarget = isDirectory ? resolvedPath : dirname(resolvedPath);
  const line = !isDirectory && options?.line && options.line > 0 ? Math.trunc(options.line) : undefined;
  const col = line && options?.column && options.column > 0 ? Math.trunc(options.column) : 1;
  if (platform === "darwin") {
    if (line && (app === "cursor" || app === "vscode" || app === "zed")) {
      const editorUrl = `${app}://file${pathToFileURL(resolvedPath).pathname}:${line}:${col}`;
      return { command: "/usr/bin/open", args: [editorUrl] };
    }
    switch (app) {
      case "reveal":
        return { command: "/usr/bin/open", args: ["-R", resolvedPath] };
      case "cursor":
        return { command: "/usr/bin/open", args: ["-a", "Cursor", resolvedPath] };
      case "vscode":
        return { command: "/usr/bin/open", args: ["-a", "Visual Studio Code", resolvedPath] };
      case "zed":
        return { command: "/usr/bin/open", args: ["-a", "Zed", resolvedPath] };
      case "terminal":
        return { command: "/usr/bin/open", args: ["-a", "Terminal", dirTarget] };
      default:
        return { command: "/usr/bin/open", args: [resolvedPath] };
    }
  }
  if (platform === "win32") {
    switch (app) {
      case "reveal":
        return { command: "explorer.exe", args: [isDirectory ? resolvedPath : `/select,${resolvedPath}`] };
      case "cursor":
        return {
          command: "cursor.exe",
          args: line ? ["--goto", `${resolvedPath}:${line}:${col}`] : ["--", resolvedPath],
        };
      case "vscode":
        return {
          command: "code.exe",
          args: line ? ["--goto", `${resolvedPath}:${line}:${col}`] : ["--", resolvedPath],
        };
      case "zed":
        return {
          command: "zed.exe",
          args: [line ? `${resolvedPath}:${line}:${col}` : resolvedPath],
        };
      case "terminal":
        return { command: "wt.exe", args: ["-d", dirTarget] };
      default:
        return { command: "explorer.exe", args: [resolvedPath] };
    }
  }
  switch (app) {
    case "reveal":
      return { command: "xdg-open", args: [dirTarget] };
    case "cursor":
      return {
        command: "cursor",
        args: line ? ["--goto", `${resolvedPath}:${line}:${col}`] : ["--", resolvedPath],
      };
    case "vscode":
      return {
        command: "code",
        args: line ? ["--goto", `${resolvedPath}:${line}:${col}`] : ["--", resolvedPath],
      };
    case "zed":
      return {
        command: "zed",
        args: [line ? `${resolvedPath}:${line}:${col}` : resolvedPath],
      };
    case "terminal":
      return resolveLinuxTerminalCommand(dirTarget, options);
    default:
      return { command: "xdg-open", args: [resolvedPath] };
  }
}

export async function openDesktopPath(
  params: { path: string; app?: DesktopOpenApp; line?: number; column?: number },
  runner?: (command: string, args: string[]) => Promise<void>,
  platform: NodeJS.Platform = process.platform,
): Promise<{ ok: boolean }> {
  if (!params.path || params.path.includes("\0")) {
    throw RpcError.app("invalid_params", "路径无效");
  }
  const expanded =
    params.path === "~"
      ? homedir()
      : params.path.startsWith("~/") || params.path.startsWith("~\\")
        ? resolve(homedir(), params.path.slice(2))
        : resolve(params.path);
  let info;
  try {
    info = statSync(expanded);
  } catch {
    throw RpcError.app("not_found", `找不到路径：${expanded}`);
  }
  const spec = buildDesktopOpenCommand(expanded, info.isDirectory(), params.app ?? "default", platform, {
    line: params.line,
    column: params.column,
  });
  try {
    if (runner) {
      await runner(spec.command, spec.args);
    } else {
      await execFileAsync(spec.command, spec.args, { timeout: 10_000, windowsHide: true });
    }
  } catch (error) {
    throw RpcError.app("internal", `打开路径失败：${error instanceof Error ? error.message : String(error)}`);
  }
  return { ok: true };
}

function probeLiveUnixSocket(socketPath: string, timeoutMs = 1000): Promise<boolean> {
  if (process.platform === "win32" || isNamedPipe(socketPath) || !existsSync(socketPath)) {
    return Promise.resolve(false);
  }
  return new Promise<boolean>((resolvePromise) => {
    let settled = false;
    const socket = net.connect({ path: socketPath });
    const done = (alive: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolvePromise(alive);
    };
    // The kernel completes a connect to a live listener even while its owner's event loop is stalled, so a slow
    // answer is a live host; only a refused connection or a missing file proves the socket file is stale.
    const timer = setTimeout(() => done(true), timeoutMs);
    timer.unref();
    socket.once("connect", () => done(true));
    socket.once("error", (error: NodeJS.ErrnoException) => done(error.code !== "ECONNREFUSED" && error.code !== "ENOENT"));
  });
}

function extractDevBearerToken(req: IncomingMessage | undefined): string | undefined {
  if (!req) return undefined;
  const auth = req.headers.authorization;
  if (typeof auth === "string") {
    const match = /^Bearer\s+(\S+)$/i.exec(auth.trim());
    if (match) return match[1];
  }
  const headerToken = req.headers["x-linkshell-dev-token"];
  if (typeof headerToken === "string" && headerToken.trim()) {
    return headerToken.trim();
  }
  if (req.url) {
    try {
      const token = new URL(req.url, "http://127.0.0.1").searchParams.get("token");
      if (token) return token;
    } catch {
      // Malformed request URL falls back to unauthenticated.
    }
  }
  return undefined;
}

export interface HostRpcServerOptions {
  hub: SessionHub;
  terminals: TerminalManager;
  machineInfo: () => MachineInfo;
  renameMachine?: (name: string) => MachineInfo;
  upgrade?: (params: {
    action: "check" | "status" | "start";
    force?: boolean;
    activeTurns: number;
    gateway: GatewayStatus;
  }) => Promise<MachineUpgradeStatus>;
  /** Unix socket for local clients (terminal shims, CLI). */
  socketPath: string;
  /** Run directory where ephemeral `dev.token` (`0600`) is written when `tcpPort` is active. */
  runDir?: string;
  /** Optional loopback TCP port, for local development clients. */
  tcpPort?: number;
  /** WebSocket ping/pong liveness interval in milliseconds (default 30s; 0 disables). */
  heartbeatIntervalMs?: number;
  /** Optional override for `desktop.openPath` subprocess invocation (tests). */
  openPathRunner?: (command: string, args: string[]) => Promise<void>;
  log: (message: string) => void;
  liveActivities?: LiveActivityRelay;
  usage?: UsageStatistics;
  keepAwake?: KeepAwakeManager;
  onLockScreen?: () => void | Promise<void>;
  shutdown?: () => void;
  /** How often to check that `host.sock` still exists and rebind it if not (ms; 0 turns it off). */
  socketGuardMs?: number;
  /** Metadata-only SQLite diagnostics from the owning HostStore (local only). */
  dbStats?: () => Promise<MethodResult<"desktop.dbStats">> | MethodResult<"desktop.dbStats">;
  /** The optional access password remote connections unlock with. */
  access?: AccessControl;
  /** The password was set or removed (the gateway is told whether this computer is locked). */
  onAccessChanged?: () => void;
  /** Host state directory for non-secret Live config (`live.json`). */
  home?: string;
  /** Login-shell environment getter for Live BYOK env key resolution and proxy detection. */
  env?: () => NodeJS.ProcessEnv;
}

type Handler = (params: never, context: ConnectionContext, signal: AbortSignal) => Promise<unknown> | unknown;

/** Anything that carries JSON-RPC text both ways: a local WebSocket, or an encrypted tunnel through the gateway. */
export interface RpcTransport {
  send(text: string): void;
  close(): void;
  onMessage(listener: (text: string) => void): void;
  onClose(listener: () => void): void;
  bufferedAmount?: () => number;
  /** Local transports (this machine's own sockets) may use desktop.* methods. */
  local: boolean;
  /** The device on the other end of a gateway channel. */
  deviceId?: string;
}

interface ConnectionContext {
  peer: RpcPeer;
  local: boolean;
  subscriptions: Map<string, Subscriber>;
  /** Handoff sessions this connection (a terminal shim) drives. */
  desktops: Map<string, { unregister: () => void; pendingYield?: (outcome: DesktopYieldOutcome) => void; inFlightYield?: Promise<DesktopYieldOutcome> }>;
  /** Terminals this connection receives output from. */
  terminals: Map<string, OutputListener>;
  /** Preview streams to the host's local servers. */
  proxy: ProxyStreams;
  /** The connection's peer-to-peer channel for those streams, once the device has offered one. */
  direct?: DirectPeer;
  /** That channel while it is being made (its module loading). */
  directing?: Promise<DirectPeer>;
  /** Past the access password (or none is set): anything but `machine.info` and `access.unlock` waits for this. */
  unlocked: boolean;
  deviceId?: string;
  bufferedAmount?: () => number;
  /** Latest foreground presence reported by this client (`client.presence`). */
  presence?: { active: boolean; focusedSessionId?: string };
  close: () => void;
}

/** A feature made on first use, once; a failed load is tried again on the next use. */
class Lazy<T> {
  private pending?: Promise<T>;
  /** The feature, once made. */
  current?: T;

  constructor(private readonly make: () => Promise<T>) {}

  get(): Promise<T> {
    this.pending ??= this.make().then(
      (made) => (this.current = made),
      (error: unknown) => {
        this.pending = undefined;
        throw error;
      },
    );
    return this.pending;
  }

  /** The feature when it was asked for (waiting for it if it is still loading); undefined when it never was. */
  async made(): Promise<T | undefined> {
    return this.pending?.catch(() => undefined);
  }
}

/**
 * JSON-RPC over WebSocket for host clients. Each connection gets live
 * `session.summary` notifications, plus `session.event` for the sessions it
 * subscribed to.
 */
export class HostRpcServer {
  private readonly servers: Server[] = [];
  private readonly sockets = new Set<WebSocket>();
  private readonly aliveSockets = new WeakSet<WebSocket>();
  private readonly connections = new Map<RpcPeer, ConnectionContext>();
  private heartbeatTimer?: ReturnType<typeof setInterval>;
  private socketGuardTimer?: ReturnType<typeof setInterval>;
  private repairingSocket = false;
  private replacedListeners: Server[] = [];
  private upgradeWatchTimer?: ReturnType<typeof setInterval>;
  private upgradeWatchInFlight = false;
  private lastUpgradePushSig?: string;
  private activeUpgradeSnapshot?: MachineUpgradeStatus;
  private boundUnixSocket = false;
  private boundUnixSocketInode?: bigint;
  private tcpBoundHost?: string;
  private devToken?: Buffer;
  private devTokenPath?: string;
  private gateway?: GatewayLink;
  private refreshGateway?: () => GatewayStatus;
  private readonly screen: Lazy<ScreenShare>;
  private readonly fusion: Lazy<FusionShare>;
  private readonly live: Lazy<LiveSessionManager>;
  private readonly computerPreview: ComputerPreviewServer;
  private readonly metrics: MachineMetricsSampler;
  private readonly demandListeners = new Set<() => void>();
  private readonly handlers: { [M in MethodName]: (params: never, context: ConnectionContext, signal: AbortSignal) => Promise<MethodResult<M>> | MethodResult<M> };

  constructor(private readonly options: HostRpcServerOptions) {
    this.metrics = new MachineMetricsSampler({
      keepAwake: () => this.options.keepAwake?.status(),
    });
    // Captures a killed host left running would keep the screen recorder busy: ended now, not when the screen loads.
    void reapOrphanCaptures(options.log);
    // LINKSHELL_ICE_SERVERS=off or LINKSHELL_TURN=off: nothing outside this network is asked to help the picture.
    const iceServers = () => options.machineInfo().direct?.iceServers ?? [];
    const turn = () => (options.machineInfo().direct && process.env.LINKSHELL_TURN !== "off" ? this.gateway?.turn() : undefined);
    this.screen = new Lazy(async () => {
      const { ScreenShare } = await import("../screen.js");
      const screen = new ScreenShare(options.log, iceServers, turn, options.onLockScreen);
      screen.onViewersChanged(() => this.notifyDemandChanged());
      return screen;
    });
    this.fusion = new Lazy(async () => {
      const { FusionShare } = await import("../fusion.js");
      return new FusionShare(options.log, { access: async (ask) => (await this.screen.get()).access(ask) }, iceServers, turn);
    });
    const hub = options.hub;
    this.live = new Lazy(async () => {
      const { LiveSessionManager } = await import("../live/session.js");
      return new LiveSessionManager({
        home: options.home ?? defaultHome(),
        env: options.env,
        hub,
        log: options.log,
        helper: {
          supported: () => macAppSupported() && Boolean(inputApp(options.log)),
          access: async () => {
            const app = inputApp(options.log);
            if (!app) return { recording: false, trusted: false };
            const status = await app.access();
            return { recording: status.recording, trusted: status.trusted };
          },
          openLive: async (id, params, onEvent) => {
            const app = inputApp(options.log);
            if (!app) throw RpcError.app("not_supported", "缺少 LinkShell.app");
            await app.openLive(id, params, onEvent);
          },
          sendLive: (id, message) => inputApp(options.log)?.sendLive(id, message),
          closeLive: (id) => inputApp(options.log)?.closeLive(id),
        },
        notifier: {
          state: (n) => { this.broadcast("live.state", n); this.notifyDemandChanged(); },
          overlay: (n) => this.broadcast("live.overlay", n),
          transcript: (n) => this.broadcast("live.transcript", n),
          confirmRequired: (n) => this.broadcast("live.confirmRequired", n),
          usage: (n) => this.broadcast("live.usage", n),
          audioOut: (n) => this.broadcast("live.audioOut", n),
          audioFlush: (n) => this.broadcast("live.audioFlush", n),
          memory: (n) => this.broadcast("live.memory", n),
        },
      });
    });
    this.computerPreview = new ComputerPreviewServer(hub.previews);
    const terminals = options.terminals;
    type P<M extends MethodName> = import("zod").infer<(typeof methods)[M]["params"]>;
    const usage = options.usage ?? new UsageStatistics();
    this.handlers = {
      "desktop.shutdown": (params: P<"desktop.shutdown">) => {
        if (!options.shutdown || params.pid !== process.pid) throw RpcError.app("conflict", "后台服务已改变，请刷新状态后重试");
        // Let the response reach the local CLI before closing its connection.
        setTimeout(() => options.shutdown?.(), 50).unref();
        return {};
      },
      "desktop.dbStats": async (_params: P<"desktop.dbStats">, context) => {
        if (!context.local) throw RpcError.app("forbidden", "desktop.dbStats 只能在电脑本机上使用");
        if (!options.dbStats) return { exists: false };
        return options.dbStats();
      },
      "desktop.openPath": async (params: P<"desktop.openPath">, context) => {
        if (!context.local) throw RpcError.app("forbidden", "desktop.openPath 只能在电脑本机上使用");
        return openDesktopPath(params, options.openPathRunner);
      },
      "usage.summary": (params: P<"usage.summary">) => usage.summary(params),
      "liveActivities.subscribe": (params: P<"liveActivities.subscribe">) => {
        if (!options.liveActivities) throw RpcError.app("not_supported", "电脑端尚不支持实时活动推送，请更新 CLI");
        options.liveActivities.subscribe(params);
        return {};
      },
      "liveActivities.unsubscribe": async (params: P<"liveActivities.unsubscribe">) => {
        await options.liveActivities?.unsubscribe(params.activityId);
        return {};
      },
      "liveActivities.registerPushToStart": (params: P<"liveActivities.registerPushToStart">) => {
        if (!options.liveActivities) throw RpcError.app("not_supported", "电脑端尚不支持实时活动推送，请更新 CLI");
        return options.liveActivities.registerPushToStart(params);
      },
      "client.presence": (params: P<"client.presence">, context) => {
        context.presence = {
          active: params.active,
          focusedSessionId: params.active && params.focusedSessionId ? params.focusedSessionId : undefined,
        };
        return {};
      },
      "agents.editor": (params: P<"agents.editor">) => hub.editor(params),
      "sessions.search": (params: P<"sessions.search">) => hub.searchMessages(params.query, params.limit),
      "agents.acp": (params: P<"agents.acp">) => hub.acpInfo(params.agent, params.sessionId),
      "agents.pending": () => ({ interactions: hub.pendingInteractions() }),
      "agents.configure": async (params: P<"agents.configure">) => { await hub.configureAcp(params.agent, params.settings, params.sessionId); return {}; },
      "agents.authenticate": (params: P<"agents.authenticate">) => hub.authenticate(params.agent, params.methodId, params.logout),
      "agents.respond": async (params: P<"agents.respond">) => { await hub.respondInteraction(params.agent, params.requestId, params); return {}; },
      "agents.providers": async (params: P<"agents.providers">) => ({ providers: await hub.providers(params.agent, params.operation, params.config) }),
      "agents.custom": async (params: P<"agents.custom">) => {
        const agents = await hub.customAgents(params.save, params.remove);
        if (params.save || params.remove) this.broadcast("machine.changed", options.machineInfo());
        return { agents };
      },
      "machine.info": (params: P<"machine.info">, context) => {
        if (!context.unlocked) {
          const info = options.machineInfo();
          return { machineId: info.machineId, hostname: info.hostname, platform: info.platform, hostVersion: info.hostVersion, agents: [], locked: true };
        }
        // Lightweight heartbeat probes pass `{ ping: true }` so they don't spawn auth or install-probe subprocesses.
        if (!(params as { ping?: boolean })?.ping) {
          void hub.refreshAuthIfStale();
          void hub.refreshInstallationsIfStale();
        }
        return options.machineInfo();
      },
      "machine.artwork": async ({ id }: P<"machine.artwork">) => {
        // After the hardware is known, so the icon is looked up under this machine's product name.
        await readMachineHardware();
        const artwork = await readSystemArtwork();
        return artwork?.id === id ? { webp: artwork.webp } : {};
      },
      "machine.rename": (params: P<"machine.rename">) => {
        if (!options.renameMachine) throw RpcError.app("not_supported", "请更新电脑端 LinkShell 后同步名称");
        const info = options.renameMachine(params.name);
        this.broadcast("machine.changed", info);
        return info;
      },
      "machine.upgrade": async (params: P<"machine.upgrade">) => {
        if (!options.upgrade) throw RpcError.app("not_supported", "当前运行方式暂不支持远程更新");
        const activeTurns = hub.listSessions({ limit: 200 }).sessions.filter((session) => session.state === "running").length;
        const gateway = this.gateway?.status() ?? { status: "off" as const, devices: [] };
        const action = params.action ?? "check";
        const status = await options.upgrade({
          action,
          force: params.force,
          activeTurns,
          gateway,
        });
        if (status.state === "running" || action === "start" || this.activeUpgradeSnapshot) {
          this.syncUpgradeBroadcast(status, action === "start");
        }
        return status;
      },
      "machine.metrics": () => this.metrics.snapshot(),
      "machine.keepAwake": (params: P<"machine.keepAwake">): MachineKeepAwake => {
        if (!options.keepAwake) return { mode: params.mode ?? "off", active: false };
        const state = params.mode ? options.keepAwake.setMode(params.mode) : options.keepAwake.status();
        this.metrics.refreshKeepAwake();
        return state;
      },
      "projects.list": async (params: P<"projects.list">) => ({ projects: await hub.listProjects(params.limit) }),
      "sessions.list": (params: P<"sessions.list">) => hub.listSessions(params),
      "sessions.get": (params: P<"sessions.get">) => ({ session: hub.findSession(params.sessionId) }),
      "agents.models": (params: P<"agents.models">) => hub.agentModels(params.agent, params.cwd, params.model, params.refresh),
      "sessions.create": async (params: P<"sessions.create">) => ({ session: await hub.createSession(params) }),
      "sessions.fork": async (params: P<"sessions.fork">) => ({ session: await hub.fork(params.sessionId, { itemId: params.itemId, worktree: params.worktree }) }),
      "git.info": async (params: P<"git.info">) => ({ git: await hub.gitInfo(params.path) }),
      "git.diff": (params: P<"git.diff">) => gitDiff(params),
      "git.revertFile": (params: P<"git.revertFile">) => gitRevertFile(params),
      "git.revertHunk": (params: P<"git.revertHunk">) => gitRevertHunk(params),
      "git.commit": (params: P<"git.commit">) => gitCommit(params),
      "git.push": (params: P<"git.push">) => gitPush(params),
      "worktrees.list": async () => ({ worktrees: await hub.listWorktrees() }),
      "worktrees.remove": async (params: P<"worktrees.remove">) => {
        await hub.removeWorktree(params.path, params.force);
        return {};
      },
      "sessions.subscribe": async (params: P<"sessions.subscribe">, context, signal) => {
        const previous = context.subscriptions.get(params.sessionId);
        if (previous) hub.unsubscribe(params.sessionId, previous);
        const slim = { lazyImages: params.lazyImages };
        const current = () => context.subscriptions.get(params.sessionId) === subscriber;
        let subscriber: Subscriber;
        if (params.batchEvents) {
          let liveQueue: import("@linkshell/wire").SessionEvent[] = [];
          let liveTimer: ReturnType<typeof setTimeout> | undefined;
          let lastLiveFlushAt = 0;
          const LIVE_COALESCE_MS = 16;
          const LIVE_MAX_EVENTS = 64;
          const MAX_BATCH_EVENTS = 128;

          const sendBatched = (rawEvents: readonly import("@linkshell/wire").SessionEvent[]) => {
            if (!current() || rawEvents.length === 0) return;
            const filtered = rawEvents.filter((event) => params.supportsRetract || event.update.sessionUpdate !== "ls_retracted");
            if (filtered.length === 0) return;
            const coalesced = coalesceWireEvents(filtered.map((event) => slimEvent(event, slim)));
            for (let i = 0; i < coalesced.length; i += MAX_BATCH_EVENTS) {
              if (!current()) return;
              context.peer.notify("session.events", {
                sessionId: params.sessionId,
                events: coalesced.slice(i, i + MAX_BATCH_EVENTS),
              });
            }
          };

          const flushLive = () => {
            if (liveTimer) {
              clearTimeout(liveTimer);
              liveTimer = undefined;
            }
            if (liveQueue.length === 0) return;
            const batch = liveQueue;
            liveQueue = [];
            lastLiveFlushAt = Date.now();
            sendBatched(batch);
          };

          const clearLive = () => {
            if (liveTimer) {
              clearTimeout(liveTimer);
              liveTimer = undefined;
            }
            liveQueue = [];
          };

          subscriber = {
            notice: (notice) => { if (current()) context.peer.notify("session.notice", { sessionId: params.sessionId, notice }); },
            events: (batch) => {
              flushLive();
              sendBatched(batch);
            },
            event: (event) => {
              if (!current()) return;
              if (!params.supportsRetract && event.update.sessionUpdate === "ls_retracted") return;
              const immediate = isImmediateWireEvent(event.update);
              const now = Date.now();
              // Leading-edge immediate flush keeps idle first-token latency at 0 ms,
              // while subsequent bursts coalesce within 16 ms and boundary updates flush right away.
              if (liveQueue.length === 0 && !liveTimer && (immediate || now - lastLiveFlushAt >= LIVE_COALESCE_MS)) {
                // Boundary events (e.g. ls_turn: started right before the first token) must not
                // start a coalescing cooldown that delays the very first streaming chunk.
                lastLiveFlushAt = immediate ? 0 : now;
                sendBatched([event]);
                return;
              }
              liveQueue.push(event);
              if (immediate || liveQueue.length >= LIVE_MAX_EVENTS) {
                flushLive();
                if (immediate) lastLiveFlushAt = 0;
                return;
              }
              if (!liveTimer) {
                liveTimer = setTimeout(flushLive, LIVE_COALESCE_MS);
              }
            },
            window: (startSeq) => {
              clearLive();
              if (current()) context.peer.notify("session.window", { sessionId: params.sessionId, startSeq });
            },
            close: () => clearLive(),
            bufferedAmount: context.bufferedAmount,
          };
        } else {
          const acceptsEvent = (event: import("@linkshell/wire").SessionEvent) => params.supportsRetract || event.update.sessionUpdate !== "ls_retracted";
          subscriber = {
            notice: (notice) => { if (current()) context.peer.notify("session.notice", { sessionId: params.sessionId, notice }); },
            event: (event) => { if (current() && acceptsEvent(event)) context.peer.notify("session.event", slimEvent(event, slim)); },
            window: (startSeq) => { if (current()) context.peer.notify("session.window", { sessionId: params.sessionId, startSeq }); },
            bufferedAmount: context.bufferedAmount,
          };
        }
        context.subscriptions.set(params.sessionId, subscriber);
        try {
          const result = await hub.subscribe(params.sessionId, params.fromSeq, subscriber, { latest: params.latest });
          if (signal.aborted && current()) {
            context.subscriptions.delete(params.sessionId);
          }
          return result;
        } finally {
          // Native attachment may finish after the reader leaves, reconnects or reopens.
          // In that case it has just registered a subscriber that no connection owns.
          if (!current()) hub.unsubscribe(params.sessionId, subscriber);
        }
      },
      "sessions.history": (params: P<"sessions.history">) => {
        const page = hub.history(params.sessionId, params.beforeSeq);
        return { startSeq: page.startSeq, events: page.events.filter(e => params.supportsRetract || e.update.sessionUpdate !== "ls_retracted").map((event) => slimEvent(event, { lazyImages: params.lazyImages })) };
      },
      "sessions.tasks": (params: P<"sessions.tasks">) => ({ tasks: hub.tasks(params.sessionId) }),
      "sessions.taskOutput": (params: P<"sessions.taskOutput">) => hub.taskOutput(params.sessionId, params.taskId, params.before, params.limit),
      "sessions.stopTask": (params: P<"sessions.stopTask">) => hub.stopTask(params.sessionId, params.taskId).then(() => ({})),
      "sessions.visualization": (params: P<"sessions.visualization">) =>
        readCodexVisualization(hub.getSession(params.sessionId), params.file),
      "sessions.subagents": (params: P<"sessions.subagents">) => ({ subagents: hub.subagents(params.sessionId) }),
      "sessions.cancelSubagent": async (params: P<"sessions.cancelSubagent">) => { await hub.cancelSubagent(params.sessionId, params.nativeSessionId); return {}; },
      "sessions.subagent": (params: P<"sessions.subagent">) => ({
        events: hub.subagent(params.sessionId, params.toolCallId).filter(e => params.supportsRetract || e.update.sessionUpdate !== "ls_retracted").map((event) => slimEvent(event, { lazyImages: params.lazyImages })),
      }),
      "sessions.swarm": (params: P<"sessions.swarm">) => hub.swarm(params.sessionId, params),
      "sessions.side": (params: P<"sessions.side">) => ({ side: hub.side(params.sessionId, params.sideId, params.text) }),
      "sessions.sides": (params: P<"sessions.sides">) => ({ sides: hub.listSides(params.sessionId) }),
      "sessions.sideCancel": (params: P<"sessions.sideCancel">) => {
        hub.cancelSide(params.sessionId, params.sideId);
        return {};
      },
      "sessions.sideClose": async (params: P<"sessions.sideClose">) => {
        await hub.closeSide(params.sessionId, params.sideId);
        return {};
      },
      "sessions.preview": (params: P<"sessions.preview">) => {
        hub.getSession(params.sessionId);
        return this.computerPreview.open(params.sessionId);
      },
      "desktop.preview.show": (params: P<"desktop.preview.show">) => {
        hub.getSession(params.sessionId);
        this.broadcast("session.preview.show", params);
        return {};
      },
      "sessions.image": (params: P<"sessions.image">) => {
        if (parseBlobUri(params.uri)) {
          hub.getSession(params.sessionId);
          const data = hub.readBlob(params.uri);
          if (data !== undefined) return { mimeType: sniffBase64Mime(data), data };
          throw RpcError.app("not_found", "这张图片已经不在会话记录里");
        }
        const ref = parseImageUri(params.uri);
        const event = ref && hub.readEvent(params.sessionId, ref.seq);
        const image = event && imageOf(event, ref.index);
        if (!image) throw RpcError.app("not_found", "这张图片已经不在会话记录里");
        return image;
      },
      "sessions.unsubscribe": (params: P<"sessions.unsubscribe">, context) => {
        const subscriber = context.subscriptions.get(params.sessionId);
        if (subscriber) hub.unsubscribe(params.sessionId, subscriber);
        context.subscriptions.delete(params.sessionId);
        return {};
      },
      "sessions.prompt": async (params: P<"sessions.prompt">) => ({
        delivery: await hub.prompt(params.sessionId, params.clientMessageId, params.content, params.whenBusy),
      }),
      "sessions.cancel": async (params: P<"sessions.cancel">) => {
        await hub.cancel(params.sessionId);
        return {};
      },
      "sessions.permission": async (params: P<"sessions.permission">) => {
        await hub.respondPermission(params.sessionId, params.requestId, params.optionId);
        return {};
      },
      "sessions.answer": async (params: P<"sessions.answer">) => {
        await hub.answerQuestion(params.sessionId, params.requestId, params.answers);
        return {};
      },
      "sessions.sendQueued": async (params: P<"sessions.sendQueued">) => {
        await hub.sendQueuedNow(params.sessionId, params.clientMessageId);
        return {};
      },
      "sessions.reorderQueue": (params: P<"sessions.reorderQueue">) => {
        hub.reorderQueue(params.sessionId, params.clientMessageIds);
        return {};
      },
      "sessions.unqueue": (params: P<"sessions.unqueue">) => hub.unqueueMessage(params.sessionId, params.clientMessageId),
      "sessions.archive": async (params: P<"sessions.archive">) => {
        const session = await hub.archive(params.sessionId, params.archived);
        // Put away with its session: an archived session's shells have nothing left to do.
        if (params.archived) terminals.closeForSession(params.sessionId);
        return { session };
      },
      "sessions.rename": async (params: P<"sessions.rename">) => ({ session: await hub.rename(params.sessionId, params.title) }),
      "sessions.delete": async (params: P<"sessions.delete">) => {
        await hub.delete(params.sessionId, params.worktree);
        terminals.closeForSession(params.sessionId);
        return {};
      },
      "sessions.goal": (params: P<"sessions.goal">) => hub.goal(params.sessionId, params.change),
      "sessions.setConfig": async (params: P<"sessions.setConfig">) => {
        await hub.setConfig(params.sessionId, params.optionId, params.value);
        return {};
      },
      "sessions.takeover": async (params: P<"sessions.takeover">) => ({ driver: (await hub.takeover(params.sessionId)).driver }),
      "sessions.release": (params: P<"sessions.release">) => ({ driver: hub.getSession(params.sessionId).driver }),
      "desktop.launch": async (params: P<"desktop.launch">, context) => {
        const launch = await hub.desktopLaunch(params.agent, params.args, params.sessionId, { cwd: params.cwd, env: params.env });
        if (launch.sessionId) this.adoptDesktop(launch.sessionId, context);
        return launch;
      },
      "desktop.yielded": (params: P<"desktop.yielded">, context) => {
        const entry = context.desktops.get(params.sessionId);
        const finish = entry?.pendingYield;
        if (entry) entry.pendingYield = undefined;
        finish?.("yielded");
        return {};
      },
      "gateway.status": () => this.gateway?.status() ?? { status: "off" as const, devices: [] },
      "gateway.refresh": (_params: P<"gateway.refresh">, context) => {
        if (!context.local) throw RpcError.app("forbidden", "网关只能在电脑上设置");
        return this.refreshGateway?.() ?? this.gateway?.status() ?? { status: "off" as const, devices: [] };
      },
      "gateway.account.leave": async (_params: P<"gateway.account.leave">, context) => {
        if (!context.local) throw RpcError.app("forbidden", "账号只能在电脑上退出");
        await this.gateway?.leaveAccount();
        return {};
      },
      "pairing.start": (_params: P<"pairing.start">, context) => {
        if (!context.local) throw RpcError.app("forbidden", "配对只能在电脑上发起：在电脑上运行 linkshell pair");
        if (!this.gateway) throw RpcError.app("not_supported", "还没有设置网关：运行 linkshell login 使用官方网关，或运行 linkshell host --gateway <地址> 使用自己的网关");
        return this.gateway.startPairing();
      },
      "access.unlock": async (params: P<"access.unlock">, context) => {
        if (context.local || !options.access?.enabled) {
          this.unlock(context);
          return { token: "", expiresAt: Date.now() };
        }
        const result = await options.access.unlock(context.deviceId ?? "", params);
        if (!result.ok) {
          if (result.reason === "throttled") throw RpcError.app("busy", "密码错误次数过多，请 5 分钟后再试");
          if (result.reason === "invalid_token") throw RpcError.app("locked", "请输入这台电脑的访问密码");
          throw RpcError.app("wrong_password", "访问密码不正确");
        }
        this.unlock(context);
        return { token: result.token, expiresAt: result.expiresAt };
      },
      "access.status": (_params: P<"access.status">, context) => {
        if (!context.local) throw RpcError.app("forbidden", "访问密码只能在这台电脑上查看");
        return { password: options.access?.enabled ?? false };
      },
      "access.set": (params: P<"access.set">, context) => {
        if (!context.local) throw RpcError.app("forbidden", "访问密码只能在这台电脑上设置");
        if (!options.access) throw RpcError.app("not_supported", "本机服务不支持访问密码");
        options.access.set(params.password);
        // Unlocks given under the old password (or none) no longer count: every remote device reconnects and asks.
        for (const context of this.connections.values()) if (!context.local) context.close();
        options.onAccessChanged?.();
        return { password: options.access.enabled };
      },
      "devices.revoke": async (params: P<"devices.revoke">) => {
        await this.gateway?.revoke(params.deviceId);
        return {};
      },
      "fs.list": (params: P<"fs.list">) => listDirectory(params),
      "fs.search": (params: P<"fs.search">) => searchDirectories(params),
      "fs.projectFiles": (params: P<"fs.projectFiles">) => listProjectFiles(params),
      "fs.read": (params: P<"fs.read">) => readFile(params),
      "fs.download": (params: P<"fs.download">) => downloadFile(params),
      "fs.upload": (params: P<"fs.upload">) => uploadFile(params),
      "fs.write": (params: P<"fs.write">) => writeTextFile(params),
      "fs.mkdir": (params: P<"fs.mkdir">) => makeDirectory(params),
      "fs.rename": (params: P<"fs.rename">) => renamePath(params),
      "fs.delete": (params: P<"fs.delete">) => deletePath(params),
      "clipboard.read": () => readClipboard(),
      "clipboard.write": (params: P<"clipboard.write">) => writeClipboard(params.text),
      "terminals.list": () => ({ terminals: terminals.list() }),
      "terminals.create": (params: P<"terminals.create">) => {
        // A session's terminal starts where the session works (its worktree, if it has one).
        const cwd = params.cwd ?? (params.sessionId ? hub.getSession(params.sessionId).cwd : undefined);
        return { terminal: terminals.create({ ...params, cwd }) };
      },
      "terminals.attach": (params: P<"terminals.attach">, context) => {
        const previous = context.terminals.get(params.terminalId);
        if (previous) terminals.detach(params.terminalId, previous);
        const listener: OutputListener = (seq, data, geometry) =>
          context.peer.notify("terminal.output", { terminalId: params.terminalId, seq, data, ...geometry });
        const attached = terminals.attach(
          params.terminalId,
          listener,
          params.fromSeq,
          params.replayFormat,
          params.fromFrame,
          params.snapshot,
          context.bufferedAmount ? { bufferedAmount: context.bufferedAmount } : undefined,
        );
        context.terminals.set(params.terminalId, listener);
        return attached;
      },
      "terminals.replay": (params: P<"terminals.replay">) => terminals.replay(params.terminalId, params.afterFrame, params.throughFrame),
      "terminals.state": (params: P<"terminals.state">) => terminals.state(params.terminalId, params.snapshotId, params.offset),
      "terminals.detach": (params: P<"terminals.detach">, context) => {
        const listener = context.terminals.get(params.terminalId);
        if (listener) terminals.detach(params.terminalId, listener);
        context.terminals.delete(params.terminalId);
        return {};
      },
      "terminals.input": (params: P<"terminals.input">) => {
        terminals.input(params.terminalId, params.data);
        return {};
      },
      "terminals.resize": (params: P<"terminals.resize">) => {
        terminals.resize(params.terminalId, params.cols, params.rows);
        return {};
      },
      "ports.list": async () => ({ ports: await listPorts() }),
      "screen.start": async () => (await this.screen.get()).start(),
      "screen.access": async (params: P<"screen.access">) => (await this.screen.get()).access(params.ask === true),
      "screen.privacy": async (params: P<"screen.privacy">) => (await this.screen.get()).privacy(params),
      "screen.lockState": async () => (await this.screen.get()).lockState(),
      "screen.unlockDesktop": async (params: P<"screen.unlockDesktop">) => (await this.screen.get()).unlockDesktop(params.password),
      "fusion.start": async () => (await this.fusion.get()).start(),
      "fusion.stop": async () => {
        // Nothing to end on a host that never started Fusion: it isn't loaded for that.
        (await this.fusion.made())?.stop();
        return {};
      },
      "proxy.open": async (params: P<"proxy.open">, context) => context.proxy.open(params.port, params.direct),
      "direct.offer": async (params: P<"direct.offer">, context) => ({ sdp: await (await this.directPeer(context)).answer(params.sdp) }),
      "proxy.write": (params: P<"proxy.write">, context) => {
        context.proxy.write(params.streamId, params.data);
        return {};
      },
      "proxy.close": (params: P<"proxy.close">, context) => {
        context.proxy.close(params.streamId);
        return {};
      },
      "terminals.close": (params: P<"terminals.close">) => {
        terminals.close(params.terminalId);
        return {};
      },
      "desktop.reclaim": async (params: P<"desktop.reclaim">, context) => {
        const launch = await hub.reclaim(params.sessionId, {});
        this.adoptDesktop(params.sessionId, context);
        return launch;
      },
      ...mcpHandlers(hub),
      ...liveHandlers(() => this.live.get()),
    };
  }

  hasRemoteClients(): boolean {
    for (const context of this.connections.values()) {
      if (!context.local && context.unlocked) return true;
    }
    return false;
  }

  hasActiveScreen(): boolean {
    return this.screen.current?.hasActiveViewers() ?? false;
  }

  hasActiveLive(): boolean {
    return this.live.current?.hasActiveSession() ?? false;
  }

  /** True when any connected client is actively focused on `sessionId` in the foreground. */
  isSessionActivelyFocused(sessionId: string): boolean {
    for (const context of this.connections.values()) {
      if (context.unlocked && context.presence?.active && context.presence.focusedSessionId === sessionId) {
        return true;
      }
    }
    return false;
  }

  refreshKeepAwakeMetrics(): void {
    this.metrics.refreshKeepAwake();
  }

  onDemandChanged(listener: () => void): () => void {
    this.demandListeners.add(listener);
    return () => {
      this.demandListeners.delete(listener);
    };
  }

  private notifyDemandChanged(): void {
    for (const listener of this.demandListeners) {
      try {
        listener();
      } catch (error) {
        this.options.log(`[rpc] demand listener failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }

  async start(): Promise<void> {
    if (process.platform !== "win32" && !isNamedPipe(this.options.socketPath) && existsSync(this.options.socketPath)) {
      if (await probeLiveUnixSocket(this.options.socketPath)) {
        throw new Error(`a LinkShell host is already listening on ${this.options.socketPath}`);
      }
      rmSync(this.options.socketPath, { force: true });
    }
    await this.listen((server) => server.listen(this.options.socketPath), undefined, () => true);
    if (process.platform !== "win32" && !isNamedPipe(this.options.socketPath)) {
      try {
        chmodSync(this.options.socketPath, 0o600);
      } catch {
        // Ignore chmod failure on exotic filesystems.
      }
    }
    this.boundUnixSocket = true;
    if (process.platform !== "win32" && !isNamedPipe(this.options.socketPath)) {
      try {
        this.boundUnixSocketInode = statSync(this.options.socketPath, { bigint: true }).ino;
      } catch {
        this.boundUnixSocketInode = undefined;
      }
    }
    if (this.options.tcpPort !== undefined) {
      this.writeDevToken();
      this.tcpBoundHost = "127.0.0.1";
      // The unix socket is guarded by its directory's permissions; a TCP port is open to every
      // browser tab and local process on this machine, so it checks Origin/Host and requires
      // `run/dev.token` before granting `local: true` privileges.
      await this.listen(
        (server) => server.listen(this.options.tcpPort, "127.0.0.1"),
        isLocalDevelopmentClient,
        (req) => this.matchesDevToken(req),
      );
    }
    const heartbeatMs = this.options.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_MS;
    if (heartbeatMs > 0) {
      this.heartbeatTimer = setInterval(() => {
        for (const socket of this.sockets) {
          if (socket.readyState !== WebSocket.OPEN) continue;
          if (!this.aliveSockets.has(socket)) {
            socket.terminate();
            continue;
          }
          this.aliveSockets.delete(socket);
          try {
            socket.ping();
          } catch {
            socket.terminate();
          }
        }
      }, heartbeatMs);
      this.heartbeatTimer.unref?.();
    }
    this.metrics.start();
    if (this.boundUnixSocket && (this.options.socketGuardMs ?? 5_000) > 0) {
      this.socketGuardTimer = setInterval(() => void this.repairUnixSocket(), this.options.socketGuardMs ?? 5_000);
      this.socketGuardTimer.unref?.();
    }
  }

  /**
   * Rebinds `host.sock` when its file disappears. This host holds the instance lock, so the path is its to take;
   * the file can only have been removed by someone else's cleanup (an older CLI's sweep, a user's `rm`), and
   * without a rebind every new local client would see "no host" while the host keeps running unreachable.
   * Connections already open are untouched: they live on the old listener's accepted sockets.
   */
  private async repairUnixSocket(): Promise<void> {
    const path = this.options.socketPath;
    if (this.repairingSocket || !this.boundUnixSocket || existsSync(path)) return;
    this.repairingSocket = true;
    try {
      const previous = this.servers[0];
      await this.listen((server) => server.listen(path), undefined, () => true);
      const fresh = this.servers.pop()!;
      this.servers[0] = fresh;
      // Not closed now: libuv unlinks a unix listener's path when it closes, and that path is the new socket.
      // It is unreachable (its file is gone) and closes with the rest in stop().
      if (previous) this.replacedListeners.push(previous);
      try { chmodSync(path, 0o600); } catch {}
      try { this.boundUnixSocketInode = statSync(path, { bigint: true }).ino; } catch {}
      this.options.log(`[rpc] ${path} was removed by another process; listening on it again`);
    } catch (error) {
      this.options.log(`[rpc] could not rebind ${path}: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      this.repairingSocket = false;
    }
  }

  async stop(): Promise<void> {
    if (this.socketGuardTimer) {
      clearInterval(this.socketGuardTimer);
      this.socketGuardTimer = undefined;
    }
    for (const listener of this.replacedListeners.splice(0)) listener.close();
    this.stopUpgradeWatch();
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = undefined;
    }
    this.metrics.stop();
    await (await this.live.made())?.stop();
    (await this.fusion.made())?.stop();
    (await this.screen.made())?.stop();
    this.computerPreview.stop();
    // A connection tidies up after itself when its socket closes, and that reaches into the hub. The close
    // comes a moment after terminate(): waited for here (bounded so a stuck socket never stalls restart),
    // so that it isn't still to come when the hub and its database are gone.
    const closed = [...this.sockets]
      .filter((socket) => socket.readyState !== WebSocket.CLOSED)
      .map(
        (socket) =>
          new Promise<void>((resolve) => {
            let done = false;
            const finish = () => {
              if (done) return;
              done = true;
              clearTimeout(timer);
              resolve();
            };
            const timer = setTimeout(finish, 1_500);
            timer.unref?.();
            socket.once("close", finish);
          }),
      );
    for (const socket of this.sockets) socket.terminate();
    await Promise.all(closed);
    const unixSocketStillOwned = (): boolean => {
      if (process.platform === "win32" || !this.boundUnixSocket || isNamedPipe(this.options.socketPath)) return true;
      if (this.boundUnixSocketInode === undefined) return true;
      try {
        return statSync(this.options.socketPath, { bigint: true }).ino === this.boundUnixSocketInode;
      } catch {
        return false;
      }
    };
    const ownsUnixSocket = unixSocketStillOwned();
    await Promise.all(
      this.servers.map(
        (server, index) =>
          new Promise<void>((resolve) => {
            // libuv's uv__pipe_close() unconditionally unlinks the bound Unix socket path in C when
            // server.close() runs. If a replacement Host already rebound the path (different inode),
            // never call server.close() on the primary Unix listener or it would delete the live socket;
            // unref() releases the event loop and kernel exit closes the fd without touching the path.
            if (index === 0 && !ownsUnixSocket) {
              server.closeAllConnections?.();
              server.unref();
              resolve();
              return;
            }
            let done = false;
            const finish = () => {
              if (done) return;
              done = true;
              clearTimeout(timer);
              resolve();
            };
            const timer = setTimeout(finish, 1_500);
            timer.unref?.();
            server.close(finish);
            server.closeAllConnections?.();
          }),
      ),
    );
    if (process.platform !== "win32" && this.boundUnixSocket && !isNamedPipe(this.options.socketPath)) {
      if (ownsUnixSocket && unixSocketStillOwned()) {
        rmSync(this.options.socketPath, { force: true });
      }
      this.boundUnixSocket = false;
      this.boundUnixSocketInode = undefined;
    }
    if (this.devTokenPath) {
      rmSync(this.devTokenPath, { force: true });
      this.devTokenPath = undefined;
    }
    this.devToken = undefined;
  }

  /** The TCP port actually bound (useful when started with port 0). */
  tcpAddress(): number | undefined {
    const address = this.servers[1]?.address();
    return address && typeof address === "object" ? address.port : undefined;
  }

  /** True when the optional TCP server is bound strictly to loopback. */
  isTcpLoopbackOnly(): boolean {
    if (!this.servers[1]) return false;
    return this.tcpBoundHost === "127.0.0.1" || this.tcpBoundHost === "::1" || this.tcpBoundHost === "localhost";
  }

  /** Path to the per-boot `0600` bearer token file written when `tcpPort` is enabled. */
  devTokenFile(): string | undefined {
    return this.devTokenPath;
  }

  private writeDevToken(): void {
    const tokenHex = randomBytes(32).toString("hex");
    this.devToken = Buffer.from(tokenHex, "utf8");
    const runDir =
      this.options.runDir ?? (!isNamedPipe(this.options.socketPath) ? dirname(this.options.socketPath) : undefined);
    if (!runDir) return;
    mkdirSync(runDir, { recursive: true, mode: 0o700 });
    const filePath = join(runDir, "dev.token");
    writeFileSync(filePath, `${tokenHex}\n`, { mode: 0o600 });
    if (process.platform !== "win32") {
      try {
        chmodSync(filePath, 0o600);
      } catch {
        // Ignore chmod failure on exotic filesystems.
      }
    }
    this.devTokenPath = filePath;
  }

  private matchesDevToken(req: IncomingMessage | undefined): boolean {
    if (!this.devToken) return false;
    const candidate = extractDevBearerToken(req);
    if (!candidate) return false;
    const actual = Buffer.from(candidate, "utf8");
    return actual.length === this.devToken.length && timingSafeEqual(actual, this.devToken);
  }

  private listen(
    bind: (server: Server) => void,
    allowed?: (headers: { host?: string; origin?: string }) => boolean,
    isLocal: (req: IncomingMessage | undefined) => boolean = () => true,
  ): Promise<void> {
    const server = createServer((_, response) => {
      response.writeHead(426, { "content-type": "text/plain" });
      response.end("LinkShell host: WebSocket required\n");
    });
    const wss = new WebSocketServer({
      server,
      perMessageDeflate: false,
      maxPayload: 32 * 1024 * 1024,
      verifyClient: allowed && (({ req }: { req: IncomingMessage }) => allowed({ host: req.headers.host, origin: req.headers.origin })),
    });
    wss.on("error", (error) => {
      this.options.log(`[rpc] websocket server error: ${error instanceof Error ? error.message : String(error)}`);
    });
    wss.on("connection", (socket, req) => this.accept(socket, isLocal(req)));
    this.servers.push(server);
    return new Promise((resolve, reject) => {
      server.once("error", reject);
      server.once("listening", () => {
        server.off("error", reject);
        server.on("error", (error) => {
          this.options.log(`[rpc] http server error: ${error instanceof Error ? error.message : String(error)}`);
        });
        resolve();
      });
      bind(server);
    });
  }

  /** Makes this connection the terminal driving a handoff session. */
  private adoptDesktop(sessionId: string, context: ConnectionContext): void {
    // Already this terminal's session (e.g. after reclaim): keep the registration.
    if (context.desktops.has(sessionId)) return;
    const entry: {
      unregister: () => void;
      pendingYield?: (outcome: DesktopYieldOutcome) => void;
      inFlightYield?: Promise<DesktopYieldOutcome>;
    } = { unregister: () => {} };
    entry.unregister = this.options.hub.registerDesktop(sessionId, {
      yield: (timeoutMs?: number): Promise<DesktopYieldOutcome> => {
        if (entry.inFlightYield) return entry.inFlightYield;
        const budget =
          timeoutMs !== undefined && Number.isFinite(timeoutMs) && timeoutMs > 0
            ? Math.trunc(timeoutMs)
            : defaultHandoffYieldMs();
        const promise = new Promise<DesktopYieldOutcome>((resolve) => {
          let settled = false;
          const finish = (outcome: DesktopYieldOutcome) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            if (entry.pendingYield === finish) entry.pendingYield = undefined;
            if (entry.inFlightYield === promise) entry.inFlightYield = undefined;
            resolve(outcome);
          };
          const timer = setTimeout(() => {
            if (settled) return;
            // Reset shim yielded state on timeout so desktop retains ownership cleanly.
            try {
              context.peer.notify("desktop.yieldCancel", { sessionId });
            } catch {
              // Peer may already be closing.
            }
            finish("timeout");
          }, budget);
          timer.unref?.();
          entry.pendingYield = finish;
          try {
            context.peer.notify("desktop.yield", { sessionId });
          } catch {
            finish("disconnected");
          }
        });
        entry.inFlightYield = promise;
        return promise;
      },
      activity: (line) => context.peer.notify("desktop.remoteActivity", { sessionId, line }),
    });
    context.desktops.set(sessionId, entry);
  }

  private accept(socket: WebSocket, local: boolean): void {
    this.sockets.add(socket);
    this.aliveSockets.add(socket);
    const listeners: { message?: (text: string) => void; close?: () => void } = {};
    let cleaned = false;
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      this.sockets.delete(socket);
      this.aliveSockets.delete(socket);
      listeners.close?.();
    };
    socket.on("pong", () => {
      this.aliveSockets.add(socket);
    });
    socket.on("message", (data) => {
      this.aliveSockets.add(socket);
      listeners.message?.(data.toString());
    });
    socket.on("error", (error) => {
      this.options.log(`[rpc] socket error: ${error instanceof Error ? error.message : String(error)}`);
      cleanup();
      try {
        socket.terminate();
      } catch {
        // Socket already gone.
      }
    });
    socket.on("close", cleanup);
    this.connect({
      local,
      bufferedAmount: () => socket.bufferedAmount,
      send: (text) => {
        if (socket.readyState === WebSocket.OPEN) {
          try {
            socket.send(text);
          } catch (error) {
            this.options.log(`[rpc] socket send failed: ${error instanceof Error ? error.message : String(error)}`);
            cleanup();
            try {
              socket.terminate();
            } catch {
              // Socket already gone.
            }
          }
        }
      },
      close: () => socket.close(),
      onMessage: (listener) => (listeners.message = listener),
      onClose: (listener) => (listeners.close = listener),
    });
  }

  private readonly listeners = new Map<ConnectionContext, () => void>();

  private upgradeSignature(status: MachineUpgradeStatus): string {
    return JSON.stringify([
      status.state,
      status.phase ?? null,
      status.progress ?? null,
      status.updatedAt ?? null,
      status.detail ?? null,
      status.message ?? null,
      status.targetVersion ?? null,
      status.finishedAt ?? null,
      status.logTail ?? null,
    ]);
  }

  private syncUpgradeBroadcast(status: MachineUpgradeStatus, forceBroadcast = false): void {
    const sig = this.upgradeSignature(status);
    if (status.state === "running") {
      this.activeUpgradeSnapshot = status;
      this.ensureUpgradeWatch();
    } else {
      this.activeUpgradeSnapshot = undefined;
      this.stopUpgradeWatch();
    }
    if (forceBroadcast || sig !== this.lastUpgradePushSig) {
      this.lastUpgradePushSig = sig;
      this.broadcast("machine.upgrade", status);
    }
  }

  private ensureUpgradeWatch(): void {
    if (this.upgradeWatchTimer || !this.options.upgrade) return;
    this.upgradeWatchTimer = setInterval(() => {
      void this.pollUpgradeWatch();
    }, 750);
    this.upgradeWatchTimer.unref?.();
  }

  private stopUpgradeWatch(): void {
    if (this.upgradeWatchTimer) {
      clearInterval(this.upgradeWatchTimer);
      this.upgradeWatchTimer = undefined;
    }
    this.upgradeWatchInFlight = false;
  }

  private async pollUpgradeWatch(): Promise<void> {
    if (this.upgradeWatchInFlight || !this.options.upgrade) return;
    this.upgradeWatchInFlight = true;
    try {
      const activeTurns = this.options.hub
        .listSessions({ limit: 200 })
        .sessions.filter((session) => session.state === "running").length;
      const gateway = this.gateway?.status() ?? { status: "off" as const, devices: [] };
      const status = await this.options.upgrade({
        action: "status",
        activeTurns,
        gateway,
      });
      this.syncUpgradeBroadcast(status);
    } catch {
      // Transient status read errors do not abort the background upgrade.
    } finally {
      this.upgradeWatchInFlight = false;
    }
  }

  private startPushes(context: ConnectionContext): void {
    const start = this.listeners.get(context);
    this.listeners.delete(context);
    start?.();
    if (this.activeUpgradeSnapshot?.state === "running") {
      context.peer.notify("machine.upgrade", this.activeUpgradeSnapshot);
    }
  }

  private unlock(context: ConnectionContext): void {
    if (context.unlocked) return;
    context.unlocked = true;
    this.startPushes(context);
    this.live.current?.onClientConnected(context);
    if (!context.local) this.notifyDemandChanged();
  }

  /** The connection's direct channel, made (and its WebRTC stack loaded) when the device first offers one. */
  private directPeer(context: ConnectionContext): Promise<DirectPeer> {
    context.directing ??= import("../direct.js").then(
      ({ DirectPeer }) => (context.direct = new DirectPeer(this.options.machineInfo().direct?.iceServers ?? [], this.options.log)),
      (error: unknown) => {
        context.directing = undefined;
        throw error;
      },
    );
    return context.directing;
  }

  setGateway(gateway: GatewayLink | undefined): void {
    this.gateway = gateway;
  }

  onGatewayRefresh(refresh: () => GatewayStatus): void {
    this.refreshGateway = refresh;
  }

  /** A notification to every connected client. */
  broadcast<N extends NotificationName>(name: N, params: NotificationParams<N>): void {
    for (const [peer, context] of this.connections) if (context.unlocked) peer.notify(name, params);
  }

  /** Serves one client connection over `transport` until it closes. */
  connect(transport: RpcTransport): void {
    const peer = new RpcPeer({
      send: (text) => transport.send(text),
      onRequest: (method, params, _id, signal) => this.dispatch(method, params, context, signal),
    });
    const context: ConnectionContext = {
      local: transport.local,
      deviceId: transport.deviceId,
      bufferedAmount: transport.bufferedAmount,
      unlocked: transport.local || !this.options.access?.enabled,
      close: () => transport.close(),
      desktops: new Map(),
      subscriptions: new Map(),
      terminals: new Map(),
      proxy: new ProxyStreams(
        {
          data: (streamId, data) => peer.notify("proxy.data", { streamId, data }),
          closed: (streamId, error) => peer.notify("proxy.closed", error ? { streamId, error } : { streamId }),
          bufferedAmount: transport.bufferedAmount,
        },
        () => context.direct,
      ),
      peer,
    };
    this.connections.set(context.peer, context);
    const stops: Array<() => void> = [];
    // A locked connection hears nothing until it unlocks: these carry sessions, prompts and terminals.
    this.listeners.set(context, () => {
      // Coalesce rapid activity-title-only summary broadcasts per session (~120 ms trailing)
      // while flushing every state, permission, subagent, title, or activity-kind change immediately.
      const lastSummarySig = new Map<string, string>();
      const pendingSummaries = new Map<
        string,
        { timer: ReturnType<typeof setTimeout>; latest?: import("@linkshell/wire").SessionSummary }
      >();
      const summaryCriticalSig = (s: import("@linkshell/wire").SessionSummary) =>
        `${s.state}|${s.pendingPermissions}|${s.archived ? 1 : 0}|${s.title ?? ""}|${s.driver ?? ""}|${s.model ?? ""}|${s.permission?.requestId ?? ""}|${s.asyncQuestions?.length ?? 0}|${s.subagents?.running ?? 0}/${s.subagents?.total ?? 0}|${s.tasks?.running ?? 0}/${s.tasks?.total ?? 0}|${s.activity?.kind ?? ""}|${s.queue?.length ?? 0}`;
      const flushSummary = (session: import("@linkshell/wire").SessionSummary) => {
        const entry = pendingSummaries.get(session.id);
        if (entry) {
          clearTimeout(entry.timer);
          pendingSummaries.delete(session.id);
        }
        lastSummarySig.set(session.id, summaryCriticalSig(session));
        context.peer.notify("session.summary", { session });
      };
      stops.push(
        () => {
          for (const entry of pendingSummaries.values()) clearTimeout(entry.timer);
          pendingSummaries.clear();
          lastSummarySig.clear();
        },
        this.options.hub.onInteraction((agent, request) => context.peer.notify("agent.interaction", { agent, request })),
        this.options.hub.onAgent((agent) => context.peer.notify("agent.changed", { agent })),
        this.options.hub.onSummary((session) => {
          const sig = summaryCriticalSig(session);
          const prevSig = lastSummarySig.get(session.id);
          if (prevSig !== sig) {
            flushSummary(session);
            return;
          }
          const existing = pendingSummaries.get(session.id);
          if (existing) {
            existing.latest = session;
            return;
          }
          // Leading edge goes out immediately; subsequent same-kind activity ticks coalesce for 120 ms.
          context.peer.notify("session.summary", { session });
          const entry: { timer: ReturnType<typeof setTimeout>; latest?: import("@linkshell/wire").SessionSummary } = {
            timer: setTimeout(() => {
              pendingSummaries.delete(session.id);
              if (entry.latest) context.peer.notify("session.summary", { session: entry.latest });
            }, 120),
          };
          entry.timer.unref();
          pendingSummaries.set(session.id, entry);
        }),
        this.options.hub.onSide((sessionId, side, closed) => context.peer.notify("session.side", closed ? { sessionId, side, closed } : { sessionId, side })),
        this.options.hub.onRemoved((sessionId) => {
          const entry = pendingSummaries.get(sessionId);
          if (entry) {
            clearTimeout(entry.timer);
            pendingSummaries.delete(sessionId);
          }
          lastSummarySig.delete(sessionId);
          context.subscriptions.get(sessionId)?.close?.();
          context.subscriptions.delete(sessionId);
          context.peer.notify("session.removed", { sessionId });
        }),
        this.options.terminals.onChange((terminal, closed) =>
          context.peer.notify("terminal.changed", closed ? { terminal, closed } : { terminal }),
        ),
      );
    });
    if (context.unlocked) {
      this.startPushes(context);
      this.live.current?.onClientConnected(context);
      if (!context.local) this.notifyDemandChanged();
    }
    transport.onMessage((text) => context.peer.receive(text));
    transport.onClose(() => {
      const wasRemoteUnlocked = !context.local && context.unlocked;
      this.connections.delete(context.peer);
      let unlockedCount = 0;
      for (const c of this.connections.values()) {
        if (c.unlocked) unlockedCount += 1;
      }
      this.live.current?.onClientDisconnected(context, unlockedCount);
      if (wasRemoteUnlocked) this.notifyDemandChanged();
      this.listeners.delete(context);
      for (const stop of stops) stop();
      for (const [terminalId, listener] of context.terminals) this.options.terminals.detach(terminalId, listener);
      context.terminals.clear();
      for (const [sessionId, subscriber] of context.subscriptions) this.options.hub.unsubscribe(sessionId, subscriber);
      context.subscriptions.clear();
      // A terminal that went away can't be driving anything; release waiters.
      for (const entry of context.desktops.values()) {
        const finish = entry.pendingYield;
        entry.pendingYield = undefined;
        finish?.("disconnected");
        entry.unregister();
      }
      context.desktops.clear();
      context.proxy.closeAll();
      // A channel still being made is closed once it is.
      void context.directing?.then((direct) => direct.close(), () => {});
      context.peer.close();
    });
  }

  private async dispatch(method: string, params: unknown, context: ConnectionContext, signal: AbortSignal): Promise<unknown> {
    if (signal.aborted) throw RpcError.app("internal", `请求已取消（${method}）`);
    if (!isMethodName(method)) throw new RpcError(RPC_METHOD_NOT_FOUND, `unknown method ${method}`);
    // The terminal shim's methods launch local processes with a given environment: never over the network.
    if (method.startsWith("desktop.") && !context.local) throw RpcError.app("forbidden", `${method} 只能在电脑本机上使用`);
    // Older apps can't unlock: the message is what they show.
    if (!context.unlocked && method !== "machine.info" && method !== "access.unlock") throw RpcError.app("locked", "这台电脑设置了访问密码，请更新 App 后输入密码");
    const parsed = methods[method].params.safeParse(params ?? {});
    if (!parsed.success) {
      throw new RpcError(RPC_INVALID_PARAMS, `参数无效（${method}）`, {
        code: "invalid_params",
        issues: parsed.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`),
      });
    }
    const handler = this.handlers[method] as Handler;
    try {
      const warming = this.options.hub.waitForAgent(parsed.data as { agent?: string; sessionId?: string });
      if (warming) {
        await warming;
        if (signal.aborted) throw RpcError.app("internal", `请求已取消（${method}）`);
      }
      return await handler(parsed.data as never, context, signal);
    } catch (error) {
      if (!(error instanceof RpcError)) this.options.log(`[rpc] ${method} failed: ${error instanceof Error ? error.stack : String(error)}`);
      throw error;
    }
  }
}

function sniffBase64Mime(base64: string): string {
  const head = Buffer.from(base64.slice(0, 24), "base64");
  if (head.length >= 8 && head[0] === 0x89 && head[1] === 0x50 && head[2] === 0x4e && head[3] === 0x47) return "image/png";
  if (head.length >= 3 && head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return "image/jpeg";
  if (head.length >= 6 && head.subarray(0, 4).toString("ascii") === "GIF8") return "image/gif";
  if (head.length >= 12 && head.subarray(0, 4).toString("ascii") === "RIFF" && head.subarray(8, 12).toString("ascii") === "WEBP") return "image/webp";
  if (head.length >= 4 && head.subarray(0, 4).toString("ascii") === "%PDF") return "application/pdf";
  return "application/octet-stream";
}
