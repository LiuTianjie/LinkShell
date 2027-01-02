import type { GatewayStatus, MachineInfo } from "@linkshell/wire";
import { hostPaths, inspectProcessInventory, reapOrphans } from "@linkshell/host/core";
import { ensureHostRunning, resolveGateway, resolveHostMode, withRunningHost } from "./host.js";
import * as daemon from "../utils/daemon.js";
import { loadAuth } from "../auth.js";
import { captureUpdateAccount, verifyUpdateAccount, type UpdateAccount } from "../utils/update-account.js";
import { restartManagedHostService } from "./service.js";
import {
  executeCleanTakeover,
  HELPER_PROCESS_KINDS,
  isHelperOwnedByHost,
  type CleanTakeoverDeps,
} from "../utils/takeover.js";

interface HostSnapshot {
  machine: MachineInfo;
  gateway: GatewayStatus;
}

export interface UpgradeHostDeps {
  restartManagedService?: (home: string) => Promise<"restarted" | "not-managed">;
  takeoverDeps?: CleanTakeoverDeps;
  captureAccount?: (home: string, gateway: GatewayStatus) => Promise<UpdateAccount | undefined>;
  verifyAccount?: (
    home: string,
    expected: UpdateAccount | undefined,
    gateway: GatewayStatus,
    readGateway: () => Promise<GatewayStatus | undefined>,
  ) => Promise<void>;
}

function checkIdentity(before: HostSnapshot, after: HostSnapshot): void {
  if (after.machine.machineId !== before.machine.machineId) throw new Error("The restarted host has a different machine identity.");
  if (before.gateway.machine && after.gateway.machine?.id !== before.gateway.machine.id) throw new Error("The restarted host has different gateway keys.");
  if (before.gateway.account && after.gateway.account?.userId !== before.gateway.account.userId) throw new Error("The restarted host has not rejoined its account.");
  if (before.gateway.devices.some((device) => !after.gateway.devices.some((saved) => saved.id === device.id))) {
    throw new Error("The restarted host is missing a previously paired device.");
  }
}

async function resolveModeSafe(home: string) {
  try {
    if (typeof resolveHostMode === "function") {
      return await resolveHostMode(home);
    }
  } catch {
    // Fall back to app mode if host mode inspection is unavailable.
  }
  return { hostMode: "app" as const, serviceInstalled: false, serviceRunning: false };
}

/** Runs in the installed CLI, including when a second upgrade repairs an older host or sweeps stale duplicates. */
export async function upgradeRunningHost(version: string, deps: UpgradeHostDeps = {}): Promise<void> {
  const home = daemon.linkshellDir();
  const inspect = () =>
    deps.takeoverDeps?.inspectInventory
      ? deps.takeoverDeps.inspectInventory(home)
      : inspectProcessInventory({ home }).catch(() => undefined);

  const before = await withRunningHost(async (client) => ({
    machine: await client.call("machine.info", {}, 3000),
    gateway: await client.call("gateway.status", {}, 3000),
  }));
  if (!before) {
    // Even when the host is stopped, sweep any leftover stale helpers or legacy bridges for this home.
    const stoppedInventory = await inspect();
    const hasStoppedStale = Boolean(
      stoppedInventory?.processes.some((p) => !p.protectedSelfOrAncestor && p.kind !== "windows-app"),
    );
    if (hasStoppedStale) {
      await executeCleanTakeover(
        {
          home,
          expectedVersion: version,
          reason: "upgrade",
          skipStart: true,
        },
        {
          resolveMode: () => resolveModeSafe(home),
          ...deps.takeoverDeps,
        },
      );
    } else {
      const reap = deps.takeoverDeps?.reapHostOrphans ?? reapOrphans;
      await reap(hostPaths(home).runDir, () => {}).catch(() => 0);
    }
    process.stderr.write(`  Host is stopped; its next start will use ${version}.\n`);
    return;
  }

  const inventory = await inspect();
  const activeHosts = inventory?.processes.filter((p) => p.kind === "host" && !p.protectedSelfOrAncestor) ?? [];
  const pid = daemon.readPid("host");
  const liveHostPid = pid ?? (activeHosts.length === 1 ? activeHosts[0]!.pid : undefined);
  const nonProtectedHelpers =
    inventory?.processes.filter((p) => !p.protectedSelfOrAncestor && HELPER_PROCESS_KINDS.has(p.kind)) ?? [];
  const hasOrphanedHelpers = nonProtectedHelpers.some((p) => !isHelperOwnedByHost(p, liveHostPid));
  const hasLegacyBridge = Boolean(
    inventory?.processes.some((p) => p.kind === "legacy-bridge" && !p.protectedSelfOrAncestor),
  );
  const hasDuplicatesOrOrphans = activeHosts.length > 1 || hasLegacyBridge || hasOrphanedHelpers;
  const hasOldVersionHelpers = before.machine.hostVersion !== version && nonProtectedHelpers.length > 0;

  let capturedAccount: UpdateAccount | undefined;
  if (before.machine.hostVersion !== version || hasDuplicatesOrOrphans) {
    // When signed in to an account (and in remote upgrade or when local auth.json is present),
    // verify & refresh disk credentials BEFORE stopping the old Host so login state can never drop.
    const localAuth = loadAuth(home);
    const enforceAuth =
      Boolean(deps.captureAccount) ||
      process.env.LINKSHELL_REMOTE_UPGRADE === "1" ||
      Boolean(localAuth);
    if (enforceAuth && (before.gateway.account?.userId || localAuth?.userId)) {
      const capture = deps.captureAccount ?? captureUpdateAccount;
      capturedAccount = await capture(home, before.gateway);
    }

    const restartManaged =
      deps.restartManagedService ??
      ((targetHome: string) => restartManagedHostService({ linkshellHome: targetHome, waitTimeoutMs: 20_000 }));

    let managedOutcome: "restarted" | "not-managed" = "not-managed";
    try {
      managedOutcome = await restartManaged(home);
    } catch (error) {
      // If a supervised OS service exists and explicitly failed to restart, surface it instead of spawning an unsupervised duplicate.
      if (deps.restartManagedService || (error instanceof Error && /systemctl|launchctl|schtasks|restarted/i.test(error.message))) {
        throw error;
      }
    }

    if (managedOutcome === "restarted") {
      process.stderr.write(`  Restarted supervised host service ${before.machine.hostVersion} → ${version}.\n`);
      const postRestartInventory = await inspect();
      const newHostPid = daemon.readPid("host");
      const postHosts =
        postRestartInventory?.processes.filter((p) => !p.protectedSelfOrAncestor && p.kind === "host") ?? [];
      const leftoverStale =
        postRestartInventory?.processes.filter((p) => {
          if (p.protectedSelfOrAncestor || p.kind === "windows-app") return false;
          if (newHostPid && p.pid === newHostPid) return false;
          if (newHostPid && !p.isUnpackedBundle && isHelperOwnedByHost(p, newHostPid)) return false;
          if (!newHostPid && p.kind === "host" && postHosts.length === 1) return false;
          return true;
        }) ?? [];
      if (leftoverStale.length > 0) {
        await executeCleanTakeover(
          {
            home,
            expectedVersion: version,
            reason: "upgrade",
            expectedMachineId: before.machine.machineId,
            expectedIdentityId: before.machine.relayMachineId ?? before.gateway.machine?.id,
            expectedDeviceIds: before.gateway.devices.map((d) => d.id),
          },
          {
            resolveMode: () => resolveModeSafe(home),
            ...deps.takeoverDeps,
          },
        );
      } else {
        await reapOrphans(hostPaths(home).runDir, () => {}).catch(() => 0);
      }
    } else {
      const env = { ...process.env, ...(pid ? daemon.readHostLaunch(pid) : {}) };
      // Older hosts did not save launch options. Keep even an environment-only
      // gateway choice while continuing to use the same home, keys and login.
      if ((before.gateway.url ?? "off") !== (resolveGateway(home) ?? "off")) {
        env.LINKSHELL_GATEWAY = before.gateway.url ?? "off";
      }
      process.stderr.write(`  Restarting host ${before.machine.hostVersion} → ${version} (running agent turns will stop)...\n`);
      if (pid && !hasDuplicatesOrOrphans && !hasOldVersionHelpers && !deps.takeoverDeps) {
        // Fast path preserving exact daemon stop semantics, followed by stale-helper sweep & orphan reap.
        await daemon.stopDaemonAndWait("host", 30_000, pid);
        const postStopInventory = await inspect();
        const remainingHelpers =
          postStopInventory?.processes.filter((p) => !p.protectedSelfOrAncestor && p.kind !== "windows-app") ?? [];
        if (remainingHelpers.length > 0) {
          await executeCleanTakeover(
            {
              home,
              expectedVersion: version,
              reason: "upgrade",
              skipStart: true,
            },
            {
              resolveMode: () => resolveModeSafe(home),
            },
          );
        } else {
          await reapOrphans(hostPaths(home).runDir, () => {}).catch(() => 0);
        }
        await ensureHostRunning(env);
      } else {
        // Missing PID file, duplicate/stale helpers, or explicit clean-takeover path: run full 4-phase sweeper.
        await executeCleanTakeover(
          {
            home,
            expectedVersion: version,
            reason: "upgrade",
            env,
            expectedMachineId: before.machine.machineId,
            expectedIdentityId: before.machine.relayMachineId ?? before.gateway.machine?.id,
            expectedDeviceIds: before.gateway.devices.map((d) => d.id),
          },
          {
            resolveMode: () => resolveModeSafe(home),
            ...deps.takeoverDeps,
          },
        );
      }
    }
  }

  const after = await withRunningHost(async (client) => {
    const machine = await client.call("machine.info", {}, 3000);
    if (machine.hostVersion !== version) throw new Error(`Host is still ${machine.hostVersion}; expected ${version}.`);
    let gateway = await client.call("gateway.status", {}, 3000);
    if (before.gateway.url) {
      const deadline = Date.now() + 30_000;
      while (gateway.status !== "online" && gateway.status !== "off" && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 250));
        gateway = await client.call("gateway.status", {}, 3000);
      }
      if (gateway.url !== before.gateway.url) throw new Error("The restarted host is connected to a different gateway.");
      if (gateway.status !== "online") {
        throw new Error(`Host ${version} started, but its gateway is ${gateway.status}${gateway.error ? `: ${gateway.error.message}` : ""}. It will keep retrying automatically.`);
      }
    }
    return { machine, gateway };
  });
  if (!after) throw new Error(`Host ${version} stopped before its update could be verified; see ${daemon.getLogFile("host")}`);
  checkIdentity(before, after);
  if (capturedAccount) {
    const verify = deps.verifyAccount ?? verifyUpdateAccount;
    await verify(
      home,
      capturedAccount,
      after.gateway,
      () => withRunningHost((client) => client.call("gateway.status", {}, 3000)),
    );
  }
  process.stderr.write(`  Host ${version} is running. Your login and pairings are kept; clients reconnect automatically.\n`);
}
