import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import WebSocket from "ws";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createIdentity,
  gatewayChallengeMessage,
  publicIdentity,
  RELAY_PATH,
  RelayClient,
  sign,
  type Identity,
  type PeerRole,
  type RelaySocket,
} from "@linkshell/wire";
import { Gateway, type GatewayOptions, type GatewaySocket } from "../src/relay.js";
import { startGateway } from "../src/serve.js";

// What the gateway does about a receiver that takes data slower than it is sent: it tells senders
// that can listen, and closes the receiver only for taking nothing, or to keep its own memory.

/** A connection whose far end takes only what the test lets it take. */
class Socket extends EventEmitter implements GatewaySocket {
  readyState = 1;
  bufferedAmount = 0;
  /** While set, everything sent stays in the buffer until `take`. */
  slow = false;
  readonly sent: string[] = [];
  readonly closed: { code?: number; reason?: string }[] = [];
  readonly pause = vi.fn();
  readonly resume = vi.fn();
  readonly ping = vi.fn();
  readonly terminate = vi.fn(() => {
    this.readyState = 3;
    this.emit("close");
  });

  send(data: string): void {
    this.sent.push(data);
    if (this.slow) this.bufferedAmount += Buffer.byteLength(data);
  }

  /** The far end reads `bytes` of what waits. */
  take(bytes: number): void {
    this.bufferedAmount = Math.max(0, this.bufferedAmount - bytes);
  }

  close(code?: number, reason?: string): void {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.closed.push({ code, reason });
    this.emit("close");
  }

  receive(frame: unknown): void {
    this.emit("message", Buffer.from(JSON.stringify(frame)));
  }

  frames<T = Record<string, unknown>>(): T[] {
    return this.sent.map((entry) => JSON.parse(entry) as T);
  }

  flows(): { to: string; state: string; buffered: number }[] {
    return this.frames<{ t: string; to: string; state: string; buffered: number }>().filter((frame) => frame.t === "flow").map(({ to, state, buffered }) => ({ to, state, buffered }));
  }
}

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

function gatewayWith(options: Partial<GatewayOptions> = {}): Gateway {
  const dir = mkdtempSync(join(tmpdir(), "lsh-backlog-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const gateway = new Gateway({
    port: 0,
    databasePath: join(dir, "relay.db"),
    verifyToken: async () => ({ userId: "alice" }),
    log: () => {},
    flowCheckMs: 10,
    ...options,
  });
  cleanups.push(() => gateway.stop());
  return gateway;
}

async function connect(gateway: Gateway, role: PeerRole, options: { flow?: boolean; identity?: Identity } = {}) {
  const identity = options.identity ?? createIdentity();
  const socket = new Socket();
  gateway.acceptTransport(socket);
  const challenge = socket.frames<{ t: string; nonce: string }>().find((frame) => frame.t === "challenge")!;
  socket.receive({
    t: "auth",
    role,
    identity: publicIdentity(identity),
    signature: sign(identity, gatewayChallengeMessage(challenge.nonce)),
    name: role,
    token: "tok",
    ...(options.flow ? { flow: 1 } : {}),
  });
  await vi.waitFor(() => expect(socket.frames<{ t: string }>().some((frame) => frame.t === "ready")).toBe(true));
  return { socket, id: identity.id, identity };
}

const MB = 1024 * 1024;
const chunk = (bytes: number) => "x".repeat(bytes);
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("a slow receiver", () => {
  it("is not closed for having far more than 4 MB waiting, as long as it keeps taking it", async () => {
    const gateway = gatewayWith();
    const machine = await connect(gateway, "machine");
    const phone = await connect(gateway, "device");
    phone.socket.slow = true;

    // One 13 MB picture, as a host from before parts sends it, then more on top.
    machine.socket.receive({ t: "to", to: phone.id, d: chunk(13 * MB) });
    for (let i = 0; i < 8; i++) {
      machine.socket.receive({ t: "to", to: phone.id, d: chunk(MB / 2) });
      phone.socket.take(200 * 1024);
      await pause(15);
    }
    expect(phone.socket.bufferedAmount).toBeGreaterThan(12 * MB);
    expect(phone.socket.closed).toEqual([]);
    expect(phone.socket.frames<{ t: string }>().filter((frame) => frame.t === "from")).toHaveLength(9);
    expect(machine.socket.frames<{ t: string }>().some((frame) => frame.t === "undeliverable")).toBe(false);
    expect(gateway.getStats().backpressureDrops).toBe(0);
    expect(gateway.getFlowStats()).toEqual({ slowReceivers: 1, stallDrops: 0 });

    // It catches up: nothing is watched any more.
    phone.socket.take(Number.MAX_SAFE_INTEGER);
    await vi.waitFor(() => expect(gateway.getFlowStats().slowReceivers).toBe(0));
    expect(phone.socket.closed).toEqual([]);
  });

  it("tells a sender that said `flow` when it backs up and when it has drained; other senders hear nothing new", async () => {
    const gateway = gatewayWith();
    const machine = await connect(gateway, "machine", { flow: true });
    const oldMachine = await connect(gateway, "machine");
    const phone = await connect(gateway, "device");
    phone.socket.slow = true;

    for (let i = 0; i < 3; i++) machine.socket.receive({ t: "to", to: phone.id, d: chunk(300 * 1024) });
    // 900 KB waiting: under the high-water mark, nobody is told.
    expect(machine.socket.flows()).toEqual([]);
    machine.socket.receive({ t: "to", to: phone.id, d: chunk(300 * 1024) });
    expect(machine.socket.flows()).toEqual([{ to: phone.id, state: "slow", buffered: phone.socket.bufferedAmount }]);
    expect(phone.socket.bufferedAmount).toBeGreaterThan(MB);

    // Told once per backlog, however much more it sends; a sender that can't listen gets no frame it doesn't know.
    machine.socket.receive({ t: "to", to: phone.id, d: chunk(1024) });
    oldMachine.socket.receive({ t: "to", to: phone.id, d: chunk(300 * 1024) });
    expect(machine.socket.flows()).toHaveLength(1);
    expect(oldMachine.socket.flows()).toEqual([]);
    expect(oldMachine.socket.frames<{ t: string }>().every((frame) => ["challenge", "ready", "event", "res", "pong"].includes(frame.t))).toBe(true);

    // Still above the low-water mark: no `ok` yet.
    phone.socket.take(phone.socket.bufferedAmount - 300 * 1024);
    await pause(40);
    expect(machine.socket.flows()).toHaveLength(1);

    phone.socket.take(100 * 1024);
    await vi.waitFor(() => expect(machine.socket.flows()).toHaveLength(2));
    expect(machine.socket.flows()[1]).toMatchObject({ to: phone.id, state: "ok" });
    expect(machine.socket.flows()[1]!.buffered).toBeLessThanOrEqual(256 * 1024);
    expect(oldMachine.socket.flows()).toEqual([]);
    expect(phone.socket.closed).toEqual([]);

    // A new backlog is a new `slow`.
    for (let i = 0; i < 4; i++) machine.socket.receive({ t: "to", to: phone.id, d: chunk(300 * 1024) });
    expect(machine.socket.flows().map((flow) => flow.state)).toEqual(["slow", "ok", "slow"]);
  });

  it("tells a sender that starts sending while it is already backed up", async () => {
    const gateway = gatewayWith();
    const first = await connect(gateway, "machine", { flow: true });
    const second = await connect(gateway, "machine", { flow: true });
    const phone = await connect(gateway, "device");
    phone.socket.slow = true;
    first.socket.receive({ t: "to", to: phone.id, d: chunk(2 * MB) });
    expect(first.socket.flows().map((flow) => flow.state)).toEqual(["slow"]);
    expect(second.socket.flows()).toEqual([]);
    second.socket.receive({ t: "to", to: phone.id, d: "hello" });
    expect(second.socket.flows().map((flow) => flow.state)).toEqual(["slow"]);
  });

  it("never sends flow frames when flow control is off, like a gateway from before them", async () => {
    const gateway = gatewayWith({ flowControl: false });
    const machine = await connect(gateway, "machine", { flow: true });
    const phone = await connect(gateway, "device");
    phone.socket.slow = true;
    machine.socket.receive({ t: "to", to: phone.id, d: chunk(3 * MB) });
    phone.socket.take(Number.MAX_SAFE_INTEGER);
    await pause(40);
    expect(machine.socket.flows()).toEqual([]);
    expect(phone.socket.closed).toEqual([]);
  });

  it("is closed only after its backlog has not moved at all for the stall time, and senders stop waiting for it", async () => {
    const gateway = gatewayWith({ stallMs: 300, backpressureTerminateMs: 0 });
    const machine = await connect(gateway, "machine", { flow: true });
    const crawling = await connect(gateway, "device");
    const dead = await connect(gateway, "device");
    crawling.socket.slow = true;
    dead.socket.slow = true;
    machine.socket.receive({ t: "to", to: crawling.id, d: chunk(2 * MB) });
    machine.socket.receive({ t: "to", to: dead.id, d: chunk(2 * MB) });
    const startedAt = Date.now();

    // One takes a trickle, the other nothing.
    const trickle = setInterval(() => crawling.socket.take(1024), 20);
    cleanups.push(() => clearInterval(trickle));
    await pause(200);
    expect(dead.socket.closed).toEqual([]);
    await vi.waitFor(() => expect(dead.socket.closed).toEqual([{ code: 1013, reason: "stalled" }]));
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(290);
    expect(dead.socket.terminate).toHaveBeenCalledTimes(1);

    await pause(300);
    expect(crawling.socket.closed).toEqual([]);
    expect(gateway.getFlowStats()).toEqual({ slowReceivers: 1, stallDrops: 1 });
    expect(gateway.getStats().backpressureDrops).toBe(1);
    expect(gateway.connected).toBe(2);

    // The sender hears the device is gone, then that there is nothing left to wait for.
    const about = machine.socket
      .frames<{ t: string; name?: string; data?: { id: string; online: boolean }; to?: string; state?: string }>()
      .filter((frame) => (frame.t === "event" && frame.name === "presence" && frame.data?.id === dead.id && frame.data.online === false) || (frame.t === "flow" && frame.to === dead.id))
      .map((frame) => (frame.t === "flow" ? frame.state : "offline"));
    expect(about).toEqual(["slow", "offline", "ok"]);
    expect(machine.socket.flows().filter((flow) => flow.to === crawling.id).map((flow) => flow.state)).toEqual(["slow"]);
  });

  it("is closed when one more frame would take it past the hard limit, which a single frame on an empty buffer never does", async () => {
    const gateway = gatewayWith({ maxBufferedBytes: 3 * MB, backpressureTerminateMs: 0 });
    const machine = await connect(gateway, "machine", { flow: true });
    const phone = await connect(gateway, "device");
    phone.socket.slow = true;

    // Larger than the limit, into an empty buffer: taken.
    machine.socket.receive({ t: "to", to: phone.id, d: chunk(4 * MB) });
    expect(phone.socket.closed).toEqual([]);
    phone.socket.take(2 * MB);
    machine.socket.receive({ t: "to", to: phone.id, d: chunk(512 * 1024) });
    expect(phone.socket.closed).toEqual([]);

    machine.socket.receive({ t: "to", to: phone.id, d: chunk(MB) });
    expect(phone.socket.closed).toEqual([{ code: 1013, reason: "backpressure" }]);
    expect(machine.socket.frames()).toContainEqual({ t: "undeliverable", to: phone.id, reason: "backpressure" });
    expect(gateway.getStats().backpressureDrops).toBe(1);
    expect(gateway.getFlowStats().stallDrops).toBe(0);
  });

  it("keeps its default hard limit above the largest frame a peer may send", async () => {
    const gateway = gatewayWith();
    const machine = await connect(gateway, "machine");
    const phone = await connect(gateway, "device");
    phone.socket.slow = true;
    phone.socket.bufferedAmount = 20 * MB;
    machine.socket.receive({ t: "to", to: phone.id, d: chunk(40 * MB) });
    expect(phone.socket.closed).toEqual([]);
    machine.socket.receive({ t: "to", to: phone.id, d: chunk(5 * MB) });
    expect(phone.socket.closed).toEqual([{ code: 1013, reason: "backpressure" }]);
  });

  it("releases senders when it is replaced by a newer connection of the same device", async () => {
    const gateway = gatewayWith();
    const machine = await connect(gateway, "machine", { flow: true });
    const phone = await connect(gateway, "device");
    phone.socket.slow = true;
    machine.socket.receive({ t: "to", to: phone.id, d: chunk(2 * MB) });
    expect(machine.socket.flows().map((flow) => flow.state)).toEqual(["slow"]);
    await connect(gateway, "device", { identity: phone.identity });
    expect(phone.socket.closed).toEqual([{ code: 4000, reason: "replaced by a newer connection" }]);
    expect(machine.socket.flows().map((flow) => flow.state)).toEqual(["slow", "ok"]);
    expect(gateway.getFlowStats().slowReceivers).toBe(0);
  });
});

describe("the gateway's own memory", () => {
  it("closes the receiver that isn't draining rather than a larger one that is", async () => {
    const gateway = gatewayWith({ maxTotalBufferedBytes: 6 * MB, backpressureTerminateMs: 0 });
    const machine = await connect(gateway, "machine");
    const busy = await connect(gateway, "device");
    const stuck = await connect(gateway, "device");
    const idle = await connect(gateway, "device");
    busy.socket.slow = true;
    stuck.socket.slow = true;
    machine.socket.receive({ t: "to", to: busy.id, d: chunk(3 * MB) });
    machine.socket.receive({ t: "to", to: stuck.id, d: chunk(2 * MB) });
    const draining = setInterval(() => busy.socket.take(20 * 1024), 10);
    cleanups.push(() => clearInterval(draining));
    await pause(120);
    expect(busy.socket.closed).toEqual([]);
    expect(stuck.socket.closed).toEqual([]);

    // Past the limit now. The larger backlog is the one that moves.
    machine.socket.receive({ t: "to", to: busy.id, d: chunk(2 * MB) });
    expect(busy.socket.bufferedAmount).toBeGreaterThan(stuck.socket.bufferedAmount);
    expect(stuck.socket.closed).toEqual([{ code: 1013, reason: "gateway busy" }]);
    expect(busy.socket.closed).toEqual([]);
    expect(idle.socket.closed).toEqual([]);
    expect(gateway.bufferedBytes).toBeLessThanOrEqual(6 * MB);
    expect(gateway.getStats().backpressureDrops).toBe(1);
  });

  it("closes the largest of receivers that are all stuck, and says so to the sender whose frame it was", async () => {
    const gateway = gatewayWith({ maxTotalBufferedBytes: 4 * MB, backpressureTerminateMs: 0 });
    const machine = await connect(gateway, "machine");
    const small = await connect(gateway, "device");
    const large = await connect(gateway, "device");
    small.socket.slow = true;
    large.socket.slow = true;
    machine.socket.receive({ t: "to", to: small.id, d: chunk(MB) });
    machine.socket.receive({ t: "to", to: large.id, d: chunk(2 * MB) });
    await pause(40);
    machine.socket.receive({ t: "to", to: large.id, d: chunk(2 * MB) });
    expect(large.socket.closed).toEqual([{ code: 1013, reason: "gateway busy" }]);
    expect(small.socket.closed).toEqual([]);
    expect(machine.socket.frames()).toContainEqual({ t: "undeliverable", to: large.id, reason: "backpressure" });
  });
});

describe("liveness of a backed-up receiver", () => {
  const sweep = (gateway: Gateway) => (gateway as unknown as { sweep: () => void }).sweep();

  it("is not ended by the heartbeat while its backlog drains, though the ping sits behind it unanswered", async () => {
    const gateway = gatewayWith({ heartbeatMs: 1000 });
    const machine = await connect(gateway, "machine");
    const phone = await connect(gateway, "device");
    const silent = await connect(gateway, "device");
    phone.socket.slow = true;
    machine.socket.receive({ t: "to", to: phone.id, d: chunk(2 * MB) });
    const draining = setInterval(() => phone.socket.take(10 * 1024), 10);
    cleanups.push(() => clearInterval(draining));

    sweep(gateway);
    await pause(60);
    // Neither answered the ping. One is plainly being written to.
    sweep(gateway);
    expect(phone.socket.terminate).not.toHaveBeenCalled();
    expect(silent.socket.terminate).toHaveBeenCalledTimes(1);
  });

  it("takes any frame from a peer as a sign of life, not only a pong", async () => {
    const gateway = gatewayWith();
    const uploading = await connect(gateway, "device");
    const silent = await connect(gateway, "device");
    sweep(gateway);
    uploading.socket.receive({ t: "ping" });
    sweep(gateway);
    expect(uploading.socket.terminate).not.toHaveBeenCalled();
    expect(silent.socket.terminate).toHaveBeenCalledTimes(1);
  });
});

describe("real sockets", () => {
  it("delivers 12 MB to a device that reads slowly without closing it, and paces a sender that listens", async () => {
    const dir = mkdtempSync(join(tmpdir(), "lsh-backlog-real-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const running = await startGateway({ port: 0, host: "127.0.0.1", databasePath: join(dir, "relay.db"), verifyToken: async () => ({ userId: "alice" }), log: () => {}, web: { directory: false } });
    cleanups.push(() => running.close());
    const url = `ws://127.0.0.1:${running.port}${RELAY_PATH}`;

    const machine = new RelayClient({ url, identity: createIdentity(), role: "machine", name: "Mac", token: () => "tok", flow: true, createSocket: (target) => new WebSocket(target) as unknown as RelaySocket });
    const flows: string[] = [];
    machine.onFlow((_to, state) => flows.push(state));
    const undeliverable: string[] = [];
    machine.onUndeliverable((_to, reason) => undeliverable.push(reason));
    let phoneSocket: WebSocket | undefined;
    const phoneIdentity = createIdentity();
    const phone = new RelayClient({ url, identity: phoneIdentity, role: "device", name: "Phone", token: () => "tok", createSocket: (target) => (phoneSocket = new WebSocket(target)) as unknown as RelaySocket });
    let received = 0;
    const statuses: string[] = [];
    phone.onFrame((_from, _via, frame) => { if (frame.k === "data") received += frame.box.length; });
    phone.onStatus((status) => statuses.push(status));
    machine.start();
    phone.start();
    cleanups.push(() => machine.stop());
    cleanups.push(() => phone.stop());
    expect(await machine.waitOnline(5000)).toBe(true);
    expect(await phone.waitOnline(5000)).toBe(true);
    statuses.length = 0;

    // The phone stops reading; the computer sends 12 MB at it.
    phoneSocket!.pause();
    const frame = "x".repeat(256 * 1024);
    for (let i = 0; i < 48; i++) machine.send(phoneIdentity.id, { k: "data", ch: "c", box: frame });
    await vi.waitFor(() => expect(flows).toContain("slow"), { timeout: 5000 });
    // The first slow notification fires at 1 MiB, while more frames may still be in flight.
    const health = await vi.waitFor(async () => {
      const response = await fetch(`http://127.0.0.1:${running.port}/healthz`);
      const stats = (await response.json()) as Record<string, number>;
      expect(stats.bufferedBytes).toBeGreaterThan(4 * MB);
      return stats;
    }, { timeout: 5000 });
    expect(health.slowReceivers).toBe(1);
    expect(health.stallDrops).toBe(0);

    // It reads again, in short bursts: slow, but moving.
    const reading = setInterval(() => {
      phoneSocket!.resume();
      setTimeout(() => phoneSocket!.pause(), 5);
    }, 15);
    cleanups.push(() => clearInterval(reading));
    await vi.waitFor(() => expect(received).toBe(48 * frame.length), { timeout: 20_000, interval: 50 });
    clearInterval(reading);
    phoneSocket!.resume();
    await vi.waitFor(() => expect(flows.at(-1)).toBe("ok"), { timeout: 5000 });

    expect(statuses).toEqual([]);
    expect(undeliverable).toEqual([]);
    expect(running.relay.getStats().backpressureDrops).toBe(0);
    const after = (await (await fetch(`http://127.0.0.1:${running.port}/healthz`)).json()) as Record<string, number>;
    expect(after).toMatchObject({ slowReceivers: 0, stallDrops: 0, backpressureDrops: 0 });
  }, 30_000);
});
