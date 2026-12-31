import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { GatewayStatus } from "@linkshell/wire";
import {
  checkRemoteUpgrade,
  compareVersions,
  detectUpgradeChannel,
  getRemoteUpgradeStatus,
  readRemoteUpgradeRecord,
  remoteUpgradeLogPath,
  sanitizeUpgradeLogLine,
  startRemoteUpgrade,
  writeRemoteUpgradeRecord,
} from "../src/commands/remote-upgrade.js";
import { inferNpmInstallPrefix } from "../src/commands/upgrade.js";

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()!();
});

function tempHome(): string {
  const dir = mkdtempSync(join(tmpdir(), "ls-remote-upgrade-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const onlineGateway: GatewayStatus = {
  status: "online",
  url: "wss://gateway.itool.tech",
  machine: { id: "machine-key-1" },
  account: { userId: "user-1", email: "user@example.com" },
  devices: [{ id: "phone-1", name: "iPhone", pairedAt: 1 }],
};

describe("remote machine upgrade (auth-safe)", () => {
  it("compares semver versions and detects install channels accurately", () => {
    expect(compareVersions("0.10.180", "0.10.179")).toBe(1);
    expect(compareVersions("0.10.179", "0.10.179")).toBe(0);
    expect(compareVersions("0.10.178", "0.10.179")).toBe(-1);
    expect(compareVersions("1.0.0", "1.0.0-beta.1")).toBe(1);

    expect(detectUpgradeChannel({ entryPath: "/opt/homebrew/Cellar/linkshell/0.10.179/bin/linkshell", standaloneApp: undefined }).channel).toBe("brew");
    expect(detectUpgradeChannel({ entryPath: "/usr/local/lib/node_modules/linkshell-cli/dist/cli/src/index.js", standaloneApp: undefined }).channel).toBe("npm");
    expect(detectUpgradeChannel({ entryPath: "/Users/me/repo/packages/cli/src/index.ts", standaloneApp: undefined }).channel).toBe("dev");
    expect(detectUpgradeChannel({ entryPath: "/Applications/LinkShell.app/Contents/Resources/runtime/cli/dist/cli/src/index.js", platform: "darwin", standaloneApp: "/Applications/LinkShell.app" }).channel).toBe("standalone-mac");
    expect(detectUpgradeChannel({ entryPath: "C:\\Program Files\\LinkShell\\runtime\\cli\\dist\\cli\\src\\index.js", platform: "win32", standaloneApp: "C:\\Program Files\\LinkShell" }).channel).toBe("standalone-win");

    // Linux servers installed via install.sh into ~/.npm-global must upgrade in-place without EACCES.
    expect(inferNpmInstallPrefix("/home/cindy/.npm-global/lib/node_modules/linkshell-cli/dist/cli/src/index.js")).toBe("/home/cindy/.npm-global");
    expect(inferNpmInstallPrefix("C:\\Users\\me\\AppData\\Roaming\\npm\\node_modules\\linkshell-cli\\dist\\cli\\src\\index.js")).toBe("C:/Users/me/AppData/Roaming/npm");
    expect(inferNpmInstallPrefix("/Users/me/repo/packages/cli/src/index.ts")).toBeUndefined();
  });

  it("refuses to start upgrade when local auth.json cannot be verified so login state is never dropped", async () => {
    const home = tempHome();
    const spawnUpgrade = vi.fn();
    await expect(
      startRemoteUpgrade(
        { home, currentVersion: "0.10.178", activeTurns: 0, gateway: onlineGateway },
        {
          entryPath: "/usr/local/lib/node_modules/linkshell-cli/dist/cli/src/index.js",
          standaloneApp: undefined,
          fetchLatest: async () => "0.10.179",
          captureAccount: async () => {
            throw new Error("更新已暂停：无法确认当前在线账号的本地登录凭据，未停止原 Host");
          },
          spawnUpgrade,
        },
      ),
    ).rejects.toThrow("无法确认当前在线账号的本地登录凭据");
    expect(spawnUpgrade).not.toHaveBeenCalled();
    expect(readRemoteUpgradeRecord(home)).toBeUndefined();
  });

  it("guards active running turns unless force=true is explicitly confirmed", async () => {
    const home = tempHome();
    const spawnUpgrade = vi.fn();
    const captureAccount = vi.fn(async () => ({ userId: "user-1", gatewayOnline: true }));
    const deps = {
      entryPath: "/usr/local/lib/node_modules/linkshell-cli/dist/cli/src/index.js",
      standaloneApp: undefined,
      fetchLatest: async () => "0.10.179",
      captureAccount,
      spawnUpgrade,
    };

    await expect(
      startRemoteUpgrade(
        { home, currentVersion: "0.10.178", activeTurns: 2, gateway: onlineGateway },
        deps,
      ),
    ).rejects.toThrow("正在运行的对话");
    expect(spawnUpgrade).not.toHaveBeenCalled();

    const started = await startRemoteUpgrade(
      { home, currentVersion: "0.10.178", activeTurns: 2, gateway: onlineGateway, force: true },
      deps,
    );
    expect(started.state).toBe("running");
    expect(started.targetVersion).toBe("0.10.179");
    expect(started.preservesAuth).toBe(true);
    expect(captureAccount).toHaveBeenCalledTimes(1);
    expect(spawnUpgrade).toHaveBeenCalledTimes(1);
    expect(readRemoteUpgradeRecord(home)?.state).toBe("running");

    // Idempotent while running: does not spawn a second upgrade process.
    const repeat = await startRemoteUpgrade(
      { home, currentVersion: "0.10.178", activeTurns: 0, gateway: onlineGateway },
      deps,
    );
    expect(repeat.state).toBe("running");
    expect(spawnUpgrade).toHaveBeenCalledTimes(1);

    // Once the host reconnects on v0.10.179, check promotes the record to succeeded.
    const afterReconnect = await checkRemoteUpgrade(
      { home, currentVersion: "0.10.179", activeTurns: 0, gateway: onlineGateway },
      deps,
    );
    expect(afterReconnect.state).toBe("succeeded");
    expect(afterReconnect.updateAvailable).toBe(false);
  });

  it("reports interactive mode for standalone macOS and unsupported for Windows standalone / dev", async () => {
    const home = tempHome();
    const macCheck = await checkRemoteUpgrade(
      { home, currentVersion: "0.10.178", activeTurns: 0, gateway: onlineGateway },
      {
        entryPath: "/Applications/LinkShell.app/Contents/Resources/runtime/cli/dist/cli/src/index.js",
        platform: "darwin",
        standaloneApp: "/Applications/LinkShell.app",
        fetchLatest: async () => "0.10.179",
      },
    );
    expect(macCheck.supported).toBe(true);
    expect(macCheck.mode).toBe("interactive");
    expect(macCheck.updateAvailable).toBe(true);

    const macSpawn = vi.fn();
    const macStarted = await startRemoteUpgrade(
      { home, currentVersion: "0.10.178", activeTurns: 0, gateway: onlineGateway },
      {
        entryPath: "/Applications/LinkShell.app/Contents/Resources/runtime/cli/dist/cli/src/index.js",
        platform: "darwin",
        standaloneApp: "/Applications/LinkShell.app",
        fetchLatest: async () => "0.10.179",
        captureAccount: async () => ({ userId: "user-1", gatewayOnline: true }),
        spawnUpgrade: macSpawn,
      },
    );
    expect(macStarted.state).toBe("idle");
    expect(macSpawn).toHaveBeenCalledTimes(1);
    expect(readRemoteUpgradeRecord(home)).toBeUndefined();

    const winCheck = await checkRemoteUpgrade(
      { home, currentVersion: "0.10.178", activeTurns: 0, gateway: onlineGateway },
      {
        entryPath: "C:\\Program Files\\LinkShell\\runtime\\cli\\dist\\cli\\src\\index.js",
        platform: "win32",
        standaloneApp: "C:\\Program Files\\LinkShell",
        fetchLatest: async () => "0.10.179",
      },
    );
    expect(winCheck.supported).toBe(false);
    expect(winCheck.mode).toBe("unsupported");
  });

  it("serves zero-network live progress status, merges sanitized log tails, and detects crashed updater PIDs", async () => {
    const home = tempHome();
    const fetchLatest = vi.fn(async () => "0.10.185");
    const startedAt = 1_000_000;
    let nowMs = startedAt;

    writeRemoteUpgradeRecord(home, {
      state: "running",
      channel: "npm",
      fromVersion: "0.10.181",
      targetVersion: "0.10.182",
      phase: "installing",
      progress: 42,
      pid: 987654,
      startedAt,
      updatedAt: startedAt + 2_000,
      message: "正在通过 npm 下载并安装 v0.10.182…",
    });
    writeFileSync(
      remoteUpgradeLogPath(home),
      "\x1b[32madded 4 packages in 6s\x1b[0m\nBearer secret-token-123\n⠋\n",
      "utf8",
    );

    const status = await getRemoteUpgradeStatus(
      { home, currentVersion: "0.10.181", activeTurns: 0, gateway: onlineGateway },
      {
        entryPath: "/usr/local/lib/node_modules/linkshell-cli/dist/cli/src/index.js",
        standaloneApp: undefined,
        fetchLatest,
        isPidAlive: () => true,
        now: () => nowMs,
      },
    );
    expect(fetchLatest).not.toHaveBeenCalled();
    expect(status.state).toBe("running");
    expect(status.phase).toBe("installing");
    expect(status.progress).toBe(42);
    expect(status.logTail).toEqual(["added 4 packages in 6s", "Bearer [REDACTED]"]);
    expect(status.detail).toBe("Bearer [REDACTED]");

    expect(sanitizeUpgradeLogLine("   ⠋   ")).toBeUndefined();
    expect(sanitizeUpgradeLogLine("\x1b[31mnpm ERR! EACCES\x1b[0m")).toBe("npm ERR! EACCES");

    // Once the detached updater PID dies without upgrading the host and grace elapses, surface failure immediately.
    nowMs = startedAt + 20_000;
    writeFileSync(remoteUpgradeLogPath(home), "npm ERR! code EACCES\n", "utf8");
    const afterCrash = await getRemoteUpgradeStatus(
      { home, currentVersion: "0.10.181", activeTurns: 0, gateway: onlineGateway },
      {
        entryPath: "/usr/local/lib/node_modules/linkshell-cli/dist/cli/src/index.js",
        standaloneApp: undefined,
        fetchLatest,
        isPidAlive: () => false,
        now: () => nowMs,
      },
    );
    expect(afterCrash.state).toBe("failed");
    expect(afterCrash.phase).toBe("failed");
    expect(afterCrash.message).toContain("EACCES");
    expect(readRemoteUpgradeRecord(home)?.state).toBe("failed");
  });
});
