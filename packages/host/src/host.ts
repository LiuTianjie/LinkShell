import { readMachineHardware, useHardwareCache } from "./machine-form-factor.js";
import { UsageStatistics } from "./usage.js";
import {
  chmodSync,
  closeSync,
  constants as fsConstants,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  rmSync,
  statSync,
  writeSync,
} from "node:fs";
import { execFileSync, type ChildProcess } from "node:child_process";
import { homedir, hostname, platform } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { DEFAULT_ICE_SERVERS, HOST_PROTOCOL, type GatewayStatus, type HostFeatureCapabilities, type MachineInfo, type MachineUpgradeStatus } from "@linkshell/wire";
import { defaultDrivers, remoteDriver } from "./drivers/registry.js";
import { AcpSettingsStore } from "./acp-settings.js";
import type { AgentDriver } from "./drivers/types.js";
import { SessionHub } from "./hub.js";
import { AccessControl } from "./access.js";
import { HostRpcServer } from "./rpc/server.js";
import { ensureIdentity, GatewayLink } from "./gateway.js";
import { HostStore } from "./store.js";
import { vacuumStateDbAtStartup } from "./store-vacuum.js";
import { removeLegacyCopilotHooks } from "./legacy.js";
import { withoutClaudeSession } from "./shell-env.js";
import { TerminalManager } from "./terminals.js";
import { LiveActivityRelay } from "./live-activities.js";
import { defaultHome, hostPaths, type HostPaths } from "./paths.js";
import { HostAlreadyRunningError, isHostRunning } from "./running.js";
import { MachineName } from "./machine-name.js";
import { openChildRegistry, reapOrphans } from "./children.js";
import { acquireInstanceLockWithin } from "./instance-lock.js";
import { isNamedPipe } from "./local-transport.js";
import { KeepAwakeManager, type SpawnAssertion } from "./keep-awake.js";
import { MdnsAdvertiser, hostFingerprint } from "./mdns.js";
import { writePrivateFileAtomic } from "./private-file.js";

export { defaultHome, hostPaths, HostAlreadyRunningError, isHostRunning, type HostPaths };

const STARTUP_MAINTENANCE_DELAY_MS = 1_500;
const MAINTENANCE_INTERVAL_MS = 6 * 60 * 60 * 1000;
/** While reclaiming has work left: one slice of this budget, this often when idle (about 5% of a core). */
const RECLAIM_SLICE_MS = 100;
const RECLAIM_IDLE_INTERVAL_MS = 2_000;
const RECLAIM_BUSY_INTERVAL_MS = 60_000;

const HOST_CAPABILITIES: HostFeatureCapabilities = {
  sideChat: true,
  sessionTerminals: true,
  machineMetrics: true,
  keepAwake: true,
  gitDiff: true,
  projectFiles: true,
  clipboard: true,
  screenPrivacy: true,
  fileManage: true,
  pushToStart: true,
  durableQueue: true,
  worktreeTriState: true,
  screenStructuredErrors: true,
  externalLockObservation: true,
  contentSearch: true,
  live: process.platform === "darwin",
  screenUnlock: true,
};

function loadMachineId(home: string): string {
  const path = join(home, "machine.json");
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as { machineId?: unknown };
    if (typeof parsed.machineId === "string" && parsed.machineId) return parsed.machineId;
  } catch {
    // Missing or unreadable: mint a new identity below.
  }
  const machineId = randomUUID();
  writePrivateFileAtomic(path, `${JSON.stringify({ machineId, createdAt: new Date().toISOString() }, null, 2)}\n`);
  return machineId;
}

export interface HostOptions {
  home?: string;
  version: string;
  /** Environment agents run with — should be the user's login-shell environment. */
  /** The agents' environment. A promise lets the login shell be read while the host takes its lock and opens. */
  env?: NodeJS.ProcessEnv | Promise<NodeJS.ProcessEnv>;
  /**
   * STUN servers for the direct channel (bulk streams peer to peer instead of
   * through the gateway). Default: `LINKSHELL_ICE_SERVERS`, or a built-in
   * list. `false`: no direct channel. An empty list still connects devices
   * on the same network.
   */
  iceServers?: string[] | false;
  /** Desktop/daemon readiness is the local API, not the slowest optional agent. */
  backgroundAgentStartup?: boolean;
  /** Delay after RPC socket bind before initial SQLite maintenance runs (default 1500ms). */
  startupMaintenanceDelayMs?: number;
  /** How long to wait for another host to release this home before giving up as a duplicate (default 10 s). */
  instanceLockWaitMs?: number;
  /** Called once this process owns the home (instance lock held), before the store or any agent starts. */
  onInstanceLocked?(): void;
  onListening?(tcpPort?: number): void;
  codexCommand?: string;
  claudeCommand?: string;
  /** Overrides the bundled Claude ACP adapter. */
  claudeAdapter?: { command: string; args: string[] };
  /** Extra drivers (tests) or a full replacement of the default set. */
  drivers?: (paths: HostPaths) => AgentDriver[];
  tcpPort?: number;
  /** Same-Wi-Fi LAN gateway port to advertise over mDNS (`linkshell host --lan`). */
  lanPort?: number;
  log?: (message: string) => void;
  shutdown?: () => void;
  /**
   * A v2 gateway to reach this machine through, from anywhere. A function is
   * asked again on `gateway.refresh`, so the choice can change while running.
   */
  gateway?: {
    url: string | (() => string | undefined);
    token?: () => Promise<string | undefined> | string | undefined;
    name?: string;
  };
  /** How often to re-list sessions started outside LinkShell; 0 disables. */
  discoveryIntervalMs?: number;
  /** Whether to advertise `_linkshell._tcp` over LAN mDNS when `tcpPort` is active. */
  mdns?: boolean;
  spawnMdnsProcess?: (command: string, args: string[]) => ChildProcess;
  spawnKeepAwakeAssertion?: SpawnAssertion;
  /** Optional handler for `machine.upgrade` (injected by `linkshell-cli` so upgrades preserve auth & channel). */
  upgrade?: (params: {
    action: "check" | "status" | "start";
    force?: boolean;
    activeTurns: number;
    gateway: GatewayStatus;
  }) => Promise<MachineUpgradeStatus>;
}

export interface RunningHost {
  paths: HostPaths;
  hub: SessionHub;
  server: HostRpcServer;
  /** The current gateway connection; it can change on `gateway.refresh`. */
  readonly gateway?: GatewayLink;
  machineInfo(): MachineInfo;
  stop(): Promise<void>;
}

function iceServersFromEnv(value: string | undefined): string[] | false {
  if (value === undefined) return DEFAULT_ICE_SERVERS;
  if (value.trim().toLowerCase() === "off") return false;
  return value
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);
}

export interface HostLockDeps {
  platform?: NodeJS.Platform;
  /** True only when `host.sock` was confirmed reachable; otherwise non-LinkShell Linux PIDs are reclaimed. */
  socketReachable?: boolean;
  killZero?: (pid: number) => void;
  /** Returns raw `/proc/<pid>/cmdline` text, `null` when missing (`ENOENT`), or `undefined` if unreadable. */
  readProcCmdline?: (pid: number) => string | null | undefined;
}

/** True when a Linux `/proc/<pid>/cmdline` belongs to a LinkShell host invocation. */
export function isLinkShellHostCmdline(raw: string): boolean {
  const normalized = raw.replace(/\0+/g, " ").trim();
  if (!normalized) return false;
  return /(?:^|[\s/\\_-])linkshell(?:[\s/\\._-]|$)/i.test(normalized);
}

function defaultReadProcCmdline(pid: number): string | null | undefined {
  try {
    return readFileSync(`/proc/${pid}/cmdline`, "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return null;
    return undefined;
  }
}

function defaultReadDarwinCmdline(pid: number): string | null | undefined {
  try {
    const out = execFileSync("/bin/ps", ["-p", String(pid), "-ww", "-o", "command="], {
      encoding: "utf8",
      timeout: 1_500,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return out || null;
  } catch (error) {
    const status = (error as { status?: unknown }).status;
    if (status === 1) return null;
    return undefined;
  }
}

function isLockOwnerAlive(pid: number, deps?: HostLockDeps): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  if (pid === process.pid) return true;
  const killZero = deps?.killZero ?? ((target: number) => process.kill(target, 0));
  try {
    killZero(pid);
  } catch {
    // Both ESRCH (gone) and EPERM (another user's recycled PID after reboot/container restart)
    // mean this PID is NOT our LinkShell host.
    return false;
  }
  const targetPlatform = deps?.platform ?? process.platform;
  if (targetPlatform === "linux" || targetPlatform === "darwin") {
    const readCmdline =
      deps?.readProcCmdline ??
      (targetPlatform === "linux" ? defaultReadProcCmdline : defaultReadDarwinCmdline);
    const cmdline = readCmdline(pid);
    if (cmdline === null) return false;
    if (typeof cmdline === "string" && cmdline.replace(/\0+/g, "").trim().length > 0) {
      if (isLinkShellHostCmdline(cmdline)) return true;
      return deps?.socketReachable === true;
    }
  }
  return true;
}

function readConfiguredLanPort(home: string, optionPort?: number): number | undefined {
  const parsePort = (value: unknown): number | undefined => {
    const n = typeof value === "number" ? value : typeof value === "string" && value.trim() ? Number(value.trim()) : NaN;
    return Number.isInteger(n) && n >= 1 && n <= 65535 ? n : undefined;
  };
  const fromOption = parsePort(optionPort);
  if (fromOption !== undefined) return fromOption;
  const fromEnv = parsePort(process.env.LINKSHELL_LAN_PORT);
  if (fromEnv !== undefined) return fromEnv;
  try {
    const parsed = JSON.parse(readFileSync(join(home, "config.json"), "utf8")) as { lanPort?: unknown };
    return parsePort(parsed.lanPort);
  } catch {
    return undefined;
  }
}

/**
 * Verifies `runDir` is a real directory owned by the current user (never a
 * symlink in `/tmp`) before setting `0700` permissions or placing sockets/locks inside.
 */
export function ensureSecureRunDir(runDir: string, currentUid = process.getuid?.()): void {
  mkdirSync(runDir, { recursive: true, mode: 0o700 });
  const stat = lstatSync(runDir);
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new Error(`refusing insecure run directory (${runDir}): not a real directory`);
  }
  if (process.platform !== "win32" && currentUid !== undefined && stat.uid !== currentUid) {
    throw new Error(`refusing insecure run directory (${runDir}): owned by uid ${stat.uid}`);
  }
  if (process.platform !== "win32") {
    chmodSync(runDir, 0o700);
  }
}

function parseLockPid(raw: string): number | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  try {
    const parsed = JSON.parse(trimmed) as { pid?: unknown };
    if (typeof parsed.pid === "number" && Number.isSafeInteger(parsed.pid) && parsed.pid > 0) {
      return parsed.pid;
    }
  } catch {
    const num = Number(trimmed);
    if (Number.isSafeInteger(num) && num > 0) return num;
  }
  return undefined;
}

/**
 * Atomically inspects and removes a stale `host.lock` behind an `O_CREAT | O_EXCL` reclaim guard
 * (`<lockPath>.reclaim`), verifying the observed content has not been replaced by a live peer first.
 */
function tryReclaimStaleHostLock(lockPath: string, observedRaw: string, deps?: HostLockDeps): boolean {
  const reclaimPath = `${lockPath}.reclaim`;
  const reclaimToken = randomUUID();
  let reclaimFd: number;
  try {
    reclaimFd = openSync(reclaimPath, fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY, 0o600);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") {
      try {
        if (Date.now() - statSync(reclaimPath).mtimeMs > 10_000) {
          rmSync(reclaimPath, { force: true });
        }
      } catch {}
    }
    return false;
  }
  try {
    try { writeSync(reclaimFd, `${reclaimToken}\n`); } finally { closeSync(reclaimFd); }
    let currentRaw: string;
    let fresh = false;
    try {
      currentRaw = readFileSync(lockPath, "utf8");
      fresh = Date.now() - statSync(lockPath).mtimeMs < 5000;
    } catch {
      return false;
    }
    if (currentRaw !== observedRaw) return false;
    const currentPid = parseLockPid(currentRaw);
    if (currentPid !== undefined && isLockOwnerAlive(currentPid, deps)) return false;
    if (currentPid === undefined && fresh) return false;
    rmSync(lockPath, { force: true });
    return true;
  } finally {
    try {
      if (readFileSync(reclaimPath, "utf8").trim() === reclaimToken) {
        rmSync(reclaimPath, { force: true });
      }
    } catch {}
  }
}

/**
 * Acquires an exclusive `O_CREAT | O_EXCL` startup lockfile in `runDir`,
 * reclaiming stale locks left by crashed processes atomically so concurrent `startHost()`
 * invocations cannot race into `reapOrphans()`, `hub.start()`, or unlink each other's live lock.
 */
export function acquireHostLock(lockPath: string, deps?: HostLockDeps): () => void {
  const token = randomUUID();
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = openSync(lockPath, fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY, 0o600);
      try {
        writeSync(fd, `${JSON.stringify({ pid: process.pid, token, startedAt: Date.now() })}\n`);
      } finally {
        closeSync(fd);
      }
      let released = false;
      return () => {
        if (released) return;
        released = true;
        try {
          const current = JSON.parse(readFileSync(lockPath, "utf8")) as { token?: unknown; pid?: unknown };
          if (current.token === token || (current.token === undefined && current.pid === process.pid)) {
            rmSync(lockPath, { force: true });
          }
        } catch {
          // Lockfile was already cleaned up with runDir.
        }
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      let observedRaw = "";
      let existingPid: number | undefined;
      let fresh = false;
      try {
        observedRaw = readFileSync(lockPath, "utf8");
        existingPid = parseLockPid(observedRaw);
        fresh = Date.now() - statSync(lockPath).mtimeMs < 5000;
      } catch {
        existingPid = undefined;
      }
      if (existingPid !== undefined && isLockOwnerAlive(existingPid, deps)) {
        throw new Error(`a LinkShell host is already running (${lockPath}, pid ${existingPid})`, { cause: error });
      }
      if (existingPid === undefined && fresh) {
        throw new Error(`a LinkShell host is already starting (${lockPath})`, { cause: error });
      }
      if (attempt === 0 && tryReclaimStaleHostLock(lockPath, observedRaw, deps)) {
        continue;
      }
      throw new Error(`a LinkShell host lock is contended (${lockPath})`, { cause: error });
    }
  }
  throw new Error(`failed to acquire host lock (${lockPath})`);
}

export async function startHost(options: HostOptions): Promise<RunningHost> {
  const log = options.log ?? ((message: string) => process.stderr.write(`${message}\n`));
  const paths = hostPaths(options.home);
  mkdirSync(paths.home, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") {
    chmodSync(paths.home, 0o700);
  }
  ensureSecureRunDir(paths.runDir);
  // The kernel decides which host owns this home; everything below runs only in the winner.
  const instance = await acquireInstanceLockWithin(paths.home, paths.runDir, options.instanceLockWaitMs ?? 10_000, () => isHostRunning(paths.hostSocket));
  if (!instance) {
    throw new HostAlreadyRunningError(`a LinkShell host is already running for ${paths.home}`);
  }
  if (instance.degraded) log("[host] this filesystem has no file locks; relying on host.lock only");
  let releaseHostLock: () => void;
  try {
    // A host from 0.10.190 or earlier doesn't take the instance lock; it still answers the socket or holds host.lock.
    if (await isHostRunning(paths.hostSocket)) {
      throw new HostAlreadyRunningError(`a LinkShell host is already running (${paths.hostSocket})`);
    }
    // Nobody answers on it and we own the home: the file is a dead host's. Removed now so that, from here on,
    // host.sock existing means this host is serving (clients use that to tell a hung host from a starting one).
    if (!isNamedPipe(paths.hostSocket)) rmSync(paths.hostSocket, { force: true });
    // Kept for older CLIs and desktops, which read host.lock to find and stop the host.
    releaseHostLock = acquireHostLock(join(paths.runDir, "host.lock"), { socketReachable: false });
  } catch (error) {
    instance.release();
    throw error;
  }
  options.onInstanceLocked?.();

  let children: ReturnType<typeof openChildRegistry> | undefined;
  let store: HostStore | undefined;
  let terminals: TerminalManager | undefined;
  let hub: SessionHub | undefined;
  let startupMaintenanceTimer: ReturnType<typeof setTimeout> | undefined;
  let maintenanceTimer: ReturnType<typeof setInterval> | undefined;
  let reclaimTimer: ReturnType<typeof setTimeout> | undefined;
  let eventLoopWatchdog: ReturnType<typeof setInterval> | undefined;
  let stopped = false;
  let keepAwake: KeepAwakeManager | undefined;
  let liveActivities: LiveActivityRelay | undefined;
  let server: HostRpcServer | undefined;
  let stopWorkListener: (() => void) | undefined;
  let stopDemandListener: (() => void) | undefined;
  let mdns: MdnsAdvertiser | undefined;
  let gateway: GatewayLink | undefined;

  try {
    if (await isHostRunning(paths.hostSocket)) {
      throw new Error(`a LinkShell host is already running (${paths.hostSocket})`);
    }
    // Before any driver starts: an agent an earlier host left can still hold what
    // a new one needs (a session's lock, a socket), besides running on unwatched.
    await reapOrphans(paths.runDir, log);
    children = openChildRegistry(paths.runDir);

    const machineId = loadMachineId(paths.home);
    // Ensure identity.json exists up front so machineInfo.relayMachineId is always populated even when gateway is "off".
    const hostIdentity = ensureIdentity(paths.home);
    const machineName = new MachineName(paths.home, options.gateway?.name ?? (process.env.LINKSHELL_MACHINE_NAME || hostname()).replace(/\.local$/, ""));
    // Agents and terminals start clean even when LinkShell ran inside a Claude Code session.
    const env = withoutClaudeSession((await options.env) ?? process.env);
    const acpSettings = new AcpSettingsStore(join(paths.home, "acp.json"));
    if (!options.drivers) removeLegacyCopilotHooks(join(homedir(), ".copilot", "hooks"), log);
    const drivers = options.drivers
      ? options.drivers(paths)
      : defaultDrivers({
          agents: acpSettings.agents(),
          env,
          hostVersion: options.version,
          codexSocket: paths.codexSocket,
          codexCommand: options.codexCommand,
          claudeCommand: options.claudeCommand,
          claudeAdapter: options.claudeAdapter,
        });
    const fullCheckFlag = join(paths.runDir, "db-full-check.flag");
    let fullIntegrityCheck = false;
    if (existsSync(fullCheckFlag)) {
      fullIntegrityCheck = true;
      try { rmSync(fullCheckFlag, { force: true }); } catch {}
      log("[store] running full database integrity check requested by self-heal");
    }
    // Before anything opens state.db: usually a few pragmas and no VACUUM (see store-vacuum.ts).
    if (!fullIntegrityCheck) await vacuumStateDbAtStartup(paths.database, { log });
    let corruptionShutdownRequested = false;
    const hostStore = new HostStore(paths.database, {
      log,
      fullIntegrityCheck,
      onRuntimeError: (info) => {
        if (info.db === "state" && info.kind === "corrupt" && !corruptionShutdownRequested) {
          corruptionShutdownRequested = true;
          log(`[store] runtime SQLite corruption detected (${info.message}); requesting self-heal restart with full integrity check`);
          try {
            mkdirSync(paths.runDir, { recursive: true, mode: 0o700 });
            writePrivateFileAtomic(fullCheckFlag, `${new Date().toISOString()} runtime-corrupt\n`);
          } catch {
            // Best-effort flag write before restart.
          }
          if (options.shutdown) {
            setTimeout(() => options.shutdown?.(), 100).unref();
          }
        } else if (info.kind === "full") {
          log(`[store] disk full while writing ${info.db}.db; entering degraded in-memory mode (${info.message})`);
        }
      },
    });
    store = hostStore;
    const terminalManager = new TerminalManager(env, hostStore);
    terminals = terminalManager;
    const sessionHub = new SessionHub(hostStore, drivers, log, paths.home, {
      settings: acpSettings,
      createDriver: (agent) => remoteDriver(agent, { env, hostVersion: options.version }),
      loginTerminal: async (_agent, launch) => {
        const terminal = terminalManager.create({ launch, cols: 100, rows: 30 });
        const exited = new Promise<number | null>((resolve) => {
          const stop = terminalManager.onChange((info, closed) => {
            if (info.id === terminal.id && (closed || info.exitCode !== undefined)) { stop(); resolve(info.exitCode ?? null); }
          });
        });
        return { terminalId: terminal.id, exited };
      },
    });
    hub = sessionHub;
    useHardwareCache(paths.home);
    const [hardware] = await Promise.all([readMachineHardware(), sessionHub.start({ discoveryIntervalMs: options.discoveryIntervalMs, background: options.backgroundAgentStartup })]);
    // Slimming cold sessions and returning pages to the disk, in short slices until nothing is left.
    const scheduleReclaim = (delayMs: number) => {
      if (reclaimTimer || stopped) return;
      reclaimTimer = setTimeout(() => {
        reclaimTimer = undefined;
        if (stopped || hostStore.isClosed) return;
        const idle = !sessionHub.activeWorkDemand().sessionActive;
        if (!idle) return scheduleReclaim(RECLAIM_BUSY_INTERVAL_MS);
        try {
          const { more } = hostStore.reclaimStorage(Date.now(), { budgetMs: RECLAIM_SLICE_MS, excludeIds: sessionHub.liveSessionIds() });
          if (more) scheduleReclaim(RECLAIM_IDLE_INTERVAL_MS);
        } catch (error) {
          log(`[store] reclaiming space failed: ${error instanceof Error ? error.message : String(error)}`);
        }
      }, delayMs);
      reclaimTimer.unref?.();
    };
    maintenanceTimer = setInterval(() => {
      if (stopped || hostStore.isClosed) return;
      try {
        const idle = !sessionHub.activeWorkDemand().sessionActive;
        if (idle) sessionHub.compactIdleSessions();
        // Always checkpoint WAL (PASSIVE while active) and prune external blobs even during long sessions.
        const result = hostStore.runMaintenance(Date.now(), { idle, budgetMs: 250, excludeIds: sessionHub.liveSessionIds() });
        if (result.reclaimPending) scheduleReclaim(RECLAIM_IDLE_INTERVAL_MS);
      } catch (error) {
        log(`[store] periodic maintenance failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    }, MAINTENANCE_INTERVAL_MS);
    maintenanceTimer.unref?.();

    // Lightweight main-thread stall detector: records long event-loop blocks (>2s) in host.log
    // without adding noticeable overhead or keeping the process alive on shutdown.
    const WATCHDOG_INTERVAL_MS = 2_000;
    const WATCHDOG_STALL_MS = 2_000;
    const WATCHDOG_COOLDOWN_MS = 10_000;
    let watchdogExpectedAt = Date.now() + WATCHDOG_INTERVAL_MS;
    let lastStallLogAt = 0;
    eventLoopWatchdog = setInterval(() => {
      const now = Date.now();
      const lagMs = now - watchdogExpectedAt;
      watchdogExpectedAt = now + WATCHDOG_INTERVAL_MS;
      if (lagMs >= WATCHDOG_STALL_MS && now - lastStallLogAt >= WATCHDOG_COOLDOWN_MS) {
        lastStallLogAt = now;
        log(`[host] event loop stalled for ${lagMs}ms`);
      }
    }, WATCHDOG_INTERVAL_MS);
    eventLoopWatchdog.unref?.();

    const iceServers = options.iceServers ?? iceServersFromEnv(process.env.LINKSHELL_ICE_SERVERS);
    const machineInfo = (): MachineInfo => ({
      machineId,
      relayMachineId: (gateway?.identity ?? hostIdentity).id,
      hostname: machineName.value,
      naming: machineName.info(),
      platform: platform(),
      ...hardware,
      hostVersion: options.version,
      protocol: HOST_PROTOCOL,
      capabilities: {
        ...HOST_CAPABILITIES,
        remoteUpgrade: Boolean(options.upgrade),
        remoteUpgradeProgress: Boolean(options.upgrade),
      },
      home: homedir(),
      agents: sessionHub.agents(),
      // LINKSHELL_ICE_SERVERS: STUN servers for the direct channel, comma separated ("off": never direct).
      ...(iceServers ? { direct: { iceServers } } : {}),
    });

    let serverRef: HostRpcServer | undefined;
    const defaultTestAssertion: SpawnAssertion | undefined = process.env.VITEST
      ? () => {
          let alive = true;
          return {
            get alive() {
              return alive;
            },
            release() {
              alive = false;
            },
          };
        }
      : undefined;
    const keepAwakeManager = new KeepAwakeManager({
      home: paths.home,
      signals: () => {
        const work = sessionHub.activeWorkDemand();
        return {
          sessionActive: work.sessionActive,
          goalActive: work.goalActive,
          remoteConnected: serverRef?.hasRemoteClients() ?? false,
          screenActive: (serverRef?.hasActiveScreen() ?? false) || (serverRef?.hasActiveLive() ?? false),
        };
      },
      spawnAssertion: options.spawnKeepAwakeAssertion ?? defaultTestAssertion,
      log,
    });
    keepAwake = keepAwakeManager;

    const liveActivityRelay = new LiveActivityRelay({
      path: join(paths.home, "live-activities.json"),
      hub: sessionHub,
      terminals: terminalManager,
      computerName: () => machineInfo().hostname,
      machineId: () => machineId,
      isSessionFocused: (sessionId) => serverRef?.isSessionActivelyFocused(sessionId) ?? false,
      onWakeup: (notice) => serverRef?.broadcast("liveActivities.wakeup", notice),
      serviceUrl: process.env.LINKSHELL_PUSH_SERVICE_URL,
      log,
    });
    liveActivities = liveActivityRelay;
    liveActivityRelay.start();
    const access = new AccessControl(paths.home);
    const rpcServer = new HostRpcServer({
      hub: sessionHub,
      terminals: terminalManager,
      machineInfo,
      renameMachine: (name) => {
        machineName.set(name);
        void gateway?.rename(machineName.value);
        return machineInfo();
      },
      upgrade: options.upgrade,
      access,
      // The gateway shows a lock on this computer from its next sign-in.
      onAccessChanged: () => gateway?.reauthenticate(),
      usage: new UsageStatistics(
        { codex: env.CODEX_HOME || join(homedir(), ".codex"), claude: env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude") },
        {
          agents: () => sessionHub.agents(),
          events: () => hostStore.usageEvents(),
          remoteStats: (sinceMs, untilMs, agent) => hostStore.remoteStats(sinceMs, untilMs, agent),
        },
      ),
      keepAwake: keepAwakeManager,
      socketPath: paths.hostSocket,
      runDir: paths.runDir,
      shutdown: options.shutdown,
      dbStats: () => hostStore.dbStatsAsync(),
      tcpPort: options.tcpPort,
      log,
      liveActivities: liveActivityRelay,
      home: paths.home,
      env: () => env,
    });
    server = rpcServer;
    serverRef = rpcServer;
    stopWorkListener = sessionHub.onWorkChange(() => {
      keepAwakeManager.reconcile();
      rpcServer.refreshKeepAwakeMetrics();
    });
    stopDemandListener = rpcServer.onDemandChanged(() => {
      keepAwakeManager.reconcile();
      rpcServer.refreshKeepAwakeMetrics();
    });
    await rpcServer.start();
    options.onListening?.(rpcServer.tcpAddress());
    startupMaintenanceTimer = setTimeout(() => {
      startupMaintenanceTimer = undefined;
      if (stopped || hostStore.isClosed) return;
      try {
        const idle = !sessionHub.activeWorkDemand().sessionActive;
        const result = hostStore.runMaintenance(Date.now(), {
          idle,
          budgetMs: 200,
          checkpointMode: "passive",
          excludeIds: sessionHub.liveSessionIds(),
        });
        if (result.reclaimPending || !idle) scheduleReclaim(RECLAIM_IDLE_INTERVAL_MS);
      } catch (error) {
        log(`[store] startup maintenance failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    }, Math.max(0, options.startupMaintenanceDelayMs ?? STARTUP_MAINTENANCE_DELAY_MS));
    startupMaintenanceTimer.unref?.();
    keepAwakeManager.start();
    rpcServer.refreshKeepAwakeMetrics();

    let advertised: number | undefined;
    /** Advertises on the local network while LAN mode is on; it can be switched while running. */
    const syncMdns = () => {
      const tcpPort = rpcServer.tcpAddress();
      const port = tcpPort !== undefined && !rpcServer.isTcpLoopbackOnly() ? tcpPort : readConfiguredLanPort(paths.home, options.lanPort);
      const wanted =
        options.mdns !== false &&
        process.env.LINKSHELL_MDNS !== "off" &&
        (options.mdns === true || Boolean(options.spawnMdnsProcess) || !process.env.VITEST)
          ? port
          : undefined;
      if (wanted === advertised) return;
      void mdns?.stop();
      mdns = undefined;
      advertised = wanted;
      if (wanted === undefined) return;
      // Ensure identity.json exists before computing the mDNS fingerprint so first-boot LAN
      // discovery matches the real gateway identity instead of falling back to machineId.
      ensureIdentity(paths.home);
      mdns = new MdnsAdvertiser({
        port: wanted,
        hostPort: wanted,
        machineId,
        machineName: machineName.value,
        fingerprint: hostFingerprint(paths.home, machineId),
        protocolVersion: HOST_PROTOCOL,
        spawnProcess: options.spawnMdnsProcess,
        log,
      });
      mdns.start();
    };

    const chosen = options.gateway;
    /** Follows the gateway choice: connects, moves or disconnects; an unchanged one signs in again. */
    const syncGateway = (): GatewayStatus => {
      const url = typeof chosen?.url === "function" ? chosen.url() : chosen?.url;
      syncMdns();
      if (gateway && gateway.url === url) {
        gateway.reauthenticate();
        return gateway.status();
      }
      const previous = gateway;
      gateway = url
        ? new GatewayLink({
            url,
            home: paths.home,
            token: chosen?.token,
            name: machineName.value,
            namingConfigured: machineName.info().configured,
            formFactor: hardware.formFactor,
            locked: () => access.enabled,
            serve: (transport) => rpcServer.connect(transport),
            // A link that was replaced has nothing more to say.
            onChange: (status) => {
              if (gateway?.url === url) rpcServer.broadcast("gateway.changed", status);
            },
            onPaired: (device) => rpcServer.broadcast("pairing.done", { device }),
            log,
          })
        : undefined;
      previous?.stop();
      rpcServer.setGateway(gateway);
      gateway?.start();
      const status = gateway?.status() ?? { status: "off" as const, devices: [] };
      if (previous) rpcServer.broadcast("gateway.changed", status);
      return status;
    };
    rpcServer.onGatewayRefresh(syncGateway);
    syncGateway();

    const activeChildren = children;
    let stopping: Promise<void> | undefined;
    return {
      paths,
      hub: sessionHub,
      server: rpcServer,
      get gateway() {
        return gateway;
      },
      machineInfo,
      stop() {
        stopping ??= (async () => {
          stopped = true;
          if (startupMaintenanceTimer) {
            clearTimeout(startupMaintenanceTimer);
            startupMaintenanceTimer = undefined;
          }
          if (maintenanceTimer) clearInterval(maintenanceTimer);
          if (reclaimTimer) clearTimeout(reclaimTimer);
          if (eventLoopWatchdog) {
            clearInterval(eventLoopWatchdog);
            eventLoopWatchdog = undefined;
          }
          stopWorkListener?.();
          stopDemandListener?.();
          await mdns?.stop();
          keepAwakeManager.stop();
          gateway?.stop();
          liveActivityRelay.stop();
          await rpcServer.stop();
          await sessionHub.stop();
          terminalManager.stop();
          await activeChildren.close(log);
          hostStore.close();
          releaseHostLock();
          instance.release();
        })();
        return stopping;
      },
    };
  } catch (error) {
    stopped = true;
    if (startupMaintenanceTimer) {
      clearTimeout(startupMaintenanceTimer);
      startupMaintenanceTimer = undefined;
    }
    if (maintenanceTimer) clearInterval(maintenanceTimer);
    if (reclaimTimer) clearTimeout(reclaimTimer);
    if (eventLoopWatchdog) {
      clearInterval(eventLoopWatchdog);
      eventLoopWatchdog = undefined;
    }
    stopWorkListener?.();
    stopDemandListener?.();
    await mdns?.stop().catch(() => {});
    keepAwake?.stop();
    gateway?.stop();
    liveActivities?.stop();
    await server?.stop().catch(() => {});
    await hub?.stop().catch(() => {});
    terminals?.stop();
    await children?.close(log).catch(() => {});
    store?.close();
    releaseHostLock();
    instance.release();
    throw error;
  }
}
