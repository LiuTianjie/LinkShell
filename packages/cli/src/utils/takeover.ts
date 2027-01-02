import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  chmodSync,
  existsSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { GatewayStatus, MachineInfo } from "@linkshell/wire";
import {
  extractHostHelperOwnerPid,
  hostPaths,
  inspectProcessInventory,
  instanceLockHeld,
  normalizeHomePath,
  reapOrphans,
  samePhysicalPath,
  type ClassifiedProcess,
  type LinkShellProcessKind,
  type ProcessInventory,
} from "@linkshell/host/core";
import { ensureHostRunning, resolveHostMode, withRunningHost, type HostMode, type HostModeStatus } from "../commands/host.js";
import {
  startManagedHostService,
  stopManagedHostService,
  syncManagedHostServiceUnit,
} from "../commands/service.js";
import { verifyUpdateAccount, type UpdateAccount } from "./update-account.js";
import { readHostLockPid } from "./bundle-stamp.js";
import * as daemon from "./daemon.js";
import { isPidAlive } from "./pid.js";
import { isMacApplicationsBundle, standaloneBundle } from "./standalone.js";

const execFileAsync = promisify(execFile);

export type TakeoverReason =
  | "version-mismatch"
  | "update-marker"
  | "foreign-host"
  | "unresponsive-host"
  | "duplicate-processes"
  | "dual-bundle"
  | "upgrade"
  | "manual";

export interface TakeoverReport {
  schema: 1;
  startedAt: string;
  finishedAt: string;
  ok: boolean;
  reason: TakeoverReason;
  expectedVersion: string;
  liveHostVersion?: string;
  hostMode: HostMode;
  machineIdBefore?: string;
  machineIdAfter?: string;
  identityIdBefore?: string;
  identityIdAfter?: string;
  gracefullyStoppedPids: number[];
  forceKilledPids: number[];
  reapedOrphanCount: number;
  cleanedArtifacts: string[];
  retiredUnpackedBundle?: string;
  remainingStalePids: number[];
  warnings: string[];
  error?: string;
}

export interface LiveHostSnapshot {
  machine: MachineInfo;
  gateway: GatewayStatus;
}

export interface CleanTakeoverOptions {
  home?: string;
  expectedVersion: string;
  reason: TakeoverReason;
  env?: NodeJS.ProcessEnv;
  expectedMachineId?: string;
  expectedIdentityId?: string;
  expectedDeviceIds?: string[];
  expectedAccount?: UpdateAccount;
  /** Exclude active desktop/sidecar PIDs (in addition to current PID & ancestor chain). */
  excludePids?: Iterable<number>;
  /** Explicit standalone bundle path (defaults to `standaloneBundle()`). */
  standaloneApp?: string;
  /** Skip Phase 4 launch/verification (used by `prepare-update` and `quit-all`). */
  skipStart?: boolean;
  gracefulTimeoutMs?: number;
  forceWaitTimeoutMs?: number;
  pollIntervalMs?: number;
  log?: (line: string) => void;
}

export interface CleanTakeoverDeps {
  platform?: NodeJS.Platform;
  userHome?: string;
  inspectInventory?: (home: string, excludePids?: Iterable<number>) => Promise<ProcessInventory>;
  queryLiveHost?: () => Promise<LiveHostSnapshot | undefined>;
  sendShutdownRpc?: (pid?: number) => Promise<void>;
  resolveMode?: (home: string) => Promise<HostModeStatus>;
  syncServiceUnit?: (home: string) => Promise<{ updated: boolean; matched: boolean }>;
  stopManagedService?: (home: string) => Promise<"stopped" | "not-managed">;
  startManagedService?: (home: string) => Promise<"started" | "not-managed">;
  startDaemon?: (env?: NodeJS.ProcessEnv) => Promise<string>;
  readHostPid?: () => number | null;
  readHostLaunchEnv?: (pid: number) => NodeJS.ProcessEnv;
  signalProcess?: (pid: number, signal: "SIGTERM" | "SIGKILL") => Promise<void>;
  reapHostOrphans?: (runDir: string, log: (line: string) => void) => Promise<number>;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

const TAKEOVER_LOCK_STALE_MS = 120_000;
const DEFAULT_GRACEFUL_TIMEOUT_MS = 6_000;
const DEFAULT_FORCE_WAIT_MS = 2_000;
const DEFAULT_POLL_INTERVAL_MS = 150;

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
}

export function readLocalMachineId(home: string): string | undefined {
  try {
    const parsed = JSON.parse(readFileSync(join(home, "machine.json"), "utf8")) as { machineId?: unknown; id?: unknown };
    if (typeof parsed.machineId === "string" && parsed.machineId.trim()) return parsed.machineId.trim();
    if (typeof parsed.id === "string" && parsed.id.trim()) return parsed.id.trim();
  } catch {}
  return undefined;
}

export function readLocalIdentityId(home: string): string | undefined {
  try {
    const parsed = JSON.parse(readFileSync(join(home, "identity.json"), "utf8")) as { id?: unknown };
    if (typeof parsed.id === "string" && parsed.id.trim()) return parsed.id.trim();
  } catch {}
  return undefined;
}

export function lastTakeoverPath(home = daemon.linkshellDir()): string {
  return join(home, "last-takeover.json");
}

export function readLastTakeoverReport(home = daemon.linkshellDir()): TakeoverReport | undefined {
  try {
    const parsed = JSON.parse(readFileSync(lastTakeoverPath(home), "utf8")) as TakeoverReport;
    return parsed && parsed.schema === 1 ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function redactSummary(text: string): string {
  return text
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [REDACTED]")
    .replace(/desktop=[A-Za-z0-9_-]+/g, "desktop=[REDACTED]")
    .replace(/\b[a-f0-9]{64}\b/gi, "[REDACTED_HEX64]");
}

function writeLastTakeoverReport(home: string, report: TakeoverReport): void {
  try {
    daemon.ensurePrivateDir(home);
    const target = lastTakeoverPath(home);
    const sanitized: TakeoverReport = {
      ...report,
      warnings: report.warnings.map(redactSummary),
      ...(report.error ? { error: redactSummary(report.error) } : {}),
    };
    const temporary = `${target}.${process.pid}.${Date.now()}.tmp`;
    writeFileSync(temporary, `${JSON.stringify(sanitized, null, 2)}\n`, { mode: 0o600 });
    renameSync(temporary, target);
    if (process.platform !== "win32") {
      try { chmodSync(target, 0o600); } catch {}
    }
  } catch {
    // Persisting diagnostics must never mask the primary result.
  }
}

function isTakeoverLockStale(raw: string, now: () => number, checkAlive: (pid: number) => boolean): boolean {
  try {
    const existing = JSON.parse(raw) as { pid?: unknown; startedAt?: unknown };
    const pid = typeof existing.pid === "number" ? existing.pid : 0;
    const startedAt = typeof existing.startedAt === "number" ? existing.startedAt : 0;
    const age = now() - startedAt;
    if (pid > 0 && pid !== process.pid && checkAlive(pid) && age >= 0 && age < TAKEOVER_LOCK_STALE_MS) {
      return false;
    }
  } catch {
    return true;
  }
  return true;
}

function tryReclaimStaleTakeoverLock(
  lockPath: string,
  observedRaw: string,
  now: () => number,
  checkAlive: (pid: number) => boolean,
): boolean {
  const reclaimPath = `${lockPath}.reclaim`;
  const reclaimToken = `${process.pid}:${randomBytes(6).toString("hex")}`;
  try {
    writeFileSync(reclaimPath, `${reclaimToken}\n`, { flag: "wx", mode: 0o600 });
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
    let currentRaw: string;
    try {
      currentRaw = readFileSync(lockPath, "utf8");
    } catch {
      return false;
    }
    if (currentRaw !== observedRaw) return false;
    if (!isTakeoverLockStale(currentRaw, now, checkAlive)) return false;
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
 * Acquires a stale-PID-safe exclusive `takeover.lock` under `home`.
 * If an existing lock references a dead PID or is older than 120s, reclaims it atomically behind
 * `takeover.lock.reclaim` and retries once so concurrent callers never unlink a live lock.
 */
export function acquireTakeoverLock(
  home: string,
  options: { now?: () => number; isAlive?: (pid: number) => boolean } = {},
): () => void {
  daemon.ensurePrivateDir(home);
  const lockPath = join(home, "takeover.lock");
  const now = options.now ?? (() => Date.now());
  const checkAlive = options.isAlive ?? isPidAlive;
  const token = randomBytes(8).toString("hex");

  const tryCreate = () => {
    writeFileSync(lockPath, `${JSON.stringify({ pid: process.pid, token, startedAt: now() })}\n`, {
      flag: "wx",
      mode: 0o600,
    });
    if (process.platform !== "win32") {
      try { chmodSync(lockPath, 0o600); } catch {}
    }
  };

  try {
    tryCreate();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    let observedRaw: string;
    try {
      observedRaw = readFileSync(lockPath, "utf8");
    } catch {
      observedRaw = "";
    }
    if (!isTakeoverLockStale(observedRaw, now, checkAlive)) {
      throw new Error("另一个更新接管流程正在进行，请稍后重试", { cause: error });
    }
    if (!tryReclaimStaleTakeoverLock(lockPath, observedRaw, now, checkAlive)) {
      throw new Error("另一个更新接管流程正在进行，请稍后重试", { cause: error });
    }
    tryCreate();
  }

  return () => {
    try {
      const current = JSON.parse(readFileSync(lockPath, "utf8")) as { pid?: unknown; token?: unknown };
      if (current.token === token || (current.token === undefined && current.pid === process.pid)) {
        unlinkSync(lockPath);
      }
    } catch {
      // Already removed or unreadable.
    }
  };
}

/** Retires `<home>/LinkShell.app` and `.unpacked` when running standalone from `/Applications` or `~/Applications`. */
export function retireMacUnpackedBundle(
  home: string,
  standaloneApp: string | undefined,
  options: { platform?: NodeJS.Platform; userHome?: string } = {},
): string | undefined {
  const platform = options.platform ?? process.platform;
  if (platform !== "darwin" || !standaloneApp) return undefined;
  const unpacked = join(home, "LinkShell.app");
  const marker = `${unpacked}.unpacked`;
  const isAppsBundle = isMacApplicationsBundle(standaloneApp, options.userHome ?? homedir());
  // Only retire the unpacked bundle if we are running from an installed standalone bundle
  // physically distinct from `<home>/LinkShell.app`.
  if (!isAppsBundle && !existsSync(join(standaloneApp, "Contents/Resources/standalone.json"))) {
    return undefined;
  }
  if (normalizeHomePath(standaloneApp, "darwin") === normalizeHomePath(unpacked, "darwin")) {
    return undefined;
  }
  if (!existsSync(unpacked) && !existsSync(marker)) return undefined;
  rmSync(unpacked, { recursive: true, force: true });
  rmSync(marker, { force: true });
  return unpacked;
}

export const HELPER_PROCESS_KINDS: ReadonlySet<LinkShellProcessKind> = new Set<LinkShellProcessKind>([
  "mac-helper",
  "windows-media",
  "windows-viewer",
  "windows-screen",
  "mac-fusion",
  "menubar",
  "sidecar",
  "node-helper",
]);

const HOST_OWNED_HELPER_KINDS: ReadonlySet<LinkShellProcessKind> = new Set<LinkShellProcessKind>([
  "mac-helper",
  "mac-fusion",
  "windows-media",
  "windows-screen",
  "node-helper",
]);

/** True only when `proc` is a host-spawned helper directly parented by (or socket-owned by) `hostPid`. */
export function isHelperOwnedByHost(proc: ClassifiedProcess, hostPid: number | undefined): boolean {
  if (!hostPid || hostPid <= 0) return false;
  if (!HOST_OWNED_HELPER_KINDS.has(proc.kind)) return false;
  if (proc.ppid === hostPid) return true;
  if (proc.kind === "mac-helper" || proc.kind === "mac-fusion") {
    const ownerPid = extractHostHelperOwnerPid(proc.commandLine);
    if (ownerPid !== undefined && ownerPid === hostPid) return true;
  }
  return false;
}

function isKillableTakeoverTarget(proc: ClassifiedProcess): boolean {
  if (proc.protectedSelfOrAncestor) return false;
  // Never kill the active Electron main/renderer shell (`LinkShell.exe`) during an in-app takeover.
  if (proc.kind === "windows-app") return false;
  return true;
}

async function defaultSignalProcess(pid: number, signal: "SIGTERM" | "SIGKILL", platform: NodeJS.Platform): Promise<void> {
  if (platform === "win32") {
    const args = signal === "SIGKILL" ? ["/F", "/PID", String(pid)] : ["/PID", String(pid)];
    await execFileAsync("taskkill", args, { windowsHide: true, timeout: 5_000 }).catch(() => undefined);
    return;
  }
  try {
    process.kill(pid, signal);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") {
      // Ignore EPERM/already-exited races during sweep.
    }
  }
}

async function defaultQueryLiveHost(): Promise<LiveHostSnapshot | undefined> {
  return withRunningHost(async (client) => ({
    machine: await client.call("machine.info", {}, 5_000),
    gateway: await client.call("gateway.status", {}, 5_000),
  })).catch(() => undefined);
}

async function defaultSendShutdownRpc(pid?: number): Promise<void> {
  if (!pid || !Number.isSafeInteger(pid) || pid <= 0) return;
  await withRunningHost(async (client) => {
    await client.call("desktop.shutdown", { pid }, 2_500);
  }).catch(() => undefined);
}

function cleanStaleFiles(
  home: string,
  platform: NodeJS.Platform,
  sweptPids: ReadonlySet<number>,
): string[] {
  const cleaned: string[] = [];
  const targets = [
    join(home, "host.pid"),
    join(home, "host-launch.json"),
    join(home, "run", "host-launch.json"),
    join(home, "run", "host.lock"),
    join(home, "bridge.pid"),
    join(home, "bridge.json"),
    ...(platform !== "win32" ? [join(home, "run", "host.sock")] : []),
  ];
  for (const file of targets) {
    if (!existsSync(file)) continue;
    try {
      rmSync(file, { force: true });
      cleaned.push(file);
    } catch {}
  }

  if (platform === "darwin") {
    try {
      const tmp = tmpdir();
      for (const name of readdirSync(tmp)) {
        const match = /^linkshell-(?:menubar|input|fusion)-(\d+)-[0-9a-f]+\.sock$/.exec(name);
        if (!match) continue;
        const ownerPid = Number(match[1]);
        if (ownerPid === process.pid) continue;
        if (sweptPids.has(ownerPid) || !isPidAlive(ownerPid)) {
          const full = join(tmp, name);
          try {
            rmSync(full, { force: true });
            cleaned.push(full);
          } catch {}
        }
      }
    } catch {}
  }
  return cleaned;
}

export interface TakeoverTriggerCheck {
  needed: boolean;
  reasons: TakeoverReason[];
  duplicateHostCount: number;
  staleHelperCount: number;
  unpackedBundleDetected: boolean;
  foreignHostOwner: boolean;
}

/** Evaluates whether the current home requires a Clean-Takeover sweep before proceeding. */
export function evaluateTakeoverTriggers(input: {
  expectedVersion: string;
  liveHostVersion?: string;
  liveHostReachable?: boolean;
  bundleReplaced?: boolean;
  hasUpdateMarker?: boolean;
  hostOwner?: string;
  standaloneApp?: string;
  liveHostPid?: number | null;
  inventory: ProcessInventory;
}): TakeoverTriggerCheck {
  const reasons: TakeoverReason[] = [];
  const addReason = (reason: TakeoverReason) => {
    if (!reasons.includes(reason)) reasons.push(reason);
  };

  if (input.hasUpdateMarker) addReason("update-marker");
  if (input.liveHostVersion && input.liveHostVersion !== input.expectedVersion) {
    addReason("version-mismatch");
  }

  // By physical identity: a Windows 8.3 alias (`RUNNER~1` vs `runneradmin`), a case variant or a symlink of this
  // very bundle is not a foreign Host, and taking it over would stop the Host the app has just recovered.
  const foreignHostOwner = Boolean(
    input.bundleReplaced ||
    (input.standaloneApp &&
      input.hostOwner &&
      input.hostOwner !== "none" &&
      !samePhysicalPath(input.hostOwner, input.standaloneApp, input.inventory.platform)),
  );

  const activeHosts = input.inventory.processes.filter((proc) => proc.kind === "host" && !proc.protectedSelfOrAncestor);
  const legacyBridges = input.inventory.processes.filter((proc) => proc.kind === "legacy-bridge" && !proc.protectedSelfOrAncestor);
  const duplicateHostCount = Math.max(0, activeHosts.length - 1) + legacyBridges.length;
  // An untracked host process alive without a matching `host.pid` (or a wedged host failing `machine.info`
  // past the cold-start window) must be taken over cleanly instead of blocking startup with `host.lock`.
  const unresponsiveHost =
    input.liveHostReachable === false && (activeHosts.length > 0 || Boolean(input.liveHostPid));
  const untrackedHost = input.liveHostPid === null && activeHosts.length > 0;

  const expectedHostPid =
    input.liveHostPid !== undefined
      ? (input.liveHostPid ?? undefined)
      : activeHosts.length === 1
        ? activeHosts[0]!.pid
        : undefined;

  let foreignHelperCount = 0;
  let orphanedHelperCount = 0;
  let staleHelperCount = 0;

  for (const proc of input.inventory.processes) {
    if (proc.protectedSelfOrAncestor || !HELPER_PROCESS_KINDS.has(proc.kind)) continue;
    const isForeignBundle = Boolean(
      input.standaloneApp &&
      proc.bundlePath &&
      !samePhysicalPath(proc.bundlePath, input.standaloneApp, input.inventory.platform),
    );
    const isOrphaned = !isHelperOwnedByHost(proc, expectedHostPid);
    if (isForeignBundle) foreignHelperCount += 1;
    if (isOrphaned) orphanedHelperCount += 1;
    if (isForeignBundle || isOrphaned) staleHelperCount += 1;
  }

  if (foreignHostOwner || foreignHelperCount > 0) addReason("foreign-host");
  if (unresponsiveHost) addReason("unresponsive-host");
  if (duplicateHostCount > 0 || orphanedHelperCount > 0 || (untrackedHost && !unresponsiveHost)) {
    addReason("duplicate-processes");
  }

  const unpackedBundleDetected = Boolean(
    input.inventory.platform === "darwin" &&
    input.standaloneApp &&
    (input.inventory.unpackedBundlePath || input.inventory.processes.some((proc) => proc.isUnpackedBundle)),
  );
  if (unpackedBundleDetected) addReason("dual-bundle");

  return {
    needed: reasons.length > 0,
    reasons,
    duplicateHostCount,
    staleHelperCount,
    unpackedBundleDetected,
    foreignHostOwner,
  };
}

/**
 * Authoritative 4-Phase Clean-Takeover Engine:
 * - Phase 1: Acquire stale-PID-safe `takeover.lock`, snapshot `machineId`, `identityId`, `hostMode`, process inventory.
 * - Phase 2: Graceful shutdown (6s deadline): sync OS service unit if `service` mode changed binary,
 *            stop managed service, send `desktop.shutdown` RPC + `SIGTERM`/graceful close to stale targets.
 * - Phase 3: Force-kill remaining verified stale PIDs (`SIGKILL` / `taskkill /F`), clean stale locks/sockets/PIDs,
 *            run `reapOrphans()`, and retire macOS dual-bundle `~/.linkshell/LinkShell.app`.
 * - Phase 4: Launch current Host (via OS supervisor in `service` mode, else daemon), hard-verify
 *            `liveHostVersion === expectedVersion`, `machineId` & `identityId` preserved, and ZERO stale
 *            LinkShell host/helper PIDs remain; persist redacted `<home>/last-takeover.json`.
 */
export async function executeCleanTakeover(
  options: CleanTakeoverOptions,
  deps: CleanTakeoverDeps = {},
): Promise<TakeoverReport> {
  const home = options.home ?? daemon.linkshellDir();
  const platform = deps.platform ?? process.platform;
  const now = deps.now ?? (() => Date.now());
  const sleep = deps.sleep ?? defaultSleep;
  const log = options.log ?? (() => {});
  const gracefulTimeoutMs = options.gracefulTimeoutMs ?? DEFAULT_GRACEFUL_TIMEOUT_MS;
  const forceWaitTimeoutMs = options.forceWaitTimeoutMs ?? DEFAULT_FORCE_WAIT_MS;
  const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  const standaloneApp = options.standaloneApp ?? standaloneBundle();

  const inspect = deps.inspectInventory ?? ((targetHome: string, exclude?: Iterable<number>) =>
    inspectProcessInventory({ home: targetHome, platform, excludePids: exclude }));
  const queryLive = deps.queryLiveHost ?? defaultQueryLiveHost;
  const sendShutdown = deps.sendShutdownRpc ?? defaultSendShutdownRpc;
  const resolveMode = deps.resolveMode ?? ((targetHome: string) => resolveHostMode(targetHome));
  const syncUnit = deps.syncServiceUnit ?? ((targetHome: string) => syncManagedHostServiceUnit({ linkshellHome: targetHome }));
  const stopService = deps.stopManagedService ?? ((targetHome: string) => stopManagedHostService({ linkshellHome: targetHome }));
  const startService = deps.startManagedService ?? ((targetHome: string) => startManagedHostService({ linkshellHome: targetHome, waitTimeoutMs: 25_000 }));
  const startDaemon = deps.startDaemon ?? ((env?: NodeJS.ProcessEnv) => ensureHostRunning(env));
  const readHostPid = deps.readHostPid ?? (() => daemon.readPid("host"));
  const readLaunchEnv = deps.readHostLaunchEnv ?? ((pid: number) => daemon.readHostLaunch(pid));
  const signalProcess = deps.signalProcess ?? ((pid: number, sig: "SIGTERM" | "SIGKILL") => defaultSignalProcess(pid, sig, platform));
  const reapHostOrphans = deps.reapHostOrphans ?? reapOrphans;

  const startedAtIso = new Date(now()).toISOString();
  const report: TakeoverReport = {
    schema: 1,
    startedAt: startedAtIso,
    finishedAt: startedAtIso,
    ok: false,
    reason: options.reason,
    expectedVersion: options.expectedVersion,
    hostMode: "app",
    gracefullyStoppedPids: [],
    forceKilledPids: [],
    reapedOrphanCount: 0,
    cleanedArtifacts: [],
    remainingStalePids: [],
    warnings: [],
  };

  // Phase 1 — Acquire stale-PID-safe lock & snapshot state
  const releaseLock = acquireTakeoverLock(home, { now });
  try {
    const modeStatus = await resolveMode(home);
    report.hostMode = modeStatus.hostMode;

    const beforeLive = await queryLive();
    const pidBefore = readHostPid();
    const preservedEnv = pidBefore ? readLaunchEnv(pidBefore) : {};

    report.machineIdBefore = options.expectedMachineId ?? beforeLive?.machine.machineId ?? readLocalMachineId(home);
    report.identityIdBefore =
      options.expectedIdentityId ??
      beforeLive?.machine.relayMachineId ??
      readLocalIdentityId(home) ??
      beforeLive?.gateway.machine?.id;

    const initialInventory = await inspect(home, options.excludePids);
    const initialTargets = initialInventory.processes.filter(isKillableTakeoverTarget);
    const targetPidSet = new Set<number>(initialTargets.map((proc) => proc.pid));
    if (pidBefore && !initialInventory.ancestorPids.includes(pidBefore)) {
      targetPidSet.add(pidBefore);
    }
    const lockPid = readHostLockPid(home);
    if (
      lockPid &&
      !targetPidSet.has(lockPid) &&
      !initialInventory.ancestorPids.includes(lockPid) &&
      typeof daemon.verifyDaemonIdentity === "function" &&
      daemon.verifyDaemonIdentity("host", lockPid, { platform, home })
    ) {
      targetPidSet.add(lockPid);
    }

    // Phase 2 — Graceful Shutdown (6s deadline)
    // Always stop/unload an installed or running OS service for this home — even in `app` mode —
    // so a leftover launchd KeepAlive plist or systemd unit can never respawn an old Host mid-takeover.
    if (modeStatus.serviceInstalled || modeStatus.serviceRunning) {
      if (modeStatus.hostMode === "service" && modeStatus.serviceInstalled && !options.skipStart) {
        await syncUnit(home).catch((error) => {
          report.warnings.push(`更新系统服务配置失败：${error instanceof Error ? error.message : String(error)}`);
        });
      }
      await stopService(home).catch((error) => {
        report.warnings.push(`停止系统服务失败：${error instanceof Error ? error.message : String(error)}`);
      });
    }

    const shutdownHostPid = pidBefore ?? initialTargets.find((proc) => proc.kind === "host")?.pid;
    if (beforeLive || shutdownHostPid) {
      await sendShutdown(shutdownHostPid);
    }

    const signaledTerm = new Set<number>();
    for (const pid of targetPidSet) {
      signaledTerm.add(pid);
      await signalProcess(pid, "SIGTERM");
    }

    const gracefulDeadline = now() + gracefulTimeoutMs;
    const stillAlive = new Set<number>(targetPidSet);
    while (stillAlive.size > 0 && now() < gracefulDeadline) {
      await sleep(pollIntervalMs);
      const current = await inspect(home, options.excludePids);
      const liveTargets = current.processes.filter(isKillableTakeoverTarget);
      const liveNow = new Set(liveTargets.map((proc) => proc.pid));
      for (const pid of [...stillAlive]) {
        if (!liveNow.has(pid)) {
          stillAlive.delete(pid);
          report.gracefullyStoppedPids.push(pid);
        }
      }
      // Catch any helpers spawned or detached while the old host is shutting down.
      for (const proc of liveTargets) {
        if (!signaledTerm.has(proc.pid)) {
          signaledTerm.add(proc.pid);
          targetPidSet.add(proc.pid);
          stillAlive.add(proc.pid);
          await signalProcess(proc.pid, "SIGTERM");
        }
      }
    }

    // Phase 3 — Force Sweep, Stale Artifact Cleanup & macOS Dual-Bundle Retirement
    // Always re-inspect before force-kill even when initialTargets already exited, so any
    // helper spawned or left behind as the host exited is guaranteed to be swept.
    const beforeForce = await inspect(home, options.excludePids);
    const verifiedAlive = beforeForce.processes.filter(isKillableTakeoverTarget);
    if (verifiedAlive.length > 0) {
      const forceRemaining = new Set<number>();
      const forceSignaled = new Set<number>();
      for (const proc of verifiedAlive) {
        targetPidSet.add(proc.pid);
        forceRemaining.add(proc.pid);
        forceSignaled.add(proc.pid);
        log(`[takeover] force-killing stale ${proc.kind} (pid ${proc.pid})`);
        daemon.appendHostDiagnosticLog(home, `[takeover] force-killing stale ${proc.kind} (pid ${proc.pid}) after SIGTERM timeout`);
        await signalProcess(proc.pid, "SIGKILL");
        report.forceKilledPids.push(proc.pid);
      }
      const forceDeadline = now() + forceWaitTimeoutMs;
      while (forceRemaining.size > 0 && now() < forceDeadline) {
        await sleep(Math.min(100, pollIntervalMs));
        const current = await inspect(home, options.excludePids);
        const liveTargets = current.processes.filter(isKillableTakeoverTarget);
        const liveNow = new Set(liveTargets.map((proc) => proc.pid));
        for (const pid of [...forceRemaining]) {
          if (!liveNow.has(pid)) forceRemaining.delete(pid);
        }
        for (const proc of liveTargets) {
          if (!forceSignaled.has(proc.pid)) {
            targetPidSet.add(proc.pid);
            forceRemaining.add(proc.pid);
            forceSignaled.add(proc.pid);
            log(`[takeover] force-killing newly discovered stale ${proc.kind} (pid ${proc.pid})`);
            await signalProcess(proc.pid, "SIGKILL");
            report.forceKilledPids.push(proc.pid);
          }
        }
      }
    }

    const sweptPids = new Set<number>([...report.gracefullyStoppedPids, ...report.forceKilledPids]);
    // A host that took the home after the sweep (a launchd respawn, a terminal's `linkshell claude`) owns these
    // files now; deleting its socket and lock is what left hosts running but unreachable.
    const homeOwned = await instanceLockHeld(home, hostPaths(home).runDir).catch(() => false);
    report.cleanedArtifacts = homeOwned ? [] : cleanStaleFiles(home, platform, sweptPids);

    try {
      report.reapedOrphanCount = await reapHostOrphans(hostPaths(home).runDir, log);
    } catch {
      report.reapedOrphanCount = 0;
    }

    const retired = retireMacUnpackedBundle(home, standaloneApp, {
      platform,
      userHome: deps.userHome,
    });
    if (retired) report.retiredUnpackedBundle = retired;

    if (options.skipStart) {
      const postSweep = await inspect(home, options.excludePids);
      const leftovers = postSweep.processes.filter(isKillableTakeoverTarget).map((proc) => proc.pid);
      report.remainingStalePids = leftovers;
      if (leftovers.length > 0) {
        throw new Error(`仍有旧版 LinkShell 进程未退出（PID: ${leftovers.join(", ")}）`);
      }
      report.ok = true;
      return report;
    }

    // Phase 4 — Launch & Post-Takeover Hard Verification
    const launchEnv: NodeJS.ProcessEnv = {
      ...process.env,
      ...preservedEnv,
      ...(options.env ?? {}),
      LINKSHELL_HOME: home,
      ...(standaloneApp ? { LINKSHELL_APP_BUNDLE: standaloneApp } : {}),
    };

    if (modeStatus.hostMode === "service" && modeStatus.serviceInstalled) {
      const outcome = await startService(home);
      if (outcome !== "started") {
        await startDaemon(launchEnv);
      }
    } else {
      await startDaemon(launchEnv);
    }

    // Wait briefly for the freshly started Host to answer `machine.info` + `gateway.status`.
    let afterLive = await queryLive();
    const verifyDeadline = now() + 5_000;
    while (!afterLive && now() < verifyDeadline) {
      await sleep(150);
      afterLive = await queryLive();
    }
    if (!afterLive) {
      throw new Error("新版 Host 尚未就绪，请查看日志并重试恢复");
    }

    report.liveHostVersion = afterLive.machine.hostVersion;
    report.machineIdAfter = afterLive.machine.machineId;
    report.identityIdAfter =
      afterLive.machine.relayMachineId ??
      readLocalIdentityId(home) ??
      afterLive.gateway.machine?.id;

    // Hard Invariant 1: exact version match
    if (afterLive.machine.hostVersion !== options.expectedVersion) {
      throw new Error(
        `接管后运行中的 Host 版本为 ${afterLive.machine.hostVersion}，预期为 ${options.expectedVersion}`,
      );
    }

    // Hard Invariant 2: machineId & identityId preserved
    if (report.machineIdBefore && report.machineIdAfter !== report.machineIdBefore) {
      throw new Error("恢复后的机器身份（machineId）不一致；已保留恢复记录，请查看日志");
    }
    if (report.identityIdBefore && report.identityIdAfter && report.identityIdAfter !== report.identityIdBefore) {
      throw new Error("恢复后的机器密钥身份（identityId）不一致；已保留恢复记录，请查看日志");
    }
    if (
      report.identityIdBefore &&
      afterLive.gateway.machine?.id &&
      afterLive.gateway.machine.id !== report.identityIdBefore
    ) {
      throw new Error("恢复后的网关机器密钥不一致；已保留恢复记录，请查看日志");
    }

    // Hard Invariant 3: zero stale LinkShell host/helper PIDs remain for this home
    const newHostPid = readHostPid();
    const postInventory = await inspect(home, options.excludePids);
    const remainingStale = postInventory.processes.filter((proc) => {
      if (!isKillableTakeoverTarget(proc)) return false;
      if (newHostPid && proc.pid === newHostPid) return false;
      if (
        newHostPid &&
        !targetPidSet.has(proc.pid) &&
        !proc.isUnpackedBundle &&
        (!standaloneApp || !proc.bundlePath || samePhysicalPath(proc.bundlePath, standaloneApp, platform)) &&
        isHelperOwnedByHost(proc, newHostPid)
      ) {
        return false;
      }
      // When readHostPid is unavailable in a mocked environment, allow a single freshly started host process
      // only if it was NOT part of the pre-takeover target set.
      if (!newHostPid && proc.kind === "host" && !targetPidSet.has(proc.pid)) return false;
      return true;
    });
    report.remainingStalePids = remainingStale.map((proc) => proc.pid);
    if (report.remainingStalePids.length > 0) {
      throw new Error(`接管后仍检测到残留的旧 LinkShell 进程（PID: ${report.remainingStalePids.join(", ")}）`);
    }

    await verifyUpdateAccount(home, options.expectedAccount, afterLive.gateway, async () => (await queryLive())?.gateway);

    // Without a previously online account, network availability is only a warning.
    if (!options.expectedAccount?.gatewayOnline && afterLive.gateway.status !== "online" && afterLive.gateway.status !== "off") {
      report.warnings.push(`网关当前处于 ${afterLive.gateway.status} 状态，后台将自动重连`);
    }
    const expectedDevices = options.expectedDeviceIds ?? beforeLive?.gateway.devices.map((d) => d.id) ?? [];
    const missingDevices = expectedDevices.filter((id) => !afterLive!.gateway.devices.some((device) => device.id === id));
    if (missingDevices.length > 0) {
      report.warnings.push(`部分已配对设备当前未出现在列表中（${missingDevices.length} 台），不影响本机服务运行`);
    }

    report.ok = true;
    return report;
  } catch (error) {
    report.error = error instanceof Error ? error.message : String(error);
    throw error;
  } finally {
    report.finishedAt = new Date(now()).toISOString();
    writeLastTakeoverReport(home, report);
    releaseLock();
  }
}
