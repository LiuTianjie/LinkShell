import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type WebSocket from "ws";
import type { ContentBlock } from "@linkshell/wire";
import type { DriverBehavior } from "../src/drivers/behavior.js";
import type { AgentDriver, DesktopYieldOutcome, DiscoveredSession, DriverHost } from "../src/drivers/types.js";
import { startHost } from "../src/host.js";
import { connectHost } from "../src/rpc/client.js";

class HandoffStubDriver implements AgentDriver {
  readonly id = "handoff";
  readonly label = "Handoff";
  readonly tier = "handoff" as const;
  readonly behavior: DriverBehavior = {
    desktop: "handoff",
    history: "native-snapshot",
    turnCompletion: "native-events",
    busyInput: "queue",
    fork: "context",
    detach: "local-only",
  };
  readonly capabilities = {
    interrupt: true,
    steer: false,
    permissions: true,
    images: false,
    fork: false,
    models: false,
    modes: false,
  };
  host!: DriverHost;
  yieldOutcomes: (DesktopYieldOutcome | void)[] = [];
  yieldTimeoutMs?: number;
  private counter = 0;

  async start(host: DriverHost) {
    this.host = host;
    return { installed: true, version: "1.0" };
  }
  async stop() {}
  status() {
    return { installed: true, version: "1.0" };
  }
  async listSessions(): Promise<DiscoveredSession[]> {
    return [];
  }
  async createSession(options: { cwd: string }) {
    return { nativeId: `s-${++this.counter}`, cwd: options.cwd, createdAt: 1, updatedAt: 1 };
  }
  async attach() {
    return [];
  }
  async detach() {}
  async prompt(_nativeId: string, _content: ContentBlock[]) {
    return "started" as const;
  }
  async cancel() {}
  async respondPermission() {}
  desktopLaunch(_args: string[], nativeId: string | undefined, context: { cwd?: string }) {
    return { command: "stub", args: [], nativeId: nativeId ?? `d-${++this.counter}`, cwd: context.cwd ?? "/tmp" };
  }
  async takeover(nativeId: string) {
    const desktop = this.host.desktop(this.id, nativeId);
    if (!desktop) return;
    this.yieldOutcomes.push(await desktop.yield(this.yieldTimeoutMs));
  }
}

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

async function until(check: () => boolean, ms = 3000) {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("timed out");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe("HostRpcServer C1 DesktopController.yield & G1 WS fault isolation", () => {
  it("resolves DesktopController.yield as yielded, disconnected, or timeout (sending desktop.yieldCancel)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "lsh-rpc-yield-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const driver = new HandoffStubDriver();
    const host = await startHost({ home: dir, version: "test", drivers: () => [driver], log: () => {} });
    cleanups.push(() => host.stop());

    const controllerClient = await connectHost(host.paths.hostSocket);
    cleanups.push(() => controllerClient.close());

    // 1) Genuine yield: shim answers desktop.yield with desktop.yielded -> "yielded".
    const shim1 = await connectHost(host.paths.hostSocket);
    cleanups.push(() => shim1.close());
    const launch1 = await shim1.call("desktop.launch", { agent: "handoff", args: [], cwd: dir });
    shim1.on("desktop.yield", ({ sessionId }) => {
      void shim1.call("desktop.yielded", { sessionId });
    });
    await controllerClient.call("sessions.takeover", { sessionId: launch1.sessionId! });
    expect(driver.yieldOutcomes.at(-1)).toBe("yielded");

    // 2) Disconnected: shim socket closes before calling desktop.yielded -> "disconnected".
    const shim2 = await connectHost(host.paths.hostSocket);
    const launch2 = await shim2.call("desktop.launch", { agent: "handoff", args: [], cwd: dir });
    shim2.on("desktop.yield", () => {
      shim2.close();
    });
    await controllerClient.call("sessions.takeover", { sessionId: launch2.sessionId! });
    expect(driver.yieldOutcomes.at(-1)).toBe("disconnected");

    // 3) Timeout: shim ignores desktop.yield -> resolves "timeout", sends desktop.yieldCancel, and keeps desktop registered.
    const shim3 = await connectHost(host.paths.hostSocket);
    cleanups.push(() => shim3.close());
    const launch3 = await shim3.call("desktop.launch", { agent: "handoff", args: [], cwd: dir });
    const yieldCancels: string[] = [];
    shim3.on("desktop.yieldCancel", ({ sessionId }) => yieldCancels.push(sessionId));
    driver.yieldTimeoutMs = 40;
    await controllerClient.call("sessions.takeover", { sessionId: launch3.sessionId! });
    expect(driver.yieldOutcomes.at(-1)).toBe("timeout");
    await until(() => yieldCancels.includes(launch3.sessionId!));
    expect(yieldCancels).toEqual([launch3.sessionId!]);
    // Desktop remains registered after timeout so a subsequent yield still reaches it.
    const native3 = launch3.sessionId!.split(":")[1]!;
    expect(driver.host.desktop("handoff", native3)).toBeDefined();
  });

  it("isolates WebSocket socket errors on HostRpcServer without crashing or affecting healthy clients", async () => {
    const dir = mkdtempSync(join(tmpdir(), "lsh-rpc-ws-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const logs: string[] = [];
    const host = await startHost({ home: dir, version: "test", drivers: () => [], log: (msg) => logs.push(msg) });
    cleanups.push(() => host.stop());

    const healthy = await connectHost(host.paths.hostSocket);
    cleanups.push(() => healthy.close());
    const faulty = await connectHost(host.paths.hostSocket);
    cleanups.push(() => faulty.close());

    const sockets = (host.server as unknown as { sockets: Set<WebSocket> }).sockets;
    await until(() => sockets.size === 2);
    const [, secondSocket] = [...sockets];
    expect(secondSocket).toBeDefined();

    // Emitting a raw socket error must NOT throw unhandled error, must clean up & terminate the faulty socket.
    expect(() => secondSocket!.emit("error", new Error("ECONNRESET simulated"))).not.toThrow();
    await until(() => sockets.size === 1);
    expect(logs.some((entry) => entry.includes("socket error") && entry.includes("ECONNRESET simulated"))).toBe(true);

    // Healthy client continues working normally.
    const info = await healthy.call("machine.info", {});
    expect(info.hostVersion).toBe("test");
  });
});
