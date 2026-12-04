import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { prepareDesktopUpdate, recoverDesktopUpdate, stopDesktopUpdateHost } from "../src/commands/desktop-update.js";
import { ensureHostRunning, resolveHostMode, stopHost, withRunningHost } from "../src/commands/host.js";
import { readHostOwner, readPid, stopDaemonAndWait } from "../src/utils/daemon.js";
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
  isHostStarting: () => false,
}));

const snapshot = {
  machine: { machineId: "same-machine", hostVersion: "2.0.0", relayMachineId: "same-key" },
  gateway: { status: "online", machine: { id: "same-key" }, devices: [{ id: "phone" }] },
};

const emptyInventory = async () => ({
  home: state.home,
  platform: process.platform,
  currentPid: process.pid,
  ancestorPids: [process.pid],
  processes: [],
  legacyArtifacts: [],
});

beforeEach(() => {
  vi.resetAllMocks();
  state.home = mkdtempSync(join(tmpdir(), "linkshell-update-test-"));
  state.app = join(state.home, "LinkShell.app");
  mkdirSync(join(state.app, "Contents/Resources"), { recursive: true });
  writeFileSync(join(state.app, "Contents/Resources/standalone.json"), JSON.stringify({ version: "2.0.0" }));
  writeFileSync(join(state.home, "machine.json"), JSON.stringify({ machineId: "same-machine" }));
  writeFileSync(join(state.home, "identity.json"), JSON.stringify({ id: "same-key" }));
  vi.mocked(standaloneBundle).mockReturnValue(state.app);
  vi.mocked(readPid).mockReturnValue(42);
  vi.mocked(readHostOwner).mockReturnValue(state.app);
  vi.mocked(resolveHostMode).mockResolvedValue({ hostMode: "app", serviceInstalled: false, serviceRunning: false });
  vi.mocked(withRunningHost).mockResolvedValue(snapshot as never);
  vi.mocked(stopDaemonAndWait).mockResolvedValue(true);
  vi.mocked(stopHost).mockResolvedValue({ stopped: true, managed: false });
  vi.mocked(ensureHostRunning).mockResolvedValue(join(state.home, "run", "host.sock"));
});
afterEach(() => rmSync(state.home, { recursive: true, force: true }));
const marker = () => join(state.home, "desktop-update.json");

describe("standalone update recovery", () => {
  it("quiesces its failed update before rollback, retaining the recovery marker", async () => {
    await prepareDesktopUpdate();
    vi.mocked(stopDaemonAndWait).mockClear();
    await stopDesktopUpdateHost();
    expect(stopDaemonAndWait).toHaveBeenCalledWith("host", 30_000, 42);
    expect(existsSync(marker())).toBe(true);
    vi.mocked(stopDaemonAndWait).mockClear();
    vi.mocked(readHostOwner).mockReturnValue("/Other.app");
    await stopDesktopUpdateHost();
    expect(stopDaemonAndWait).not.toHaveBeenCalled();
  });

  it("takes over cross-channel npm/brew hosts cleanly during update instead of deadlocking", async () => {
    vi.mocked(readHostOwner).mockReturnValue(undefined);
    let restarted = false;
    vi.mocked(withRunningHost).mockImplementation(async () =>
      (restarted ? snapshot : { ...snapshot, machine: { ...snapshot.machine, hostVersion: "1.9.0" } }) as never,
    );
    await prepareDesktopUpdate({ targetVersion: "2.0.0" });
    expect(stopDaemonAndWait).toHaveBeenCalledWith("host", 30_000, 42);
    expect(existsSync(marker())).toBe(true);
    await recoverDesktopUpdate("2.0.0", {
      takeoverDeps: {
        inspectInventory: emptyInventory,
        queryLiveHost: async () => (restarted ? snapshot : undefined) as never,
        sendShutdownRpc: async () => {},
        startDaemon: async (env) => {
          expect(env).toMatchObject({ LINKSHELL_GATEWAY: "off", LINKSHELL_APP_BUNDLE: state.app });
          restarted = true;
          return "";
        },
        signalProcess: async () => {},
        reapHostOrphans: async () => 0,
      },
    });
    expect(restarted).toBe(true);
    expect(existsSync(marker())).toBe(false);
  });

  it("persists recovery state before stopping and removes it only after identity verification", async () => {
    vi.mocked(stopDaemonAndWait).mockImplementation(async () => {
      expect(JSON.parse(readFileSync(marker(), "utf8"))).toMatchObject({ schema: 2, machineId: "same-machine", deviceIds: ["phone"] });
      return true;
    });
    await prepareDesktopUpdate();
    let launchedEnv: NodeJS.ProcessEnv | undefined;
    let restarted = false;
    vi.mocked(withRunningHost).mockResolvedValue(undefined);
    await recoverDesktopUpdate("2.0.0", {
      takeoverDeps: {
        inspectInventory: emptyInventory,
        queryLiveHost: async () => (restarted ? snapshot : undefined) as never,
        sendShutdownRpc: async () => {},
        startDaemon: async (env) => { launchedEnv = env; restarted = true; return ""; },
        signalProcess: async () => {},
        reapHostOrphans: async () => 0,
      },
    });
    expect(launchedEnv).toMatchObject({ LINKSHELL_GATEWAY: "off", LINKSHELL_APP_BUNDLE: state.app });
    expect(existsSync(marker())).toBe(false);
  });

  it("retains recovery state after a failed stop or failed startup", async () => {
    vi.mocked(stopDaemonAndWait).mockRejectedValue(new Error("timeout"));
    await expect(prepareDesktopUpdate()).rejects.toThrow("timeout");
    expect(existsSync(marker())).toBe(true);

    vi.mocked(withRunningHost).mockResolvedValue(undefined);
    await expect(
      recoverDesktopUpdate("2.0.0", {
        takeoverDeps: {
          inspectInventory: emptyInventory,
          queryLiveHost: async () => undefined,
          sendShutdownRpc: async () => {},
          startDaemon: async () => { throw new Error("start failed"); },
          signalProcess: async () => {},
          reapHostOrphans: async () => 0,
        },
      }),
    ).rejects.toThrow("start failed");
    expect(existsSync(marker())).toBe(true);
  });

  it("rejects identity changes and retains the marker", async () => {
    await prepareDesktopUpdate();
    vi.mocked(withRunningHost).mockResolvedValue(undefined);
    let restarted = false;
    await expect(
      recoverDesktopUpdate("2.0.0", {
        takeoverDeps: {
          inspectInventory: emptyInventory,
          queryLiveHost: async () =>
            (restarted ? { ...snapshot, machine: { ...snapshot.machine, machineId: "different" } } : undefined) as never,
          sendShutdownRpc: async () => {},
          startDaemon: async () => { restarted = true; return ""; },
          signalProcess: async () => {},
          reapHostOrphans: async () => 0,
        },
      }),
    ).rejects.toThrow("机器身份");
    expect(existsSync(marker())).toBe(true);
  });

  it.runIf(process.platform === "win32")("recognizes Windows aliases throughout preparation, rollback and recovery", async () => {
    const alias = join(state.home, "linked installation");
    symlinkSync(state.app, alias, "junction");
    vi.mocked(readHostOwner).mockReturnValue(alias);
    await prepareDesktopUpdate();
    expect(stopDaemonAndWait).toHaveBeenCalledWith("host", 30_000, 42);
    const saved = JSON.parse(readFileSync(marker(), "utf8"));
    writeFileSync(marker(), JSON.stringify({ ...saved, app: alias }));
    vi.mocked(readHostOwner).mockReturnValue(realpathSync.native(state.app).toUpperCase());
    vi.mocked(stopDaemonAndWait).mockClear();
    await stopDesktopUpdateHost();
    expect(stopDaemonAndWait).toHaveBeenCalledWith("host", 30_000, 42);
    vi.mocked(withRunningHost).mockResolvedValue(undefined);
    let restarted = false;
    await recoverDesktopUpdate("2.0.0", {
      takeoverDeps: {
        inspectInventory: emptyInventory,
        queryLiveHost: async () => (restarted ? snapshot : undefined) as never,
        sendShutdownRpc: async () => {},
        startDaemon: async () => { restarted = true; return ""; },
        signalProcess: async () => {},
        reapHostOrphans: async () => 0,
      },
    });
    expect(existsSync(marker())).toBe(false);
  });
});
