import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ensureHostRunning, resolveGateway, withRunningHost } from "../src/commands/host.js";
import { readHostLaunch, readPid, stopDaemonAndWait } from "../src/utils/daemon.js";
import { upgradeRunningHost } from "../src/commands/upgrade-host.js";

const mockHome = vi.hoisted(() => ({ dir: "/isolated/home" }));
vi.mock("../src/commands/host.js", () => ({
  ensureHostRunning: vi.fn(),
  resolveGateway: vi.fn(),
  resolveHostMode: vi.fn(async () => ({ hostMode: "app", serviceInstalled: false, serviceRunning: false })),
  withRunningHost: vi.fn(),
}));
vi.mock("../src/utils/daemon.js", () => ({
  readHostLaunch: vi.fn(),
  readPid: vi.fn(),
  stopDaemonAndWait: vi.fn(),
  ensurePrivateDir: (dir: string) => mkdirSync(dir, { recursive: true }),
  linkshellDir: () => mockHome.dir,
  getLogFile: () => `${mockHome.dir}/host.log`,
}));

const gateway = () => ({ status: "online", url: "wss://gateway.example", machine: { id: "key-1" }, account: { userId: "u1" }, devices: [{ id: "phone-1" }] });
const snapshot = (version: string) => ({ machine: { machineId: "m1", hostVersion: version }, gateway: gateway() });
let before: ReturnType<typeof snapshot> | undefined;
let after: ReturnType<typeof snapshot>;
let started: boolean;

beforeEach(() => {
  vi.resetAllMocks();
  mockHome.dir = "/isolated/home";
  vi.spyOn(process.stderr, "write").mockReturnValue(true);
  before = snapshot("1.0.0");
  after = snapshot("2.0.0");
  started = false;
  vi.mocked(readPid).mockReturnValue(1234);
  vi.mocked(readHostLaunch).mockReturnValue({ LINKSHELL_DEV_PORT: "7878", LINKSHELL_MACHINE_NAME: "My computer" });
  vi.mocked(resolveGateway).mockReturnValue("wss://gateway.example");
  vi.mocked(stopDaemonAndWait).mockResolvedValue(true);
  vi.mocked(ensureHostRunning).mockImplementation(async () => { started = true; return "/isolated/home/run/host.sock"; });
  vi.mocked(withRunningHost).mockImplementation(async (use) => {
    const state = started ? after : before;
    if (!state) return undefined;
    return use({ call: async (method: string) => method === "machine.info" ? state.machine : state.gateway } as never);
  });
});
afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

describe("switching to the installed host", () => {
  it("waits for the old process to exit and keeps launch settings", async () => {
    let finish!: (stopped: boolean) => void;
    vi.mocked(stopDaemonAndWait).mockReturnValue(new Promise((resolve) => { finish = resolve; }));
    const upgrade = upgradeRunningHost("2.0.0");
    await vi.waitFor(() => expect(stopDaemonAndWait).toHaveBeenCalled());
    expect(ensureHostRunning).not.toHaveBeenCalled();
    finish(true);
    await upgrade;
    expect(ensureHostRunning).toHaveBeenCalledWith(expect.objectContaining({ LINKSHELL_DEV_PORT: "7878", LINKSHELL_MACHINE_NAME: "My computer" }));
  });

  it("preserves a legacy host's environment-only gateway", async () => {
    vi.mocked(resolveGateway).mockReturnValue(undefined);
    await upgradeRunningHost("2.0.0");
    expect(ensureHostRunning).toHaveBeenCalledWith(expect.objectContaining({ LINKSHELL_GATEWAY: "wss://gateway.example" }));
  });

  it("does not start a stopped host or interrupt one already on this version", async () => {
    before = undefined;
    await upgradeRunningHost("2.0.0");
    before = snapshot("2.0.0");
    await upgradeRunningHost("2.0.0");
    expect(stopDaemonAndWait).not.toHaveBeenCalled();
    expect(ensureHostRunning).not.toHaveBeenCalled();
  });

  it("does not launch another host when shutdown times out", async () => {
    vi.mocked(stopDaemonAndWait).mockRejectedValue(new Error("shutdown timed out"));
    await expect(upgradeRunningHost("2.0.0")).rejects.toThrow("shutdown timed out");
    expect(ensureHostRunning).not.toHaveBeenCalled();
  });

  it("waits for the existing gateway account to reconnect", async () => {
    vi.useFakeTimers();
    after.gateway.status = "connecting";
    const upgrade = upgradeRunningHost("2.0.0");
    await vi.advanceTimersByTimeAsync(500);
    after.gateway.status = "online";
    await vi.advanceTimersByTimeAsync(250);
    await upgrade;
  });

  it.each([
    ["old version", (next: typeof after) => { next.machine.hostVersion = "1.0.0"; }, "expected 2.0.0"],
    ["different machine", (next: typeof after) => { next.machine.machineId = "other"; }, "different machine identity"],
    ["different keys", (next: typeof after) => { next.gateway.machine.id = "other"; }, "different gateway keys"],
    ["different account", (next: typeof after) => { next.gateway.account.userId = "other"; }, "rejoined its account"],
    ["lost pairing", (next: typeof after) => { next.gateway.devices = []; }, "missing a previously paired device"],
    ["different gateway", (next: typeof after) => { next.gateway.url = "wss://other.example"; }, "different gateway"],
  ])("rejects a host with %s", async (_name, change, error) => {
    change(after);
    await expect(upgradeRunningHost("2.0.0")).rejects.toThrow(error);
  });

  it("uses systemd/OS service restart instead of destroying supervision when managed by a user service", async () => {
    const restartManagedService = vi.fn(async () => {
      started = true;
      return "restarted" as const;
    });
    vi.mocked(readPid).mockReturnValue(null);
    await upgradeRunningHost("2.0.0", { restartManagedService });
    expect(restartManagedService).toHaveBeenCalledWith("/isolated/home");
    expect(stopDaemonAndWait).not.toHaveBeenCalled();
    expect(ensureHostRunning).not.toHaveBeenCalled();
  });

  it("sweeps stale helpers via Clean-Takeover during upgradeRunningHost and when host is stopped", async () => {
    const tempHome = mkdtempSync(join(tmpdir(), "linkshell-upgrade-sweep-"));
    mockHome.dir = tempHome;
    try {
      // 1. Host already stopped, but a stale helper survives -> swept with skipStart (no new host started).
      before = undefined;
      let stale = [
        {
          pid: 910,
          ppid: 1,
          kind: "windows-viewer" as const,
          commandLine: "C:\\LinkShell\\LinkShell.Viewer.exe",
          home: tempHome,
          explicitHome: true,
          isUnpackedBundle: false,
          protectedSelfOrAncestor: false,
        },
      ];
      const signals: Array<{ pid: number; signal: string }> = [];
      let reaped = 0;

      await upgradeRunningHost("2.0.0", {
        restartManagedService: async () => "not-managed",
        takeoverDeps: {
          inspectInventory: async () => ({
            home: tempHome,
            platform: "win32",
            currentPid: process.pid,
            ancestorPids: [process.pid],
            processes: stale,
            legacyArtifacts: [],
          }),
          queryLiveHost: async () => undefined,
          sendShutdownRpc: async () => {},
          readHostPid: () => null,
          signalProcess: async (pid, signal) => {
            signals.push({ pid, signal });
            stale = stale.filter((p) => p.pid !== pid);
          },
          reapHostOrphans: async () => {
            reaped += 1;
            return 1;
          },
          sleep: async () => {},
        },
      });
      expect(signals).toContainEqual({ pid: 910, signal: "SIGTERM" });
      expect(reaped).toBe(1);
      expect(ensureHostRunning).not.toHaveBeenCalled();

      // 2. Host already on target version 2.0.0, but an orphaned `--menubar` helper lingers -> routes through takeover.
      before = snapshot("2.0.0");
      after = snapshot("2.0.0");
      started = false;
      stale = [
        {
          pid: 1234,
          ppid: 1,
          kind: "host" as const,
          commandLine: "node index.js host --_foreground-host",
          home: tempHome,
          explicitHome: true,
          isUnpackedBundle: false,
          protectedSelfOrAncestor: false,
        },
        {
          pid: 920,
          ppid: 1,
          kind: "menubar" as const,
          commandLine: "/Applications/LinkShell.app/Contents/MacOS/LinkShell --menubar /tmp/linkshell-menubar-55-abcd.sock",
          home: tempHome,
          explicitHome: true,
          isUnpackedBundle: false,
          protectedSelfOrAncestor: false,
        },
      ];
      signals.length = 0;

      await upgradeRunningHost("2.0.0", {
        restartManagedService: async () => "not-managed",
        takeoverDeps: {
          inspectInventory: async () => ({
            home: tempHome,
            platform: "darwin",
            currentPid: process.pid,
            ancestorPids: [process.pid],
            processes: stale,
            legacyArtifacts: [],
          }),
          queryLiveHost: async () => (started ? after : before) as never,
          sendShutdownRpc: async () => {},
          readHostPid: () => (started ? 2000 : 1234),
          readHostLaunchEnv: () => ({}),
          signalProcess: async (pid, signal) => {
            signals.push({ pid, signal });
            stale = stale.filter((p) => p.pid !== pid);
          },
          startDaemon: async () => {
            started = true;
            stale = [
              {
                pid: 2000,
                ppid: 1,
                kind: "host" as const,
                commandLine: "node index.js host --_foreground-host",
                home: tempHome,
                explicitHome: true,
                isUnpackedBundle: false,
                protectedSelfOrAncestor: false,
              },
            ];
            return join(tempHome, "run", "host.sock");
          },
          reapHostOrphans: async () => 1,
          sleep: async () => {},
        },
      });

      expect(started).toBe(true);
      expect(signals).toContainEqual({ pid: 920, signal: "SIGTERM" });

      // 3. Supervised service restart leaves two duplicate hosts with missing host.pid -> routes through takeover.
      before = snapshot("1.0.0");
      after = snapshot("2.0.0");
      started = false;
      vi.mocked(readPid).mockReturnValue(null);
      stale = [
        {
          pid: 3001,
          ppid: 1,
          kind: "host" as const,
          commandLine: "node index.js host --_foreground-host",
          home: tempHome,
          explicitHome: true,
          isUnpackedBundle: false,
          protectedSelfOrAncestor: false,
        },
        {
          pid: 3002,
          ppid: 1,
          kind: "host" as const,
          commandLine: "node index.js host --_foreground-host",
          home: tempHome,
          explicitHome: true,
          isUnpackedBundle: false,
          protectedSelfOrAncestor: false,
        },
      ];
      signals.length = 0;

      await upgradeRunningHost("2.0.0", {
        restartManagedService: async () => "restarted",
        takeoverDeps: {
          inspectInventory: async () => ({
            home: tempHome,
            platform: "darwin",
            currentPid: process.pid,
            ancestorPids: [process.pid],
            processes: stale,
            legacyArtifacts: [],
          }),
          queryLiveHost: async () => (started ? after : before) as never,
          sendShutdownRpc: async () => {},
          resolveMode: async () => ({ hostMode: "service", serviceInstalled: true, serviceRunning: true }),
          syncServiceUnit: async () => ({ updated: false, matched: true }),
          stopManagedService: async () => "stopped",
          startManagedService: async () => {
            started = true;
            stale = [
              {
                pid: 3099,
                ppid: 1,
                kind: "host" as const,
                commandLine: "node index.js host --_foreground-host",
                home: tempHome,
                explicitHome: true,
                isUnpackedBundle: false,
                protectedSelfOrAncestor: false,
              },
            ];
            return "started";
          },
          readHostPid: () => (started ? 3099 : null),
          readHostLaunchEnv: () => ({}),
          signalProcess: async (pid, signal) => {
            signals.push({ pid, signal });
            stale = stale.filter((p) => p.pid !== pid);
          },
          reapHostOrphans: async () => 0,
          sleep: async () => {},
        },
      });

      expect(started).toBe(true);
      expect(signals.map((s) => s.pid).sort()).toEqual([3001, 3002]);
    } finally {
      rmSync(tempHome, { recursive: true, force: true });
    }
  });
});
