import { mkdtempSync, rmSync } from "node:fs";
import { createServer, connect as connectTcp, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import WebSocket from "ws";
import { afterEach, describe, expect, it } from "vitest";
import { HostLink, TunnelSocket } from "../../client-core/src/index.js";
import { GatewayLink } from "../../host/src/gateway.js";
import type { RpcTransport } from "../../host/src/rpc/server.js";
import { createIdentity, publicIdentity, RELAY_PATH, RelayClient, RpcPeer, type RelaySocket } from "@linkshell/wire";
import { Gateway, type GatewayOptions } from "../src/relay.js";

// A real gateway, the host's tunnel layer and the app's HostLink, with the device behind a link
// that carries a fixed number of bytes a second: a long answer must arrive whole, with the
// connection never dropping and short requests still being answered meanwhile.

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function until(check: () => boolean, ms = 8000) {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("timed out");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

/** A TCP link to `port` whose downstream (gateway to device) carries `bytesPerSecond`; returns its port. */
async function slowLink(port: number, bytesPerSecond: number): Promise<number> {
  const sockets = new Set<Socket>();
  const server = createServer((client) => {
    const upstream = connectTcp(port, "127.0.0.1");
    sockets.add(client).add(upstream);
    client.pipe(upstream);
    const waiting: Buffer[] = [];
    let queued = 0;
    upstream.on("data", (chunk: Buffer) => {
      waiting.push(chunk);
      queued += chunk.length;
      // Not reading is what makes the gateway's own buffer for this device fill, as a slow network does.
      if (queued > 64 * 1024) upstream.pause();
    });
    // By the clock, not by the tick: a busy machine fires the timer late, and the link must not get slower for it.
    let paidUntil = Date.now();
    const timer = setInterval(() => {
      const now = Date.now();
      let budget = Math.ceil((bytesPerSecond * Math.min(now - paidUntil, 250)) / 1000);
      paidUntil = now;
      while (budget > 0 && waiting.length > 0) {
        const head = waiting[0]!;
        const piece = head.subarray(0, budget);
        client.write(piece);
        budget -= piece.length;
        queued -= piece.length;
        if (piece.length === head.length) waiting.shift();
        else waiting[0] = head.subarray(piece.length);
      }
      if (queued < 32 * 1024) upstream.resume();
    }, 10);
    const end = () => {
      clearInterval(timer);
      client.destroy();
      upstream.destroy();
    };
    client.on("close", end).on("error", end);
    upstream.on("close", end).on("error", end);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => {
    for (const socket of sockets) socket.destroy();
    return new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const address = server.address();
  return typeof address === "object" && address ? address.port : 0;
}

async function world(options: { gateway?: Partial<GatewayOptions>; bytesPerSecond?: number } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "lsh-slow-device-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const gateway = new Gateway({
    port: 0,
    host: "127.0.0.1",
    databasePath: join(dir, "gateway.db"),
    verifyToken: async () => ({ userId: "alice" }),
    log: () => {},
    ...options.gateway,
  });
  const port = await gateway.start();
  cleanups.push(() => gateway.stop());

  // The host's tunnel layer, serving a small RPC surface: a heartbeat and one long answer.
  const transports: RpcTransport[] = [];
  let pings = 0;
  const payload = { data: "" };
  const host = new GatewayLink({
    url: `ws://127.0.0.1:${port}`,
    home: dir,
    token: () => "token",
    name: "Test Mac",
    log: () => {},
    serve: (transport) => {
      transports.push(transport);
      const peer = new RpcPeer({
        send: (text) => transport.send(text),
        onRequest: (method, params) => {
          if (method === "machine.info") {
            if ((params as { ping?: boolean }).ping) pings += 1;
            return {};
          }
          if (method === "fs.read") return payload;
          throw new Error(`unexpected ${method}`);
        },
      });
      transport.onMessage((text) => peer.receive(text));
      transport.onClose(() => peer.close());
    },
  });
  host.start();
  cleanups.push(() => host.stop());
  await until(() => host.status().status === "online");

  const devicePort = options.bytesPerSecond ? await slowLink(port, options.bytesPerSecond) : port;
  const identity = createIdentity();
  const relay = new RelayClient({
    url: `ws://127.0.0.1:${devicePort}${RELAY_PATH}`,
    identity,
    role: "device",
    name: "Phone",
    token: () => "token",
    createSocket: (target) => new WebSocket(target) as unknown as RelaySocket,
  });
  const relayStatuses: string[] = [];
  relay.start();
  cleanups.push(() => relay.stop());
  expect(await relay.waitOnline(5000)).toBe(true);
  relay.onStatus((status) => relayStatuses.push(status));

  let tunnels = 0;
  const link = new HostLink({
    url: "tunnel",
    heartbeatMs: 1000,
    createSocket: () => {
      tunnels += 1;
      return new TunnelSocket(relay, identity, publicIdentity(host.identity));
    },
  });
  const linkStatuses: string[] = [];
  link.start();
  cleanups.push(() => link.stop());
  await until(() => link.status === "online");
  link.onStatus((status) => linkStatuses.push(status));
  return { gateway, host, link, relay, transports, payload, linkStatuses, relayStatuses, tunnels: () => tunnels, pings: () => pings };
}

const read = (link: HostLink) => link.call("fs.read", { path: "/picture.png" } as never, 0) as unknown as Promise<{ data: string }>;

describe("a long answer for a device on a slow link", () => {
  it("arrives whole without a reconnect, while heartbeats and short requests keep being answered and the host sees the device's backlog", async () => {
    const MB = 1024 * 1024;
    const { gateway, link, transports, payload, linkStatuses, relayStatuses, tunnels, pings } = await world({ bytesPerSecond: 1.5 * MB });
    // 12 MB of picture: about 16 MB sealed, eleven seconds on this link. The app's heartbeat gives up after ten.
    payload.data = Array.from({ length: 12 }, (_, i) => String.fromCharCode(65 + i).repeat(MB)).join("");

    let hostBufferedMax = 0;
    let gatewayBufferedMax = 0;
    const sampler = setInterval(() => {
      hostBufferedMax = Math.max(hostBufferedMax, transports[0]!.bufferedAmount!());
      gatewayBufferedMax = Math.max(gatewayBufferedMax, gateway.bufferedBytes);
    }, 20);
    cleanups.push(() => clearInterval(sampler));

    // Short requests alongside, as the app makes them: each must come back, none slowly.
    const latencies: number[] = [];
    const asked: Promise<void>[] = [];
    let failed = 0;
    const asking = setInterval(() => {
      const startedAt = Date.now();
      asked.push(
        link.call("machine.info", {}, 20_000).then(
          () => void latencies.push(Date.now() - startedAt),
          () => void (failed += 1),
        ),
      );
    }, 500);
    cleanups.push(() => clearInterval(asking));

    const startedAt = Date.now();
    const result = await read(link);
    const took = Date.now() - startedAt;
    clearInterval(asking);
    clearInterval(sampler);
    await Promise.all(asked);

    expect(result.data.length).toBe(payload.data.length);
    expect(result.data === payload.data).toBe(true);
    // Long enough that a heartbeat with no way past the picture would have given up.
    expect(took).toBeGreaterThan(10_000);

    expect(linkStatuses).toEqual([]);
    expect(relayStatuses).toEqual([]);
    expect(tunnels()).toBe(1);
    expect(pings()).toBeGreaterThanOrEqual(8);
    // Every short request was answered. How soon depends on what the kernel holds for the device beyond the
    // gateway's sight (megabytes on Linux, far less on macOS), so the bound is that none waited as long as the picture.
    expect(failed).toBe(0);
    expect(latencies.length).toBe(asked.length);
    expect(latencies.length).toBeGreaterThanOrEqual(15);
    expect(Math.max(...latencies)).toBeLessThan(Math.min(took, 15_000));

    // The host slowed down for the device: it saw the backlog, and the gateway never held the whole picture.
    expect(hostBufferedMax).toBeGreaterThan(MB);
    expect(gatewayBufferedMax).toBeGreaterThan(MB);
    expect(gatewayBufferedMax).toBeLessThan(8 * MB);
    expect(gateway.getStats().backpressureDrops).toBe(0);
    expect(gateway.getFlowStats().stallDrops).toBe(0);
    await until(() => transports[0]!.bufferedAmount!() === 0);
    await until(() => gateway.getFlowStats().slowReceivers === 0);
  }, 60_000);

  it("through a gateway without flow control, new host and new app exchange it in one frame as before", async () => {
    const routed: string[] = [];
    const { link, payload, linkStatuses } = await world({ gateway: { flowControl: false, onRouted: (frame) => routed.push(frame) } });
    payload.data = "Q".repeat(3 * 1024 * 1024);
    const before = routed.length;
    const result = await read(link);
    expect(result.data === payload.data).toBe(true);
    // The request one way, the answer the other: nothing was split.
    const large = routed.slice(before).filter((frame) => frame.length > 1024 * 1024);
    expect(large).toHaveLength(1);
    expect(linkStatuses).toEqual([]);
  }, 30_000);

  it("through a gateway with flow control, the same answer crosses in parts the gateway can't read", async () => {
    const routed: string[] = [];
    const { link, payload } = await world({ gateway: { onRouted: (frame) => routed.push(frame) } });
    payload.data = "SECRET-PICTURE-".repeat(200_000);
    const before = routed.length;
    const result = await read(link);
    expect(result.data === payload.data).toBe(true);
    const frames = routed.slice(before);
    expect(frames.length).toBeGreaterThan(40);
    expect(Math.max(...frames.map((frame) => frame.length))).toBeLessThan(200 * 1024);
    expect(frames.some((frame) => frame.includes("SECRET-PICTURE") || frame.includes("fs.read"))).toBe(false);
  }, 30_000);
});
