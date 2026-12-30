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
  const upgrade = vi.fn(async (req: { action: "check" | "start"; force?: boolean; activeTurns: number }): Promise<MachineUpgradeStatus> => ({
    supported: true,
    mode: "automatic",
    channel: "npm",
    currentVersion: "0.10.200",
    latestVersion: "0.10.201",
    updateAvailable: true,
    preservesAuth: true,
    state: req.action === "start" ? "starting" : "idle",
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

    const started = await client.call("machine.upgrade", { action: "start", force: true });
    expect(started.state).toBe("starting");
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
