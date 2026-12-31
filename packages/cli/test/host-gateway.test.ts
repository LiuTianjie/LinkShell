import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/auth.js", () => ({ isLoggedIn: vi.fn(() => false), getValidToken: vi.fn(async () => null), loadAuth: vi.fn(() => null) }));
const auth = await import("../src/auth.js");
const {
  OFFICIAL_GATEWAY,
  configureLanGateway,
  ensureLanGateway,
  describeGateway,
  describePowerAndKeepAwake,
  findLanIpv4,
  parseKeepAwakeOption,
  parseLanOption,
  readHostConfig,
  resolveGateway,
  sameGateway,
  writeHostConfig,
} = await import("../src/commands/host.js");

describe("host gateway choice", () => {
  let home: string;
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "lsh-gwcfg-"));
    delete process.env.LINKSHELL_GATEWAY;
    vi.mocked(auth.isLoggedIn).mockReturnValue(false);
  });
  afterEach(() => {
    delete process.env.LINKSHELL_GATEWAY;
    rmSync(home, { recursive: true, force: true });
  });

  it("uses no gateway when logged out and nothing is chosen", () => {
    expect(resolveGateway(home)).toBeUndefined();
  });

  it("uses the official gateway once logged in", () => {
    vi.mocked(auth.isLoggedIn).mockReturnValue(true);
    expect(resolveGateway(home)).toBe(OFFICIAL_GATEWAY);
  });

  it("keeps an explicit choice, including off, over the login default", () => {
    vi.mocked(auth.isLoggedIn).mockReturnValue(true);
    writeHostConfig(home, { gateway: "off" });
    expect(resolveGateway(home)).toBeUndefined();
    writeHostConfig(home, { gateway: "wss://my-gateway.example" });
    expect(resolveGateway(home)).toBe("wss://my-gateway.example");
    process.env.LINKSHELL_GATEWAY = "ws://127.0.0.1:8798";
    expect(resolveGateway(home)).toBe("ws://127.0.0.1:8798");
  });

  it("knows the official gateway however its address is written, and no other for it", () => {
    // The account's token goes only to the official gateway: one of your own has no accounts and would refuse it.
    expect(sameGateway(OFFICIAL_GATEWAY, OFFICIAL_GATEWAY)).toBe(true);
    expect(sameGateway("https://gateway.itool.tech/", OFFICIAL_GATEWAY)).toBe(true);
    expect(sameGateway("WSS://Gateway.itool.tech", OFFICIAL_GATEWAY)).toBe(true);
    expect(sameGateway("wss://gateway.itool.tech:443/v2/connect", OFFICIAL_GATEWAY)).toBe(true);
    expect(sameGateway("wss://gateway.itool.tech:8443", OFFICIAL_GATEWAY)).toBe(false);
    expect(sameGateway("wss://my-gateway.example", OFFICIAL_GATEWAY)).toBe(false);
    expect(sameGateway("wss://gateway.itool.tech.evil.example", OFFICIAL_GATEWAY)).toBe(false);
    expect(sameGateway(undefined, OFFICIAL_GATEWAY)).toBe(false);
  });

  it("keeps an explicit official gateway off after logout, including on a fresh host start", () => {
    writeHostConfig(home, { gateway: OFFICIAL_GATEWAY });
    vi.mocked(auth.isLoggedIn).mockReturnValue(true);
    expect(resolveGateway(home)).toBe(OFFICIAL_GATEWAY);
    vi.mocked(auth.isLoggedIn).mockReturnValue(false);
    expect(resolveGateway(home)).toBeUndefined();
    process.env.LINKSHELL_GATEWAY = "https://gateway.itool.tech/";
    expect(resolveGateway(home)).toBeUndefined();
    process.env.LINKSHELL_GATEWAY = "wss://gateway.itool.tech:443/v2/connect";
    expect(resolveGateway(home)).toBeUndefined();
    process.env.LINKSHELL_GATEWAY = "wss://my-gateway.example";
    expect(resolveGateway(home)).toBe("wss://my-gateway.example");
  });

  it("parses --lan and --keep-awake options and formats power/keep-awake status", () => {
    expect(parseKeepAwakeOption("smart")).toBe("smart");
    expect(parseKeepAwakeOption("ALWAYS")).toBe("always");
    expect(parseKeepAwakeOption("off")).toBe("off");
    expect(() => parseKeepAwakeOption("invalid")).toThrow(/Invalid --keep-awake/);

    expect(parseLanOption(true)).toBe(8787);
    expect(parseLanOption("9000")).toBe(9000);
    expect(parseLanOption("off")).toBe("off");
    expect(() => parseLanOption("70000")).toThrow(/Invalid --lan/);

    expect(
      findLanIpv4({
        utun0: [{ address: "100.64.0.2", netmask: "255.255.0.0", family: "IPv4", mac: "00:00:00:00:00:00", internal: false, cidr: "100.64.0.2/16" }],
        en0: [{ address: "192.168.1.42", netmask: "255.255.255.0", family: "IPv4", mac: "00:00:00:00:00:01", internal: false, cidr: "192.168.1.42/24" }],
      }),
    ).toBe("192.168.1.42");

    expect(
      describePowerAndKeepAwake({
        keepAwake: { mode: "smart", active: true, reason: "session_active" },
        power: { onBattery: true, percent: 83, charging: true },
      }),
    ).toBe("keep-awake smart (active: session active) · battery 83% (charging)");

    expect(
      describePowerAndKeepAwake({
        keepAwake: { mode: "smart", active: false },
        power: { onBattery: false, percent: 100 },
      }),
    ).toBe("keep-awake smart (idle) · AC power 100%");

    expect(describeGateway({ status: "off", devices: [] })).toContain("linkshell login for official gateway");
    expect(describeGateway({ status: "off", devices: [] })).not.toMatch(/7-day|trial/i);
    expect(describeGateway({ status: "off", devices: [] })).toContain("--lan");
  });

  it("stops the running local LAN gateway daemon on --lan off without stopping unrelated self-hosted gateways", () => {
    // Enable LAN mode on port 8787 (mocking daemon spawn).
    const spawnGatewayDaemon = vi.fn(() => 4321);
    const stopGatewayDaemon = vi.fn(() => true);
    const enabled = configureLanGateway(home, 8787, {
      readGatewayPid: () => null,
      spawnGatewayDaemon,
      stopGatewayDaemon,
    });
    expect(enabled.startedLocalGateway).toBe(true);
    expect(enabled.port).toBe(8787);
    expect(spawnGatewayDaemon).toHaveBeenCalledWith(8787);
    expect(readHostConfig(home).lanPort).toBe(8787);

    // Turning LAN mode off stops the matching local LAN gateway daemon and clears config.
    const disabled = configureLanGateway(home, "off", {
      readGatewayPid: () => 4321,
      readGatewayLaunch: () => ({ pid: 4321, port: 8787 }),
      stopGatewayDaemon,
    });
    expect(disabled).toEqual({ startedLocalGateway: false, stoppedLocalGateway: true });
    expect(stopGatewayDaemon).toHaveBeenCalledTimes(1);
    expect(readHostConfig(home).lanPort).toBeUndefined();
    expect(readHostConfig(home).gateway).toBeUndefined();

    // Turning LAN mode off when a separate standalone gateway runs on another port does NOT stop it.
    stopGatewayDaemon.mockClear();
    writeHostConfig(home, { gateway: "wss://custom.example" });
    const untouched = configureLanGateway(home, "off", {
      readGatewayPid: () => 9999,
      readGatewayLaunch: () => ({ pid: 9999, port: 9999 }),
      stopGatewayDaemon,
    });
    expect(untouched).toEqual({ startedLocalGateway: false, stoppedLocalGateway: false });
    expect(stopGatewayDaemon).not.toHaveBeenCalled();
  });

  it("starts the LAN gateway again after a restart and follows the computer's new address", () => {
    writeHostConfig(home, { gateway: "ws://192.168.1.5:8787", lanPort: 8787 });
    const spawnGatewayDaemon = vi.fn(() => 4321);
    expect(ensureLanGateway(home, { readGatewayPid: () => null, spawnGatewayDaemon, findLanIp: () => "192.168.1.9" })).toEqual({ url: "ws://192.168.1.9:8787", started: true });
    expect(spawnGatewayDaemon).toHaveBeenCalledWith(8787);
    expect(readHostConfig(home).gateway).toBe("ws://192.168.1.9:8787");
    spawnGatewayDaemon.mockClear();
    expect(ensureLanGateway(home, { readGatewayPid: () => 4321, spawnGatewayDaemon, findLanIp: () => "192.168.1.9" })?.started).toBe(false);
    expect(spawnGatewayDaemon).not.toHaveBeenCalled();
  });

  it("leaves other gateway choices alone", () => {
    const spawnGatewayDaemon = vi.fn(() => 1);
    for (const config of [{}, { gateway: "off" }, { gateway: "wss://gateway.example.com", lanPort: 8787 }, { gateway: "ws://10.0.0.2:8787" }]) {
      writeHostConfig(home, config);
      expect(ensureLanGateway(home, { readGatewayPid: () => null, spawnGatewayDaemon })).toBeUndefined();
      expect(readHostConfig(home).gateway).toBe((config as { gateway?: string }).gateway);
    }
    expect(spawnGatewayDaemon).not.toHaveBeenCalled();
  });
});
