import type { GatewayStatus, MachineInfo } from "@linkshell/wire";
import { inspectProcessInventory } from "@linkshell/host";
import { ensureHostRunning, resolveGateway, resolveHostMode, withRunningHost } from "./host.js";
import * as daemon from "../utils/daemon.js";
import { restartManagedHostService } from "./service.js";
import { executeCleanTakeover, type CleanTakeoverDeps } from "../utils/takeover.js";

interface HostSnapshot {
  machine: MachineInfo;
  gateway: GatewayStatus;
}

export interface UpgradeHostDeps {
  restartManagedService?: (home: string) => Promise<"restarted" | "not-managed">;
  takeoverDeps?: CleanTakeoverDeps;
}

function checkIdentity(before: HostSnapshot, after: HostSnapshot): void {
  if (after.machine.machineId !== before.machine.machineId) throw new Error("The restarted host has a different machine identity.");
  if (before.gateway.machine && after.gateway.machine?.id !== before.gateway.machine.id) throw new Error("The restarted host has different gateway keys.");
  if (before.gateway.account && after.gateway.account?.userId !== before.gateway.account.userId) throw new Error("The restarted host has not rejoined its account.");
  if (before.gateway.devices.some((device) => !after.gateway.devices.some((saved) => saved.id === device.id))) {
    throw new Error("The restarted host is missing a previously paired device.");
  }
}

/** Runs in the installed CLI, including when a second upgrade repairs an older host or sweeps stale duplicates. */
export async function upgradeRunningHost(version: string, deps: UpgradeHostDeps = {}): Promise<void> {
  const before = await withRunningHost(async (client) => ({
    machine: await client.call("machine.info", {}, 3000),
    gateway: await client.call("gateway.status", {}, 3000),
  }));
  if (!before) {
    process.stderr.write(`  Host is stopped; its next start will use ${version}.\n`);
    return;
  }

  const home = daemon.linkshellDir();
  const inventory = deps.takeoverDeps?.inspectInventory
    ? await deps.takeoverDeps.inspectInventory(home)
    : await inspectProcessInventory({ home }).catch(() => undefined);
  const activeHosts = inventory?.processes.filter((p) => p.kind === "host" && !p.protectedSelfOrAncestor) ?? [];
  const hasDuplicates = activeHosts.length > 1 || Boolean(inventory?.processes.some((p) => p.kind === "legacy-bridge"));

  if (before.machine.hostVersion !== version || hasDuplicates) {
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
    } else {
      const pid = daemon.readPid("host");
      const env = { ...process.env, ...(pid ? daemon.readHostLaunch(pid) : {}) };
      // Older hosts did not save launch options. Keep even an environment-only
      // gateway choice while continuing to use the same home, keys and login.
      if ((before.gateway.url ?? "off") !== (resolveGateway(home) ?? "off")) {
        env.LINKSHELL_GATEWAY = before.gateway.url ?? "off";
      }
      process.stderr.write(`  Restarting host ${before.machine.hostVersion} → ${version} (running agent turns will stop)...\n`);
      if (pid && !hasDuplicates && !deps.takeoverDeps) {
        // Fast path preserving exact daemon stop semantics, followed by orphan/stale sweep if any remain.
        await daemon.stopDaemonAndWait("host", 30_000, pid);
        await ensureHostRunning(env);
      } else {
        // Missing PID file, duplicate processes, or explicit clean-takeover path: run full 4-phase sweeper.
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
            resolveMode: async () => resolveHostMode(home).catch(() => ({ hostMode: "app", serviceInstalled: false, serviceRunning: false })),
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
  process.stderr.write(`  Host ${version} is running. Your login and pairings are kept; clients reconnect automatically.\n`);
}
