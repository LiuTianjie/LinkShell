import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildAncestorSet,
  classifyProcesses,
  extractBundlePath,
  extractEnvHomeFromText,
  extractHomeArg,
  extractHostHelperOwnerPid,
  extractMenubarOwnerPid,
  findStaleArtifacts,
  inspectProcessInventory,
  isProtectedWindowsScreenService,
  normalizeHomePath,
  parseUnixPsOutput,
  parseWindowsCimOutput,
  samePhysicalPath,
  type PhysicalPathFs,
  type RawProcessEntry,
} from "../src/process-inventory.js";
import { resetShippedAppCache, resolveShippedApp } from "../src/input.js";

describe("process-inventory parsing and classification", () => {
  it("parses Unix ps output and Windows CIM JSON (single object and array)", () => {
    const unix = parseUnixPsOutput([
      "  101     1   101  01:20:05 /usr/local/bin/node /opt/linkshell/index.js host --_foreground-host",
      "  202   101   202     00:12 /Applications/LinkShell.app/Contents/MacOS/LinkShell --menubar /tmp/linkshell-menubar-99-abcd.sock --home /Users/me/.linkshell",
      "  303     1   303  00:00:01 /usr/bin/python3 -m http.server 8000",
    ].join("\n"));
    expect(unix).toHaveLength(3);
    expect(unix[0]).toMatchObject({ pid: 101, ppid: 1, pgid: 101 });
    expect(unix[1]!.commandLine).toContain("--menubar");

    const winSingle = parseWindowsCimOutput(JSON.stringify({
      ProcessId: 400,
      ParentProcessId: 10,
      ExecutablePath: "C:\\Users\\me\\AppData\\Local\\Programs\\LinkShell\\LinkShell.Media.exe",
      CommandLine: "\"C:\\Users\\me\\AppData\\Local\\Programs\\LinkShell\\LinkShell.Media.exe\" --home C:\\Users\\me\\.linkshell",
    }));
    expect(winSingle).toHaveLength(1);
    expect(winSingle[0]).toMatchObject({ pid: 400, ppid: 10 });

    const winArray = parseWindowsCimOutput(JSON.stringify([
      { ProcessId: 401, ParentProcessId: 400, ExecutablePath: "C:\\Program Files\\LinkShell\\ScreenService\\LinkShell.Screen.exe", CommandLine: "\"C:\\Program Files\\LinkShell\\ScreenService\\LinkShell.Screen.exe\" --service" },
      { ProcessId: 402, ParentProcessId: 12, ExecutablePath: "C:\\Users\\me\\AppData\\Local\\Programs\\LinkShell\\LinkShell.Screen.exe", CommandLine: "\"C:\\Users\\me\\AppData\\Local\\Programs\\LinkShell\\LinkShell.Screen.exe\"" },
    ]));
    expect(winArray).toHaveLength(2);
  });

  it("extracts --home args, LINKSHELL_HOME env markers, and bundle paths", () => {
    expect(extractHomeArg("node cli.js --home /tmp/my-home --connect /tmp/s.sock")).toBe("/tmp/my-home");
    expect(extractHomeArg('node cli.js --home="/tmp/space home"')).toBe("/tmp/space home");
    expect(extractHomeArg('node cli.js --home "/tmp/space home" --menubar /tmp/a')).toBe("/tmp/space home");
    expect(extractEnvHomeFromText("PATH=/usr/bin\0LINKSHELL_HOME=/var/lib/lsh\0HOME=/root\0")).toBe("/var/lib/lsh");
    expect(extractEnvHomeFromText("node script.js USER=me LINKSHELL_HOME=/tmp/custom home/dir TERM=xterm")).toBe("/tmp/custom home/dir");
    expect(extractBundlePath("/Applications/LinkShell.app/Contents/MacOS/LinkShell --menubar /tmp/a")).toBe("/Applications/LinkShell.app");
    expect(extractBundlePath("/Users/My User/Applications/LinkShell.app/Contents/MacOS/LinkShell --connect /tmp/a")).toBe("/Users/My User/Applications/LinkShell.app");
    expect(extractBundlePath("/usr/local/bin/node /Applications/LinkShell.app/Contents/Resources/runtime/cli/dist/cli/src/index.js host --_foreground-host")).toBe("/Applications/LinkShell.app");
    expect(extractBundlePath("", "C:\\Users\\me\\AppData\\Local\\Programs\\LinkShell\\LinkShell.Media.exe")).toBe("C:\\Users\\me\\AppData\\Local\\Programs\\LinkShell");
    expect(extractBundlePath("", "C:\\Users\\me\\AppData\\Local\\Programs\\LinkShell\\LinkShell.Viewer.exe")).toBe("C:\\Users\\me\\AppData\\Local\\Programs\\LinkShell");
    expect(
      extractHostHelperOwnerPid(
        "/Applications/LinkShell.app/Contents/MacOS/LinkShell --connect /tmp/linkshell-input-4410-a1b2c3d4.sock --home /Users/me/.linkshell",
      ),
    ).toBe(4410);
    expect(
      extractHostHelperOwnerPid(
        "/Applications/LinkShell.app/Contents/MacOS/LinkShell --fusion-remote --parent-sock /tmp/linkshell-fusion-4411-deadbeef.sock --home /Users/me/.linkshell",
      ),
    ).toBe(4411);
    expect(extractHostHelperOwnerPid("/Applications/LinkShell.app/Contents/MacOS/LinkShell --desktop-media")).toBeUndefined();
  });

  it("strictly excludes Windows elevated LocalSystem LinkShellScreenService", () => {
    expect(isProtectedWindowsScreenService({
      executablePath: "C:\\Program Files\\LinkShell\\ScreenService\\LinkShell.Screen.exe",
      commandLine: "\"C:\\Program Files\\LinkShell\\ScreenService\\LinkShell.Screen.exe\"",
    })).toBe(true);

    expect(isProtectedWindowsScreenService({
      executablePath: "C:\\Program Files (x86)\\LinkShell\\ScreenService\\LinkShell.Screen.exe",
      commandLine: "LinkShell.Screen.exe",
    })).toBe(true);

    expect(isProtectedWindowsScreenService({
      executablePath: "D:\\CustomProgramFiles\\LinkShell\\ScreenService\\LinkShell.Screen.exe",
      commandLine: "LinkShell.Screen.exe",
    }, "D:\\CustomProgramFiles")).toBe(true);

    expect(isProtectedWindowsScreenService({
      executablePath: "C:\\Users\\me\\AppData\\Local\\Programs\\LinkShell\\LinkShell.Screen.exe",
      commandLine: "\"C:\\Users\\me\\AppData\\Local\\Programs\\LinkShell\\LinkShell.Screen.exe\" --service",
    })).toBe(true);

    // User-session LinkShell.Screen.exe in AppData is NOT the elevated system service.
    expect(isProtectedWindowsScreenService({
      executablePath: "C:\\Users\\me\\AppData\\Local\\Programs\\LinkShell\\LinkShell.Screen.exe",
      commandLine: "\"C:\\Users\\me\\AppData\\Local\\Programs\\LinkShell\\LinkShell.Screen.exe\" 0",
    })).toBe(false);
  });

  it("scopes strictly to LINKSHELL_HOME, protects self + ancestor chain, and flags dual-bundle helpers", () => {
    const entries: RawProcessEntry[] = [
      { pid: 10, ppid: 1, commandLine: "/Applications/LinkShell.app/Contents/MacOS/LinkShell Desktop" },
      { pid: 20, ppid: 10, commandLine: "/Applications/LinkShell.app/Contents/MacOS/node /Applications/LinkShell.app/Contents/Resources/runtime/cli/dist/cli/src/index.js desktop-workspace --assets /app", envHome: "/Users/me/.linkshell" },
      { pid: 30, ppid: 20, commandLine: "/Applications/LinkShell.app/Contents/MacOS/node /Applications/LinkShell.app/Contents/Resources/runtime/cli/dist/cli/src/index.js desktop --action startup", envHome: "/Users/me/.linkshell" },
      // Foreign npm host for default home (no PID file, untagged legacy env)
      { pid: 100, ppid: 1, commandLine: "/opt/homebrew/bin/node /opt/homebrew/lib/node_modules/linkshell-cli/dist/cli/src/index.js host --_foreground-host" },
      // Unpacked ~/.linkshell/LinkShell.app helper (dual-bundle!)
      { pid: 101, ppid: 100, commandLine: "/Users/me/.linkshell/LinkShell.app/Contents/MacOS/LinkShell --connect /tmp/linkshell-input-100.sock" },
      // Isolated test home host — MUST NOT be touched when scanning default home!
      { pid: 200, ppid: 1, commandLine: "/opt/homebrew/bin/node /repo/cli/index.js host --_foreground-host", envHome: "/tmp/other-test-home" },
      // Legacy 1.x bridge
      { pid: 300, ppid: 1, commandLine: "/usr/local/bin/node /usr/local/lib/linkshell-bridge.js" },
      // Unrelated user node process — MUST NEVER be classified
      { pid: 400, ppid: 1, commandLine: "/usr/local/bin/node /Users/me/app/server.js" },
    ];

    const ancestors = buildAncestorSet(entries, 30);
    expect([...ancestors].sort((a, b) => a - b)).toEqual([10, 20, 30]);

    // Scanning default home `~/.linkshell` as PID 30
    const defaultScan = classifyProcesses(entries, {
      home: "/Users/me/.linkshell",
      defaultHome: "/Users/me/.linkshell",
      platform: "darwin",
      currentPid: 30,
      bridgePid: 300,
    });
    expect(defaultScan.map((p) => p.pid).sort((a, b) => a - b)).toEqual([20, 100, 101, 300]);
    expect(defaultScan.find((p) => p.pid === 20)?.protectedSelfOrAncestor).toBe(true);
    expect(defaultScan.find((p) => p.pid === 100)).toMatchObject({ kind: "host", protectedSelfOrAncestor: false });
    expect(defaultScan.find((p) => p.pid === 101)).toMatchObject({ kind: "mac-helper", isUnpackedBundle: true, protectedSelfOrAncestor: false });
    expect(defaultScan.find((p) => p.pid === 300)).toMatchObject({ kind: "legacy-bridge", protectedSelfOrAncestor: false });

    // Scanning isolated custom test home `/tmp/other-test-home`: MUST ONLY see PID 200, NEVER PID 100/101/300!
    const customScan = classifyProcesses(entries, {
      home: "/tmp/other-test-home",
      defaultHome: "/Users/me/.linkshell",
      platform: "darwin",
      currentPid: 999,
    });
    expect(customScan.map((p) => p.pid)).toEqual([200]);
  });

  it("classifies Windows processes while excluding elevated ScreenService and installers", async () => {
    const winHome = "C:\\Users\\me\\.linkshell";
    const entries: RawProcessEntry[] = [
      {
        pid: 1000,
        ppid: 1,
        executablePath: "C:\\Program Files\\LinkShell\\ScreenService\\LinkShell.Screen.exe",
        commandLine: "\"C:\\Program Files\\LinkShell\\ScreenService\\LinkShell.Screen.exe\"",
      },
      {
        pid: 1001,
        ppid: 50,
        executablePath: "C:\\Users\\me\\AppData\\Local\\Programs\\LinkShell\\LinkShell.Screen.exe",
        commandLine: "\"C:\\Users\\me\\AppData\\Local\\Programs\\LinkShell\\LinkShell.Screen.exe\" 0",
      },
      {
        pid: 1002,
        ppid: 50,
        executablePath: "C:\\Users\\me\\AppData\\Local\\Programs\\LinkShell\\LinkShell.Media.exe",
        commandLine: "\"C:\\Users\\me\\AppData\\Local\\Programs\\LinkShell\\LinkShell.Media.exe\" --connect pipe",
      },
      {
        pid: 1003,
        ppid: 1,
        executablePath: "C:\\Users\\me\\Downloads\\LinkShell-Setup-0.11.0-windows-x64.exe",
        commandLine: "\"C:\\Users\\me\\Downloads\\LinkShell-Setup-0.11.0-windows-x64.exe\" --update",
      },
      {
        pid: 1004,
        ppid: 1,
        executablePath: "C:\\Users\\me\\AppData\\Local\\Programs\\LinkShell\\runtime\\node.exe",
        commandLine: "\"C:\\Users\\me\\AppData\\Local\\Programs\\LinkShell\\runtime\\node.exe\" \"C:\\Users\\me\\AppData\\Local\\Programs\\LinkShell\\runtime\\cli\\dist\\cli\\src\\index.js\" host --_foreground-host",
      },
    ];

    const inventory = await inspectProcessInventory({
      home: winHome,
      defaultHome: winHome,
      platform: "win32",
      currentPid: 9999,
      enumerate: async () => entries,
    });

    const pids = inventory.processes.map((p) => p.pid).sort((a, b) => a - b);
    expect(pids).toEqual([1001, 1002, 1004]);
    expect(inventory.processes.find((p) => p.pid === 1000)).toBeUndefined();
    expect(inventory.processes.find((p) => p.pid === 1003)).toBeUndefined();
  });

  it("does not match sibling home prefixes like .linkshell-dev when classifying .linkshell processes", () => {
    const entries: RawProcessEntry[] = [
      {
        pid: 3001,
        ppid: 1,
        commandLine: "/usr/local/bin/node /Users/alice/.linkshell/runtime/cli/dist/cli/src/index.js host --_foreground-host",
      },
      {
        pid: 3002,
        ppid: 1,
        commandLine: "/usr/local/bin/node /Users/alice/.linkshell-dev/runtime/cli/dist/cli/src/index.js host --_foreground-host",
      },
    ];
    const classified = classifyProcesses(entries, {
      home: "/Users/alice/.linkshell",
      defaultHome: "/Users/alice/.linkshell-other",
      platform: "darwin",
      currentPid: 9999,
    });
    expect(classified.map((p) => p.pid)).toEqual([3001]);
  });
  it("protects detached macOS --menubar helpers owned by the current app ancestor chain while flagging stale ones", () => {
    expect(
      extractMenubarOwnerPid(
        "/Applications/LinkShell.app/Contents/MacOS/LinkShell --menubar /var/folders/ab/cdef/T/linkshell-menubar-77440-5bba64e0.sock --home /Users/me/.linkshell",
      ),
    ).toBe(77440);
    expect(extractMenubarOwnerPid("/Applications/LinkShell.app/Contents/MacOS/LinkShell --connect /tmp/other.sock")).toBeUndefined();

    const entries: RawProcessEntry[] = [
      // Current Electron main app (PID 77440) -> takeover CLI child (PID 77500)
      { pid: 77440, ppid: 1, commandLine: "/Applications/LinkShell.app/Contents/MacOS/LinkShell Desktop" },
      { pid: 77500, ppid: 77440, commandLine: "/Applications/LinkShell.app/Contents/MacOS/node cli.js desktop --action startup", envHome: "/Users/me/.linkshell" },
      // Detached menubar launched by current Electron app via `/usr/bin/open -n` (ppid === 1!)
      {
        pid: 77727,
        ppid: 1,
        commandLine: "/Applications/LinkShell.app/Contents/MacOS/LinkShell --menubar /var/folders/1c/abc/T/linkshell-menubar-77440-5bba64e0.sock --home /Users/me/.linkshell",
      },
      // Stale menubar left behind by an older Electron app PID (12345)
      {
        pid: 77728,
        ppid: 1,
        commandLine: "/Applications/LinkShell.app/Contents/MacOS/LinkShell --menubar /var/folders/1c/abc/T/linkshell-menubar-12345-deadbeef.sock --home /Users/me/.linkshell",
      },
    ];

    const classified = classifyProcesses(entries, {
      home: "/Users/me/.linkshell",
      defaultHome: "/Users/me/.linkshell",
      platform: "darwin",
      currentPid: 77500,
    });
    expect(classified.find((p) => p.pid === 77727)).toMatchObject({ kind: "menubar", protectedSelfOrAncestor: true });
    expect(classified.find((p) => p.pid === 77728)).toMatchObject({ kind: "menubar", protectedSelfOrAncestor: false });

    // Also respects explicit excludePids for owner PID.
    const withExcludedOwner = classifyProcesses(entries, {
      home: "/Users/me/.linkshell",
      defaultHome: "/Users/me/.linkshell",
      platform: "darwin",
      currentPid: 99999,
      excludePids: [77440],
    });
    expect(withExcludedOwner.find((p) => p.pid === 77727)).toMatchObject({ kind: "menubar", protectedSelfOrAncestor: true });
    expect(withExcludedOwner.find((p) => p.pid === 77728)).toMatchObject({ kind: "menubar", protectedSelfOrAncestor: false });
  });

  it("classifies windows-viewer, expanded macOS helper flags, bare screen-index invocations, and sibling vs orphan sidecars", () => {
    const winHome = "C:\\Users\\me\\.linkshell";
    const winEntries: RawProcessEntry[] = [
      {
        pid: 4100,
        ppid: 1,
        executablePath: "C:\\Program Files\\LinkShell\\ScreenService\\LinkShell.Screen.exe",
        commandLine: "\"C:\\Program Files\\LinkShell\\ScreenService\\LinkShell.Screen.exe\"",
      },
      {
        pid: 4101,
        ppid: 4000,
        executablePath: "C:\\Users\\me\\AppData\\Local\\Programs\\LinkShell\\LinkShell.Viewer.exe",
        commandLine: "\"C:\\Users\\me\\AppData\\Local\\Programs\\LinkShell\\LinkShell.Viewer.exe\" --parent-pid 4000",
      },
    ];
    const winClassified = classifyProcesses(winEntries, {
      home: winHome,
      defaultHome: winHome,
      platform: "win32",
      currentPid: 9999,
    });
    expect(winClassified).toHaveLength(1);
    expect(winClassified[0]).toMatchObject({
      pid: 4101,
      kind: "windows-viewer",
      bundlePath: "C:\\Users\\me\\AppData\\Local\\Programs\\LinkShell",
      protectedSelfOrAncestor: false,
    });

    const macEntries: RawProcessEntry[] = [
      // Active Electron main (PID 500) -> CLI action fallback (PID 501) + sibling sidecar (PID 502)
      { pid: 500, ppid: 1, commandLine: "/Applications/LinkShell.app/Contents/MacOS/LinkShell Desktop --fusion-connect abc" },
      { pid: 501, ppid: 500, commandLine: "/Applications/LinkShell.app/Contents/MacOS/node cli.js desktop --action prepare-update", envHome: "/Users/me/.linkshell" },
      { pid: 502, ppid: 500, commandLine: "/Applications/LinkShell.app/Contents/MacOS/node cli.js desktop-workspace --assets /app", envHome: "/Users/me/.linkshell" },
      // Orphaned sidecar (ppid 1) and foreign-Electron sidecar (ppid 888) -> MUST remain killable
      { pid: 503, ppid: 1, commandLine: "/Applications/Old.app/Contents/MacOS/node cli.js desktop-workspace --assets /old", envHome: "/Users/me/.linkshell" },
      { pid: 504, ppid: 888, commandLine: "/Applications/Old.app/Contents/MacOS/node cli.js desktop-workspace --assets /old", envHome: "/Users/me/.linkshell" },
      // Expanded macOS helper invocations
      { pid: 510, ppid: 1, commandLine: "/Applications/LinkShell.app/Contents/MacOS/LinkShell --dashboard-preview", envHome: "/Users/me/.linkshell" },
      { pid: 511, ppid: 1, commandLine: "/Applications/LinkShell.app/Contents/MacOS/LinkShell --fusion-connect machine-1", envHome: "/Users/me/.linkshell" },
      { pid: 512, ppid: 1, commandLine: "/Applications/LinkShell.app/Contents/MacOS/LinkShell --mic-status", envHome: "/Users/me/.linkshell" },
      { pid: 513, ppid: 1, commandLine: "/Applications/LinkShell.app/Contents/MacOS/LinkShell --mic-install", envHome: "/Users/me/.linkshell" },
      { pid: 514, ppid: 1, commandLine: "/Applications/LinkShell.app/Contents/MacOS/LinkShell --mic-uninstall", envHome: "/Users/me/.linkshell" },
      { pid: 515, ppid: 600, commandLine: "/Applications/LinkShell.app/Contents/MacOS/LinkShell 0", envHome: "/Users/me/.linkshell" },
      { pid: 516, ppid: 600, commandLine: "\"/Applications/LinkShell.app/Contents/MacOS/LinkShell\" 2 --dry-run", envHome: "/Users/me/.linkshell" },
      { pid: 517, ppid: 1, commandLine: "/Applications/LinkShell.app/Contents/MacOS/LinkShell --fusion-connect=machine-2", envHome: "/Users/me/.linkshell" },
    ];
    const macClassified = classifyProcesses(macEntries, {
      home: "/Users/me/.linkshell",
      defaultHome: "/Users/me/.linkshell",
      platform: "darwin",
      currentPid: 501,
    });
    // Electron main `LinkShell Desktop --fusion-connect` must NOT be misclassified as a Swift helper.
    expect(macClassified.find((p) => p.pid === 500)).toBeUndefined();
    // Sibling sidecar (ppid 500 is in ancestors of 501) is protected; orphaned & foreign sidecars are killable.
    expect(macClassified.find((p) => p.pid === 502)).toMatchObject({ kind: "sidecar", protectedSelfOrAncestor: true });
    expect(macClassified.find((p) => p.pid === 503)).toMatchObject({ kind: "sidecar", protectedSelfOrAncestor: false });
    expect(macClassified.find((p) => p.pid === 504)).toMatchObject({ kind: "sidecar", protectedSelfOrAncestor: false });
    // Every expanded macOS helper flag & bare screen-index invocation classifies as mac-helper.
    for (const helperPid of [510, 511, 512, 513, 514, 515, 516, 517]) {
      expect(macClassified.find((p) => p.pid === helperPid)).toMatchObject({
        kind: "mac-helper",
        protectedSelfOrAncestor: false,
      });
    }
    // Windows forward-slash runtime/node.exe CLI helper also classifies as node-helper.
    const slashNode = classifyProcesses(
      [
        {
          pid: 4109,
          ppid: 1,
          executablePath: "C:\\LinkShell\\runtime\\node.exe",
          commandLine: "C:/LinkShell/runtime/node.exe C:/LinkShell/runtime/cli/dist/cli/src/index.js desktop --action status",
        },
      ],
      { home: winHome, defaultHome: winHome, platform: "win32", currentPid: 9999 },
    );
    expect(slashNode).toHaveLength(1);
    expect(slashNode[0]).toMatchObject({ pid: 4109, kind: "node-helper" });

    // findStaleArtifacts detects dead macOS linkshell-input/fusion sockets alongside menubar sockets.
    const deadSock = join(tmpdir(), "linkshell-input-99999999-deadbeef.sock");
    const fakeHome = mkdtempSync(join(tmpdir(), "linkshell-stale-art-"));
    try {
      writeFileSync(deadSock, "");
      const artifacts = findStaleArtifacts(fakeHome, "darwin");
      expect(artifacts).toContain(deadSock);
    } finally {
      rmSync(deadSock, { force: true });
      rmSync(fakeHome, { recursive: true, force: true });
    }
    // Even if currentPid === 1 in a synthetic test, an orphaned sidecar with ppid === 1 must NEVER be protected.
    const orphanWithPid1 = classifyProcesses(macEntries, {
      home: "/Users/me/.linkshell",
      defaultHome: "/Users/me/.linkshell",
      platform: "darwin",
      currentPid: 1,
    });
    expect(orphanWithPid1.find((p) => p.pid === 503)).toMatchObject({ kind: "sidecar", protectedSelfOrAncestor: false });
  });
});

describe("samePhysicalPath (Windows 8.3 aliases, case variants, symlinks)", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  // A Windows volume where `C:\Users\RUNNER~1` is the 8.3 alias of `C:\Users\runneradmin`.
  const shortName: PhysicalPathFs = {
    realpath: (path) => {
      const long = path.replace(/\\+$/, "").replace(/^C:\\Users\\RUNNER~1(?=\\|$)/i, "C:\\Users\\runneradmin");
      if (!/^C:\\Users\\runneradmin\\AppData\\Local\\LinkShell$/i.test(long)) throw new Error(`ENOENT: ${path}`);
      return "C:\\Users\\runneradmin\\AppData\\Local\\LinkShell";
    },
    stat: () => ({ dev: 7n, ino: 42n }),
  };

  it("treats an 8.3 short spelling and the long spelling of one Windows bundle as the same", () => {
    const short = "C:\\Users\\RUNNER~1\\AppData\\Local\\LinkShell";
    const long = "C:\\Users\\runneradmin\\AppData\\Local\\LinkShell";
    // Lexically they differ, which is what made a recovered Host look foreign.
    expect(normalizeHomePath(short, "win32")).not.toBe(normalizeHomePath(long, "win32"));
    expect(samePhysicalPath(short, long, "win32", shortName)).toBe(true);
    expect(samePhysicalPath(`${long}\\`, short.toLowerCase(), "win32", shortName)).toBe(true);
  });

  it("still tells different Windows bundles apart", () => {
    const other: PhysicalPathFs = {
      realpath: (path) => path,
      stat: (path) => ({ dev: 7n, ino: path.includes("Other") ? 43n : 42n }),
    };
    expect(samePhysicalPath("C:\\Users\\a\\LinkShell", "C:\\Users\\a\\Other\\LinkShell", "win32", other)).toBe(false);
    // A missing path is never the same as an existing one.
    expect(samePhysicalPath("C:\\Users\\RUNNER~1\\Gone", "C:\\Users\\runneradmin\\AppData\\Local\\LinkShell", "win32", shortName)).toBe(false);
  });

  it("falls back to the resolved spellings when Windows reports no file id", () => {
    const noIds: PhysicalPathFs = { realpath: shortName.realpath, stat: () => ({ dev: 0n, ino: 0n }) };
    expect(samePhysicalPath("C:\\Users\\RUNNER~1\\AppData\\Local\\LinkShell", "C:\\Users\\runneradmin\\AppData\\Local\\LinkShell", "win32", noIds)).toBe(true);
  });

  it("compares other platforms' paths lexically without touching this filesystem", () => {
    const foreign = process.platform === "win32" ? "darwin" : "win32";
    expect(samePhysicalPath("C:\\Users\\RUNNER~1\\LinkShell", "C:\\Users\\runneradmin\\LinkShell", foreign)).toBe(false);
    expect(samePhysicalPath("C:\\Users\\A\\LinkShell", "c:\\users\\a\\LinkShell\\", "win32")).toBe(true);
  });

  it("treats a symlink or a case variant of a real directory on this machine as the same directory", () => {
    const root = mkdtempSync(join(tmpdir(), "ls-physical-"));
    dirs.push(root);
    const bundle = join(root, "LinkShell");
    const other = join(root, "Other");
    mkdirSync(bundle);
    mkdirSync(other);
    expect(samePhysicalPath(bundle, other)).toBe(false);

    const link = join(root, "LinkShell-link");
    let linked = true;
    try { symlinkSync(bundle, link, "junction"); } catch { linked = false; }
    if (linked) expect(samePhysicalPath(link, bundle)).toBe(true);

    const upper = join(root, "LINKSHELL");
    // Only a case-insensitive volume (macOS and Windows defaults) names one directory both ways.
    if (existsSync(upper)) expect(samePhysicalPath(upper, bundle)).toBe(true);
  });
});

describe("resolveShippedApp (#13 #4 version & dev-checkout guard)", () => {
  let root: string | undefined;

  afterEach(() => {
    resetShippedAppCache();
    if (root) rmSync(root, { recursive: true, force: true });
    root = undefined;
  });

  function makeFakeApp(baseDir: string, name: string, options: { bundleId?: string; version?: string; standalone?: boolean } = {}): string {
    const app = join(baseDir, name);
    mkdirSync(join(app, "Contents/MacOS"), { recursive: true });
    mkdirSync(join(app, "Contents/Resources"), { recursive: true });
    const bin = join(app, "Contents/MacOS/LinkShell");
    writeFileSync(bin, "#!/bin/sh\nexit 0\n");
    chmodSync(bin, 0o755);
    writeFileSync(
      join(app, "Contents/Info.plist"),
      `<plist><dict><key>CFBundleIdentifier</key><string>${options.bundleId ?? "com.bd.linkshell.host"}</string></dict></plist>`,
    );
    if (options.standalone !== false) {
      writeFileSync(
        join(app, "Contents/Resources/standalone.json"),
        JSON.stringify({ version: options.version ?? "0.10.135", cliVersion: options.version ?? "0.10.135" }),
      );
    }
    return app;
  }

  it("prefers explicit LINKSHELL_APP_BUNDLE first, then local dev build over /Applications/LinkShell.app", () => {
    root = mkdtempSync(join(tmpdir(), "linkshell-shipped-"));
    const explicit = makeFakeApp(root, "Explicit.app", { version: "0.10.135" });
    const devBuilt = makeFakeApp(root, "DevBuilt.app", { standalone: false });
    const appsInstalled = makeFakeApp(root, "ApplicationsLinkShell.app", { version: "0.11.0" });

    expect(
      resolveShippedApp({
        platform: "darwin",
        arch: "arm64",
        homeDir: root,
        env: { HOME: root, LINKSHELL_APP_BUNDLE: explicit },
        builtAppPath: devBuilt,
        installedCandidates: [appsInstalled],
        unpackFallback: () => "/fallback/unpacked.app",
      }),
    ).toBe(explicit);

    // Local dev checkout build/LinkShell.app MUST NOT be hijacked by /Applications/LinkShell.app.
    expect(
      resolveShippedApp({
        platform: "darwin",
        arch: "arm64",
        homeDir: root,
        env: { HOME: root },
        builtAppPath: devBuilt,
        installedCandidates: [appsInstalled],
        unpackFallback: () => "/fallback/unpacked.app",
      }),
    ).toBe(devBuilt);
  });

  it("prefers /Applications/LinkShell.app ONLY on default home with valid bundleId and version >= currentVersion", () => {
    root = mkdtempSync(join(tmpdir(), "linkshell-shipped-"));
    const appsNew = makeFakeApp(root, "New.app", { version: "0.10.136" });
    const appsOld = makeFakeApp(root, "Old.app", { version: "0.10.120" });
    const wrongBundle = makeFakeApp(root, "Impostor.app", { version: "0.11.0", bundleId: "com.other.app" });

    // Valid newer standalone app on default home -> preferred over unpacked archive fallback
    expect(
      resolveShippedApp({
        platform: "darwin",
        arch: "arm64",
        homeDir: root,
        env: { HOME: root },
        currentVersion: "0.10.135",
        builtAppPath: "",
        installedCandidates: [appsNew],
        unpackFallback: () => "/fallback/unpacked.app",
      }),
    ).toBe(appsNew);

    // Custom LINKSHELL_HOME (tests/isolated profile) -> skips /Applications/LinkShell.app
    expect(
      resolveShippedApp({
        platform: "darwin",
        arch: "arm64",
        homeDir: root,
        env: { HOME: root, LINKSHELL_HOME: join(root, "custom-home") },
        currentVersion: "0.10.135",
        builtAppPath: "",
        installedCandidates: [appsNew],
        unpackFallback: () => "/fallback/unpacked.app",
      }),
    ).toBe("/fallback/unpacked.app");

    // Older /Applications/LinkShell.app (0.10.120 < 0.10.135) -> NEVER downgrade a newer npm/brew CLI
    expect(
      resolveShippedApp({
        platform: "darwin",
        arch: "arm64",
        homeDir: root,
        env: { HOME: root },
        currentVersion: "0.10.135",
        builtAppPath: "",
        installedCandidates: [appsOld],
        unpackFallback: () => "/fallback/unpacked.app",
      }),
    ).toBe("/fallback/unpacked.app");

    // Wrong CFBundleIdentifier -> rejected
    expect(
      resolveShippedApp({
        platform: "darwin",
        arch: "arm64",
        homeDir: root,
        env: { HOME: root },
        currentVersion: "0.10.135",
        builtAppPath: "",
        installedCandidates: [wrongBundle],
        unpackFallback: () => "/fallback/unpacked.app",
      }),
    ).toBe("/fallback/unpacked.app");
  });

  it("protects same-instance Windows LinkShell.Viewer.exe via ppid or --parent-pid while flagging orphan viewers", () => {
    const home = "C:\\Users\\alice\\.linkshell";
    const entries = [
      {
        pid: 1000,
        ppid: 10,
        executablePath: "C:\\Users\\alice\\AppData\\Local\\Programs\\LinkShell\\LinkShell.exe",
        commandLine: `"C:\\Users\\alice\\AppData\\Local\\Programs\\LinkShell\\LinkShell.exe"`,
      },
      {
        // CLI/sidecar running Clean-Takeover as child of Electron (1000)
        pid: 1050,
        ppid: 1000,
        executablePath: "C:\\Users\\alice\\AppData\\Local\\Programs\\LinkShell\\runtime\\node.exe",
        commandLine: `"C:\\Users\\alice\\AppData\\Local\\Programs\\LinkShell\\runtime\\node.exe" desktop-workspace --assets dist`,
      },
      {
        // Active remote screen viewer spawned directly by Electron (1000)
        pid: 2001,
        ppid: 1000,
        executablePath: "C:\\Users\\alice\\AppData\\Local\\Programs\\LinkShell\\LinkShell.Viewer.exe",
        commandLine: `"C:\\Users\\alice\\AppData\\Local\\Programs\\LinkShell\\LinkShell.Viewer.exe" --parent-pid 1000`,
      },
      {
        // Viewer reparented (ppid=9999) whose --parent-pid still points to excluded Electron PID (1000)
        pid: 2002,
        ppid: 9999,
        executablePath: "C:\\Users\\alice\\AppData\\Local\\Programs\\LinkShell\\LinkShell.Viewer.exe",
        commandLine: `"C:\\Users\\alice\\AppData\\Local\\Programs\\LinkShell\\LinkShell.Viewer.exe" --parent-pid=1000`,
      },
      {
        // Orphan viewer from a dead Electron instance (ppid and --parent-pid are unrelated)
        pid: 2003,
        ppid: 7777,
        executablePath: "C:\\Users\\alice\\AppData\\Local\\Programs\\LinkShell\\LinkShell.Viewer.exe",
        commandLine: `"C:\\Users\\alice\\AppData\\Local\\Programs\\LinkShell\\LinkShell.Viewer.exe" --parent-pid 7777`,
      },
    ];

    const classified = classifyProcesses(entries, {
      home,
      defaultHome: home,
      platform: "win32",
      currentPid: 1050,
    });
    const byPid = new Map(classified.map((p) => [p.pid, p]));
    expect(byPid.get(2001)?.kind).toBe("windows-viewer");
    expect(byPid.get(2001)?.protectedSelfOrAncestor).toBe(true);
    expect(byPid.get(2002)?.kind).toBe("windows-viewer");
    expect(byPid.get(2002)?.protectedSelfOrAncestor).toBe(true);
    expect(byPid.get(2003)?.kind).toBe("windows-viewer");
    expect(byPid.get(2003)?.protectedSelfOrAncestor).toBe(false);
  });

  it("attributes a rogue host holding run/host.lock to its custom LINKSHELL_HOME even when host.pid and envHome are missing", async () => {
    const customHome = mkdtempSync(join(tmpdir(), "ls-lock-inv-"));
    try {
      mkdirSync(join(customHome, "run"), { recursive: true });
      writeFileSync(join(customHome, "run", "host.lock"), JSON.stringify({ pid: 4444, startedAt: Date.now() }));
      const inventory = await inspectProcessInventory({
        home: customHome,
        defaultHome: "/Users/alice/.linkshell",
        platform: "darwin",
        currentPid: 9999,
        enumerate: async () => [
          {
            pid: 4444,
            ppid: 1,
            commandLine: "/Applications/LinkShell.app/Contents/MacOS/node /Applications/LinkShell.app/Contents/Resources/runtime/cli/dist/cli/src/index.js host --_foreground-host",
          },
        ],
        readProcessEnvHome: async () => new Map(),
      });
      expect(inventory.processes.map((p) => p.pid)).toEqual([4444]);
      expect(inventory.processes[0]).toMatchObject({ kind: "host", explicitHome: true, protectedSelfOrAncestor: false });
    } finally {
      rmSync(customHome, { recursive: true, force: true });
    }
  });

  it("classifies renamed macOS LinkShell app bundles and --watch-update helpers while excluding Electron Desktop", () => {
    const home = "/Users/me/.linkshell";
    const entries: RawProcessEntry[] = [
      {
        pid: 601,
        ppid: 1,
        commandLine: "/Applications/LinkShell 2.app/Contents/MacOS/LinkShell Desktop",
        envHome: home,
      },
      {
        pid: 602,
        ppid: 1,
        commandLine: "/Applications/LinkShell 2.app/Contents/MacOS/LinkShell --connect /tmp/linkshell-input-100.sock --home /Users/me/.linkshell",
        envHome: home,
      },
      {
        pid: 603,
        ppid: 1,
        commandLine: "/Applications/LinkShell.app/Contents/MacOS/LinkShell --watch-update 999 --home /Users/me/.linkshell",
        envHome: home,
      },
      {
        pid: 604,
        ppid: 1,
        commandLine: "/Applications/LinkShell 2.app/Contents/MacOS/LinkShell --menubar /tmp/linkshell-menubar-601-abcd.sock --home /Users/me/.linkshell",
        envHome: home,
      },
    ];
    const classified = classifyProcesses(entries, { home, defaultHome: home, platform: "darwin", currentPid: 9999 });
    const byPid = new Map(classified.map((p) => [p.pid, p]));
    expect(byPid.has(601)).toBe(false);
    expect(byPid.get(602)?.kind).toBe("mac-helper");
    expect(byPid.get(603)?.kind).toBe("mac-helper");
    expect(byPid.get(604)?.kind).toBe("menubar");
  });
});
