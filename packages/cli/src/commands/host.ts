import { spawn, type ChildProcess } from "node:child_process";
import { chmodSync, existsSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { constants as osConstants, networkInterfaces } from "node:os";
import { join } from "node:path";
import {
  RELAY_PATH,
  type GatewayStatus,
  type KeepAwakeMode,
  type MachineKeepAwake,
  type MachinePower,
} from "@linkshell/wire";
import { drainAccountRefreshOnExit, getCachedToken, isLoggedIn, loadAuth } from "../auth.js";
import { readHostLockPid, resolveHostRunDir } from "../utils/bundle-stamp.js";
import * as daemon from "../utils/daemon.js";
import { isLanGateway } from "../utils/lan-gateway.js";
import { displayWidth, padDisplay, stderrStyle, stdoutStyle, type TtyReadable } from "../utils/format.js";
import { isPidAlive } from "../utils/pid.js";

// node:sqlite prints an ExperimentalWarning on load; it is expected here and
// only confuses users. Must run before the host (and node:sqlite) is imported.
export function silenceSqliteWarning(): void {
  const emit = process.emitWarning.bind(process);
  process.emitWarning = ((warning: string | Error, ...rest: unknown[]) => {
    const message = typeof warning === "string" ? warning : warning.message;
    if (message.includes("SQLite")) return;
    return (emit as (...args: unknown[]) => void)(warning, ...rest);
  }) as typeof process.emitWarning;
}

export type HostMode = "app" | "service";

export interface HostConfig {
  /** v2 gateway base URL (ws:// or wss://), or "off". Unset: the official gateway once logged in. */
  gateway?: string;
  /** Set once `linkshell setup` has run here (by itself on the first start, or by hand). */
  setup?: "done";
  /** Idle sleep prevention mode ("smart" default, "always", or "off"). */
  keepAwake?: KeepAwakeMode;
  /** Same-Wi-Fi LAN gateway port configured via `linkshell host --lan`. */
  lanPort?: number;
  /** Explicit Host lifecycle owner: "app" (Desktop quits Host) or "service" (24/7 OS supervisor). */
  hostMode?: HostMode;
  [key: string]: unknown;
}

export interface HostModeStatus {
  hostMode: HostMode;
  serviceInstalled: boolean;
  serviceRunning: boolean;
}

export function normalizeHostMode(value: unknown): HostMode | undefined {
  return value === "app" || value === "service" ? value : undefined;
}

/**
 * Resolves the authoritative `hostMode` ("app" | "service") for `home`, along with OS service state.
 * If `config.json` has no `hostMode` yet, infers `"service"` when the home-matching OS service is
 * installed and enabled, else `"app"`. Optionally persists the inferred mode on first run.
 */
export async function resolveHostMode(
  home = daemon.linkshellDir(),
  options: {
    persistInferred?: boolean;
    getServiceStatus?: (home: string) => Promise<{ installed: boolean; running: boolean; loaded?: boolean; enabled?: boolean } | undefined>;
  } = {},
): Promise<HostModeStatus> {
  const config = readHostConfig(home);
  const serviceStatus = options.getServiceStatus
    ? await options.getServiceStatus(home).catch(() => undefined)
    : await import("./service.js")
        .then(({ getHomeServiceStatus }) => getHomeServiceStatus({ linkshellHome: home }))
        .catch(() => undefined);

  const serviceInstalled = Boolean(serviceStatus?.installed);
  const serviceRunning = Boolean(serviceStatus?.running);
  const configured = normalizeHostMode(config.hostMode);
  if (configured) {
    return { hostMode: configured, serviceInstalled, serviceRunning };
  }

  const inferred: HostMode =
    serviceInstalled && serviceStatus?.enabled !== false && (serviceRunning || serviceStatus?.loaded || serviceStatus?.enabled === true)
      ? "service"
      : "app";

  if (options.persistInferred) {
    try {
      writeHostConfig(home, { ...config, hostMode: inferred });
    } catch {
      // Non-fatal if home is read-only or virtual in unit tests.
    }
  }
  return { hostMode: inferred, serviceInstalled, serviceRunning };
}

/** Explicitly switches `hostMode` between `"app"` (Desktop-owned) and `"service"` (24/7 OS supervisor). */
export async function setHostMode(
  mode: HostMode,
  options: { home?: string; ensureRunning?: boolean; gateway?: string } = {},
): Promise<HostModeStatus> {
  const home = options.home ?? daemon.linkshellDir();
  const { runInstallService, runUninstallService } = await import("./service.js");
  if (mode === "service") {
    await runInstallService({ linkshellHome: home, gateway: options.gateway });
    writeHostConfig(home, { ...readHostConfig(home), hostMode: "service" });
  } else {
    const wasRunning = Boolean(daemon.readPid("host")) || Boolean(await withRunningHost(async () => true));
    await runUninstallService({ linkshellHome: home });
    writeHostConfig(home, { ...readHostConfig(home), hostMode: "app" });
    if (options.ensureRunning !== false && wasRunning) {
      await ensureHostRunning();
    }
  }
  return resolveHostMode(home);
}

export function parseKeepAwakeOption(raw: string): KeepAwakeMode {
  const mode = raw.trim().toLowerCase();
  if (mode === "smart" || mode === "always" || mode === "off") return mode;
  throw new Error(`Invalid --keep-awake mode "${raw}". Expected smart, always, or off.`);
}

export function parseLanOption(raw: boolean | string): "off" | number {
  if (raw === true) return 8787;
  const trimmed = String(raw).trim().toLowerCase();
  if (trimmed === "off" || trimmed === "false") return "off";
  const port = Number(trimmed);
  if (Number.isInteger(port) && port >= 1 && port <= 65535) return port;
  throw new Error(`Invalid --lan value "${raw}". Pass a port (e.g. 8787), omit for 8787, or pass "off".`);
}

// Exclude loopback, VPN/mesh tunnels, and container/VM virtual bridges so LAN detection picks the real NIC.
const VIRTUAL_INTERFACE_RE = /^(lo|utun|tun|tap|docker|br-|veth|virbr|podman|cni|flannel|wg|zt|lxc|lxd|incus|vmnet|tailscale|cali|weave|kube)/i;

export function findLanIpv4(interfaces = networkInterfaces()): string | undefined {
  const isPrivateRfc1918 = (ip: string) =>
    ip.startsWith("192.168.") ||
    ip.startsWith("10.") ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(ip);
  let fallback: string | undefined;
  let virtualFallback: string | undefined;
  for (const [name, addrs] of Object.entries(interfaces)) {
    if (!addrs) continue;
    const isVirtual = VIRTUAL_INTERFACE_RE.test(name);
    for (const addr of addrs) {
      if (addr.family !== "IPv4" || addr.internal) continue;
      if (!isVirtual && isPrivateRfc1918(addr.address)) return addr.address;
      if (!isVirtual) fallback ??= addr.address;
      else virtualFallback ??= addr.address;
    }
  }
  return fallback ?? virtualFallback;
}

export function configureLanGateway(
  home: string,
  option: "off" | number,
  deps: {
    readGatewayPid?: () => number | null;
    readGatewayLaunch?: (pid?: number) => { pid?: number; port?: number; host?: string } | undefined;
    stopGatewayDaemon?: () => boolean;
    spawnGatewayDaemon?: (port: number) => number;
  } = {},
): { gatewayUrl?: string; startedLocalGateway: boolean; stoppedLocalGateway?: boolean; port?: number } {
  const readGatewayPid = deps.readGatewayPid ?? (() => daemon.readPid("gateway"));
  const readGatewayLaunch = deps.readGatewayLaunch ?? ((pid?: number) => daemon.readGatewayLaunch(pid));
  const stopGatewayDaemon = deps.stopGatewayDaemon ?? (() => daemon.stopDaemon("gateway"));
  const spawnGatewayDaemon = deps.spawnGatewayDaemon ?? spawnLanGatewayDaemon;

  const current = readHostConfig(home);
  if (option === "off") {
    const next: HostConfig = { ...current };
    const previousLanPort = next.lanPort;
    if (previousLanPort !== undefined && next.gateway?.startsWith("ws://") && next.gateway.endsWith(`:${previousLanPort}`)) {
      delete next.gateway;
    }
    delete next.lanPort;
    writeHostConfig(home, next);
    delete process.env.LINKSHELL_LAN_PORT;
    let stoppedLocalGateway = false;
    const gwPid = readGatewayPid();
    if (gwPid) {
      const launch = readGatewayLaunch(gwPid);
      // Stop the local gateway daemon if it was started for LAN mode (avoid stopping an unrelated self-hosted gateway).
      const matchesLanPort = previousLanPort !== undefined && (launch?.port === undefined || launch.port === previousLanPort);
      const matchesLanUrl =
        previousLanPort === undefined &&
        current.gateway?.startsWith("ws://") &&
        launch?.port !== undefined &&
        current.gateway.endsWith(`:${launch.port}`);
      if (matchesLanPort || matchesLanUrl) {
        stoppedLocalGateway = stopGatewayDaemon();
      }
    }
    return { startedLocalGateway: false, stoppedLocalGateway };
  }
  const lanIp = findLanIpv4() ?? "127.0.0.1";
  const gatewayUrl = `ws://${lanIp}:${option}`;
  let startedLocalGateway = false;
  if (!readGatewayPid()) {
    spawnGatewayDaemon(option);
    startedLocalGateway = true;
  }
  writeHostConfig(home, { ...current, gateway: gatewayUrl, lanPort: option });
  process.env.LINKSHELL_LAN_PORT = String(option);
  return { gatewayUrl, startedLocalGateway, port: option };
}

/**
 * LAN mode's gateway is this computer's own: nothing else starts it again after the computer
 * restarts, and its address moves with the network. Whoever is about to connect to it calls this.
 */
export function ensureLanGateway(
  home: string,
  deps: {
    readGatewayPid?: () => number | null;
    spawnGatewayDaemon?: (port: number) => number;
    findLanIp?: () => string | undefined;
  } = {},
): { url: string; started: boolean } | undefined {
  const config = readHostConfig(home);
  const port = config.lanPort;
  if (port === undefined || !isLanGateway(config.gateway, port)) return undefined;
  const url = `ws://${(deps.findLanIp ?? findLanIpv4)() ?? "127.0.0.1"}:${port}`;
  if (url !== config.gateway) writeHostConfig(home, { ...config, gateway: url });
  if ((deps.readGatewayPid ?? (() => daemon.readPid("gateway")))()) return { url, started: false };
  (deps.spawnGatewayDaemon ?? spawnLanGatewayDaemon)(port);
  return { url, started: true };
}

function spawnLanGatewayDaemon(port: number): number {
  return daemon.spawnDaemon("gateway", ["gateway", "--_foreground-gw", "--port", String(port)]);
}

export function describePowerAndKeepAwake(
  metrics: { power?: MachinePower; keepAwake?: MachineKeepAwake } | undefined,
): string | undefined {
  if (!metrics?.keepAwake && !metrics?.power) return undefined;
  const parts: string[] = [];
  if (metrics.keepAwake) {
    const { mode, active, reason } = metrics.keepAwake;
    if (mode === "off") {
      parts.push("keep-awake off");
    } else if (active) {
      parts.push(`keep-awake ${mode} (active${reason && reason !== mode ? `: ${reason.replace(/_/g, " ")}` : ""})`);
    } else {
      parts.push(`keep-awake ${mode} (idle)`);
    }
  }
  if (metrics.power) {
    const { onBattery, percent, charging } = metrics.power;
    const pct = typeof percent === "number" ? ` ${Math.round(percent)}%` : "";
    if (onBattery) {
      parts.push(`battery${pct}${charging ? " (charging)" : ""}`);
    } else {
      parts.push(`AC power${pct}`);
    }
  }
  return parts.join(" · ");
}

/** LinkShell's own gateway: an iTool member's computers are reachable there. */
export const OFFICIAL_GATEWAY = "wss://gateway.itool.tech";

/** Whether two gateway addresses name the same one, however they were typed (scheme, trailing slash). */
export function sameGateway(a: string | undefined, b: string): boolean {
  const key = (address: string) => {
    try {
      const url = new URL(address.trim().replace(/^http/i, "ws"));
      if (url.protocol !== "ws:" && url.protocol !== "wss:") return undefined;
      let path = url.pathname.replace(/\/+$/, "");
      if (path.endsWith(RELAY_PATH)) path = path.slice(0, -RELAY_PATH.length);
      return `${url.origin}${path}`;
    } catch {
      return undefined;
    }
  };
  const value = a === undefined ? undefined : key(a);
  return value !== undefined && value === key(b);
}

/**
 * Where devices reach this computer from outside the LAN: LINKSHELL_GATEWAY,
 * else the saved choice, else the official gateway when logged in.
 */
export function resolveGateway(home: string): string | undefined {
  const chosen = process.env.LINKSHELL_GATEWAY || readHostConfig(home).gateway;
  if (chosen === "off") return undefined;
  // A config.json written by 1.x holds a gateway URL ending in /ws.
  if (chosen) {
    const url = chosen.replace(/\/ws\/?$/, "");
    // An explicit official URL must not keep a logged-out computer on its old account.
    return sameGateway(url, OFFICIAL_GATEWAY) && !isLoggedIn() ? undefined : url;
  }
  return isLoggedIn() ? OFFICIAL_GATEWAY : undefined;
}

function configPath(home: string): string {
  return join(home, "config.json");
}

export function readHostConfig(home: string): HostConfig {
  try {
    return JSON.parse(readFileSync(configPath(home), "utf8")) as HostConfig;
  } catch {
    return {};
  }
}

export function writeHostConfig(home: string, config: HostConfig): void {
  daemon.ensurePrivateDir(home);
  const target = configPath(home);
  const temporary = `${target}.${process.pid}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
  renameSync(temporary, target);
  if (process.platform !== "win32") {
    try { chmodSync(target, 0o600); } catch {}
  }
}

const TRANSIENT_HOST_ERROR_CODES = new Set(["EPIPE", "ECONNRESET", "ERR_IPC_CHANNEL_CLOSED"]);

function errorCodeOf(error: unknown): string | undefined {
  if (!error || typeof error !== "object") return undefined;
  const code = (error as { code?: unknown }).code;
  if (typeof code === "string" && code) return code;
  const cause = (error as { cause?: unknown }).cause;
  return cause && cause !== error ? errorCodeOf(cause) : undefined;
}

/** Transient socket/pipe errors that must be logged without crashing the Host daemon. */
export function isTransientHostError(error: unknown): boolean {
  const code = errorCodeOf(error);
  return Boolean(code && TRANSIENT_HOST_ERROR_CODES.has(code));
}

function redactCrashText(text: string): string {
  return text
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [REDACTED]")
    .replace(/desktop=[A-Za-z0-9_-]+/g, "desktop=[REDACTED]")
    .replace(/\b[a-f0-9]{64}\b/gi, "[REDACTED_HEX64]");
}

/** Atomically writes `<home>/host-crash.json` (`0600`) for post-mortem diagnostics and `support-bundle`. */
export function writeHostCrashRecord(home: string, error: unknown, version: string): string {
  daemon.ensurePrivateDir(home);
  const target = join(home, "host-crash.json");
  const err = error instanceof Error ? error : new Error(String(error));
  const payload = {
    ts: new Date().toISOString(),
    pid: process.pid,
    version,
    platform: process.platform,
    arch: process.arch,
    name: err.name,
    code: errorCodeOf(error) ?? null,
    message: redactCrashText(err.message),
    stack: err.stack ? redactCrashText(err.stack) : undefined,
  };
  const temporary = `${target}.${process.pid}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 });
  renameSync(temporary, target);
  if (process.platform !== "win32") {
    try { chmodSync(target, 0o600); } catch {}
  }
  return target;
}

export interface UncaughtExceptionPolicyDeps {
  home: string;
  version: string;
  log: (message: string) => void;
  gracefulClose: () => Promise<void>;
  cleanupPid?: () => void;
  exit?: (code: number) => void;
  forceExitMs?: number;
}

/**
 * Pillar 3.1 Host `uncaughtException` policy:
 * - Transient socket/pipe errors (`EPIPE`, `ECONNRESET`, `ERR_IPC_CHANNEL_CLOSED`): log and keep running.
 * - Fatal throws: log stack, write `<home>/host-crash.json` (`0600`), trigger bounded graceful shutdown,
 *   and enforce a hard 3s `process.exit(1)` (`.unref()`) so `launchd`/`systemd`/Desktop cleanly restarts Host.
 */
export function createUncaughtExceptionHandler(deps: UncaughtExceptionPolicyDeps): (error: unknown) => void {
  let fatalInProgress = false;
  const exit = deps.exit ?? ((code: number) => process.exit(code));
  const cleanupPid = deps.cleanupPid ?? (() => daemon.removePid("host", process.pid, deps.home));
  const forceExitMs = deps.forceExitMs ?? 3_000;

  return (error: unknown) => {
    const err = error instanceof Error ? error : new Error(String(error));
    if (isTransientHostError(error)) {
      deps.log(`[host] transient uncaught (${errorCodeOf(error)}): ${err.message}`);
      return;
    }
    deps.log(`[host] fatal uncaught exception: ${err.stack ?? err.message}`);
    if (fatalInProgress) return;
    fatalInProgress = true;
    try {
      writeHostCrashRecord(deps.home, err, deps.version);
    } catch (writeError) {
      deps.log(`[host] failed to write host-crash.json: ${writeError instanceof Error ? writeError.message : String(writeError)}`);
    }
    const forceTimer = setTimeout(() => {
      deps.log(`[host] fatal shutdown timed out after ${forceExitMs}ms; forcing exit(1)`);
      try { cleanupPid(); } catch {}
      if (!deps.cleanupPid) {
        try { daemon.cleanupForcedArtifacts?.("host", process.pid, deps.home); } catch {}
      }
      exit(1);
    }, forceExitMs);
    forceTimer.unref();
    void deps.gracefulClose()
      .catch(() => {})
      .finally(() => {
        clearTimeout(forceTimer);
        try { cleanupPid(); } catch {}
        exit(1);
      });
  };
}

/** The host keeps its state in node:sqlite, unflagged from Node 22.13. */
export function hostRuntimeOk(): boolean {
  const [major = 0, minor = 0] = process.versions.node.split(".").map(Number);
  return major > 22 || (major === 22 && minor >= 13);
}

export function assertHostRuntime(): void {
  if (hostRuntimeOk()) return;
  process.stderr.write(
    `\n  LinkShell's host needs Node.js 22.13 or newer (this is ${process.version}).\n` +
      "  Upgrade Node (for example: nvm install 22, or brew upgrade node), then try again.\n\n",
  );
  process.exit(1);
}

/** What commands use to find, reach and stop a host: the host package's light entry, not the host itself. */
async function loadHost() {
  assertHostRuntime();
  silenceSqliteWarning();
  return import("@linkshell/host/core");
}

/** The host itself: only for the process that runs one. */
async function loadHostDaemon() {
  assertHostRuntime();
  silenceSqliteWarning();
  return import("@linkshell/host");
}

/** The environment a parent wrote on stdin as one JSON object of strings; undefined when it wrote none. */
async function readEnvFromStdin(timeoutMs = 15_000): Promise<NodeJS.ProcessEnv | undefined> {
  const text = await new Promise<string>((resolve) => {
    let data = "";
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      process.stdin.off("data", onData);
      process.stdin.pause();
      resolve(data);
    };
    const onData = (chunk: string) => { data += chunk; if (data.length > 16 * 1024 * 1024) { data = ""; done(); } };
    const timer = setTimeout(() => { data = ""; done(); }, timeoutMs);
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", onData);
    process.stdin.once("end", done);
    process.stdin.once("error", () => { data = ""; done(); });
  });
  try {
    const parsed = JSON.parse(text) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
    const env: NodeJS.ProcessEnv = {};
    for (const [key, value] of Object.entries(parsed)) if (typeof value === "string") env[key] = value;
    return env.PATH ? env : undefined;
  } catch {
    return undefined;
  }
}

/** Runs the host in this process until SIGINT/SIGTERM/SIGHUP. */
export async function runHostForeground(version: string): Promise<void> {
  process.env.LINKSHELL_HOST_VERSION = version;
  // The login shell (often half a second, up to the 8 s budget) is read while the host package loads and the host
  // takes its lock; it is only needed once agents are constructed.
  let envLog: (message: string) => void = () => {};
  const fromStdin = process.env.LINKSHELL_ENV_FROM_STDIN === "1";
  delete process.env.LINKSHELL_ENV_FROM_STDIN;
  const readShellEnv = () =>
    import("@linkshell/host/shell-env").then((mod) => mod.resolveLoginShellEnv(undefined, (message) => envLog(message)));
  const envReady = process.env.LINKSHELL_ENV_FROM_TERMINAL === "1"
    ? Promise.resolve(process.env)
    // The desktop read it while its window loaded (spawnDaemon's `loginShellEnv`); without it, as always.
    : fromStdin
      ? readEnvFromStdin().then((given) => (given ? { ...process.env, ...given } : readShellEnv()))
      : readShellEnv();
  const host = await loadHostDaemon();
  const home = host.defaultHome();
  daemon.ensurePrivateDir(home);
  const log = (message: string) => {
    try {
      process.stderr.write(`${new Date().toISOString()} ${message}\n`);
    } catch {
      // Never let a transient stderr I/O error crash the host (e.g. inside uncaughtException).
    }
  };
  let gracefulStop: (() => Promise<void>) | undefined;
  let shutdownRequested = false;
  let earlyShutdown = false;
  let inStartHost = false;
  let earlyHardDeadline: ReturnType<typeof setTimeout> | undefined;
  let requestShutdown: (() => void) | undefined;
  const handleTermSignal = () => {
    if (requestShutdown) {
      requestShutdown();
      return;
    }
    earlyShutdown = true;
    if (!inStartHost) {
      if (shutdownRequested) return;
      shutdownRequested = true;
      log("[host] received termination signal before startup completed; exiting");
      daemon.clearHostLaunchState(home, process.pid);
      process.exit(0);
    }
    if (!earlyHardDeadline) {
      log("[host] received termination signal while starting; waiting to stop cleanly");
      earlyHardDeadline = setTimeout(() => {
        log("[host] startup termination timed out after 8s; forcing exit");
        try {
          if (typeof daemon.cleanupForcedArtifacts === "function") daemon.cleanupForcedArtifacts("host", process.pid);
          else daemon.removePid("host", process.pid);
        } catch {}
        process.exit(1);
      }, 8_000);
      earlyHardDeadline.unref();
    }
  };
  process.on("SIGINT", handleTermSignal);
  process.on("SIGTERM", handleTermSignal);
  process.on("SIGHUP", handleTermSignal);
  const onUncaught = createUncaughtExceptionHandler({
    home,
    version,
    log,
    gracefulClose: async () => {
      if (gracefulStop) await gracefulStop();
    },
  });
  process.on("uncaughtException", onUncaught);
  process.on("unhandledRejection", (reason) =>
    log(`[host] unhandled rejection: ${reason instanceof Error ? (reason.stack ?? reason.message) : String(reason)}`),
  );
  // Started from a terminal (by `linkshell`): use that environment as is.
  // Otherwise (launchd, systemd, a bare process) recover the login shell's.
  envLog = log;
  const env = envReady;
  const adapter = process.env.LINKSHELL_CLAUDE_ADAPTER;
  const devPort = process.env.LINKSHELL_DEV_PORT ? Number(process.env.LINKSHELL_DEV_PORT) : undefined;
  const stopLogRotation = daemon.startPeriodicLogRotation(daemon.getLogFile("host"));

  inStartHost = true;
  let running: Awaited<ReturnType<typeof host.startHost>>;
  try {
    running = await host.startHost({
      version,
      backgroundAgentStartup: true,
      // Only the process that owns the home records itself: a duplicate that lost the lock must not overwrite the
      // pid and cold-start state older CLIs and desktops read to find the real host.
      onInstanceLocked: () => {
        try {
          daemon.savePid("host", process.pid);
          daemon.saveHostLaunchState(process.pid, version, home);
        } catch {
          // Advisory for older clients only.
        }
      },
      onListening: (port) => {
        daemon.savePid("host", process.pid);
        daemon.saveHostLaunch(process.pid, port);
        daemon.clearHostLaunchState(home, process.pid);
      },
      env,
      log,
      shutdown: () => { if (requestShutdown) requestShutdown(); else earlyShutdown = true; },
      upgrade: async ({ action, force, activeTurns, gateway }) => {
        const { checkRemoteUpgrade, getRemoteUpgradeStatus, startRemoteUpgrade } = await import("./remote-upgrade.js");
        if (action === "start") {
          return startRemoteUpgrade({ home, currentVersion: version, activeTurns, gateway, force }, { env: await env });
        }
        if (action === "status") {
          return getRemoteUpgradeStatus({ home, currentVersion: version, activeTurns, gateway }, { env: await env });
        }
        return checkRemoteUpgrade({ home, currentVersion: version, activeTurns, gateway }, { env: await env });
      },
      gateway: {
        // Asked before each connection, so a LAN gateway that isn't up (after a restart) is started first.
        url: () => {
          try {
            if (ensureLanGateway(home)?.started) log("[host] started the LAN gateway");
          } catch (error) {
            log(`[host] LAN gateway could not start: ${error instanceof Error ? error.message : String(error)}`);
          }
          return resolveGateway(home);
        },
        // The account is LinkShell's, so its token goes to LinkShell's gateway and to no other: a
        // gateway of one's own has no accounts, and would refuse a computer that offered one.
        // Never blocks: the cached token (even expired) goes out at once so a slow account service can't
        // stall the gateway handshake; a background refresh keeps it fresh for the next connection.
        token: async () => (sameGateway(resolveGateway(home), OFFICIAL_GATEWAY) ? (getCachedToken() ?? undefined) : undefined),
      },
      tcpPort: devPort,
      claudeCommand: process.env.LINKSHELL_CLAUDE_COMMAND || undefined,
      claudeAdapter: adapter ? { command: adapter, args: [] } : undefined,
    });
  } catch (error) {
    if (earlyHardDeadline) clearTimeout(earlyHardDeadline);
    stopLogRotation();
    if (error instanceof host.HostAlreadyRunningError) {
      // Exit 0: launchd (KeepAlive SuccessfulExit=false) and systemd (on-failure) then don't respawn a duplicate
      // every few seconds; the running host's own supervisor owns it.
      log(`[host] ${error.message}; this process exits`);
      process.exit(0);
    }
    daemon.clearHostLaunchState(home, process.pid);
    throw error;
  }
  if (earlyHardDeadline) {
    clearTimeout(earlyHardDeadline);
    earlyHardDeadline = undefined;
  }
  gracefulStop = async () => {
    stopLogRotation();
    await running.stop();
    // Flush any in-flight rotating refresh_token exchange to auth.json before process exit
    // so an upgrade/restart SIGTERM can never strand a spent refresh token on disk.
    await drainAccountRefreshOnExit(5_000);
  };
  log(`[host] LinkShell host ${version} listening on ${running.paths.hostSocket}`);
  if (devPort !== undefined) log(`[host] development API on ws://127.0.0.1:${running.server.tcpAddress() ?? devPort} (loopback only)`);
  const shutdown = async () => {
    if (shutdownRequested) return;
    shutdownRequested = true;
    stopLogRotation();
    log("[host] shutting down");
    const hardDeadline = setTimeout(() => {
      log("[host] shutdown timed out after 8s; forcing exit");
      try {
        if (typeof daemon.cleanupForcedArtifacts === "function") daemon.cleanupForcedArtifacts("host", process.pid);
        else daemon.removePid("host", process.pid);
      } catch {}
      process.exit(1);
    }, 8_000);
    hardDeadline.unref();
    try {
      await running.stop();
      await drainAccountRefreshOnExit(5_000);
    } finally {
      clearTimeout(hardDeadline);
      daemon.removePid("host", process.pid);
    }
    process.exit(0);
  };
  requestShutdown = () => void shutdown();
  if (earlyShutdown) requestShutdown();
  await new Promise(() => {});
}

async function signalStrayPid(pid: number, signal: "SIGTERM" | "SIGKILL"): Promise<void> {
  if (process.platform === "win32") {
    const args = signal === "SIGKILL" ? ["/F", "/PID", String(pid)] : ["/PID", String(pid)];
    await new Promise<void>((resolve) => {
      const child = spawn("taskkill", args, { windowsHide: true, stdio: "ignore" });
      const timer = setTimeout(() => {
        try { child.kill("SIGKILL"); } catch {}
        resolve();
      }, 5_000);
      timer.unref?.();
      child.once("error", () => { clearTimeout(timer); resolve(); });
      child.once("exit", () => { clearTimeout(timer); resolve(); });
    });
    return;
  }
  try {
    process.kill(pid, signal);
  } catch {}
}

/**
 * Finds and terminates every stray/untracked/duplicate LinkShell host (and legacy 1.x bridge)
 * process belonging to `home` (from `host.pid`, `run/host.lock`, and OS process inventory),
 * then removes stale lock/socket/PID files once all targeted processes have exited.
 */
export async function sweepStrayHostsForHome(
  home = daemon.linkshellDir(),
  options: { excludePids?: Iterable<number>; gracefulTimeoutMs?: number } = {},
): Promise<{ stoppedPids: number[] }> {
  const excluded = new Set<number>([process.pid, ...(options.excludePids ?? [])]);
  const targetPids = new Set<number>();

  const pidFromFile = daemon.readPid("host", home);
  if (pidFromFile && !excluded.has(pidFromFile)) targetPids.add(pidFromFile);

  const lockPid = readHostLockPid(home);
  if (
    lockPid &&
    !excluded.has(lockPid) &&
    isPidAlive(lockPid) &&
    (typeof daemon.verifyDaemonIdentity !== "function" || daemon.verifyDaemonIdentity("host", lockPid, { home }))
  ) {
    targetPids.add(lockPid);
  }

  try {
    const host = await loadHost();
    if (typeof host.inspectProcessInventory === "function") {
      const inventory = await host.inspectProcessInventory({ home, excludePids: excluded });
      for (const proc of inventory.processes) {
        if (proc.protectedSelfOrAncestor || excluded.has(proc.pid)) continue;
        if (proc.kind === "host" || proc.kind === "legacy-bridge") {
          targetPids.add(proc.pid);
        }
      }
    }
  } catch {
    // Best effort: fall back to PID/lock targets when process inventory is unavailable.
  }

  const stoppedPids: number[] = [];
  if (targetPids.size > 0) {
    for (const pid of targetPids) {
      await signalStrayPid(pid, "SIGTERM");
    }
    const gracefulDeadline = Date.now() + (options.gracefulTimeoutMs ?? 8_000);
    const remaining = new Set<number>(targetPids);
    while (remaining.size > 0 && Date.now() < gracefulDeadline) {
      for (const pid of [...remaining]) {
        if (!isPidAlive(pid)) {
          remaining.delete(pid);
          stoppedPids.push(pid);
        }
      }
      if (remaining.size === 0) break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    if (remaining.size > 0) {
      daemon.appendHostDiagnosticLog(
        home,
        `[cli] stray host pid(s) ${[...remaining].join(", ")} did not exit after SIGTERM; escalating to SIGKILL`,
      );
      for (const pid of remaining) {
        await signalStrayPid(pid, "SIGKILL");
      }
      const forceDeadline = Date.now() + 2_000;
      while (remaining.size > 0 && Date.now() < forceDeadline) {
        for (const pid of [...remaining]) {
          if (!isPidAlive(pid)) {
            remaining.delete(pid);
            stoppedPids.push(pid);
          }
        }
        if (remaining.size === 0) break;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    }
  }

  // Only clean stale artifacts when no excluded live host is intentionally preserved AND no fresh
  // replacement host (e.g. respawned by launchd KeepAlive) now owns the socket, PID, launch state, or lock.
  const anyExcludedAlive = [...excluded].some((pid) => pid !== process.pid && isPidAlive(pid));
  if (!anyExcludedAlive && ![...targetPids].some((pid) => isPidAlive(pid))) {
    let liveHostRespawned = false;
    try {
      const host = await loadHost();
      const { hostSocket } = host.hostPaths(home);
      if (await host.isHostRunning(hostSocket)) {
        liveHostRespawned = true;
      }
    } catch {
      // Best-effort socket check.
    }
    if (!liveHostRespawned) {
      const currentPid = daemon.readPid("host", home);
      const currentLaunchPid = daemon.readHostLaunchState?.(home)?.pid;
      const currentLockPid = readHostLockPid(home);
      const owners = [currentPid, currentLaunchPid, currentLockPid].filter(
        (pid): pid is number => typeof pid === "number" && pid > 0 && !targetPids.has(pid),
      );
      if (owners.some((pid) => isPidAlive(pid))) {
        liveHostRespawned = true;
      }
    }
    if (!liveHostRespawned && (await hostOwnsHome(await loadHost(), home).catch(() => false))) {
      // A host took the home meanwhile (launchd respawn, a terminal's `linkshell claude`): these files are its.
      liveHostRespawned = true;
    }
    if (!liveHostRespawned) {
      const runDir = resolveHostRunDir(home);
      const staleFiles = new Set<string>([
        join(home, "host.pid"),
        join(home, "host-launch.json"),
        join(runDir, "host-launch.json"),
        join(home, "run", "host-launch.json"),
        join(runDir, "host.lock"),
        join(home, "run", "host.lock"),
        ...(process.platform !== "win32" ? [join(runDir, "host.sock"), join(home, "run", "host.sock")] : []),
      ]);
      for (const file of staleFiles) {
        try { rmSync(file, { force: true }); } catch {}
      }
    }
  }
  return { stoppedPids };
}

/** True while a host holding the instance lock owns `home` (hosts from 0.10.190 and earlier don't take it). */
async function hostOwnsHome(host: Awaited<ReturnType<typeof loadHost>>, home: string): Promise<boolean> {
  if (typeof host.instanceLockHeld !== "function") return false;
  // A probe that can't tell must never stop a start: at worst the new host finds the lock taken and exits.
  return host.instanceLockHeld(home, host.hostPaths(home).runDir).catch(() => false);
}

let startingHost: Promise<string> | undefined;
/** Concurrent startup/recovery from the same workspace joins one launch. */
/** `loginShellEnv`: the login shell's environment, being read already (the desktop reads it while its window loads). */
interface HostSpawnOptions {
  loginShellEnv?: Promise<NodeJS.ProcessEnv | undefined>;
}

export function ensureHostRunning(env?: NodeJS.ProcessEnv, options: HostSpawnOptions = {}): Promise<string> {
  return startingHost ??= startOrJoinHost(env, options).finally(() => { startingHost = undefined; });
}

async function startOrJoinHost(env: NodeJS.ProcessEnv | undefined, options: HostSpawnOptions): Promise<string> {
  const host = await loadHost();
  const { hostSocket } = host.hostPaths();
  if (await host.isHostRunning(hostSocket)) return hostSocket;
  // The pid is recorded before the control socket is bound. Attach to a cold start
  // already in progress rather than overwriting its pid with a losing second daemon;
  // if an old/untracked host is stuck or holds `host.lock` past the startup window, sweep it first.
  const home = daemon.linkshellDir();
  const existingPid = daemon.readPid("host");
  // A host that holds the instance lock owns this home: it is starting, running or busy, and the only right move
  // is to wait for its socket. Sweeping is only for hosts from before the lock (0.10.190 and earlier).
  const lockedByLiveHost = await hostOwnsHome(host, home);
  if (!lockedByLiveHost && !daemon.isHostStarting(home, { expectedPid: existingPid })) {
    let sweptAny = false;
    if (existingPid) {
      await daemon.stopDaemonAndWait("host", 10_000, existingPid).catch(() => undefined);
      sweptAny = true;
    }
    const swept = await sweepStrayHostsForHome(home, { gracefulTimeoutMs: 6_000 }).catch(() => ({ stoppedPids: [] }));
    if (sweptAny || swept.stoppedPids.length > 0) {
      await host.reapOrphans?.(host.hostPaths(home).runDir, (msg) => daemon.appendHostDiagnosticLog(home, msg)).catch(() => undefined);
    }
  }
  let spawnedPid: number | undefined;
  let spawnedAt = 0;
  if (!lockedByLiveHost && !daemon.readPid("host")) {
    spawnedPid = daemon.spawnDaemon("host", ["host", "--_foreground-host"], env, { loginShellEnv: options.loginShellEnv });
    spawnedAt = Date.now();
  }
  let deadline = Date.now() + 40_000;
  let waitMs = 25;
  // A host that holds the lock starts serving within a second, or within its login-shell budget (8 s) at worst.
  // One that still hasn't answered after 20 s is hung, and nobody else will ever free the home: end it, start ours.
  let lockedSince = lockedByLiveHost ? Date.now() : undefined;
  while (Date.now() < deadline) {
    if (await host.isHostRunning(hostSocket)) return hostSocket;
    // A host binds host.sock only once it is ready, so a socket that exists and stays silent for 6 s is a hung
    // host, not a starting one; one that hasn't bound yet gets the full 20 s.
    const silentFor = lockedSince === undefined ? 0 : Date.now() - lockedSince;
    if (lockedSince !== undefined && (silentFor >= 20_000 || (silentFor >= 6_000 && existsSync(hostSocket)))) {
      lockedSince = undefined;
      const stuck = readHostLockPid(home);
      if (stuck && stuck !== process.pid && daemon.verifyDaemonIdentity("host", stuck, { home })) {
        daemon.appendHostDiagnosticLog(home, `[cli] host pid ${stuck} held this home for ${Math.round(silentFor / 1000)} s without answering; ending it`);
        try { process.kill(stuck, "SIGKILL"); } catch {}
        const freed = Date.now() + 3_000;
        while (Date.now() < freed && (await hostOwnsHome(host, home))) await new Promise((resolve) => setTimeout(resolve, 50));
        spawnedPid = daemon.spawnDaemon("host", ["host", "--_foreground-host"], env, { loginShellEnv: options.loginShellEnv });
        spawnedAt = Date.now();
        deadline = Date.now() + 40_000;
      }
    }
    if (
      spawnedPid &&
      Date.now() - spawnedAt >= 1_500 &&
      !isPidAlive(spawnedPid) &&
      !daemon.readPid("host") &&
      !daemon.isHostStarting(home)
    ) {
      if (await host.isHostRunning(hostSocket)) return hostSocket;
      throw new Error(`LinkShell host exited during startup; see ${daemon.getLogFile("host")}`);
    }
    await new Promise((resolve) => setTimeout(resolve, waitMs));
    waitMs = Math.min(150, Math.round(waitMs * 1.5));
  }
  throw new Error(`LinkShell host did not start; see ${daemon.getLogFile("host")}`);
}

/**
 * Starts the host cleanly via its OS service manager (`launchd` / `systemd` / Task Scheduler) when
 * in `service` mode and the service is installed for this home, otherwise starts a background daemon.
 */
export async function startHost(env?: NodeJS.ProcessEnv, options: HostSpawnOptions = {}): Promise<{ managed: boolean; socket: string }> {
  const host = await loadHost();
  const { hostSocket } = host.hostPaths();
  const home = daemon.linkshellDir();
  if (await host.isHostRunning(hostSocket)) {
    const mode = await resolveHostMode(home);
    return { managed: mode.hostMode === "service" && mode.serviceInstalled, socket: hostSocket };
  }
  const mode = await resolveHostMode(home);
  if (mode.hostMode === "service" && mode.serviceInstalled) {
    const { getHomeServiceStatus, startManagedHostService } = await import("./service.js");
    const svcStatus = await getHomeServiceStatus({ linkshellHome: home }).catch(() => undefined);
    // Clear any stray unmanaged host holding host.lock before starting the OS-supervised service,
    // while strictly protecting an already-running or cold-starting LaunchAgent/systemd PID.
    if (!daemon.isHostStarting(home) && !(svcStatus?.running && !svcStatus.pid)) {
      await sweepStrayHostsForHome(home, {
        excludePids: svcStatus?.pid ? [svcStatus.pid] : undefined,
        gracefulTimeoutMs: 6_000,
      }).catch(() => undefined);
    }
    const outcome = await startManagedHostService({ linkshellHome: home, waitTimeoutMs: 25_000 });
    if (outcome === "started") {
      return { managed: true, socket: hostSocket };
    }
  }
  const socket = await ensureHostRunning(env, options);
  return { managed: false, socket };
}

/** Stops the host cleanly via its OS service manager (systemd/launchd/schtasks) if supervised, else via daemon PID. */
export async function stopHost(): Promise<{ stopped: boolean; managed: boolean }> {
  const home = daemon.linkshellDir();
  let managedStopped = false;
  try {
    const { stopManagedHostService } = await import("./service.js");
    const outcome = await stopManagedHostService({ linkshellHome: home });
    if (outcome === "stopped") {
      managedStopped = true;
      // Wait briefly for the process to exit before sweeping any straggling duplicate/untracked host.
      const deadline = Date.now() + 8_000;
      while (Date.now() < deadline) {
        if (!daemon.readPid("host")) break;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      if (!daemon.readPid("host")) daemon.removePid("host");
    }
  } catch {
    // Fall back to direct PID signaling if the service manager query failed.
  }
  const daemonStopped = managedStopped ? false : await daemon.stopDaemonAndWait("host", 12_000).catch(() => false);
  const swept = await sweepStrayHostsForHome(home, { gracefulTimeoutMs: 6_000 }).catch(() => ({ stoppedPids: [] }));
  if (managedStopped || daemonStopped || swept.stoppedPids.length > 0) {
    try {
      const host = await loadHost();
      await host.reapOrphans?.(host.hostPaths(home).runDir, (msg) => daemon.appendHostDiagnosticLog(home, msg)).catch(() => undefined);
    } catch {}
  }
  return {
    stopped: managedStopped || daemonStopped || swept.stoppedPids.length > 0,
    managed: managedStopped,
  };
}

/** Restarts the host cleanly (service-aware on systemd/launchd/schtasks; preserves host-launch.json env for daemon mode). */
export async function restartHost(): Promise<{ managed: boolean; socket: string }> {
  const host = await loadHost();
  const { hostSocket } = host.hostPaths();
  const home = daemon.linkshellDir();
  const mode = await resolveHostMode(home);

  if (mode.hostMode === "service" && mode.serviceInstalled) {
    try {
      const { getHomeServiceStatus, restartManagedHostService } = await import("./service.js");
      const svcStatus = await getHomeServiceStatus({ linkshellHome: home }).catch(() => undefined);
      // Sweep any unmanaged duplicate host (not the supervised service PID) before restarting the unit.
      if (!(svcStatus?.running && !svcStatus.pid)) {
        await sweepStrayHostsForHome(home, {
          excludePids: svcStatus?.pid ? [svcStatus.pid] : undefined,
          gracefulTimeoutMs: 6_000,
        }).catch(() => undefined);
      }
      const outcome = await restartManagedHostService({ linkshellHome: home });
      if (outcome === "restarted") {
        return { managed: true, socket: hostSocket };
      }
    } catch (error) {
      // If the managed service existed and explicitly failed to restart, surface that failure.
      if (error instanceof Error && /restarted|systemctl|launchctl|schtasks/i.test(error.message)) {
        throw error;
      }
    }
  } else {
    // In `app` mode, unload any leftover OS service unit first so launchd KeepAlive cannot respawn
    // an old Host while we restart the app-managed daemon.
    try {
      const { stopManagedHostService } = await import("./service.js");
      await stopManagedHostService({ linkshellHome: home });
    } catch {}
  }

  const pid = daemon.readPid("host");
  const savedEnv = pid ? daemon.readHostLaunch(pid) : {};
  const env = { ...process.env, ...savedEnv };
  if (pid) {
    // Host's own graceful shutdown deadline is 8s; escalate to SIGKILL at 12s rather than spinning for 30s.
    await daemon.stopDaemonAndWait("host", 12_000, pid);
  }
  await sweepStrayHostsForHome(home, { gracefulTimeoutMs: 6_000 }).catch(() => undefined);
  await host.reapOrphans?.(host.hostPaths(home).runDir, (msg) => daemon.appendHostDiagnosticLog(home, msg)).catch(() => undefined);
  if (mode.hostMode === "service" && mode.serviceInstalled) {
    const { startManagedHostService } = await import("./service.js");
    const started = await startManagedHostService({ linkshellHome: home, waitTimeoutMs: 25_000 });
    if (started === "started") return { managed: true, socket: hostSocket };
  }
  const socket = await ensureHostRunning(env);
  return { managed: false, socket };
}

type HostClient = Awaited<ReturnType<Awaited<ReturnType<typeof loadHost>>["connectHost"]>>;

/** Runs `use` against the running host; undefined when there is none. */
export async function withRunningHost<T>(
  use: (client: HostClient) => Promise<T>,
  options: { timeoutMs?: number } = {},
): Promise<T | undefined> {
  if (!hostRuntimeOk()) return undefined;
  const host = await loadHost();
  const { hostSocket } = host.hostPaths();
  if (!hostSocket.startsWith("\\\\.\\pipe\\") && !existsSync(hostSocket)) return undefined;
  let client: HostClient;
  try {
    client = await host.connectHost(hostSocket, { timeoutMs: options.timeoutMs ?? 2_500 });
  } catch {
    return undefined;
  }
  try {
    return await use(client);
  } finally {
    client.close();
  }
}

/**
 * Has the running host apply the current gateway choice and account, then
 * waits (up to `waitMs`) for it to come online or be refused.
 */
export async function refreshGateway(waitMs: number): Promise<GatewayStatus | undefined> {
  return withRunningHost(async (client) => {
    let status: GatewayStatus;
    try {
      status = await client.call("gateway.refresh", {}, 5_000);
    } catch {
      // A host from before 0.6.3 (still running after an upgrade) only reads its gateway at start.
      process.stderr.write("  The running host is older than this CLI. Restart it to apply this (stops running agent turns):\n");
      process.stderr.write("    linkshell host restart\n");
      return client.call("gateway.status", {}, 3_000);
    }
    const deadline = Date.now() + waitMs;
    while (status.status === "connecting" && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 200));
      status = await client.call("gateway.status", {}, 3_000);
    }
    return status;
  });
}

export function describeGateway(gateway: GatewayStatus): string {
  if (gateway.status === "off") {
    return "off (linkshell login for official gateway, linkshell host --lan, or linkshell host --gateway <url>)";
  }
  const label = gateway.account ? (gateway.account.email ?? loadAuth()?.email ?? gateway.account.userId) : undefined;
  const account = label ? `, account ${label}` : "";
  const problem = gateway.error ? `  ⚠ ${gateway.error.message}` : "";
  return `${gateway.status} ${gateway.url}${account}${problem}`;
}

/**
 * A signed-in member's computer belongs on the official gateway: nobody should have to find
 * a button for it before their phone can see this computer. A gateway of one's own (a URL) is kept;
 * "off" is not. Background refreshes leave a stopped host stopped; explicit desktop sign-in passes
 * `startIfStopped: true` so the local host comes online immediately and the phone can connect.
 * True when the host was started or asked to reconnect.
 */
export async function followAccountGateway(
  plan: "pro" | "free" | "unknown",
  options: { startIfStopped?: boolean } = {},
): Promise<boolean> {
  const authUserId = loadAuth()?.userId;
  // On explicit user sign-in (`startIfStopped: true`), treat a transient `"unknown"` membership
  // lookup as eligible so the gateway's authoritative admission check decides instead of stranding
  // a Pro user with a stopped local Host.
  const eligible = plan === "pro" || (plan === "unknown" && options.startIfStopped === true);
  if (!eligible || process.env.LINKSHELL_GATEWAY || !authUserId || !hostRuntimeOk()) return false;
  const home = daemon.linkshellDir();
  const config = readHostConfig(home);
  if (config.gateway && config.gateway !== "off" && !sameGateway(config.gateway, OFFICIAL_GATEWAY)) return false;
  const turnedOff = config.gateway === "off";
  if (turnedOff) {
    delete config.gateway;
    writeHostConfig(home, config);
  }
  const status = await withRunningHost((client) => client.call("gateway.status", {}, 3_000)).catch(() => undefined);
  if (!status) {
    if (!options.startIfStopped) return false;
    const existingPid = daemon.readPid("host");
    if (existingPid && !daemon.isHostStarting(home)) {
      await stopHost().catch(() => undefined);
    }
    await startHost();
    const settled = await withRunningHost(async (client) => {
      let current = await client.call("gateway.status", {}, 3_000);
      const deadline = Date.now() + 15_000;
      while (current.status === "connecting" && sameGateway(current.url, OFFICIAL_GATEWAY) && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 200));
        current = await client.call("gateway.status", {}, 3_000);
      }
      return current;
    }).catch(() => undefined);
    if (
      settled?.status === "online" &&
      sameGateway(settled.url, OFFICIAL_GATEWAY) &&
      settled.account?.userId === authUserId
    ) {
      return true;
    }
    await refreshGateway(15_000);
    return true;
  }
  if (
    !turnedOff &&
    status.status === "online" &&
    sameGateway(status.url, OFFICIAL_GATEWAY) &&
    status.account?.userId === authUserId
  ) {
    return false;
  }
  await refreshGateway(15_000);
  return true;
}

export async function joinGatewayAfterLogin(plan: "pro" | "free" | "unknown"): Promise<void> {
  const style = stderrStyle();
  const out = (line: string) => process.stderr.write(`  ${line}\n`);
  if (!hostRuntimeOk()) {
    out(`The LinkShell host needs Node.js 22.13 or newer (this is ${process.version}); upgrade Node, then: linkshell host --daemon\n`);
    return;
  }
  const host = await loadHost();
  const chosen = process.env.LINKSHELL_GATEWAY || readHostConfig(host.defaultHome()).gateway;
  if (chosen === "off") {
    out("The gateway is turned off on this computer. To use the official one: linkshell host --gateway default\n");
    return;
  }
  if (!chosen && plan === "free") {
    // A running host now gets the gateway's own answer, instead of an old login's.
    await refreshGateway(0);
    out("The official gateway requires an active iTool membership: https://www.itool.tech/pro?from=linkshell");
    out("Invite a friend to earn +14 / +30 days, use same-Wi-Fi LAN (linkshell host --lan), or self-host (linkshell host --gateway <url> && linkshell pair).\n");
    return;
  }
  const home = daemon.linkshellDir();
  const running = await withRunningHost((client) => client.call("machine.info", {}, 3_000)).catch(() => undefined);
  if (!running) {
    const existingPid = daemon.readPid("host");
    if (existingPid && !daemon.isHostStarting(home)) {
      await stopHost().catch(() => undefined);
    }
    await startHost();
  }
  const gateway = await refreshGateway(15_000);
  const where = chosen ? (gateway?.url ?? chosen) : "the official gateway";
  if (gateway?.status === "online") {
    out(`${style.green("✓")} This computer is online on ${where}.`);
    out(
      gateway.account
        ? "  Open LinkShell on your phone and sign in with the same account: it shows up there, no pairing needed.\n"
        : "  Pair your phone with: linkshell pair\n",
    );
  } else {
    out(`${style.red("✗")} Not connected to ${where}${gateway?.error ? `: ${gateway.error.message}` : " yet"}`);
    out("  Check again with: linkshell host status\n");
  }
}

export function formatDuration(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return "0s";
  const s = Math.floor(seconds);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${s % 60}s`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ${m % 60}m`;
  const d = Math.floor(h / 24);
  return `${d}d ${h % 24}h`;
}

export async function printHostStatus(options: {
  json?: boolean;
  cliVersion?: string;
  includeGatewayServer?: boolean;
} = {}): Promise<void> {
  const host = await loadHost();
  const { hostSocket } = host.hostPaths();
  const logFile = daemon.getLogFile("host");
  const lanIp = findLanIpv4();
  const serviceStatus = await import("./service.js")
    .then(({ getServiceStatus }) => getServiceStatus({ linkshellHome: daemon.linkshellDir() }))
    .catch(() => undefined);

  const gatewayPid = options.includeGatewayServer ? daemon.readPid("gateway") : null;
  const gatewayServer = options.includeGatewayServer
    ? { running: Boolean(gatewayPid), pid: gatewayPid ?? undefined, logFile: daemon.getLogFile("gateway") }
    : undefined;

  if (!(await host.isHostRunning(hostSocket))) {
    if (options.json) {
      process.stdout.write(
        `${JSON.stringify(
          {
            running: false,
            cliVersion: options.cliVersion,
            hostSocket,
            logFile,
            lanIp,
            service: serviceStatus,
            ...(gatewayServer ? { gatewayServer } : {}),
          },
          null,
          2,
        )}\n`,
      );
    } else {
      process.stderr.write("  LinkShell host is not running. Start it with: linkshell host --daemon\n");
    }
    process.exitCode = 1;
    return;
  }

  const client = await host.connectHost(hostSocket);
  try {
    const style = stdoutStyle();
    const { describeScreen } = await import("./screen.js");
    const [info, { sessions }, terminalsRes, gateway, metrics, rawScreen] = await Promise.all([
      client.call("machine.info", {}),
      client.call("sessions.list", { limit: 200 }),
      client.call("terminals.list", {}, 3000).catch(() => undefined),
      client.call("gateway.status", {}),
      client.call("machine.metrics", {}, 5000).catch(() => undefined),
      client
        .call("screen.access", {}, 20_000)
        .catch((error: Error) => (/method not found|unknown method/i.test(error.message) ? ("old" as const) : undefined)),
    ]);
    const terminalsCount = terminalsRes?.terminals?.length;
    const powerLine = describePowerAndKeepAwake(metrics);
    const screenLine = describeScreen(rawScreen);
    const pid = daemon.readPid("host") ?? serviceStatus?.pid ?? undefined;
    const uptimeSeconds = daemon.readDaemonUptimeSeconds("host", pid);
    const versionMismatch = Boolean(options.cliVersion && info.hostVersion !== options.cliVersion);
    const active = sessions.filter((s) => s.state === "running" || s.state === "waiting");

    if (options.json) {
      process.stdout.write(
        `${JSON.stringify(
          {
            running: true,
            cliVersion: options.cliVersion,
            hostVersion: info.hostVersion,
            versionMismatch,
            hostname: info.hostname,
            hostSocket,
            pid,
            uptimeSeconds,
            lanIp,
            logFile,
            service: serviceStatus,
            agents: info.agents,
            sessions: { total: sessions.length, active: active.length },
            ...(terminalsCount !== undefined ? { terminals: terminalsCount } : {}),
            gateway,
            power: metrics?.power,
            keepAwake: metrics?.keepAwake,
            screen: screenLine,
            ...(gatewayServer ? { gatewayServer } : {}),
          },
          null,
          2,
        )}\n`,
      );
      return;
    }

    const metaParts = [
      pid !== undefined ? `PID ${pid}` : undefined,
      uptimeSeconds !== undefined ? `up ${formatDuration(uptimeSeconds)}` : undefined,
    ].filter(Boolean);
    process.stdout.write(
      `  Host ${info.hostVersion} on ${info.hostname}${metaParts.length ? ` (${metaParts.join(", ")})` : ""}\n`,
    );
    process.stdout.write(`  Socket:   ${hostSocket}\n`);
    if (versionMismatch) {
      process.stdout.write(
        `  ${style.yellow("⚠")} Version mismatch: host is ${info.hostVersion}, CLI is ${options.cliVersion} — run: linkshell host restart\n`,
      );
    }
    if (serviceStatus) {
      const manager =
        serviceStatus.platform === "linux"
          ? "systemd --user"
          : serviceStatus.platform === "darwin"
            ? "launchd"
            : "Task Scheduler";
      if (serviceStatus.installed) {
        const lingerBadge =
          serviceStatus.platform === "linux" && serviceStatus.linger !== undefined
            ? `, linger ${serviceStatus.linger ? style.green("on") : style.yellow("off")}`
            : "";
        process.stdout.write(`  Service:  ${manager} (${serviceStatus.state}${lingerBadge})\n`);
      } else {
        process.stdout.write(`  Service:  background daemon (${style.dim("not installed as OS service")})\n`);
      }
    }
    // Widths from the longest name ("MiniMax Code" is wider than a fixed 10), counted in terminal columns.
    const labelWidth = Math.max(10, ...info.agents.map((agent) => displayWidth(agent.label)));
    const tierWidth = Math.max(13, ...info.agents.map((agent) => displayWidth(agent.tier)));
    for (const agent of info.agents) {
      const state = agent.installed ? `v${agent.version ?? "?"}${agent.problem ? `  ⚠ ${agent.problem}` : ""}` : "not installed";
      const auth =
        agent.auth?.state === "ok"
          ? `  login: ${agent.auth.method ?? "ok"}`
          : agent.auth?.state === "missing"
            ? `  ⚠ ${agent.auth.hint ?? "not logged in"}`
            : "";
      process.stdout.write(`  ${padDisplay(agent.label, labelWidth)} ${padDisplay(agent.tier, tierWidth)} ${state}${auth}\n`);
    }
    process.stdout.write(
      `  Sessions: ${sessions.length} known, ${active.length} active${terminalsCount !== undefined ? ` · Terminals: ${terminalsCount}` : ""}\n`,
    );
    process.stdout.write(`  Gateway:  ${describeGateway(gateway)}\n`);
    for (const device of gateway.devices) {
      process.stdout.write(`    ${device.online ? style.green("●") : style.dim("○")} ${device.name}  paired ${new Date(device.pairedAt).toLocaleDateString()}\n`);
    }
    if (lanIp) process.stdout.write(`  LAN IP:   ${lanIp}\n`);
    if (powerLine) process.stdout.write(`  Power:    ${powerLine}\n`);
    if (screenLine) process.stdout.write(`  Screen:   ${screenLine}\n`);
    process.stdout.write(`  Log:      ${logFile}\n`);
    if (gatewayServer?.running) {
      process.stdout.write(`  Gateway server: running (PID ${gatewayServer.pid}), log ${gatewayServer.logFile}\n`);
    }
  } finally {
    client.close();
  }
}

interface LaunchSpec {
  command: string;
  args: string[];
  env?: Record<string, string>;
}

/** Computes the exact POSIX shell exit code (128 + signal number) for a signal-terminated child. */
export function signalExitCode(signal: NodeJS.Signals | null): number {
  if (!signal) return 1;
  const num = (osConstants.signals as Record<string, number | undefined>)[signal];
  return 128 + (typeof num === "number" ? num : 15);
}

function runChild(
  launch: LaunchSpec,
  baseEnv: NodeJS.ProcessEnv,
  onSpawn?: (child: ChildProcess) => void,
): Promise<number> {
  const child = spawn(launch.command, launch.args, {
    stdio: "inherit",
    env: { ...baseEnv, ...launch.env },
  });
  onSpawn?.(child);
  // The terminal delivers Ctrl-C to the whole foreground group; the agent handles it.
  const ignore = () => {};
  const forwardTerm = () => {
    try { child.kill("SIGTERM"); } catch {}
  };
  const forwardHup = () => {
    try { child.kill("SIGHUP"); } catch {}
  };
  process.on("SIGINT", ignore);
  process.on("SIGQUIT", ignore);
  process.on("SIGTERM", forwardTerm);
  process.on("SIGHUP", forwardHup);
  return new Promise<number>((resolve) => {
    const done = (code: number) => {
      process.off("SIGINT", ignore);
      process.off("SIGQUIT", ignore);
      process.off("SIGTERM", forwardTerm);
      process.off("SIGHUP", forwardHup);
      resolve(code);
    };
    child.once("exit", (exitCode, signal) => done(exitCode ?? signalExitCode(signal)));
    child.once("error", (error) => {
      process.stderr.write(`linkshell: could not start ${launch.command}: ${error.message}\n`);
      done(127);
    });
  });
}

/** Undo what a killed full-screen TUI may have left on: alt screen, cursor, paste, mouse, focus reporting, Kitty keyboard protocol. */
export function restoreTerminal(stdout: { isTTY?: boolean; write: (chunk: string) => unknown } = process.stdout): void {
  if (!stdout.isTTY) return;
  stdout.write("\x1b[?1049l\x1b[?25h\x1b[?2004l\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[?1006l\x1b[?1004l\x1b[<u\x1b[0m\r\n");
}

/** True when a stdin chunk contains only terminal focus-in (`\x1b[I`) / focus-out (`\x1b[O`) reports. */
export function isTerminalFocusSequence(text: string): boolean {
  // eslint-disable-next-line no-control-regex
  return text.length > 0 && /^(?:\x1b\[[IO])+$/.test(text);
}

/**
 * Resolves with the first real key pressed; ignores terminal focus-in/out sequences so switching
 * tmux panes never accidentally reclaims a phone session, and resolves cleanly on EOF / SIGTERM / SIGHUP.
 */
export function waitForKey(stdin: TtyReadable = process.stdin as TtyReadable): Promise<string> {
  return new Promise((resolve) => {
    const raw = stdin.isTTY === true;
    let settled = false;
    if (raw) {
      try { stdin.setRawMode?.(true); } catch {}
    }
    stdin.resume();

    const finish = (value: string) => {
      if (settled) return;
      settled = true;
      stdin.off("data", onData);
      stdin.off("end", onEof);
      stdin.off("close", onEof);
      process.off("SIGTERM", onTerm);
      process.off("SIGHUP", onHup);
      if (raw) {
        try { stdin.setRawMode?.(false); } catch {}
      }
      stdin.pause();
      resolve(value);
    };

    const onData = (data: Buffer | string) => {
      const text = Buffer.isBuffer(data) ? data.toString("utf8") : String(data);
      if (isTerminalFocusSequence(text)) return;
      finish(text);
    };
    const onEof = () => finish("\u0003");
    const onTerm = () => finish("\u0003");
    const onHup = () => finish("\u0003");

    stdin.on("data", onData);
    stdin.once("end", onEof);
    stdin.once("close", onEof);
    process.once("SIGTERM", onTerm);
    process.once("SIGHUP", onHup);
  });
}

export interface ShimYieldController {
  readonly yielded: boolean;
  reset(): void;
  onYield(targetSessionId: string, killChild: () => void): void;
  onYieldCancel(targetSessionId: string): void;
}

/**
 * Tracks Claude desktop shim yield state. If Host `desktop.yield` times out (`handoff_timeout`)
 * while the TUI ignored SIGTERM, `desktop.yieldCancel` resets `yielded = false` so a later normal
 * TUI exit never falsely enters remote-handoff mode.
 */
export function createShimYieldController(sessionId: string): ShimYieldController {
  let yielded = false;
  return {
    get yielded() { return yielded; },
    reset() { yielded = false; },
    onYield(targetSessionId: string, killChild: () => void) {
      if (targetSessionId !== sessionId) return;
      yielded = true;
      killChild();
    },
    onYieldCancel(targetSessionId: string) {
      if (targetSessionId !== sessionId) return;
      yielded = false;
    },
  };
}

/**
 * `linkshell <agent> [args…]`: starts the agent's native UI attached to the
 * host, so the same session is live on the desktop and on every paired device.
 *
 * For handoff agents (Claude) the terminal stays the session's desktop seat:
 * when a device takes over, the TUI exits and the terminal shows the remote
 * progress; any key brings the session back to the TUI.
 */
export async function runAgentShim(agent: string, args: string[]): Promise<void> {
  const host = await loadHost();
  const socket = await ensureHostRunning();
  const client = await host.connectHost(socket);
  // Run from inside a Claude Code session, the agent must not become its child.
  const env = host.withoutClaudeSession(process.env);
  let launch: LaunchSpec & { sessionId?: string };
  try {
    launch = await client.call("desktop.launch", { agent, args, cwd: process.cwd() });
  } catch (error) {
    client.close();
    process.stderr.write(`linkshell: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  }
  if (!launch.sessionId) {
    // Multi-client agents (Codex): the TUI simply joins the shared server.
    client.close();
    process.exit(await runChild(launch, env));
  }

  const sessionId = launch.sessionId;
  const yieldState = createShimYieldController(sessionId);
  let child: ChildProcess | undefined;
  let showingRemote = false;
  client.on("desktop.yield", ({ sessionId: target }) => {
    yieldState.onYield(target, () => { child?.kill("SIGTERM"); });
  });
  client.on("desktop.yieldCancel", ({ sessionId: target }) => {
    yieldState.onYieldCancel(target);
  });
  client.on("desktop.remoteActivity", ({ sessionId: target, line }) => {
    if (target === sessionId && showingRemote) process.stdout.write(`${line}\n`);
  });

  for (;;) {
    yieldState.reset();
    const code = await runChild(launch, env, (spawned) => (child = spawned));
    if (!yieldState.yielded) {
      // The user quit the TUI: the session stays available on every device.
      client.close();
      process.exit(code);
    }
    await client.call("desktop.yielded", { sessionId }).catch(() => {});
    restoreTerminal();
    process.stdout.write(
      [
        "─".repeat(48),
        "📱 已由手机接管，会话在手机上继续",
        "   按任意键收回到电脑 · Ctrl-C 退出（会话留在手机上）",
        "─".repeat(48),
        "",
      ].join("\n"),
    );
    showingRemote = true;
    const key = await waitForKey();
    showingRemote = false;
    if (key === "\u0003") {
      client.close();
      process.exit(0);
    }
    process.stdout.write("↩︎ 正在收回到电脑…\n");
    try {
      const spec = await client.call("desktop.reclaim", { sessionId });
      launch = { ...spec, sessionId };
    } catch (error) {
      process.stderr.write(`linkshell: 收回失败：${error instanceof Error ? error.message : String(error)}\n`);
      client.close();
      process.exit(1);
    }
  }
}
