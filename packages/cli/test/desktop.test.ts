import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { desktopSnapshot, runDesktop } from "../src/commands/desktop.js";
import { runDesktopSidecarAction } from "../src/commands/desktop-actions.js";
import {
  ensureHostRunning,
  followAccountGateway,
  joinGatewayAfterLogin,
  readHostConfig,
  resolveHostMode,
  restartHost,
  startHost,
  stopHost,
  withRunningHost,
} from "../src/commands/host.js";
import { loadAuth } from "../src/auth.js";
import { runLogin } from "../src/commands/login.js";
import { loginWithOAuth, loginWithPassword, openInBrowser } from "../src/commands/sign-in.js";
import { isHostStarting, readPid, stopDaemonAndWait } from "../src/utils/daemon.js";
import { cachedMembership, refreshMembership } from "../src/pro-membership.js";
import { Readable } from "node:stream";

vi.mock("../src/auth.js", () => ({ loadAuth: vi.fn() }));
vi.mock("../src/pro-membership.js", () => ({ cachedMembership: vi.fn(), refreshMembership: vi.fn() }));
vi.mock("../src/commands/login.js", () => ({ runLogin: vi.fn() }));
vi.mock("../src/commands/sign-in.js", () => ({ loginWithPassword: vi.fn(), loginWithOAuth: vi.fn(), openInBrowser: vi.fn(), OAUTH_PROVIDERS: ["github", "google"] }));
vi.mock("../src/commands/host.js", () => ({
  followAccountGateway: vi.fn(),
  joinGatewayAfterLogin: vi.fn(),
  refreshGateway: vi.fn(),
  readHostConfig: vi.fn(() => ({})),
  writeHostConfig: vi.fn(),
  ensureHostRunning: vi.fn(),
  startHost: vi.fn(),
  stopHost: vi.fn(),
  restartHost: vi.fn(),
  resolveHostMode: vi.fn(),
  setHostMode: vi.fn(),
  normalizeHostMode: (v: unknown) => (v === "app" || v === "service" ? v : undefined),
  withRunningHost: vi.fn(),
  silenceSqliteWarning: vi.fn(),
}));
const mockHome = vi.hoisted(() => ({ dir: "/isolated" }));
vi.mock("../src/utils/daemon.js", () => ({
  linkshellDir: () => mockHome.dir,
  ensurePrivateDir: (dir: string) => mkdirSync(dir, { recursive: true }),
  readPid: vi.fn(),
  readHostOwner: vi.fn(),
  readHostLaunch: () => ({}),
  stopDaemonAndWait: vi.fn(),
  isHostStarting: vi.fn(() => false),
}));
beforeEach(() => {
  vi.resetAllMocks(); process.exitCode = 0; mockHome.dir = "/isolated";
  vi.mocked(cachedMembership).mockReturnValue({ plan: "unknown", planExpiresAt: null });
  vi.mocked(resolveHostMode).mockResolvedValue({ hostMode: "app", serviceInstalled: false, serviceRunning: false });
  vi.mocked(isHostStarting).mockReturnValue(false);
  vi.mocked(startHost).mockResolvedValue({ managed: false, socket: "/isolated/run/host.sock" });
  vi.mocked(stopHost).mockResolvedValue({ stopped: true, managed: false });
  vi.mocked(restartHost).mockResolvedValue({ managed: false, socket: "/isolated/run/host.sock" });
});
afterEach(() => { vi.restoreAllMocks(); process.exitCode = 0; });

describe("native desktop snapshots", () => {
  it("adds a bounded QR matrix for native pairing without changing the normal offer", async () => {
    const offer = { code: "123456", link: "linkshell://pair?test", expiresAt: 1234, gateway: "wss://self.example" };
    const call = vi.fn().mockResolvedValueOnce({ status: "online" }).mockResolvedValueOnce(offer);
    vi.mocked(withRunningHost).mockImplementation(async use => use({ call } as never));
    const out = vi.spyOn(process.stdout, "write").mockReturnValue(true);
    await runDesktop("1.0.0", "pair-qr");
    const result = JSON.parse(String(out.mock.calls[0][0]));
    expect(result).toMatchObject(offer);
    expect(result.qr.length).toBeGreaterThanOrEqual(21);
    expect(result.qr.length).toBeLessThanOrEqual(177);
    expect(result.qr.every((row: unknown[]) => row.length === result.qr.length && row.every(cell => typeof cell === "boolean"))).toBe(true);
    expect(runLogin).not.toHaveBeenCalled();
  });
  it("generates pairing without requiring account login", async () => {
    const offer = { code: "123456", link: "linkshell://pair?test", expiresAt: 1234, gateway: "wss://self.example" };
    const call = vi.fn().mockResolvedValueOnce({ status: "online" }).mockResolvedValueOnce(offer);
    vi.mocked(withRunningHost).mockImplementation(async use => use({ call } as never));
    const out = vi.spyOn(process.stdout, "write").mockReturnValue(true);
    await runDesktop("1.0.0", "pair");
    expect(call).toHaveBeenCalledWith("pairing.start", {}, 20_000);
    expect(JSON.parse(String(out.mock.calls[0][0]))).toEqual(offer);
    expect(runLogin).not.toHaveBeenCalled();
  });
  it("explains the gateway prerequisite without starting pairing offline", async () => {
    const call = vi.fn().mockResolvedValue({ status: "off" });
    vi.mocked(withRunningHost).mockImplementation(async use => use({ call } as never));
    const out = vi.spyOn(process.stdout, "write").mockReturnValue(true);
    await runDesktop("1.0.0", "pair");
    expect(call).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(out.mock.calls[0][0])).error).toContain("自建网关");
    expect(process.exitCode).toBe(1);
  });
  it("fetches filtered usage without starting or restarting services", async () => {
    const call = vi.fn().mockResolvedValue({ totals: { totalTokens: 123 } });
    vi.mocked(withRunningHost).mockImplementation(async use => use({ call } as never));
    const out = vi.spyOn(process.stdout, "write").mockReturnValue(true);
    await runDesktop("1.0.0", "usage-30-claude");
    expect(call).toHaveBeenCalledWith("usage.summary", { days: 30, agent: "claude" }, 120_000);
    expect(JSON.parse(String(out.mock.calls[0][0]))).toEqual({ totals: { totalTokens: 123 } });
    expect(ensureHostRunning).not.toHaveBeenCalled();
  });
  it("passes custom agent IDs through the desktop usage action", async () => {
    const call = vi.fn().mockResolvedValue({ totals: { totalTokens: 7 } });
    vi.mocked(withRunningHost).mockImplementation(async use => use({ call } as never));
    vi.spyOn(process.stdout, "write").mockReturnValue(true);
    await runDesktop("1.0.0", "usage-7-custom-acp");
    expect(call).toHaveBeenCalledWith("usage.summary", { days: 7, agent: "custom-acp" }, 120_000);
  });
  it("rejects invalid usage filters before making an RPC call", async () => {
    vi.spyOn(process.stdout, "write").mockReturnValue(true);
    await runDesktop("1.0.0", "usage-999-all");
    expect(withRunningHost).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
  });
  it("includes account identity while keeping credentials out of the UI snapshot", async () => {
    vi.mocked(loadAuth).mockReturnValue({ userId: "u1", email: "me@example.com", accessToken: "secret-access", refreshToken: "secret-refresh", expiresAt: 1 });
    const snapshot = await desktopSnapshot("1.0.0");
    expect(snapshot.account).toEqual({ state: "signed-in", userId: "u1", email: "me@example.com", plan: "unknown", planExpiresAt: null });
    expect(JSON.stringify(snapshot)).not.toContain("secret-");
    expect(refreshMembership).not.toHaveBeenCalled();
  });
  it("no longer accepts activation codes: membership is bought on itool.tech", async () => {
    const out = vi.spyOn(process.stdout, "write").mockReturnValue(true);
    await runDesktop("1.0.0", "redeem-pro", Readable.from(['{"code":"activation-secret","userId":"u1"}']));
    expect(String(out.mock.calls[0]?.[0])).not.toContain("activation-secret");
    expect(process.exitCode).toBe(1);
  });
  it("refreshes membership only through the explicit account action", async () => {
    vi.spyOn(process.stdout, "write").mockReturnValue(true);
    vi.mocked(refreshMembership).mockResolvedValue({ plan: "pro", planExpiresAt: null });
    await runDesktop("1.0.0", "account-refresh");
    expect(refreshMembership).toHaveBeenCalledTimes(1);
    expect(ensureHostRunning).not.toHaveBeenCalled();
    // A Pro account's computer joins the official gateway without the user finding a button.
    expect(followAccountGateway).toHaveBeenCalledWith("pro");
  });
  it("does not connect the gateway when login times out", async () => {
    vi.mocked(runLogin).mockResolvedValue(null);
    const out = vi.spyOn(process.stdout, "write").mockReturnValue(true);
    await runDesktop("1.0.0", "login");
    expect(joinGatewayAfterLogin).not.toHaveBeenCalled();
    expect(JSON.parse(String(out.mock.calls[0][0])).error).toContain("登录未完成");
  });
  it("applies the verified account to the running gateway after login", async () => {
    vi.mocked(runLogin).mockResolvedValue({ success: true, plan: "pro", email: "me@example.com", userId: "u1", accessToken: "secret" });
    const out = vi.spyOn(process.stdout, "write").mockReturnValue(true);
    await runDesktop("1.0.0", "login");
    expect(joinGatewayAfterLogin).toHaveBeenCalledWith("pro");
    expect(String(out.mock.calls[0][0])).not.toContain("secret");
  });
  it("signs in with the email and password given on stdin, and never prints them", async () => {
    vi.mocked(loginWithPassword).mockResolvedValue({ success: true, plan: "free", email: "me@example.com", userId: "u1", accessToken: "secret" });
    const out = vi.spyOn(process.stdout, "write").mockReturnValue(true);
    await runDesktop("1.0.0", "login-password", Readable.from([JSON.stringify({ email: "me@example.com", password: "hunter2-secret" })]));
    expect(loginWithPassword).toHaveBeenCalledWith({ email: "me@example.com", password: "hunter2-secret" });
    expect(joinGatewayAfterLogin).toHaveBeenCalledWith("free");
    expect(out.mock.calls.join("")).not.toMatch(/hunter2|secret/);
    vi.mocked(loginWithPassword).mockClear();
    out.mockClear();
    await runDesktop("1.0.0", "login-password", Readable.from(['{"email":"me@example.com"}']));
    expect(loginWithPassword).not.toHaveBeenCalled();
    expect(JSON.parse(String(out.mock.calls[0]![0])).error).toBe("请输入邮箱和密码。");
    expect(process.exitCode).toBe(1);
  });
  it("prints the provider's link before the result of a GitHub or Google sign-in", async () => {
    vi.mocked(loginWithOAuth).mockImplementation(async ({ open }) => {
      await open?.("https://api.itool.tech/auth/v1/authorize?provider=google");
      return { success: true, plan: "pro", email: "me@example.com", userId: "u1", accessToken: "secret" };
    });
    vi.mocked(withRunningHost).mockResolvedValue(undefined);
    const out = vi.spyOn(process.stdout, "write").mockReturnValue(true);
    await runDesktop("1.0.0", "login-oauth", Readable.from([]), { provider: "google" });
    const lines = out.mock.calls.map(([chunk]) => JSON.parse(String(chunk)));
    expect(lines[0]).toEqual({ event: "authorize", provider: "google", url: "https://api.itool.tech/auth/v1/authorize?provider=google" });
    expect(lines.at(-1)).toMatchObject({ schema: 1, status: "stopped" });
    expect(openInBrowser).toHaveBeenCalledWith("https://api.itool.tech/auth/v1/authorize?provider=google");
    expect(joinGatewayAfterLogin).toHaveBeenCalledWith("pro");
    out.mockClear();
    await runDesktop("1.0.0", "login-oauth", Readable.from([]), { provider: "gitlab" });
    expect(JSON.parse(String(out.mock.calls[0]![0])).error).toBe("不支持的登录方式");
  });
  it("does not start a stopped host or invent healthy sections", async () => {
    vi.mocked(withRunningHost).mockResolvedValue(undefined);
    vi.mocked(readPid).mockReturnValue(null);
    const value = await desktopSnapshot("1.0.0");
    expect(value.status).toBe("stopped");
    expect(value).not.toHaveProperty("gateway");
    expect(ensureHostRunning).not.toHaveBeenCalled();
  });
  it("distinguishes a live but unreachable process", async () => {
    vi.mocked(withRunningHost).mockResolvedValue(undefined);
    vi.mocked(readPid).mockReturnValue(123);
    expect((await desktopSnapshot("1.0.0")).status).toBe("unreachable");
  });
  it("preserves pagination so the UI cannot claim a complete session count", async () => {
    const call = vi.fn(async (method: string) => method === "machine.info" ? { hostVersion: "1.0.0" } : method === "gateway.status" ? { status: "off", devices: [] } : { sessions: [{ id: "running" }], nextBefore: 5 });
    vi.mocked(withRunningHost).mockImplementation(async (use) => use({ call } as never));
    const value = await desktopSnapshot("1.0.0");
    expect(value).toMatchObject({ status: "running", hasMoreSessions: true, sessions: [{ id: "running" }], gateway: { status: "off" } });
    expect(call).not.toHaveBeenCalledWith("screen.access", expect.anything(), expect.anything());
  });
  it("omits sessions when includeSessions is false and performs combined startup in one pass", async () => {
    const call = vi.fn(async (method: string) =>
      method === "machine.info" ? { hostVersion: "1.0.0" }
        : method === "gateway.status" ? { status: "off", devices: [] }
          : method === "access.status" ? { password: true }
            : { sessions: [] },
    );
    vi.mocked(readPid).mockReturnValue(null);
    vi.mocked(withRunningHost)
      .mockResolvedValueOnce(undefined)
      .mockImplementationOnce(async (use) => use({ call } as never));
    const out = vi.spyOn(process.stdout, "write").mockReturnValue(true);
    await runDesktop("1.0.0", "startup");
    expect(startHost).toHaveBeenCalledTimes(1);
    const snapshot = JSON.parse(String(out.mock.calls[0]![0]));
    expect(snapshot).toMatchObject({ status: "running", access: { password: true }, hostMode: "app", serviceInstalled: false, serviceRunning: false });
    expect(snapshot).not.toHaveProperty("sessions");
    expect(call).not.toHaveBeenCalledWith("sessions.list", expect.anything(), expect.anything());
    expect(call).not.toHaveBeenCalledWith("screen.access", expect.anything(), expect.anything());
  });
  it("startup hands the host the login shell environment the sidecar is reading, and asks no service manager for a chosen mode", async () => {
    vi.mocked(readPid).mockReturnValue(null);
    vi.mocked(withRunningHost).mockResolvedValue(undefined);
    vi.mocked(readHostConfig).mockReturnValue({ hostMode: "app" });
    // Not awaited: the host starts at once and takes the environment when it is read.
    const loginShellEnv = new Promise<NodeJS.ProcessEnv | undefined>(() => {});
    await runDesktopSidecarAction("1.0.0", "startup", {}, { loginShellEnv });
    expect(startHost).toHaveBeenCalledWith(undefined, { loginShellEnv });
    expect(resolveHostMode).not.toHaveBeenCalled();

    vi.mocked(startHost).mockClear();
    await runDesktopSidecarAction("1.0.0", "startup");
    expect(startHost).toHaveBeenCalledWith(undefined, { loginShellEnv: undefined });
  });
  it("startup leaves an unreachable host untouched instead of spawning a second daemon", async () => {
    vi.mocked(withRunningHost).mockResolvedValue(undefined);
    vi.mocked(readPid).mockReturnValue(456);
    const out = vi.spyOn(process.stdout, "write").mockReturnValue(true);
    await runDesktop("1.0.0", "startup");
    expect(startHost).not.toHaveBeenCalled();
    expect(JSON.parse(String(out.mock.calls[0]![0]))).toMatchObject({ status: "unreachable" });
  });
  it("reports starting status during cold-boot window instead of unreachable", async () => {
    vi.mocked(withRunningHost).mockResolvedValue(undefined);
    vi.mocked(readPid).mockReturnValue(456);
    vi.mocked(isHostStarting).mockReturnValue(true);
    const snapshot = await desktopSnapshot("1.0.0");
    expect(snapshot).toMatchObject({ status: "starting", hostMode: "app", serviceInstalled: false, serviceRunning: false });
  });
  it("routes start/stop/restart through OS-service-aware host controls and never raw stopDaemonAndWait", async () => {
    vi.spyOn(process.stdout, "write").mockReturnValue(true);
    await runDesktop("1.0.0", "start");
    await runDesktop("1.0.0", "stop");
    await runDesktop("1.0.0", "restart");
    expect(startHost).toHaveBeenCalledTimes(1);
    expect(stopHost).toHaveBeenCalledTimes(1);
    expect(restartHost).toHaveBeenCalledTimes(1);
    expect(stopDaemonAndWait).not.toHaveBeenCalled();
  });
  it("honors hostMode on quit-host (preserves 24/7 service host, stops app host) and supports explicit quit-all", async () => {
    const out = vi.spyOn(process.stdout, "write").mockReturnValue(true);
    // In service mode, quit-host preserves the 24/7 Host!
    vi.mocked(resolveHostMode).mockResolvedValue({ hostMode: "service", serviceInstalled: true, serviceRunning: true });
    await runDesktop("1.0.0", "quit-host");
    expect(stopHost).not.toHaveBeenCalled();
    expect(JSON.parse(String(out.mock.calls[0]![0]))).toMatchObject({ status: "running", hostMode: "service", keptRunning: true });

    // Explicit quit-all stops the supervised service host too
    out.mockClear();
    vi.mocked(readPid).mockReturnValue(null);
    vi.mocked(withRunningHost).mockResolvedValue(undefined);
    await runDesktop("1.0.0", "quit-all");
    expect(stopHost).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(out.mock.calls[0]![0]))).toMatchObject({ status: "stopped", hostMode: "service" });

    // In app mode, quit-host stops the host
    out.mockClear();
    vi.mocked(stopHost).mockClear();
    vi.mocked(resolveHostMode).mockResolvedValue({ hostMode: "app", serviceInstalled: false, serviceRunning: false });
    await runDesktop("1.0.0", "quit-host");
    expect(stopHost).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(out.mock.calls[0]![0]))).toMatchObject({ status: "stopped", hostMode: "app" });
  });
  it("sweeps lingering killable helpers during quit-host (app mode) and quit-all", async () => {
    const tempHome = mkdtempSync(join(tmpdir(), "linkshell-quit-sweep-"));
    mockHome.dir = tempHome;
    try {
      vi.mocked(readPid).mockReturnValue(null);
      vi.mocked(withRunningHost).mockResolvedValue(undefined);
      let helpers = [
        {
          pid: 7001,
          ppid: 1,
          kind: "mac-helper" as const,
          commandLine: "/Applications/LinkShell.app/Contents/MacOS/LinkShell --desktop-media",
          home: tempHome,
          explicitHome: true,
          isUnpackedBundle: false,
          protectedSelfOrAncestor: false,
        },
        {
          pid: 7002,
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

      const result = await runDesktopSidecarAction("2.0.0", "quit-all", {}, {
        takeoverDeps: {
          inspectInventory: async () => ({
            home: tempHome,
            platform: "darwin",
            currentPid: process.pid,
            ancestorPids: [process.pid],
            processes: helpers,
            legacyArtifacts: [],
          }),
          queryLiveHost: async () => undefined,
          sendShutdownRpc: async () => {},
          resolveMode: async () => ({ hostMode: "app", serviceInstalled: false, serviceRunning: false }),
          readHostPid: () => null,
          signalProcess: async (pid, signal) => {
            signals.push({ pid, signal });
            helpers = helpers.filter((p) => p.pid !== pid);
          },
          reapHostOrphans: async () => {
            reaped += 1;
            return 1;
          },
          sleep: async () => {},
        },
      });
      expect(result).toEqual({ kind: "json", payload: { status: "stopped", hostMode: "app" } });
      expect(signals.map((s) => s.pid).sort()).toEqual([7001, 7002]);
      expect(reaped).toBe(1);
    } finally {
      rmSync(tempHome, { recursive: true, force: true });
    }
  });
  it("reports a failed query as unknown instead of reusing a green snapshot", async () => {
    vi.mocked(withRunningHost).mockRejectedValue(new Error("RPC disconnected"));
    const out = vi.spyOn(process.stdout, "write").mockReturnValue(true);
    await runDesktop("1.0.0", "snapshot");
    expect(JSON.parse(String(out.mock.calls[0][0]))).toMatchObject({ status: "unknown", error: "RPC disconnected" });
    expect(process.exitCode).toBe(1);
  });
  it("rejects unrecognized actions before mutating service state", async () => {
    vi.spyOn(process.stdout, "write").mockReturnValue(true);
    await runDesktop("1.0.0", "delete");
    expect(stopDaemonAndWait).not.toHaveBeenCalled();
    expect(ensureHostRunning).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
  });
});

describe("the gateway the window chose", () => {
  it("keeps off and an address of one's own, and refuses what isn't a gateway", async () => {
    const { gatewayChoice } = await import("../src/commands/desktop.js");
    expect(gatewayChoice("off")).toBe("off");
    expect(gatewayChoice(" wss://gw.example.com/ ")).toBe("wss://gw.example.com");
    expect(gatewayChoice("https://gw.example.com:8787")).toBe("https://gw.example.com:8787");
    expect(gatewayChoice("ws://192.168.1.5:8787")).toBe("ws://192.168.1.5:8787");
    expect(() => gatewayChoice("")).toThrow("请输入网关地址");
    expect(() => gatewayChoice("gw.example.com")).toThrow("格式不正确");
    expect(() => gatewayChoice("ftp://gw.example.com")).toThrow("wss://");
    expect(() => gatewayChoice("wss://me:secret@gw.example.com")).toThrow("用户名或密码");
  });
});
