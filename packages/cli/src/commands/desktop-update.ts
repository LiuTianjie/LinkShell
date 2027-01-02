import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { hostPaths, inspectProcessInventory, reapOrphans } from "@linkshell/host/core";
import {
  resolveHostMode,
  stopHost,
  withRunningHost,
  type HostMode,
} from "./host.js";
import {
  ensurePrivateDir,
  isHostStarting,
  linkshellDir,
  readHostLaunch,
  readHostOwner,
  readPid,
  stopDaemonAndWait,
} from "../utils/daemon.js";
import { loadAuth } from "../auth.js";
import { captureUpdateAccount, verifyUpdateAccount, type UpdateAccount } from "../utils/update-account.js";
import { currentBundleStamp, readHostBundleStamp } from "../utils/bundle-stamp.js";
import { standaloneBundle } from "../utils/standalone.js";
import {
  evaluateTakeoverTriggers,
  executeCleanTakeover,
  readLocalIdentityId,
  readLocalMachineId,
  type CleanTakeoverDeps,
  type TakeoverReason,
} from "../utils/takeover.js";

/** Legacy v1 marker written by LinkShell <= 0.10.135 before upgrade. */
export interface UpdateMarkerV1 {
  schema: 1;
  app: string;
  machineId: string;
  gatewayKey?: string;
  deviceIds: string[];
  env: NodeJS.ProcessEnv;
}

/** v2 marker with timestamp, version, ownership, hostMode, and attempt counter. */
export interface UpdateMarkerV2 {
  schema: 2;
  version: 2;
  createdAt: string;
  fromVersion?: string;
  targetVersion?: string;
  fromOwner?: string;
  app: string;
  machineId: string;
  identityId?: string;
  hostMode: HostMode;
  deviceIds: string[];
  account?: UpdateAccount;
  attempts: number;
  env: NodeJS.ProcessEnv;
}

export interface NormalizedUpdateMarker {
  schema: 1 | 2;
  createdAt?: string;
  fromVersion?: string;
  targetVersion?: string;
  fromOwner?: string;
  app: string;
  machineId: string;
  identityId?: string;
  hostMode?: HostMode;
  deviceIds: string[];
  account?: UpdateAccount;
  attempts: number;
  env: NodeJS.ProcessEnv;
}

/** Markers older than 24 hours are archived to `desktop-update.stale.json` instead of deadlocking updates. */
export const STALE_UPDATE_MARKER_MS = 24 * 60 * 60 * 1000;

const markerPath = (home = linkshellDir()) => join(home, "desktop-update.json");
const staleMarkerPath = (home = linkshellDir()) => join(home, "desktop-update.stale.json");

function sanitizeEnv(raw: unknown): NodeJS.ProcessEnv {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const result: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof value === "string") result[key] = value;
  }
  return result;
}

/**
 * Parses BOTH `schema: 1` (written by 0.10.135 before upgrading to the new version)
 * AND `schema: 2` (`version: 2`) markers into one normalized shape.
 */
export function parseUpdateMarker(raw: unknown): NormalizedUpdateMarker | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  const isV1 = obj.schema === 1;
  const isV2 = obj.schema === 2 || obj.version === 2;
  if (!isV1 && !isV2) return undefined;
  if (typeof obj.app !== "string" || !obj.app.trim()) return undefined;
  if (typeof obj.machineId !== "string" || !obj.machineId.trim()) return undefined;
  const deviceIds = Array.isArray(obj.deviceIds)
    ? obj.deviceIds.filter((item): item is string => typeof item === "string" && item.length > 0)
    : [];
  const identityId =
    typeof obj.identityId === "string" && obj.identityId.trim()
      ? obj.identityId.trim()
      : typeof obj.gatewayKey === "string" && obj.gatewayKey.trim()
        ? obj.gatewayKey.trim()
        : undefined;
  const account = obj.account as Partial<UpdateAccount> | null | undefined;
  const hostMode = obj.hostMode === "service" || obj.hostMode === "app" ? obj.hostMode : undefined;
  return {
    schema: isV2 ? 2 : 1,
    ...(typeof obj.createdAt === "string" && obj.createdAt ? { createdAt: obj.createdAt } : {}),
    ...(typeof obj.fromVersion === "string" && obj.fromVersion ? { fromVersion: obj.fromVersion } : {}),
    ...(typeof obj.targetVersion === "string" && obj.targetVersion ? { targetVersion: obj.targetVersion } : {}),
    ...(typeof obj.fromOwner === "string" && obj.fromOwner ? { fromOwner: obj.fromOwner } : {}),
    app: obj.app,
    machineId: obj.machineId,
    ...(identityId ? { identityId } : {}),
    ...(hostMode ? { hostMode } : {}),
    deviceIds,
    attempts: typeof obj.attempts === "number" && Number.isFinite(obj.attempts) && obj.attempts >= 0 ? obj.attempts : 0,
    ...(isV2 && typeof account?.userId === "string" && account.userId && typeof account.gatewayOnline === "boolean"
      ? { account: { userId: account.userId, gatewayOnline: account.gatewayOnline } } : {}),
    env: sanitizeEnv(obj.env),
  };
}

function readRunningGateway() {
  return withRunningHost((client) => client.call("gateway.status", {}, 2_000)).catch(() => undefined);
}

function writeMarkerAtomic(home: string, marker: UpdateMarkerV2): void {
  ensurePrivateDir(home);
  const target = markerPath(home);
  const temporary = `${target}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(marker, null, 2)}\n`, { mode: 0o600, flag: "wx" });
  renameSync(temporary, target);
  if (process.platform !== "win32") {
    try { chmodSync(target, 0o600); } catch {}
  }
}

function archiveStaleMarker(home: string): void {
  const src = markerPath(home);
  if (!existsSync(src)) return;
  const dst = staleMarkerPath(home);
  try {
    rmSync(dst, { force: true });
    renameSync(src, dst);
    if (process.platform !== "win32") {
      try { chmodSync(dst, 0o600); } catch {}
    }
  } catch {
    rmSync(src, { force: true });
  }
}

function isMarkerStale(marker: NormalizedUpdateMarker, filePath: string, nowMs: number): boolean {
  const createdMs = marker.createdAt ? Date.parse(marker.createdAt) : Number.NaN;
  if (Number.isFinite(createdMs)) {
    return nowMs - createdMs > STALE_UPDATE_MARKER_MS;
  }
  try {
    return nowMs - statSync(filePath).mtimeMs > STALE_UPDATE_MARKER_MS;
  } catch {
    return false;
  }
}

function sameInstallation(first: string | undefined, second: string): boolean {
  if (!first) return false;
  if (process.platform !== "win32") return first === second;
  // .NET expands 8.3 names while Node's JS realpath preserves them. Compare existing
  // physical installs without changing the home spelling used by the Host's pipe.
  try {
    const left = realpathSync.native(first), right = realpathSync.native(second);
    if (left.toLowerCase() !== right.toLowerCase()) return false;
    // A Windows parent directory can be case-sensitive; aliases must still identify one directory.
    const a = statSync(left, { bigint: true }), b = statSync(right, { bigint: true });
    return a.isDirectory() && b.isDirectory() && a.ino !== 0n && a.dev === b.dev && a.ino === b.ino;
  } catch {
    return false;
  }
}

function compareSemver(a: string, b: string): number | undefined {
  const parse = (s: string) => /^(\d+)\.(\d+)\.(\d+)/.exec(s)?.slice(1, 4).map(Number);
  const left = parse(a);
  const right = parse(b);
  if (!left || !right) return undefined;
  for (let i = 0; i < 3; i++) {
    if (left[i]! !== right[i]!) return left[i]! - right[i]!;
  }
  return 0;
}

/** A failed Windows update must release the new executable before moving the old bundle back. Supports v1 & v2 markers. */
export async function stopDesktopUpdateHost(
  options: { takeoverDeps?: CleanTakeoverDeps } = {},
): Promise<void> {
  const home = linkshellDir();
  const file = markerPath(home);
  if (!existsSync(file)) return;
  const app = standaloneBundle();
  let marker: NormalizedUpdateMarker | undefined;
  try {
    marker = parseUpdateMarker(JSON.parse(readFileSync(file, "utf8")));
  } catch {
    return;
  }
  if (!app || !marker || !sameInstallation(marker.app, app)) return;

  const pid = readPid("host");
  const owner = pid ? readHostOwner(pid) : undefined;
  // Only stop if the running host belongs to this installation (or service mode manages it).
  if (pid && owner && sameInstallation(owner, app)) {
    if (marker.hostMode === "service") {
      await stopHost();
    } else {
      await stopDaemonAndWait("host", 30_000, pid);
    }
  }

  // Sweep any remaining killable helpers (e.g. LinkShell.Viewer.exe / LinkShell.Media.exe /
  // LinkShell.Screen.exe) so rollback bundle replacement never hits file locks.
  const foreignRunningHost = Boolean(pid && (!owner || !sameInstallation(owner, app)));
  if (!foreignRunningHost) {
    const inventory = options.takeoverDeps?.inspectInventory
      ? await options.takeoverDeps.inspectInventory(home)
      : await inspectProcessInventory({ home });
    const hasKillable = inventory.processes.some(
      (proc) => !proc.protectedSelfOrAncestor && proc.kind !== "windows-app",
    );
    if (hasKillable) {
      await executeCleanTakeover(
        {
          home,
          expectedVersion: marker.targetVersion ?? marker.fromVersion ?? "0.0.0",
          reason: "update-marker",
          standaloneApp: app,
          skipStart: true,
        },
        options.takeoverDeps,
      );
    } else {
      const reap = options.takeoverDeps?.reapHostOrphans ?? reapOrphans;
      await reap(hostPaths(home).runDir, () => {}).catch(() => 0);
    }
  }
}

/**
 * Called only after the desktop's explicit install confirmation.
 * Writes schema v2 `desktop-update.json` (self-healing any stale >24h marker) and cleanly stops
 * the running Host (including cross-channel npm/brew hosts so Standalone upgrades cleanly take over).
 */
export async function prepareDesktopUpdate(
  options: { targetVersion?: string; force?: boolean; now?: () => number; takeoverDeps?: CleanTakeoverDeps } = {},
): Promise<void> {
  const app = standaloneBundle();
  if (!app) throw new Error("只有独立 App 可以协调自身更新");
  const home = linkshellDir();
  const file = markerPath(home);
  const nowMs = (options.now ?? Date.now)();

  if (existsSync(file)) {
    let existing: NormalizedUpdateMarker | undefined;
    try {
      existing = parseUpdateMarker(JSON.parse(readFileSync(file, "utf8")));
    } catch {
      existing = undefined;
    }
    if (!existing || options.force || isMarkerStale(existing, file, nowMs)) {
      archiveStaleMarker(home);
    } else {
      // Check whether the existing marker was already satisfied before refusing.
      const liveNow = await withRunningHost(async (client) => ({
        machine: await client.call("machine.info", {}, 5_000),
        gateway: await client.call("gateway.status", {}, 5_000),
      })).catch(() => undefined);
      const localIdentity = readLocalIdentityId(home);
      const identityOk = !existing.identityId || !localIdentity || existing.identityId === localIdentity;
      if (
        liveNow &&
        liveNow.machine.machineId === existing.machineId &&
        identityOk &&
        (!existing.targetVersion || liveNow.machine.hostVersion === existing.targetVersion)
      ) {
        await verifyUpdateAccount(home, existing.account, liveNow.gateway, readRunningGateway);
        unlinkSync(file);
      } else if (existing.account) {
        throw new Error("上一次更新的账号恢复尚未确认，未停止原 Host");
      } else {
        archiveStaleMarker(home);
      }
    }
  }

  const pid = readPid("host");
  const before = await withRunningHost(async (client) => ({
    machine: await client.call("machine.info", {}, 5_000),
    gateway: await client.call("gateway.status", {}, 5_000),
  }));

  if (!pid && !before) {
    // Even when the host is already stopped, sweep any lingering helpers, stale artifacts, or
    // macOS dual-bundle before Sparkle / Windows Installer replaces the app bundle.
    const inventory = options.takeoverDeps?.inspectInventory
      ? await options.takeoverDeps.inspectInventory(home)
      : await inspectProcessInventory({ home });
    const hasKillable = inventory.processes.some(
      (proc) => !proc.protectedSelfOrAncestor && proc.kind !== "windows-app",
    );
    const hasDualBundle = Boolean(
      inventory.platform === "darwin" &&
      (inventory.unpackedBundlePath || inventory.processes.some((proc) => proc.isUnpackedBundle)),
    );
    if (hasKillable || hasDualBundle || inventory.legacyArtifacts.length > 0) {
      await executeCleanTakeover(
        {
          home,
          expectedVersion: options.targetVersion ?? "0.0.0",
          reason: "update-marker",
          standaloneApp: app,
          skipStart: true,
        },
        options.takeoverDeps,
      );
    } else {
      const reap = options.takeoverDeps?.reapHostOrphans ?? reapOrphans;
      await reap(hostPaths(home).runDir, () => {}).catch(() => 0);
    }
    return;
  }
  if (!before) throw new Error("无法确认正在运行的服务状态，更新已暂停");

  const modeStatus = await resolveHostMode(home);
  const fromOwner = pid ? readHostOwner(pid) ?? "external" : "external";
  const identityId =
    before.machine.relayMachineId ??
    readLocalIdentityId(home) ??
    before.gateway.machine?.id;

  const marker: UpdateMarkerV2 = {
    schema: 2,
    version: 2,
    createdAt: new Date(nowMs).toISOString(),
    fromVersion: before.machine.hostVersion,
    ...(options.targetVersion ? { targetVersion: options.targetVersion } : {}),
    fromOwner,
    app,
    machineId: before.machine.machineId,
    ...(identityId ? { identityId } : {}),
    hostMode: modeStatus.hostMode,
    account: await captureUpdateAccount(home, before.gateway),
    deviceIds: before.gateway.devices.map((device) => device.id),
    attempts: 0,
    env: pid ? readHostLaunch(pid) : {},
  };

  mkdirSync(home, { recursive: true });
  writeMarkerAtomic(home, marker);

  // Keep the recovery marker even on a failed stop; never allow bundle replacement after this fails.
  if (modeStatus.hostMode === "service" && modeStatus.serviceInstalled) {
    await stopHost();
  } else if (pid) {
    await stopDaemonAndWait("host", 30_000, pid);
  }

  // Always sweep any remaining helpers (`--connect`, `--desktop-media`, `LinkShell.Media.exe`,
  // `LinkShell.Viewer.exe`, `LinkShell.Screen.exe`, `mac-fusion`, stale `menubar`/`sidecar`,
  // orphan agent children via `reapOrphans`, stale files, and macOS dual-bundle) before bundle replacement.
  await executeCleanTakeover(
    {
      home,
      expectedVersion: options.targetVersion ?? before.machine.hostVersion,
      reason: "update-marker",
      standaloneApp: app,
      skipStart: true,
    },
    options.takeoverDeps,
  );
}

export interface RecoverDesktopUpdateOptions {
  now?: () => number;
  takeoverDeps?: CleanTakeoverDeps;
}

/**
 * Post-update & cold-startup recovery with Clean-Takeover:
 * - Reads BOTH `schema: 1` (0.10.135) and `schema: 2` `desktop-update.json` markers.
 * - Hard local invariants: `machineId`, `identityId`, `hostVersion === version`, zero stale PIDs.
 * - Preserve a recorded login and its previously online account route. For older markers, offline remains a warning.
 * - Cross-channel takeover: removes old `hostOwner` skip so npm/brew -> Standalone upgrades cleanly take over.
 * - Self-healing: auto-clears satisfied markers and archives stale (>24h) or corrupt markers to `desktop-update.stale.json`.
 */
export async function recoverDesktopUpdate(
  version: string,
  options: RecoverDesktopUpdateOptions = {},
): Promise<void> {
  const home = linkshellDir();
  const file = markerPath(home);
  const app = standaloneBundle();
  const nowMs = (options.now ?? Date.now)();

  if (existsSync(file)) {
    let marker: NormalizedUpdateMarker | undefined;
    try {
      marker = parseUpdateMarker(JSON.parse(readFileSync(file, "utf8")));
    } catch {
      marker = undefined;
    }

    if (!marker || isMarkerStale(marker, file, nowMs)) {
      archiveStaleMarker(home);
    } else if (app) {
      // An older updater can't tell us whether a remote route was online, but we
      // can still protect a login present when the replacement starts recovery.
      const diskUser = !marker.account ? loadAuth(home)?.userId : undefined;
      const account = marker.account ?? (diskUser ? { userId: diskUser, gatewayOnline: false } : undefined);
      // Check if the marker is ALREADY satisfied (idempotent auto-clear without restarting a healthy new host).
      const liveNow = await withRunningHost(async (client) => ({
        machine: await client.call("machine.info", {}, 5_000),
        gateway: await client.call("gateway.status", {}, 5_000),
      })).catch(() => undefined);

      const inventory = options.takeoverDeps?.inspectInventory
        ? await options.takeoverDeps.inspectInventory(home)
        : await inspectProcessInventory({ home });
      const currentPid = readPid("host");
      const currentStamp = currentBundleStamp(app);
      const liveStamp = currentPid ? readHostBundleStamp(home, currentPid) : undefined;
      const bundleReplaced = Boolean(liveNow && currentStamp && liveStamp && liveStamp !== currentStamp);
      const triggers = evaluateTakeoverTriggers({
        expectedVersion: version,
        liveHostVersion: liveNow?.machine.hostVersion,
        liveHostReachable: Boolean(liveNow),
        bundleReplaced,
        hasUpdateMarker: false,
        hostOwner: currentPid ? readHostOwner(currentPid) ?? "external" : "none",
        standaloneApp: app,
        liveHostPid: currentPid,
        inventory,
      });

      const currentIdentityId =
        liveNow?.machine.relayMachineId ??
        readLocalIdentityId(home) ??
        liveNow?.gateway.machine?.id;

      const identityMatches =
        !marker.identityId ||
        !currentIdentityId ||
        currentIdentityId === marker.identityId;
      const gatewayIdentityMatches =
        !marker.identityId ||
        !liveNow?.gateway.machine?.id ||
        liveNow.gateway.machine.id === marker.identityId;

      if (
        liveNow &&
        liveNow.machine.hostVersion === version &&
        liveNow.machine.machineId === marker.machineId &&
        identityMatches &&
        gatewayIdentityMatches &&
        !triggers.needed
      ) {
        await verifyUpdateAccount(home, account, liveNow.gateway, readRunningGateway);
        unlinkSync(file);
        return;
      }

      // Bump attempts counter on schema 2 markers so diagnostics track retries without deadlocking.
      if (marker.schema === 2) {
        try {
          const modeStatus = await resolveHostMode(home);
          writeMarkerAtomic(home, {
            schema: 2,
            version: 2,
            createdAt: marker.createdAt ?? new Date(nowMs).toISOString(),
            ...(marker.fromVersion ? { fromVersion: marker.fromVersion } : {}),
            targetVersion: version,
            ...(marker.fromOwner ? { fromOwner: marker.fromOwner } : {}),
            app,
            machineId: marker.machineId,
            ...(marker.identityId ? { identityId: marker.identityId } : {}),
            hostMode: marker.hostMode ?? modeStatus.hostMode,
            account,
            deviceIds: marker.deviceIds,
            attempts: marker.attempts + 1,
            env: marker.env,
          });
        } catch {
          // Non-fatal if marker rewrite fails; continue takeover.
        }
      }

      await executeCleanTakeover(
        {
          home,
          expectedVersion: version,
          reason: "update-marker",
          env: marker.env,
          expectedMachineId: marker.machineId,
          expectedIdentityId: marker.identityId,
          expectedDeviceIds: marker.deviceIds,
          expectedAccount: account,
          standaloneApp: app,
        },
        options.takeoverDeps,
      );

      if (existsSync(file)) unlinkSync(file);
      return;
    } else {
      // Non-standalone CLI running while an app update marker sits on disk: leave it unless stale (handled above).
      return;
    }
  }

  // No active update marker: check whether standalone Desktop startup needs an automatic Clean-Takeover
  // (version mismatch, foreign npm/brew host, duplicate processes, or macOS dual-bundle).
  if (!app) return;

  const pid = readPid("host");
  const live = await withRunningHost(async (client) => ({
    machine: await client.call("machine.info", {}, 5_000),
    gateway: await client.call("gateway.status", {}, 5_000),
  })).catch(() => undefined);

  // If a host is currently cold-starting within the 25s window, let it finish instead of racing takeover.
  if (!live && isHostStarting(home, { now: nowMs, expectedPid: pid })) {
    return;
  }

  const inventory = options.takeoverDeps?.inspectInventory
    ? await options.takeoverDeps.inspectInventory(home)
    : await inspectProcessInventory({ home });
  const hostOwner = pid ? readHostOwner(pid) ?? "external" : "none";
  const currentStamp = currentBundleStamp(app);
  const liveStamp = pid ? readHostBundleStamp(home, pid) : undefined;
  const bundleReplaced = Boolean(live && currentStamp && liveStamp && liveStamp !== currentStamp);

  const triggers = evaluateTakeoverTriggers({
    expectedVersion: version,
    liveHostVersion: live?.machine.hostVersion,
    liveHostReachable: Boolean(live),
    bundleReplaced,
    hasUpdateMarker: false,
    hostOwner,
    standaloneApp: app,
    liveHostPid: pid,
    inventory,
  });

  if (!triggers.needed) return;

  // Never silently downgrade a newer running host owned by this installation when no update marker exists.
  if (live && live.machine.hostVersion !== version) {
    const cmp = compareSemver(version, live.machine.hostVersion);
    if (cmp !== undefined && cmp < 0 && sameInstallation(hostOwner, app)) {
      throw new Error(
        `正在运行的 Host ${live.machine.hostVersion} 与桌面版本 ${version} 不匹配；不会降级正在运行的服务`,
      );
    }
  }

  const primaryReason: TakeoverReason = triggers.reasons[0] ?? "version-mismatch";
  const localMachineId = live?.machine.machineId ?? readLocalMachineId(home);
  const localIdentityId =
    live?.machine.relayMachineId ??
    readLocalIdentityId(home) ??
    live?.gateway.machine?.id;

  const diskAuthUser = !live ? loadAuth(home)?.userId : undefined;
  await executeCleanTakeover(
    {
      home,
      expectedVersion: version,
      reason: primaryReason,
      expectedMachineId: localMachineId,
      expectedIdentityId: localIdentityId,
      expectedDeviceIds: live?.gateway.devices.map((device) => device.id),
      expectedAccount: live
        ? await captureUpdateAccount(home, live.gateway)
        : diskAuthUser
          ? { userId: diskAuthUser, gatewayOnline: false }
          : undefined,
      standaloneApp: app,
      // If no host was running at all and we only detected a dual-bundle or stray helper, still start cleanly
      // via Phase 4 so Desktop startup lands directly on a verified host.
    },
    options.takeoverDeps,
  );
}
