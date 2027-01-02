import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ClassifiedProcess, ProcessInventory } from "@linkshell/host";
import {
  acquireTakeoverLock,
  evaluateTakeoverTriggers,
  executeCleanTakeover,
  readLastTakeoverReport,
  retireMacUnpackedBundle,
  type LiveHostSnapshot,
} from "../src/utils/takeover.js";
import {
  createShimYieldController,
  createUncaughtExceptionHandler,
  isTransientHostError,
} from "../src/commands/host.js";
import {
  clearHostLaunchState,
  HOST_STARTING_WINDOW_MS,
  readHostLaunchState,
  saveHostLaunchState,
} from "../src/utils/daemon.js";

function makeProcess(overrides: Partial<ClassifiedProcess> & { pid: number; kind: ClassifiedProcess["kind"] }): ClassifiedProcess {
  return {
    ppid: 1,
    commandLine: "node index.js host --_foreground-host",
    home: "/tmp/home",
    explicitHome: true,
    isUnpackedBundle: false,
    protectedSelfOrAncestor: false,
    ...overrides,
  };
}

function makeLiveSnapshot(overrides: {
  hostVersion?: string;
  machineId?: string;
  relayMachineId?: string;
  gatewayStatus?: "online" | "offline" | "connecting" | "off";
  gatewayMachineId?: string;
  deviceIds?: string[];
} = {}): LiveHostSnapshot {
  return {
    machine: {
      machineId: overrides.machineId ?? "machine-1",
      hostname: "test-mac",
      platform: "darwin",
      hostVersion: overrides.hostVersion ?? "0.11.0",
      protocol: 5,
      agents: [],
      ...(overrides.relayMachineId ? { relayMachineId: overrides.relayMachineId } : {}),
    } as LiveHostSnapshot["machine"],
    gateway: {
      status: overrides.gatewayStatus ?? "online",
      url: "wss://gateway.itool.tech",
      ...(overrides.gatewayMachineId ? { machine: { id: overrides.gatewayMachineId, signKey: "sk", boxKey: "bk" } } : {}),
      devices: (overrides.deviceIds ?? ["phone-1"]).map((id) => ({
        id,
        name: id,
        signKey: "pk",
        boxKey: "bk",
        pairedAt: 1,
        online: true,
      })),
    } as LiveHostSnapshot["gateway"],
  };
}

describe("Clean-Takeover 4-Phase Engine", () => {
  let home: string;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "linkshell-takeover-test-"));
    mkdirSync(join(home, "run"), { recursive: true });
    writeFileSync(join(home, "machine.json"), JSON.stringify({ machineId: "machine-1" }));
    writeFileSync(join(home, "identity.json"), JSON.stringify({ id: "id-key-1" }));
  });

  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
  });

  it("enforces stale-PID-safe takeover.lock (breaks dead PID lock, rejects active PID lock)", () => {
    // Live lock held by another PID -> rejects
    writeFileSync(join(home, "takeover.lock"), JSON.stringify({ pid: 999999, startedAt: 1_000 }));
    expect(() =>
      acquireTakeoverLock(home, { now: () => 5_000, isAlive: (pid) => pid === 999999 }),
    ).toThrow("另一个更新接管流程正在进行");

    // Dead PID lock -> cleanly broken and re-acquired
    const release = acquireTakeoverLock(home, { now: () => 5_000, isAlive: () => false });
    expect(existsSync(join(home, "takeover.lock"))).toBe(true);
    release();
    expect(existsSync(join(home, "takeover.lock"))).toBe(false);
  });

  it("sweeps orphan host without PID file, force-kills stubborn helper, retires macOS dual-bundle, and verifies post-takeover invariants", async () => {
    // Seed stale artifacts + macOS dual-bundle ~/.linkshell/LinkShell.app
    writeFileSync(join(home, "bridge.pid"), "555");
    writeFileSync(join(home, "run", "host.lock"), '{"pid":501}');
    const unpackedBundle = join(home, "LinkShell.app");
    mkdirSync(join(unpackedBundle, "Contents/MacOS"), { recursive: true });
    writeFileSync(`${unpackedBundle}.unpacked`, "deadbeef");

    const standaloneApp = join(home, "Applications", "LinkShell.app");
    mkdirSync(join(standaloneApp, "Contents/Resources"), { recursive: true });
    writeFileSync(join(standaloneApp, "Contents/Resources/standalone.json"), JSON.stringify({ version: "0.11.0" }));

    let processes: ClassifiedProcess[] = [
      makeProcess({ pid: 501, kind: "host", home }), // orphan host with NO host.pid!
      makeProcess({ pid: 502, kind: "mac-helper", home, bundlePath: unpackedBundle, isUnpackedBundle: true }),
      makeProcess({ pid: 503, kind: "menubar", home }),
    ];
    let launched = false;
    const signals: Array<{ pid: number; signal: string }> = [];
    let shutdownRpcCalled = false;

    const report = await executeCleanTakeover(
      {
        home,
        expectedVersion: "0.11.0",
        reason: "dual-bundle",
        standaloneApp,
        gracefulTimeoutMs: 40,
        forceWaitTimeoutMs: 40,
        pollIntervalMs: 10,
      },
      {
        platform: "darwin",
        inspectInventory: async (): Promise<ProcessInventory> => ({
          home,
          platform: "darwin",
          currentPid: process.pid,
          ancestorPids: [process.pid],
          processes,
          legacyArtifacts: [],
          unpackedBundlePath: existsSync(unpackedBundle) ? unpackedBundle : undefined,
        }),
        queryLiveHost: async () =>
          launched
            ? makeLiveSnapshot({ hostVersion: "0.11.0", machineId: "machine-1", relayMachineId: "id-key-1", gatewayStatus: "offline", deviceIds: [] })
            : makeLiveSnapshot({ hostVersion: "0.10.135", machineId: "machine-1", relayMachineId: "id-key-1", gatewayMachineId: "id-key-1", deviceIds: ["phone-1"] }),
        sendShutdownRpc: async () => { shutdownRpcCalled = true; },
        resolveMode: async () => ({ hostMode: "app", serviceInstalled: false, serviceRunning: false }),
        readHostPid: () => (launched ? 900 : null),
        readHostLaunchEnv: () => ({}),
        signalProcess: async (pid, signal) => {
          signals.push({ pid, signal });
          // 501 and 503 exit gracefully on SIGTERM; stubborn 502 ignores SIGTERM and dies only on SIGKILL.
          if (signal === "SIGTERM" && (pid === 501 || pid === 503)) {
            processes = processes.filter((p) => p.pid !== pid);
          }
          if (signal === "SIGKILL" && pid === 502) {
            processes = processes.filter((p) => p.pid !== pid);
          }
        },
        reapHostOrphans: async () => 2,
        startDaemon: async () => {
          launched = true;
          processes = [makeProcess({ pid: 900, kind: "host", home })];
          return join(home, "run", "host.sock");
        },
      },
    );

    expect(shutdownRpcCalled).toBe(true);
    expect(report.ok).toBe(true);
    expect(report.liveHostVersion).toBe("0.11.0");
    expect(report.gracefullyStoppedPids.sort()).toEqual([501, 503]);
    expect(report.forceKilledPids).toEqual([502]);
    expect(signals.some((s) => s.pid === 502 && s.signal === "SIGKILL")).toBe(true);
    expect(report.reapedOrphanCount).toBe(2);
    expect(report.remainingStalePids).toEqual([]);
    expect(report.retiredUnpackedBundle).toBe(unpackedBundle);
    expect(existsSync(unpackedBundle)).toBe(false);
    expect(existsSync(`${unpackedBundle}.unpacked`)).toBe(false);
    expect(existsSync(join(home, "bridge.pid"))).toBe(false);
    expect(existsSync(join(home, "run", "host.lock"))).toBe(false);
    // Offline gateway & missing device recorded as soft warnings, NOT failure!
    expect(report.warnings.length).toBeGreaterThanOrEqual(2);

    // Persisted redacted report in <home>/last-takeover.json with 0600 permissions.
    const saved = readLastTakeoverReport(home);
    expect(saved?.ok).toBe(true);
    expect(saved?.liveHostVersion).toBe("0.11.0");
    if (process.platform !== "win32") {
      expect(statSync(join(home, "last-takeover.json")).mode & 0o777).toBe(0o600);
    }
  });

  it("updates OS service unit atomically and restarts through supervisor in service mode (never spawning unsupervised daemon)", async () => {
    const order: string[] = [];
    let launched = false;
    let processes: ClassifiedProcess[] = [makeProcess({ pid: 600, kind: "host", home })];

    const report = await executeCleanTakeover(
      { home, expectedVersion: "0.11.0", reason: "version-mismatch", gracefulTimeoutMs: 40, pollIntervalMs: 10 },
      {
        inspectInventory: async () => ({
          home,
          platform: "darwin",
          currentPid: process.pid,
          ancestorPids: [process.pid],
          processes,
          legacyArtifacts: [],
        }),
        queryLiveHost: async () =>
          launched
            ? makeLiveSnapshot({ hostVersion: "0.11.0", machineId: "machine-1", relayMachineId: "id-key-1" })
            : makeLiveSnapshot({ hostVersion: "0.10.135", machineId: "machine-1", relayMachineId: "id-key-1" }),
        sendShutdownRpc: async () => {},
        resolveMode: async () => ({ hostMode: "service", serviceInstalled: true, serviceRunning: true }),
        syncServiceUnit: async () => { order.push("sync"); return { updated: true, matched: true }; },
        stopManagedService: async () => { order.push("stop-service"); processes = []; return "stopped"; },
        startManagedService: async () => {
          order.push("start-service");
          launched = true;
          processes = [makeProcess({ pid: 901, kind: "host", home })];
          return "started";
        },
        startDaemon: async () => { order.push("UNSUPERVISED-DAEMON"); return ""; },
        readHostPid: () => (launched ? 901 : 600),
        readHostLaunchEnv: () => ({}),
        signalProcess: async () => {},
        reapHostOrphans: async () => 0,
      },
    );

    expect(report.ok).toBe(true);
    expect(report.hostMode).toBe("service");
    expect(order).toEqual(["sync", "stop-service", "start-service"]);

    // With skipStart: true (prepare-update / quit-all), stop the service WITHOUT rewriting the unit to the old binary.
    order.length = 0;
    processes = [makeProcess({ pid: 601, kind: "host", home })];
    const stopOnly = await executeCleanTakeover(
      { home, expectedVersion: "0.11.0", reason: "update-marker", skipStart: true, gracefulTimeoutMs: 40, pollIntervalMs: 10 },
      {
        inspectInventory: async () => ({
          home,
          platform: "darwin",
          currentPid: process.pid,
          ancestorPids: [process.pid],
          processes,
          legacyArtifacts: [],
        }),
        queryLiveHost: async () => undefined,
        sendShutdownRpc: async () => {},
        resolveMode: async () => ({ hostMode: "service", serviceInstalled: true, serviceRunning: true }),
        syncServiceUnit: async () => { order.push("sync"); return { updated: true, matched: true }; },
        stopManagedService: async () => { order.push("stop-service"); processes = []; return "stopped"; },
        readHostPid: () => null,
        readHostLaunchEnv: () => ({}),
        signalProcess: async () => {},
        reapHostOrphans: async () => 0,
      },
    );
    expect(stopOnly.ok).toBe(true);
    expect(order).toEqual(["stop-service"]);
  });

  it("fails loudly if version mismatches or stale LinkShell PIDs survive post-takeover", async () => {
    // 1. Version mismatch after launch
    await expect(
      executeCleanTakeover(
        { home, expectedVersion: "0.11.0", reason: "upgrade", gracefulTimeoutMs: 20, pollIntervalMs: 5 },
        {
          inspectInventory: async () => ({ home, platform: "darwin", currentPid: process.pid, ancestorPids: [process.pid], processes: [], legacyArtifacts: [] }),
          queryLiveHost: async () => makeLiveSnapshot({ hostVersion: "0.10.135", machineId: "machine-1", relayMachineId: "id-key-1" }),
          sendShutdownRpc: async () => {},
          resolveMode: async () => ({ hostMode: "app", serviceInstalled: false, serviceRunning: false }),
          readHostPid: () => 902,
          readHostLaunchEnv: () => ({}),
          startDaemon: async () => "",
          signalProcess: async () => {},
          reapHostOrphans: async () => 0,
        },
      ),
    ).rejects.toThrow("预期为 0.11.0");
    expect(readLastTakeoverReport(home)?.ok).toBe(false);

    // 2. Stale helper PID survives post-takeover
    let launched = false;
    await expect(
      executeCleanTakeover(
        { home, expectedVersion: "0.11.0", reason: "upgrade", gracefulTimeoutMs: 20, forceWaitTimeoutMs: 20, pollIntervalMs: 5 },
        {
          inspectInventory: async () => ({
            home,
            platform: "darwin",
            currentPid: process.pid,
            ancestorPids: [process.pid],
            processes: [
              makeProcess({ pid: 777, kind: "mac-helper", home }),
              ...(launched ? [makeProcess({ pid: 903, kind: "host", home })] : []),
            ],
            legacyArtifacts: [],
          }),
          queryLiveHost: async () =>
            makeLiveSnapshot({ hostVersion: launched ? "0.11.0" : "0.10.135", machineId: "machine-1", relayMachineId: "id-key-1" }),
          sendShutdownRpc: async () => {},
          resolveMode: async () => ({ hostMode: "app", serviceInstalled: false, serviceRunning: false }),
          readHostPid: () => (launched ? 903 : null),
          readHostLaunchEnv: () => ({}),
          startDaemon: async () => { launched = true; return ""; },
          signalProcess: async () => {},
          reapHostOrphans: async () => 0,
        },
      ),
    ).rejects.toThrow("777");
  });

  it("preserves the current app's protected detached menubar helper while sweeping stale hosts and stale menubars", async () => {
    let launched = false;
    const signals: { pid: number; signal: string }[] = [];
    let processes: ClassifiedProcess[] = [
      makeProcess({ pid: 501, kind: "host", home }),
      makeProcess({ pid: 504, kind: "menubar", home, protectedSelfOrAncestor: false }),
      makeProcess({ pid: 77727, kind: "menubar", home, protectedSelfOrAncestor: true }),
    ];

    const report = await executeCleanTakeover(
      { home, expectedVersion: "0.11.0", reason: "upgrade", gracefulTimeoutMs: 40, pollIntervalMs: 10 },
      {
        inspectInventory: async () => ({
          home,
          platform: "darwin",
          currentPid: process.pid,
          ancestorPids: [process.pid],
          processes,
          legacyArtifacts: [],
        }),
        queryLiveHost: async () =>
          launched
            ? makeLiveSnapshot({ hostVersion: "0.11.0", machineId: "machine-1", relayMachineId: "id-key-1" })
            : makeLiveSnapshot({ hostVersion: "0.10.139", machineId: "machine-1", relayMachineId: "id-key-1" }),
        sendShutdownRpc: async () => {},
        resolveMode: async () => ({ hostMode: "app", serviceInstalled: false, serviceRunning: false }),
        readHostPid: () => (launched ? 905 : 501),
        readHostLaunchEnv: () => ({}),
        signalProcess: async (pid, signal) => {
          signals.push({ pid, signal });
          if (signal === "SIGTERM" && (pid === 501 || pid === 504)) {
            processes = processes.filter((p) => p.pid !== pid);
          }
        },
        reapHostOrphans: async () => 0,
        startDaemon: async () => {
          launched = true;
          processes = [
            makeProcess({ pid: 905, kind: "host", home }),
            makeProcess({ pid: 77727, kind: "menubar", home, protectedSelfOrAncestor: true }),
          ];
          return join(home, "run", "host.sock");
        },
      },
    );

    expect(report.ok).toBe(true);
    expect(report.remainingStalePids).toEqual([]);
    expect(report.gracefullyStoppedPids.sort()).toEqual([501, 504]);
    expect(signals.some((s) => s.pid === 77727)).toBe(false);
  });

  it("evaluates all takeover triggers and retires ~/.linkshell/LinkShell.app safely", () => {
    const inv: ProcessInventory = {
      home,
      platform: "darwin",
      currentPid: 1,
      ancestorPids: [1],
      processes: [
        makeProcess({ pid: 10, kind: "host", home }),
        makeProcess({ pid: 11, kind: "host", home }),
      ],
      legacyArtifacts: [],
      unpackedBundlePath: join(home, "LinkShell.app"),
    };
    const triggers = evaluateTakeoverTriggers({
      expectedVersion: "0.11.0",
      liveHostVersion: "0.10.135",
      hasUpdateMarker: true,
      hostOwner: "external",
      standaloneApp: "/Applications/LinkShell.app",
      inventory: inv,
    });
    expect(triggers.needed).toBe(true);
    expect(triggers.reasons).toEqual([
      "update-marker",
      "version-mismatch",
      "foreign-host",
      "duplicate-processes",
      "dual-bundle",
    ]);

    // Must never retire if standaloneApp itself IS <home>/LinkShell.app
    expect(retireMacUnpackedBundle(home, join(home, "LinkShell.app"), { platform: "darwin" })).toBeUndefined();
  });

  it("never calls the app's own bundle foreign when the Host recorded another spelling of it", () => {
    const root = mkdtempSync(join(tmpdir(), "ls-owner-"));
    try {
      const bundle = join(root, "LinkShell");
      const other = join(root, "Other");
      mkdirSync(bundle);
      mkdirSync(other);
      const inv: ProcessInventory = {
        home,
        platform: process.platform,
        currentPid: 1,
        ancestorPids: [1],
        processes: [makeProcess({ pid: 10, kind: "host", home })],
        legacyArtifacts: [],
      };
      const check = (hostOwner: string) => evaluateTakeoverTriggers({
        expectedVersion: "0.10.137",
        liveHostVersion: "0.10.137",
        hostOwner,
        standaloneApp: bundle,
        inventory: inv,
      });

      // The Windows installer reopens the app with the long name while the Host may hold the short (8.3) one;
      // a trailing separator or another spelling of the same directory must not stop the just-recovered Host.
      expect(check(`${bundle}/`).needed).toBe(false);
      const link = join(root, "LinkShell-link");
      let linked = true;
      try { symlinkSync(bundle, link, "junction"); } catch { linked = false; }
      if (linked) expect(check(link)).toMatchObject({ needed: false, foreignHostOwner: false });
      const upper = join(root, "LINKSHELL");
      if (existsSync(upper)) expect(check(upper)).toMatchObject({ needed: false, foreignHostOwner: false });

      // A genuinely different installation still is foreign.
      expect(check(other)).toMatchObject({ needed: true, reasons: ["foreign-host"], foreignHostOwner: true });
      expect(check(join(root, "Missing"))).toMatchObject({ needed: true, foreignHostOwner: true });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("triggers takeover on stale windows-viewer, --desktop-media, orphaned --connect/--menubar/sidecar, and foreign-bundle helpers while ignoring healthy host-owned helpers", () => {
    const baseInv = (processes: ClassifiedProcess[], platform: NodeJS.Platform = "darwin"): ProcessInventory => ({
      home,
      platform,
      currentPid: 1,
      ancestorPids: [1],
      processes,
      legacyArtifacts: [],
    });

    // Healthy host + its own macOS detached `--connect` (matching owner PID) + protected menubar/sidecar -> NO takeover.
    const healthyMac = evaluateTakeoverTriggers({
      expectedVersion: "0.11.0",
      liveHostVersion: "0.11.0",
      hostOwner: "/Applications/LinkShell.app",
      standaloneApp: "/Applications/LinkShell.app",
      liveHostPid: 100,
      inventory: baseInv([
        makeProcess({ pid: 100, kind: "host", home, bundlePath: "/Applications/LinkShell.app" }),
        makeProcess({
          pid: 101,
          ppid: 1,
          kind: "mac-helper",
          home,
          bundlePath: "/Applications/LinkShell.app",
          commandLine: "/Applications/LinkShell.app/Contents/MacOS/LinkShell --connect /tmp/linkshell-input-100-abcd1234.sock",
        }),
        makeProcess({ pid: 102, ppid: 1, kind: "menubar", home, protectedSelfOrAncestor: true }),
        makeProcess({ pid: 103, ppid: 50, kind: "sidecar", home, protectedSelfOrAncestor: true }),
      ]),
    });
    expect(healthyMac).toMatchObject({ needed: false, staleHelperCount: 0 });

    // Stale `windows-viewer` (orphaned from Electron) -> triggers duplicate-processes
    const staleViewer = evaluateTakeoverTriggers({
      expectedVersion: "0.11.0",
      liveHostVersion: "0.11.0",
      hostOwner: "C:\\Users\\me\\AppData\\Local\\LinkShell",
      standaloneApp: "C:\\Users\\me\\AppData\\Local\\LinkShell",
      liveHostPid: 200,
      inventory: baseInv(
        [
          makeProcess({ pid: 200, kind: "host", home, bundlePath: "C:\\Users\\me\\AppData\\Local\\LinkShell" }),
          makeProcess({
            pid: 201,
            ppid: 999,
            kind: "windows-viewer",
            home,
            bundlePath: "C:\\Users\\me\\AppData\\Local\\LinkShell",
            commandLine: "C:\\Users\\me\\AppData\\Local\\LinkShell\\LinkShell.Viewer.exe --parent-pid 999",
          }),
        ],
        "win32",
      ),
    });
    expect(staleViewer).toMatchObject({ needed: true, staleHelperCount: 1 });
    expect(staleViewer.reasons).toContain("duplicate-processes");

    // Stale `--desktop-media`, stale `--connect` (old host PID 88), orphaned `--menubar`, orphaned `sidecar`
    for (const staleProc of [
      makeProcess({
        pid: 301,
        ppid: 1,
        kind: "mac-helper",
        home,
        bundlePath: "/Applications/LinkShell.app",
        commandLine: "/Applications/LinkShell.app/Contents/MacOS/LinkShell --desktop-media",
      }),
      makeProcess({
        pid: 302,
        ppid: 1,
        kind: "mac-helper",
        home,
        bundlePath: "/Applications/LinkShell.app",
        commandLine: "/Applications/LinkShell.app/Contents/MacOS/LinkShell --connect /tmp/linkshell-input-88-deadbeef.sock",
      }),
      makeProcess({
        pid: 303,
        ppid: 1,
        kind: "menubar",
        home,
        bundlePath: "/Applications/LinkShell.app",
        commandLine: "/Applications/LinkShell.app/Contents/MacOS/LinkShell --menubar /tmp/linkshell-menubar-77-abcd.sock",
      }),
      makeProcess({
        pid: 304,
        ppid: 1,
        kind: "sidecar",
        home,
        bundlePath: "/Applications/LinkShell.app",
        commandLine: "node cli.js desktop-workspace --assets /app",
      }),
    ]) {
      const check = evaluateTakeoverTriggers({
        expectedVersion: "0.11.0",
        liveHostVersion: "0.11.0",
        hostOwner: "/Applications/LinkShell.app",
        standaloneApp: "/Applications/LinkShell.app",
        liveHostPid: 100,
        inventory: baseInv([makeProcess({ pid: 100, kind: "host", home }), staleProc]),
      });
      expect(check.needed).toBe(true);
      expect(check.reasons).toContain("duplicate-processes");
      expect(check.staleHelperCount).toBe(1);
    }

    // Foreign-bundle helper even if parented by the current host -> triggers foreign-host
    const foreignHelper = evaluateTakeoverTriggers({
      expectedVersion: "0.11.0",
      liveHostVersion: "0.11.0",
      hostOwner: "/Applications/LinkShell.app",
      standaloneApp: "/Applications/LinkShell.app",
      liveHostPid: 100,
      inventory: baseInv([
        makeProcess({ pid: 100, kind: "host", home, bundlePath: "/Applications/LinkShell.app" }),
        makeProcess({
          pid: 105,
          ppid: 100,
          kind: "mac-helper",
          home,
          bundlePath: "/Old/LinkShell.app",
          commandLine: "/Old/LinkShell.app/Contents/MacOS/LinkShell 0",
        }),
      ]),
    });
    expect(foreignHelper).toMatchObject({ needed: true, staleHelperCount: 1 });
    expect(foreignHelper.reasons).toContain("foreign-host");
  });

  it("re-inspects before Phase 3 force-kill and sweeps helpers newly discovered as the old host exits", async () => {
    let inspectCall = 0;
    let processes: ClassifiedProcess[] = [
      makeProcess({ pid: 800, kind: "host", home }),
    ];
    const signals: Array<{ pid: number; signal: string }> = [];

    const report = await executeCleanTakeover(
      {
        home,
        expectedVersion: "0.11.0",
        reason: "update-marker",
        skipStart: true,
        gracefulTimeoutMs: 40,
        forceWaitTimeoutMs: 40,
        pollIntervalMs: 5,
      },
      {
        platform: "win32",
        inspectInventory: async (): Promise<ProcessInventory> => {
          inspectCall += 1;
          // After initial host 800 exits cleanly in Phase 2, a straggler LinkShell.Viewer.exe (801)
          // appears right before Phase 3 re-inspection!
          if (inspectCall === 3) {
            processes = [
              makeProcess({
                pid: 801,
                ppid: 1,
                kind: "windows-viewer",
                home,
                commandLine: "C:\\LinkShell\\LinkShell.Viewer.exe --parent-pid 700",
              }),
            ];
          }
          return {
            home,
            platform: "win32",
            currentPid: process.pid,
            ancestorPids: [process.pid],
            processes,
            legacyArtifacts: [],
          };
        },
        queryLiveHost: async () => undefined,
        sendShutdownRpc: async () => {},
        resolveMode: async () => ({ hostMode: "app", serviceInstalled: false, serviceRunning: false }),
        readHostPid: () => null,
        readHostLaunchEnv: () => ({}),
        signalProcess: async (pid, signal) => {
          signals.push({ pid, signal });
          if (signal === "SIGTERM" && pid === 800) {
            processes = processes.filter((p) => p.pid !== 800);
          }
          if (signal === "SIGKILL" && pid === 801) {
            processes = processes.filter((p) => p.pid !== 801);
          }
        },
        reapHostOrphans: async () => 1,
      },
    );

    expect(report.ok).toBe(true);
    expect(report.gracefullyStoppedPids).toEqual([800]);
    expect(report.forceKilledPids).toEqual([801]);
    expect(signals).toContainEqual({ pid: 801, signal: "SIGKILL" });
    expect(report.remainingStalePids).toEqual([]);
    expect(report.reapedOrphanCount).toBe(1);
  });

  it("triggers takeover on unresponsive host, untracked rogue host, or replaced same-version bundle, and unloads leftover OS service in app mode", async () => {
    const baseInv = (processes: ClassifiedProcess[]): ProcessInventory => ({
      home,
      platform: "darwin",
      currentPid: 1,
      ancestorPids: [1],
      processes,
      legacyArtifacts: [],
    });

    // Unresponsive host alive in inventory -> unresponsive-host
    const unresponsive = evaluateTakeoverTriggers({
      expectedVersion: "0.10.189",
      liveHostVersion: undefined,
      liveHostReachable: false,
      hostOwner: "/Applications/LinkShell.app",
      standaloneApp: "/Applications/LinkShell.app",
      liveHostPid: 500,
      inventory: baseInv([makeProcess({ pid: 500, kind: "host", home })]),
    });
    expect(unresponsive.needed).toBe(true);
    expect(unresponsive.reasons).toContain("unresponsive-host");

    // Rogue untracked host alive when host.pid is missing (null) -> triggers takeover
    const untracked = evaluateTakeoverTriggers({
      expectedVersion: "0.10.189",
      liveHostVersion: "0.10.189",
      liveHostReachable: true,
      hostOwner: "none",
      standaloneApp: "/Applications/LinkShell.app",
      liveHostPid: null,
      inventory: baseInv([makeProcess({ pid: 501, kind: "host", home })]),
    });
    expect(untracked.needed).toBe(true);
    expect(untracked.reasons).toContain("duplicate-processes");

    // Replaced same-version bundle on disk -> foreign-host
    const replaced = evaluateTakeoverTriggers({
      expectedVersion: "0.10.189",
      liveHostVersion: "0.10.189",
      liveHostReachable: true,
      bundleReplaced: true,
      hostOwner: "/Applications/LinkShell.app",
      standaloneApp: "/Applications/LinkShell.app",
      liveHostPid: 502,
      inventory: baseInv([makeProcess({ pid: 502, kind: "host", home })]),
    });
    expect(replaced.needed).toBe(true);
    expect(replaced.reasons).toContain("foreign-host");

    // Phase 2 unloads leftover OS service even when hostMode === "app" so launchd KeepAlive cannot respawn old host
    const events: string[] = [];
    let launched = false;
    let processes: ClassifiedProcess[] = [makeProcess({ pid: 700, kind: "host", home })];
    const report = await executeCleanTakeover(
      { home, expectedVersion: "0.10.189", reason: "unresponsive-host", gracefulTimeoutMs: 40, pollIntervalMs: 10 },
      {
        inspectInventory: async () => baseInv(processes),
        queryLiveHost: async () =>
          launched
            ? makeLiveSnapshot({ hostVersion: "0.10.189", machineId: "machine-1", relayMachineId: "id-key-1" })
            : undefined,
        sendShutdownRpc: async () => {},
        resolveMode: async () => ({ hostMode: "app", serviceInstalled: true, serviceRunning: true }),
        syncServiceUnit: async () => { events.push("UNEXPECTED-SYNC"); return { updated: false, matched: true }; },
        stopManagedService: async () => { events.push("stop-service"); processes = []; return "stopped"; },
        startDaemon: async () => {
          events.push("start-daemon");
          launched = true;
          processes = [makeProcess({ pid: 910, kind: "host", home })];
          return join(home, "run", "host.sock");
        },
        readHostPid: () => (launched ? 910 : 700),
        readHostLaunchEnv: () => ({}),
        signalProcess: async () => {},
        reapHostOrphans: async () => 0,
      },
    );
    expect(report.ok).toBe(true);
    expect(events).toEqual(["stop-service", "start-daemon"]);
  });
});

describe("Host crash policy (Pillar 3.1), Claude shim yieldCancel (#13 #5), and run/host-launch.json", () => {
  let home: string;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "linkshell-crash-test-"));
  });

  afterEach(() => {
    vi.useRealTimers();
    rmSync(home, { recursive: true, force: true });
  });

  it("continues on transient socket/pipe errors and crashes cleanly with host-crash.json on fatal throws", async () => {
    const logs: string[] = [];
    const exits: number[] = [];
    let closed = false;
    let pidCleaned = false;

    const handler = createUncaughtExceptionHandler({
      home,
      version: "0.11.0",
      log: (m) => logs.push(m),
      gracefulClose: async () => { closed = true; },
      cleanupPid: () => { pidCleaned = true; },
      exit: (code) => exits.push(code),
      forceExitMs: 50,
    });

    // Transient errors -> log and keep running
    for (const code of ["EPIPE", "ECONNRESET", "ERR_IPC_CHANNEL_CLOSED"]) {
      const err = Object.assign(new Error(`socket ${code}`), { code });
      expect(isTransientHostError(err)).toBe(true);
      handler(err);
    }
    expect(exits).toEqual([]);
    expect(existsSync(join(home, "host-crash.json"))).toBe(false);

    // Fatal throw -> writes redacted host-crash.json (0600), closes, cleans PID, exits(1)
    handler(new Error("fatal boom Bearer super-secret-token"));
    await vi.waitFor(() => expect(exits).toEqual([1]));
    expect(closed).toBe(true);
    expect(pidCleaned).toBe(true);
    const crashRaw = readFileSync(join(home, "host-crash.json"), "utf8");
    expect(crashRaw).not.toContain("super-secret-token");
    expect(crashRaw).toContain("Bearer [REDACTED]");
    if (process.platform !== "win32") {
      expect(statSync(join(home, "host-crash.json")).mode & 0o777).toBe(0o600);
    }
  });

  it("enforces hard 3s exit(1) timer if graceful shutdown hangs during fatal uncaughtException", () => {
    vi.useFakeTimers();
    const exits: number[] = [];
    const handler = createUncaughtExceptionHandler({
      home,
      version: "0.11.0",
      log: () => {},
      gracefulClose: () => new Promise(() => {}), // hangs forever
      cleanupPid: () => {},
      exit: (code) => exits.push(code),
      forceExitMs: 3_000,
    });
    handler(new Error("hung fatal crash"));
    expect(exits).toEqual([]);
    vi.advanceTimersByTime(3_000);
    expect(exits).toEqual([1]);
  });

  it("resets Claude shim yielded=false on desktop.yieldCancel so desktop ownership stays intact after handoff_timeout", () => {
    const controller = createShimYieldController("session-A");
    let killed = 0;

    // Unrelated session is ignored
    controller.onYield("session-B", () => { killed += 1; });
    expect(controller.yielded).toBe(false);
    expect(killed).toBe(0);

    // Matching desktop.yield sets yielded=true and signals child
    controller.onYield("session-A", () => { killed += 1; });
    expect(controller.yielded).toBe(true);
    expect(killed).toBe(1);

    // Unrelated yieldCancel does not reset
    controller.onYieldCancel("session-B");
    expect(controller.yielded).toBe(true);

    // Matching desktop.yieldCancel resets yielded=false
    controller.onYieldCancel("session-A");
    expect(controller.yielded).toBe(false);
  });

  it("writes and clears <home>/run/host-launch.json atomically with 0600 mode", () => {
    expect(HOST_STARTING_WINDOW_MS).toBe(25_000);
    saveHostLaunchState(4242, "0.11.0", home, 1_700_000_000_000);
    const state = readHostLaunchState(home);
    expect(state).toEqual({ pid: 4242, startedAt: 1_700_000_000_000, version: "0.11.0" });
    if (process.platform !== "win32") {
      expect(statSync(join(home, "run", "host-launch.json")).mode & 0o777).toBe(0o600);
    }
    clearHostLaunchState(home);
    expect(readHostLaunchState(home)).toBeUndefined();
  });
});
