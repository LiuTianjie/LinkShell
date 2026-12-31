import { describe, expect, it } from "vitest";
import { RPC_INVALID_PARAMS, RpcError, type MachineUpgradeStatus } from "@linkshell/wire";
import {
  applyRemoteUpgradeDisconnect,
  applyRemoteUpgradeHostVersion,
  applyRemoteUpgradeStatus,
  beginRemoteUpgradeCheck,
  beginRemoteUpgradeStart,
  compareSemverVersions,
  formatUpgradeElapsed,
  isStatusActionUnsupportedError,
  remoteUpgradePhaseLabel,
  remoteUpgradeSteps,
} from "../src/remote-upgrade.js";

const baseStatus: MachineUpgradeStatus = {
  supported: true,
  mode: "automatic",
  channel: "npm",
  currentVersion: "0.10.181",
  latestVersion: "0.10.182",
  updateAvailable: true,
  activeTurns: 0,
  preservesAuth: true,
  state: "idle",
};

describe("remote-upgrade client-core state machine", () => {
  it("compares semver versions and detects legacy status-action errors", () => {
    expect(compareSemverVersions("0.10.182", "0.10.181")).toBe(1);
    expect(compareSemverVersions("0.10.181", "0.10.181")).toBe(0);
    expect(compareSemverVersions("0.10.180", "0.10.181")).toBe(-1);

    expect(isStatusActionUnsupportedError(new RpcError(RPC_INVALID_PARAMS, "参数无效（machine.upgrade）"))).toBe(true);
    expect(isStatusActionUnsupportedError(new Error("network offline"))).toBe(false);
  });

  it("does not mistake a historical succeeded record for a completed new upgrade when checking", () => {
    const checking = beginRemoteUpgradeCheck("k1", "0.10.180", 1000);
    const next = applyRemoteUpgradeStatus(
      "k1",
      checking,
      {
        ...baseStatus,
        currentVersion: "0.10.180",
        latestVersion: "0.10.182",
        updateAvailable: true,
        state: "succeeded",
        targetVersion: "0.10.180",
      },
      { now: 1200, fromExplicitCheck: true },
    );
    expect(next.stage).toBe("available");
    expect(next.fromVersion).toBe("0.10.180");
    expect(next.targetVersion).toBe("0.10.182");
  });

  it("tracks monotonic progress through installing, host restart disconnect, and reconnect on new version", () => {
    const checking = beginRemoteUpgradeCheck("k1", "0.10.181", 1000);
    const available = applyRemoteUpgradeStatus("k1", checking, baseStatus, {
      now: 1500,
      fromExplicitCheck: true,
    });
    expect(available.stage).toBe("available");

    const starting = beginRemoteUpgradeStart("k1", available, 2000);
    expect(starting.stage).toBe("starting");
    expect(starting.progress).toBe(10);

    const running1 = applyRemoteUpgradeStatus(
      "k1",
      starting,
      {
        ...baseStatus,
        state: "running",
        phase: "installing",
        progress: 45,
        targetVersion: "0.10.182",
        detail: "added 4 packages",
        logTail: ["npm install -g linkshell-cli@latest", "added 4 packages"],
      },
      { now: 5000, fromStart: true },
    );
    expect(running1.stage).toBe("running");
    expect(running1.progress).toBe(45);
    expect(running1.detail).toBe("added 4 packages");
    expect(remoteUpgradeSteps(running1, "zh").find((s) => s.id === "installing")?.state).toBe("active");

    // Legacy / noisy lower progress values never jump backward during the same run.
    const running2 = applyRemoteUpgradeStatus(
      "k1",
      running1,
      { ...baseStatus, state: "running", targetVersion: "0.10.182" },
      { now: 6000 },
    );
    expect(running2.progress).toBeGreaterThanOrEqual(45);

    // Host restarts -> connection drops -> stage becomes reconnecting with high progress.
    const reconnecting = applyRemoteUpgradeDisconnect(running2, 12_000)!;
    expect(reconnecting.stage).toBe("reconnecting");
    expect(reconnecting.progress).toBeGreaterThanOrEqual(86);
    expect(remoteUpgradePhaseLabel(reconnecting, "zh")).toContain("重启");

    // Host comes back online reporting v0.10.182 -> immediately promoted to succeeded!
    const done = applyRemoteUpgradeHostVersion(reconnecting, "0.10.182", 18_000)!;
    expect(done.stage).toBe("succeeded");
    expect(done.progress).toBe(100);
    expect(remoteUpgradeSteps(done, "en").every((s) => s.state === "done")).toBe(true);
    expect(formatUpgradeElapsed(2000, 18_000, "en")).toBe("16s");
    expect(formatUpgradeElapsed(2000, 80_000, "zh")).toBe("1分18秒");
  });

  it("handles legacy hosts without progress field by smoothly creeping progress over time", () => {
    const starting = beginRemoteUpgradeStart("k2", undefined, 10_000);
    const t1 = applyRemoteUpgradeStatus(
      "k2",
      starting,
      { ...baseStatus, state: "running", targetVersion: "0.10.182", startedAt: 10_000 },
      { now: 12_000, fromStart: true },
    );
    const t2 = applyRemoteUpgradeStatus(
      "k2",
      t1,
      { ...baseStatus, state: "running", targetVersion: "0.10.182", startedAt: 10_000 },
      { now: 35_000 },
    );
    expect(t2.progress).toBeGreaterThan(t1.progress);
    expect(t2.progress).toBeLessThanOrEqual(78);
  });
});
