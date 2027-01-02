import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  parseUpdateMarker,
  prepareDesktopUpdate,
  recoverDesktopUpdate,
  STALE_UPDATE_MARKER_MS,
  stopDesktopUpdateHost,
} from "../src/commands/desktop-update.js";
import { ensureHostRunning, resolveHostMode, stopHost, withRunningHost } from "../src/commands/host.js";
import { isHostStarting, readHostOwner, readPid, stopDaemonAndWait } from "../src/utils/daemon.js";
import { standaloneBundle } from "../src/utils/standalone.js";

const state = vi.hoisted(() => ({ home: "", app: "" }));

vi.mock("../src/commands/host.js", () => ({
  ensureHostRunning: vi.fn(),
  withRunningHost: vi.fn(),
  stopHost: vi.fn(),
  resolveHostMode: vi.fn(),
}));
vi.mock("../src/utils/standalone.js", () => ({
  standaloneBundle: vi.fn(),
  isMacApplicationsBundle: vi.fn(() => false),
}));
vi.mock("../src/utils/daemon.js", () => ({
  linkshellDir: () => state.home,
  ensurePrivateDir: (dir: string) => mkdirSync(dir, { recursive: true }),
  readPid: vi.fn(),
  readHostOwner: vi.fn(),
  readHostLaunch: () => ({ LINKSHELL_GATEWAY: "off" }),
  stopDaemonAndWait: vi.fn(),
  isHostStarting: vi.fn(() => false),
}));

const emptyInventory = async () => ({
  home: state.home,
  platform: "darwin" as const,
  currentPid: process.pid,
  ancestorPids: [process.pid],
  processes: [],
  legacyArtifacts: [],
});

const markerFile = () => join(state.home, "desktop-update.json");
const staleFile = () => join(state.home, "desktop-update.stale.json");

beforeEach(() => {
  vi.resetAllMocks();
  state.home = mkdtempSync(join(tmpdir(), "linkshell-update-v2-"));
  state.app = join(state.home, "LinkShell.app");
  mkdirSync(join(state.app, "Contents/Resources"), { recursive: true });
  writeFileSync(join(state.app, "Contents/Resources/standalone.json"), JSON.stringify({ version: "2.0.0" }));
  writeFileSync(join(state.home, "machine.json"), JSON.stringify({ machineId: "same-machine" }));
  writeFileSync(join(state.home, "identity.json"), JSON.stringify({ id: "same-key" }));

  vi.mocked(standaloneBundle).mockReturnValue(state.app);
  vi.mocked(readPid).mockReturnValue(42);
  vi.mocked(readHostOwner).mockReturnValue(state.app);
  vi.mocked(isHostStarting).mockReturnValue(false);
  vi.mocked(resolveHostMode).mockResolvedValue({ hostMode: "app", serviceInstalled: false, serviceRunning: false });
  vi.mocked(stopDaemonAndWait).mockResolvedValue(true);
  vi.mocked(stopHost).mockResolvedValue({ stopped: true, managed: false });
  vi.mocked(ensureHostRunning).mockResolvedValue(join(state.home, "run", "host.sock"));
});

afterEach(() => {
  rmSync(state.home, { recursive: true, force: true });
});

describe("desktop-update v1 -> v2 compatibility and non-deadlock guarantees (#13 #3)", () => {
  it("parses both schema: 1 (from 0.10.135) and schema: 2 markers", () => {
    const v1 = parseUpdateMarker({
      schema: 1,
      app: "/Applications/LinkShell.app",
      machineId: "m1",
      gatewayKey: "k1",
      deviceIds: ["d1"],
      env: { LINKSHELL_GATEWAY: "off" },
    });
    expect(v1).toMatchObject({ schema: 1, machineId: "m1", identityId: "k1", deviceIds: ["d1"] });

    const v2 = parseUpdateMarker({
      schema: 2,
      version: 2,
      createdAt: "2026-12-04T00:00:00.000Z",
      fromVersion: "0.10.135",
      targetVersion: "0.11.0",
      fromOwner: "external",
      app: "/Applications/LinkShell.app",
      machineId: "m1",
      identityId: "k1",
      hostMode: "service",
      deviceIds: ["d1"],
      attempts: 1,
      env: {},
    });
    expect(v2).toMatchObject({ schema: 2, hostMode: "service", identityId: "k1", attempts: 1 });
    expect(parseUpdateMarker({ schema: 99 })).toBeUndefined();
  });

  it("upgrades cleanly from a 0.10.135 schema: 1 marker even when gateway is offline and a device was unpaired", async () => {
    writeFileSync(
      markerFile(),
      JSON.stringify({
        schema: 1,
        app: state.app,
        machineId: "same-machine",
        gatewayKey: "same-key",
        deviceIds: ["phone-old", "phone-unpaired"],
        env: { LINKSHELL_GATEWAY: "wss://gateway.itool.tech" },
      }),
    );

    let restarted = false;
    vi.mocked(withRunningHost).mockImplementation(async (use) => {
      if (!restarted) return undefined;
      return use({
        call: async (method: string) =>
          method === "machine.info"
            ? { machineId: "same-machine", hostVersion: "2.0.0", relayMachineId: "same-key", hostname: "mac", platform: "darwin", protocol: 5, agents: [] }
            : { status: "offline", url: "wss://gateway.itool.tech", devices: [{ id: "phone-old" }] },
      } as never);
    });

    await recoverDesktopUpdate("2.0.0", {
      takeoverDeps: {
        inspectInventory: emptyInventory,
        queryLiveHost: async () =>
          restarted
            ? {
                machine: { machineId: "same-machine", hostVersion: "2.0.0", relayMachineId: "same-key", hostname: "mac", platform: "darwin", protocol: 5, agents: [] } as never,
                gateway: { status: "offline", url: "wss://gateway.itool.tech", devices: [{ id: "phone-old", name: "p", signKey: "s", boxKey: "b", pairedAt: 1, online: false }] } as never,
              }
            : undefined,
        sendShutdownRpc: async () => {},
        startDaemon: async () => { restarted = true; return ""; },
        signalProcess: async () => {},
        reapHostOrphans: async () => 0,
      },
    });

    // Marker cleared despite offline gateway & unpaired device (soft warnings ONLY!).
    expect(existsSync(markerFile())).toBe(false);
    const report = JSON.parse(readFileSync(join(state.home, "last-takeover.json"), "utf8"));
    expect(report.ok).toBe(true);
    expect(report.warnings.length).toBeGreaterThanOrEqual(2);
  });

  it("supports stopDesktopUpdateHost for both schema: 1 and schema: 2 markers", async () => {
    writeFileSync(
      markerFile(),
      JSON.stringify({ schema: 1, app: state.app, machineId: "same-machine", deviceIds: [], env: {} }),
    );
    await stopDesktopUpdateHost();
    expect(stopDaemonAndWait).toHaveBeenCalledWith("host", 30_000, 42);

    vi.mocked(stopDaemonAndWait).mockClear();
    writeFileSync(
      markerFile(),
      JSON.stringify({ schema: 2, version: 2, createdAt: new Date().toISOString(), app: state.app, machineId: "same-machine", hostMode: "service", deviceIds: [], attempts: 0, env: {} }),
    );
    await stopDesktopUpdateHost();
    expect(stopHost).toHaveBeenCalledTimes(1);
    expect(existsSync(markerFile())).toBe(true);
  });

  it("removes cross-channel hostOwner skip so npm/brew hosts cleanly take over into Standalone Desktop", async () => {
    vi.mocked(readHostOwner).mockReturnValue(undefined); // external npm/brew host!
    vi.mocked(withRunningHost).mockResolvedValue({
      machine: { machineId: "same-machine", hostVersion: "1.9.0", relayMachineId: "same-key" },
      gateway: { status: "online", machine: { id: "same-key" }, devices: [{ id: "phone-1" }] },
    } as never);

    await prepareDesktopUpdate({ targetVersion: "2.0.0" });
    expect(stopDaemonAndWait).toHaveBeenCalledWith("host", 30_000, 42);
    const saved = JSON.parse(readFileSync(markerFile(), "utf8"));
    expect(saved).toMatchObject({
      schema: 2,
      version: 2,
      fromVersion: "1.9.0",
      targetVersion: "2.0.0",
      fromOwner: "external",
      machineId: "same-machine",
      identityId: "same-key",
      hostMode: "app",
    });
  });

  it("auto-clears an already-satisfied marker without restarting a healthy host", async () => {
    writeFileSync(
      markerFile(),
      JSON.stringify({
        schema: 2,
        version: 2,
        createdAt: new Date().toISOString(),
        app: state.app,
        machineId: "same-machine",
        identityId: "same-key",
        hostMode: "app",
        deviceIds: ["phone-1"],
        attempts: 0,
        env: {},
      }),
    );
    vi.mocked(withRunningHost).mockResolvedValue({
      machine: { machineId: "same-machine", hostVersion: "2.0.0", relayMachineId: "same-key" },
      gateway: { status: "offline", devices: [] },
    } as never);

    const startDaemon = vi.fn();
    await recoverDesktopUpdate("2.0.0", {
      takeoverDeps: { inspectInventory: emptyInventory, startDaemon },
    });

    expect(existsSync(markerFile())).toBe(false);
    expect(startDaemon).not.toHaveBeenCalled();
  });

  it("retains the marker without restarting a current Host whose account route is off", async () => {
    writeFileSync(join(state.home, "auth.json"), JSON.stringify({ userId: "old-user", accessToken: "a", refreshToken: "r" }));
    writeFileSync(markerFile(), JSON.stringify({ schema: 2, app: state.app, machineId: "same-machine",
      account: { userId: "old-user", gatewayOnline: true } }));
    const live = { machine: { machineId: "same-machine", hostVersion: "2.0.0" }, gateway: { status: "off", devices: [] } };
    vi.mocked(withRunningHost).mockResolvedValue(live as never);
    const startDaemon = vi.fn();
    await expect(recoverDesktopUpdate("2.0.0", { takeoverDeps: { inspectInventory: emptyInventory, startDaemon } })).rejects.toThrow("尚未以原账号连回网关");
    expect(existsSync(markerFile())).toBe(true);
    expect(startDaemon).not.toHaveBeenCalled();
  });

  it("archives stale (>24h) or corrupt markers to desktop-update.stale.json instead of deadlocking", async () => {
    const now = Date.parse("2026-12-04T12:00:00.000Z");
    const staleCreated = new Date(now - STALE_UPDATE_MARKER_MS - 60_000).toISOString();
    writeFileSync(
      markerFile(),
      JSON.stringify({
        schema: 2,
        version: 2,
        createdAt: staleCreated,
        app: state.app,
        machineId: "old-machine",
        hostMode: "app",
        deviceIds: [],
        attempts: 3,
        env: {},
      }),
    );
    vi.mocked(withRunningHost).mockResolvedValue({
      machine: { machineId: "same-machine", hostVersion: "2.0.0", relayMachineId: "same-key" },
      gateway: { status: "online", devices: [] },
    } as never);

    await recoverDesktopUpdate("2.0.0", {
      now: () => now,
      takeoverDeps: { inspectInventory: emptyInventory },
    });

    expect(existsSync(markerFile())).toBe(false);
    expect(existsSync(staleFile())).toBe(true);

    // Corrupt marker also self-heals to stale archive
    rmSync(staleFile(), { force: true });
    writeFileSync(markerFile(), "{corrupt json");
    await recoverDesktopUpdate("2.0.0", {
      now: () => now,
      takeoverDeps: { inspectInventory: emptyInventory },
    });
    expect(existsSync(markerFile())).toBe(false);
    expect(existsSync(staleFile())).toBe(true);
  });

  it("sweeps stale helpers and reaps orphans during prepareDesktopUpdate even when pid IS present", async () => {
    vi.mocked(withRunningHost).mockResolvedValue({
      machine: { machineId: "same-machine", hostVersion: "1.9.0", relayMachineId: "same-key" },
      gateway: { status: "online", machine: { id: "same-key" }, devices: [{ id: "phone-1" }] },
    } as never);

    let helpers = [
      {
        pid: 601,
        ppid: 1,
        kind: "mac-helper" as const,
        commandLine: "/Applications/LinkShell.app/Contents/MacOS/LinkShell --desktop-media",
        home: state.home,
        explicitHome: true,
        isUnpackedBundle: false,
        protectedSelfOrAncestor: false,
      },
      {
        pid: 602,
        ppid: 1,
        kind: "windows-viewer" as const,
        commandLine: "C:\\LinkShell\\LinkShell.Viewer.exe",
        home: state.home,
        explicitHome: true,
        isUnpackedBundle: false,
        protectedSelfOrAncestor: false,
      },
    ];
    const signals: Array<{ pid: number; signal: string }> = [];
    let reaped = 0;

    await prepareDesktopUpdate({
      targetVersion: "2.0.0",
      takeoverDeps: {
        inspectInventory: async () => ({
          home: state.home,
          platform: "darwin",
          currentPid: process.pid,
          ancestorPids: [process.pid],
          processes: helpers,
          legacyArtifacts: [],
        }),
        queryLiveHost: async () => undefined,
        sendShutdownRpc: async () => {},
        readHostPid: () => null,
        signalProcess: async (pid, signal) => {
          signals.push({ pid, signal });
          if (signal === "SIGTERM") {
            helpers = helpers.filter((h) => h.pid !== pid);
          }
        },
        reapHostOrphans: async () => {
          reaped += 1;
          return 1;
        },
        sleep: async () => {},
      },
    });

    expect(stopDaemonAndWait).toHaveBeenCalledWith("host", 30_000, 42);
    expect(signals.map((s) => s.pid).sort()).toEqual([601, 602]);
    expect(reaped).toBe(1);
    expect(existsSync(markerFile())).toBe(true);
  });

  it("sweeps lingering stale helpers during prepareDesktopUpdate even when host is already stopped (!pid && !before)", async () => {
    vi.mocked(readPid).mockReturnValue(null);
    vi.mocked(withRunningHost).mockResolvedValue(undefined);

    let helpers = [
      {
        pid: 701,
        ppid: 1,
        kind: "mac-helper" as const,
        commandLine: "/Applications/LinkShell.app/Contents/MacOS/LinkShell --connect /tmp/linkshell-input-11-aaaa.sock",
        home: state.home,
        explicitHome: true,
        isUnpackedBundle: false,
        protectedSelfOrAncestor: false,
      },
    ];
    const signals: Array<{ pid: number; signal: string }> = [];

    await prepareDesktopUpdate({
      targetVersion: "2.0.0",
      takeoverDeps: {
        inspectInventory: async () => ({
          home: state.home,
          platform: "darwin",
          currentPid: process.pid,
          ancestorPids: [process.pid],
          processes: helpers,
          legacyArtifacts: [],
        }),
        queryLiveHost: async () => undefined,
        sendShutdownRpc: async () => {},
        readHostPid: () => null,
        signalProcess: async (pid, signal) => {
          signals.push({ pid, signal });
          helpers = helpers.filter((h) => h.pid !== pid);
        },
        reapHostOrphans: async () => 0,
        sleep: async () => {},
      },
    });

    expect(signals).toContainEqual({ pid: 701, signal: "SIGTERM" });
  });

  it("sweeps remaining Windows helpers in stopDesktopUpdateHost during rollback", async () => {
    writeFileSync(
      markerFile(),
      JSON.stringify({
        schema: 2,
        version: 2,
        createdAt: new Date().toISOString(),
        app: state.app,
        machineId: "same-machine",
        hostMode: "app",
        deviceIds: [],
        attempts: 0,
        env: {},
      }),
    );
    let helpers = [
      {
        pid: 801,
        ppid: 1,
        kind: "windows-viewer" as const,
        commandLine: "C:\\LinkShell\\LinkShell.Viewer.exe",
        home: state.home,
        explicitHome: true,
        isUnpackedBundle: false,
        protectedSelfOrAncestor: false,
      },
    ];
    const signals: Array<{ pid: number; signal: string }> = [];

    await stopDesktopUpdateHost({
      takeoverDeps: {
        inspectInventory: async () => ({
          home: state.home,
          platform: "win32",
          currentPid: process.pid,
          ancestorPids: [process.pid],
          processes: helpers,
          legacyArtifacts: [],
        }),
        queryLiveHost: async () => undefined,
        sendShutdownRpc: async () => {},
        readHostPid: () => null,
        signalProcess: async (pid, signal) => {
          signals.push({ pid, signal });
          helpers = helpers.filter((h) => h.pid !== pid);
        },
        reapHostOrphans: async () => 0,
        sleep: async () => {},
      },
    });

    expect(stopDaemonAndWait).toHaveBeenCalledWith("host", 30_000, 42);
    expect(signals).toContainEqual({ pid: 801, signal: "SIGTERM" });
    expect(existsSync(markerFile())).toBe(true);

    // Must NOT sweep when a foreign external host (readHostOwner === undefined) is running during rollback.
    vi.mocked(readHostOwner).mockReturnValue(undefined);
    vi.mocked(stopDaemonAndWait).mockClear();
    signals.length = 0;
    helpers = [
      {
        pid: 802,
        ppid: 1,
        kind: "windows-viewer" as const,
        commandLine: "C:\\LinkShell\\LinkShell.Viewer.exe",
        home: state.home,
        explicitHome: true,
        isUnpackedBundle: false,
        protectedSelfOrAncestor: false,
      },
    ];
    await stopDesktopUpdateHost({
      takeoverDeps: {
        inspectInventory: async () => ({
          home: state.home,
          platform: "win32",
          currentPid: process.pid,
          ancestorPids: [process.pid],
          processes: helpers,
          legacyArtifacts: [],
        }),
        signalProcess: async (pid, signal) => { signals.push({ pid, signal }); },
        sleep: async () => {},
      },
    });
    expect(stopDaemonAndWait).not.toHaveBeenCalled();
    expect(signals).toEqual([]);
  });

  it("reaps tracked orphan agent children during prepareDesktopUpdate even when host is stopped and no helpers exist", async () => {
    vi.mocked(readPid).mockReturnValue(null);
    vi.mocked(withRunningHost).mockResolvedValue(undefined);
    let reaped = 0;

    await prepareDesktopUpdate({
      targetVersion: "2.0.0",
      takeoverDeps: {
        inspectInventory: emptyInventory,
        reapHostOrphans: async () => {
          reaped += 1;
          return 1;
        },
      },
    });

    expect(reaped).toBe(1);
  });

  it("triggers Clean-Takeover on an unresponsive host past the cold-start window and on a replaced same-version bundle", async () => {
    // 1. Unresponsive host (live === undefined, pid === 42, not cold-starting)
    vi.mocked(withRunningHost).mockResolvedValue(undefined);
    let launched = false;
    const startDaemon = vi.fn(async () => {
      launched = true;
      return join(state.home, "run", "host.sock");
    });
    await recoverDesktopUpdate("2.0.0", {
      takeoverDeps: {
        inspectInventory: emptyInventory,
        queryLiveHost: async () =>
          launched
            ? {
                machine: { machineId: "same-machine", hostVersion: "2.0.0", relayMachineId: "same-key", hostname: "mac", platform: "darwin", protocol: 5, agents: [] } as never,
                gateway: { status: "online", url: "wss://gateway.itool.tech", devices: [] } as never,
              }
            : undefined,
        sendShutdownRpc: async () => {},
        startDaemon,
        signalProcess: async () => {},
        reapHostOrphans: async () => 0,
      },
    });
    expect(startDaemon).toHaveBeenCalledTimes(1);
    const report1 = JSON.parse(readFileSync(join(state.home, "last-takeover.json"), "utf8"));
    expect(report1.reason).toBe("unresponsive-host");

    // 2. Replaced same-version bundle (host-launch.json recorded a different bundleStamp)
    writeFileSync(
      join(state.home, "host-launch.json"),
      JSON.stringify({ pid: 42, appBundle: state.app, bundleStamp: "old-dev:old-ino:123" }),
    );
    vi.mocked(withRunningHost).mockResolvedValue({
      machine: { machineId: "same-machine", hostVersion: "2.0.0", relayMachineId: "same-key" },
      gateway: { status: "online", machine: { id: "same-key" }, devices: [] },
    } as never);
    startDaemon.mockClear();
    launched = false;
    await recoverDesktopUpdate("2.0.0", {
      takeoverDeps: {
        inspectInventory: emptyInventory,
        queryLiveHost: async () => ({
          machine: { machineId: "same-machine", hostVersion: "2.0.0", relayMachineId: "same-key", hostname: "mac", platform: "darwin", protocol: 5, agents: [] } as never,
          gateway: { status: "online", url: "wss://gateway.itool.tech", devices: [] } as never,
        }),
        sendShutdownRpc: async () => {},
        startDaemon,
        signalProcess: async () => {},
        reapHostOrphans: async () => 0,
      },
    });
    expect(startDaemon).toHaveBeenCalledTimes(1);
    const report2 = JSON.parse(readFileSync(join(state.home, "last-takeover.json"), "utf8"));
    expect(report2.reason).toBe("foreign-host");
  });
});
