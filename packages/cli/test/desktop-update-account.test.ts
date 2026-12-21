import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import WebSocket from "ws";
import { afterAll, expect, it, vi } from "vitest";
import { startGateway } from "@linkshell/gateway";
import { startHost, type RunningHost } from "@linkshell/host";
import { createIdentity, RelayClient, RELAY_PATH, type RelaySocket } from "@linkshell/wire";
import { TunnelSocket } from "../../client-core/src/tunnel-socket.js";
import { clearAuth, loadAuth, saveAuth } from "../src/auth.js";
import { prepareDesktopUpdate, recoverDesktopUpdate } from "../src/commands/desktop-update.js";
import type { CleanTakeoverDeps } from "../src/utils/takeover.js";

const home = await vi.hoisted(async () => {
  const { mkdtempSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = mkdtempSync(join(tmpdir(), "ls-upd-"));
  vi.stubEnv("LINKSHELL_HOME", dir);
  return dir;
});
vi.mock("../src/utils/standalone.js", async (original) => ({
  ...await original<typeof import("../src/utils/standalone.js")>(), standaloneBundle: () => join(home, "test.app"),
}));
afterAll(() => { vi.unstubAllEnvs(); rmSync(home, { recursive: true, force: true }); });

it("keeps the account-only device's route to the same Host across a desktop update", async () => {
  const account = { userId: "test-account" };
  const relay = await startGateway({
    host: "127.0.0.1", port: 0, databasePath: ":memory:", log: () => {},
    verifyToken: async (t) => ["desktop-old", "desktop-new", "phone-token"].includes(t) ? account : undefined,
    admit: async ({ userId }) => userId === account.userId ? undefined : "login required",
  });
  const url = `ws://127.0.0.1:${relay.port}`;
  const device = createIdentity();
  const phone = new RelayClient({ identity: device, role: "device", name: "phone", url: url + RELAY_PATH,
    token: () => "phone-token", createSocket: (target) => new WebSocket(target) as unknown as RelaySocket });
  let host: RunningHost | undefined;
  const start = async (version: string) => startHost({ home, version, drivers: () => [], iceServers: false, mdns: false,
    log: () => {}, discoveryIntervalMs: 0, gateway: { url, token: () => loadAuth()?.accessToken } });
  const stop = async () => { await host?.stop(); host = undefined; };
  const deps: CleanTakeoverDeps = {
    inspectInventory: async () => ({ home, platform: process.platform, currentPid: process.pid, ancestorPids: [process.pid], processes: [], legacyArtifacts: [] }),
    readHostPid: () => null, sendShutdownRpc: stop, resolveMode: async () => ({ hostMode: "app", serviceInstalled: false, serviceRunning: false }),
    startDaemon: async () => { host = await start("2.0.0"); return host.paths.hostSocket; },
  };
  // Use the device's real account tunnel, not the Host's local management socket.
  async function remoteInfo() {
    const { machines } = await phone.request("machines.list", {});
    const machine = machines.find((m) => m.online && m.via === "account");
    if (!machine) throw new Error("test phone cannot reach machine via account");
    const tunnel = new TunnelSocket(phone, device, machine);
    try {
      return await new Promise<{ hostVersion: string; machineId: string }>((resolve, reject) => {
        tunnel.onclose = () => reject(new Error("account tunnel closed"));
        tunnel.onopen = () => tunnel.send(JSON.stringify({ jsonrpc: "2.0", id: "probe", method: "machine.info", params: {} }));
        tunnel.onmessage = ({ data }) => { const msg = JSON.parse(String(data)); if (msg.id === "probe") resolve(msg.result); };
      });
    } finally { tunnel.close(); }
  }
  try {
    saveAuth({ ...account, accessToken: "desktop-old", refreshToken: "refresh-old", expiresAt: Date.now() + 3_600_000 });
    host = await start("1.9.0");
    phone.start();
    await vi.waitFor(async () => expect((await remoteInfo()).hostVersion).toBe("1.9.0"));
    const before = await remoteInfo();
    const marker = join(home, "desktop-update.json");
    clearAuth(); // The old authenticated socket is still reachable, but its successor wouldn't be.
    await expect(prepareDesktopUpdate({ takeoverDeps: deps })).rejects.toThrow("未停止原 Host");
    expect(existsSync(marker)).toBe(false);
    expect(await remoteInfo()).toMatchObject({ hostVersion: "1.9.0", machineId: before.machineId });

    saveAuth({ ...account, accessToken: "desktop-old", refreshToken: "refresh-old", expiresAt: 0 });
    vi.stubGlobal("fetch", vi.fn(async (url, init) => {
      if (url !== "https://api.itool.tech/auth/v1/token?grant_type=refresh_token" || JSON.parse(init.body).refresh_token !== "refresh-old") throw new Error("unexpected request");
      return Response.json({ access_token: "desktop-new", refresh_token: "refresh-new", expires_in: 3600, user: { id: account.userId } });
    }));
    await prepareDesktopUpdate({ targetVersion: "2.0.0", takeoverDeps: deps });
    expect(host).toBeUndefined();
    const saved = readFileSync(marker, "utf8");
    expect(saved).not.toMatch(/refresh-old|refresh-new|desktop-old|desktop-new/);
    expect(JSON.parse(saved).account).toEqual({ ...account, gatewayOnline: true });
    await recoverDesktopUpdate("2.0.0", { takeoverDeps: deps });
    expect(await remoteInfo()).toMatchObject({ hostVersion: "2.0.0", machineId: before.machineId });
    expect(existsSync(marker)).toBe(false);
    expect(loadAuth()?.refreshToken).toBe("refresh-new");
  } finally { vi.unstubAllGlobals(); phone.stop(); await stop(); await relay.close(); }
}, 30_000);
