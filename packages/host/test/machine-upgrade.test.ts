import { expect, it, vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { machineUpgradeStatusSchema, type MachineUpgradeStatus } from "@linkshell/wire";
import { startHost } from "../src/host.js";
import { connectHost } from "../src/rpc/client.js";

it("does not advertise remoteUpgrade and returns not_supported when no upgrade handler is wired", async () => {
  const home = await mkdtemp(join(tmpdir(), "ls-machine-upgrade-off-"));
  const host = await startHost({
    home,
    version: "0.10.200",
    env: {},
    drivers: () => [],
    discoveryIntervalMs: 0,
    iceServers: false,
    log: () => {},
  });
  const client = await connectHost(host.paths.hostSocket);
  try {
    const info = await client.call("machine.info", {});
    expect(info.capabilities?.remoteUpgrade).toBe(false);
    expect(info.capabilities?.remoteUpgradeProgress).toBe(false);
    await expect(client.call("machine.upgrade", { action: "check" })).rejects.toMatchObject({
      data: { code: "not_supported" },
    });
  } finally {
    client.close();
    await host.stop();
    await rm(home, { recursive: true, force: true });
  }
});

it("advertises remoteUpgrade and forwards machine.upgrade requests with activeTurns", async () => {
  const home = await mkdtemp(join(tmpdir(), "ls-machine-upgrade-on-"));
  const upgrade = vi.fn(async (req: { action: "check" | "status" | "start"; force?: boolean; activeTurns: number }): Promise<MachineUpgradeStatus> => ({
    supported: true,
    mode: "automatic",
    channel: "npm",
    currentVersion: "0.10.200",
    latestVersion: "0.10.201",
    updateAvailable: true,
    preservesAuth: true,
    state: req.action === "start" ? "running" : "idle",
    phase: req.action === "start" ? "preparing" : undefined,
    progress: req.action === "start" ? 12 : undefined,
    activeTurns: req.activeTurns,
    message: req.action === "start" ? "Updating" : "Update available",
  }));

  const host = await startHost({
    home,
    version: "0.10.200",
    env: {},
    drivers: () => [],
    discoveryIntervalMs: 0,
    iceServers: false,
    upgrade,
    log: () => {},
  });
  const client = await connectHost(host.paths.hostSocket);
  try {
    const info = await client.call("machine.info", {});
    expect(info.capabilities?.remoteUpgrade).toBe(true);
    expect(info.capabilities?.remoteUpgradeProgress).toBe(true);

    const checked = await client.call("machine.upgrade", { action: "check" });
    expect(machineUpgradeStatusSchema.parse(checked)).toMatchObject({
      supported: true,
      channel: "npm",
      currentVersion: "0.10.200",
      latestVersion: "0.10.201",
      updateAvailable: true,
      state: "idle",
      activeTurns: 0,
    });

    const status = await client.call("machine.upgrade", { action: "status" });
    expect(status.state).toBe("idle");

    const started = await client.call("machine.upgrade", { action: "start", force: true });
    expect(started.state).toBe("running");
    expect(started.phase).toBe("preparing");
    expect(started.progress).toBe(12);
    expect(upgrade).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        action: "check",
        force: undefined,
        activeTurns: 0,
        gateway: expect.objectContaining({ status: "off" }),
      }),
    );
    expect(upgrade).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        action: "status",
        force: undefined,
        activeTurns: 0,
      }),
    );
    expect(upgrade).toHaveBeenNthCalledWith(
      3,
      expect.objectContaining({
        action: "start",
        force: true,
        activeTurns: 0,
        gateway: expect.objectContaining({ status: "off" }),
      }),
    );
  } finally {
    client.close();
    await host.stop();
    await rm(home, { recursive: true, force: true });
  }
});

it("broadcasts live machine.upgrade progress notifications while running and pushes active status to late joiners", async () => {
  const home = await mkdtemp(join(tmpdir(), "ls-machine-upgrade-push-"));
  let currentStatus: MachineUpgradeStatus = {
    supported: true,
    mode: "automatic",
    channel: "npm",
    currentVersion: "0.10.200",
    latestVersion: "0.10.201",
    updateAvailable: true,
    preservesAuth: true,
    state: "idle",
    activeTurns: 0,
  };
  let statusPolls = 0;

  const upgrade = vi.fn(async (req: { action: "check" | "status" | "start"; activeTurns: number }): Promise<MachineUpgradeStatus> => {
    if (req.action === "start") {
      currentStatus = {
        ...currentStatus,
        state: "running",
        phase: "preparing",
        progress: 12,
        targetVersion: "0.10.201",
        updatedAt: 1000,
        detail: "Preparing upgrade",
      };
      return currentStatus;
    }
    if (req.action === "status" && currentStatus.state === "running") {
      statusPolls += 1;
      if (statusPolls === 1) {
        currentStatus = {
          ...currentStatus,
          phase: "installing",
          progress: 48,
          updatedAt: 2000,
          detail: "added 5 packages",
          logTail: ["npm install -g linkshell-cli@latest", "added 5 packages"],
        };
      } else {
        currentStatus = {
          ...currentStatus,
          state: "succeeded",
          phase: "succeeded",
          progress: 100,
          currentVersion: "0.10.201",
          updateAvailable: false,
          updatedAt: 3000,
          finishedAt: 3000,
        };
      }
    }
    return currentStatus;
  });

  const host = await startHost({
    home,
    version: "0.10.200",
    env: {},
    drivers: () => [],
    discoveryIntervalMs: 0,
    iceServers: false,
    upgrade,
    log: () => {},
  });
  const client1 = await connectHost(host.paths.hostSocket);
  const received1: MachineUpgradeStatus[] = [];
  client1.on("machine.upgrade", (payload) => received1.push(payload));

  let client2: Awaited<ReturnType<typeof connectHost>> | undefined;
  try {
    await client1.call("machine.upgrade", { action: "start" });
    await vi.waitFor(() => {
      expect(received1.some((item) => item.phase === "preparing")).toBe(true);
    });

    // Late joiner immediately receives the active running snapshot upon connect.
    const received2: MachineUpgradeStatus[] = [];
    client2 = await connectHost(host.paths.hostSocket);
    client2.on("machine.upgrade", (payload) => received2.push(payload));

    await vi.waitFor(() => {
      expect(received1.some((item) => item.phase === "installing" && item.progress === 48)).toBe(true);
      expect(received1.some((item) => item.state === "succeeded" && item.progress === 100)).toBe(true);
    }, { timeout: 5_000 });
    expect(received2.length).toBeGreaterThan(0);
    expect(received2.at(-1)?.state).toBe("succeeded");
  } finally {
    client2?.close();
    client1.close();
    await host.stop();
    await rm(home, { recursive: true, force: true });
  }
});
