import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WebSocketServer, type WebSocket } from "ws";
import { afterEach, describe, expect, it } from "vitest";
import {
  createIdentity,
  FragmentAssembler,
  openTunnel,
  publicIdentity,
  splitMessage,
  type Identity,
  type SecureChannel,
  type TunnelFrame,
} from "@linkshell/wire";
import { GatewayLink } from "../src/gateway.js";
import type { RpcTransport } from "../src/rpc/server.js";

// GatewayLink's sending side against a scripted gateway: what it does when the gateway says a
// device is backed up, and how long messages cross with devices and gateways of either age.

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function until(check: () => boolean, ms = 3000) {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("timed out");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 40));
const response = (id: number, result: unknown) => JSON.stringify({ jsonrpc: "2.0", id, result });
const notification = (method: string, params: unknown) => JSON.stringify({ jsonrpc: "2.0", method, params });

/** `flow: false` is a gateway from before flow control: its `ready` doesn't say `flow`, and it never sends a flow frame. */
async function world(options: { flow?: boolean } = {}) {
  const gatewayFlow = options.flow ?? true;
  const dir = mkdtempSync(join(tmpdir(), "lsh-gateway-flow-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const server = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
  await new Promise((resolve) => server.once("listening", resolve));
  const sent: { to: string; frame: TunnelFrame }[] = [];
  const auths: Record<string, unknown>[] = [];
  let machine: WebSocket | undefined;
  server.on("connection", (socket) => {
    socket.send(JSON.stringify({ t: "challenge", nonce: "n" }));
    socket.on("message", (data) => {
      const frame = JSON.parse(String(data));
      if (frame.t === "auth") {
        machine = socket;
        auths.push(frame);
        socket.send(JSON.stringify({ t: "ready", userId: "owner", ...(gatewayFlow ? { flow: 1 } : {}) }));
      } else if (frame.t === "req") {
        socket.send(JSON.stringify({ t: "res", id: frame.id, result: frame.method === "devices.list" ? { devices: [] } : {} }));
      } else if (frame.t === "to") {
        sent.push({ to: frame.to, frame: JSON.parse(frame.d) });
      }
    });
  });
  const transports: { transport: RpcTransport; closed: boolean; received: string[] }[] = [];
  const logs: string[] = [];
  const address = server.address();
  const link = new GatewayLink({
    url: `ws://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`,
    home: dir,
    token: () => "account",
    name: "Test Mac",
    serve: (transport) => {
      const entry = { transport, closed: false, received: [] as string[] };
      transports.push(entry);
      transport.onMessage((text) => entry.received.push(text));
      transport.onClose(() => (entry.closed = true));
    },
    log: (message) => logs.push(message),
  });
  link.start();
  cleanups.push(() => link.stop());
  await until(() => link.status().status === "online");
  const machineIdentity = publicIdentity(link.identity);
  const deliver = (device: Identity, frame: TunnelFrame) =>
    machine!.send(JSON.stringify({ t: "from", from: publicIdentity(device), via: "account", d: JSON.stringify(frame) }));
  const flow = (device: Identity, state: "slow" | "ok", buffered: number) =>
    machine!.send(JSON.stringify({ t: "flow", to: device.id, state, buffered }));
  const presence = (device: Identity, online: boolean) =>
    machine!.send(JSON.stringify({ t: "event", name: "presence", data: { id: device.id, online } }));

  /** A device's end of one channel. `fragments: false` is an app from before parts. */
  async function open(device: Identity, ch: string, fragments = true) {
    const opening = openTunnel(device, machineIdentity, ch, { fragments });
    const before = transports.length;
    deliver(device, opening.hello);
    await until(() => sent.some((entry) => entry.to === device.id && entry.frame.ch === ch && entry.frame.k === "welcome"));
    await until(() => transports.length > before);
    const welcome = sent.find((entry) => entry.to === device.id && entry.frame.ch === ch && entry.frame.k === "welcome")!.frame as Extract<TunnelFrame, { k: "welcome" }>;
    const channel: SecureChannel = opening.accept(welcome);
    const agreed = opening.fragments(welcome);
    const assembler = new FragmentAssembler();
    let read = 0;
    return {
      welcome,
      agreed,
      host: transports[transports.length - 1]!,
      /** `data` frames the host has sent on this channel so far. */
      frames: () => sent.filter((entry) => entry.to === device.id && entry.frame.ch === ch && entry.frame.k === "data"),
      /** Opens what arrived since the last call: `records` as sealed, `messages` as an app of this age reads them. */
      read() {
        const frames = sent.filter((entry) => entry.to === device.id && entry.frame.ch === ch && entry.frame.k === "data").slice(read);
        read += frames.length;
        const records = frames.map((entry) => channel.open((entry.frame as Extract<TunnelFrame, { k: "data" }>).box));
        const messages = agreed ? records.map((record) => assembler.accept(record)).filter((text): text is string => text !== undefined) : records;
        return { records, messages };
      },
      send: (record: string) => deliver(device, { k: "data", ch, box: channel.seal(record) }),
      closes: () => sent.filter((entry) => entry.to === device.id && entry.frame.ch === ch && entry.frame.k === "close"),
    };
  }
  /** The gateway connection breaks; the host signs in again by itself. */
  const reconnect = async () => {
    const before = auths.length;
    machine!.terminate();
    await until(() => auths.length > before && link.status().status === "online", 8000);
  };
  return { link, sent, auths, transports, logs, deliver, flow, presence, open, reconnect };
}

describe("long messages between host and device", () => {
  it("new host, new app, new gateway: a long answer crosses in parts, both ways", async () => {
    const { open, auths } = await world();
    expect(auths[0]).toMatchObject({ flow: 1 });
    const phone = await open(createIdentity(), "c1");
    expect(phone.agreed).toBe(true);

    const picture = response(1, { data: "A".repeat(1024 * 1024) });
    phone.host.transport.send(picture);
    await until(() => phone.frames().length >= 17);
    const { records, messages } = phone.read();
    expect(records.length).toBe(Math.ceil(picture.length / (64 * 1024)));
    expect(records.every((record) => record.length <= 64 * 1024 + 32)).toBe(true);
    expect(messages).toEqual([picture]);

    // A prompt with a picture, the other way.
    const prompt = JSON.stringify({ jsonrpc: "2.0", id: 5, method: "sessions.prompt", params: { image: "B".repeat(300_000) } });
    for (const record of splitMessage(prompt, 1)) phone.send(record);
    phone.send(notification("small", {}));
    await until(() => phone.host.received.length === 2);
    expect(phone.host.received).toEqual([prompt, notification("small", {})]);
  });

  it("tells a device whose long message is arriving that it is, about once a second and not once a part", async () => {
    const { open } = await world();
    const phone = await open(createIdentity(), "c1");
    const upload = splitMessage(JSON.stringify({ jsonrpc: "2.0", id: 5, method: "sessions.prompt", params: { image: "B".repeat(600_000) } }), 1);
    for (const record of upload.slice(0, 4)) phone.send(record);
    await until(() => phone.frames().length === 1);
    await settle();
    // Four parts, one word back; the app reads it as "nothing to deliver".
    const first = phone.read();
    expect(first.records).toEqual(["\u0002"]);
    expect(first.messages).toEqual([]);

    await new Promise((resolve) => setTimeout(resolve, 1050));
    phone.send(upload[4]!);
    await until(() => phone.frames().length === 2);
    // The last part completes the message: it is delivered, and that needs no word.
    for (const record of upload.slice(5)) phone.send(record);
    await until(() => phone.host.received.length === 1);
    await settle();
    expect(phone.frames().length).toBe(2);
    expect(phone.read().messages).toEqual([]);
  });

  it("carries a 20 MB answer", async () => {
    const { open } = await world();
    const phone = await open(createIdentity(), "c1");
    const big = response(1, { data: "Z".repeat(20 * 1024 * 1024) });
    phone.host.transport.send(big);
    let whole: string | undefined;
    await until(() => {
      const { messages } = phone.read();
      whole = messages[0] ?? whole;
      return whole !== undefined;
    }, 20_000);
    expect(whole!.length).toBe(big.length);
    expect(whole === big).toBe(true);
    await until(() => phone.host.transport.bufferedAmount!() === 0);
  }, 30_000);

  it("new host, app from before parts: everything in one frame, exactly as before", async () => {
    const { open } = await world();
    const oldPhone = await open(createIdentity(), "c1", false);
    expect(oldPhone.welcome).not.toHaveProperty("frag");
    const picture = response(1, { data: "A".repeat(1024 * 1024) });
    oldPhone.host.transport.send(picture);
    oldPhone.host.transport.send(response(2, {}));
    await until(() => oldPhone.frames().length === 2);
    expect(oldPhone.read().records).toEqual([picture, response(2, {})]);

    oldPhone.send(notification("from-old-app", { text: "x".repeat(200_000) }));
    await until(() => oldPhone.host.received.length === 1);
    expect(oldPhone.host.received[0]).toBe(notification("from-old-app", { text: "x".repeat(200_000) }));
  });

  it("gateway from before flow control, new host and new app: no parts are agreed, no frame is held", async () => {
    const { open, auths } = await world({ flow: false });
    // The host still says `flow`; such a gateway drops the field.
    expect(auths[0]).toMatchObject({ flow: 1 });
    const phone = await open(createIdentity(), "c1");
    expect(phone.agreed).toBe(false);
    expect(phone.welcome).not.toHaveProperty("frag");
    const picture = response(1, { data: "A".repeat(1024 * 1024) });
    phone.host.transport.send(picture);
    await until(() => phone.frames().length === 1);
    expect(phone.read().records).toEqual([picture]);
    await until(() => phone.host.transport.bufferedAmount!() === 0);
  });

  it("closes the channel on a part that can't follow the last, and on a message past the size limit", async () => {
    const { open } = await world();
    const device = createIdentity();
    const phone = await open(device, "c1");
    const records = splitMessage("x".repeat(300_000), 1);
    phone.send(records[0]!);
    phone.send(records[2]!);
    // The local close callback can run before the gateway receives its WebSocket notification.
    await until(() => phone.host.closed && phone.closes().length > 0);
    expect(phone.closes().map((entry) => (entry.frame as { reason?: string }).reason)).toEqual(["bad frame"]);
    expect(phone.host.received).toEqual([]);

    const again = await open(device, "c2");
    again.send("\u00017.0.0\n");
    await until(() => again.host.closed);
  });

  it("does not send a message longer than a channel carries, and keeps the channel", async () => {
    const { open, logs } = await world();
    const phone = await open(createIdentity(), "c1");
    phone.host.transport.send("x".repeat(40 * 1024 * 1024 + 1));
    phone.host.transport.send(response(1, {}));
    await until(() => phone.frames().length === 1);
    expect(phone.read().messages).toEqual([response(1, {})]);
    expect(phone.host.closed).toBe(false);
    expect(logs.some((line) => line.includes("longer than a channel carries"))).toBe(true);
  });
});

describe("a device the gateway says is backed up", () => {
  it("has its frames wait on the host, counted in bufferedAmount with what the gateway reported, and sent in order once it drains", async () => {
    const { open, flow } = await world();
    const slow = createIdentity();
    const other = createIdentity();
    const phone = await open(slow, "c1");
    const tablet = await open(other, "c1");
    expect(phone.host.transport.bufferedAmount!()).toBe(0);

    flow(slow, "slow", 1_500_000);
    await until(() => phone.host.transport.bufferedAmount!() >= 1_500_000);

    const messages = [notification("session.event", { seq: 1, text: "a".repeat(1000) }), notification("session.event", { seq: 2 }), response(9, { ok: true })];
    for (const message of messages) phone.host.transport.send(message);
    tablet.host.transport.send(response(1, "for the other device"));
    await until(() => tablet.frames().length === 1);
    await settle();
    // Nothing for the slow device went to the gateway; the other device isn't held up.
    expect(phone.frames()).toEqual([]);
    expect(phone.host.transport.bufferedAmount!()).toBeGreaterThanOrEqual(1_500_000 + messages.reduce((sum, message) => sum + message.length, 0));
    expect(tablet.host.transport.bufferedAmount!()).toBe(0);
    expect(phone.host.closed).toBe(false);

    flow(slow, "ok", 200_000);
    await until(() => phone.frames().length === 3);
    expect(phone.read().messages).toEqual(messages);
    await until(() => phone.host.transport.bufferedAmount!() === 0);
  });

  it("gets a short answer before the rest of a long one, but never ahead of an event", async () => {
    const { open, flow } = await world();
    const device = createIdentity();
    const phone = await open(device, "c1");
    flow(device, "slow", 1_200_000);
    await until(() => phone.host.transport.bufferedAmount!() > 0);

    const picture = response(1, { data: "P".repeat(500_000) });
    const heartbeat = response(2, {});
    const events = notification("session.events", { events: "e".repeat(300_000) });
    const after = notification("session.event", { seq: 2 });
    const restored = response(3, { session: "restored" });
    for (const message of [picture, heartbeat, events, after, restored]) phone.host.transport.send(message);
    flow(device, "ok", 0);
    await until(() => phone.host.transport.bufferedAmount!() === 0);
    await until(() => phone.frames().length >= 16);
    const { records, messages } = phone.read();
    // The heartbeat's answer passed the picture; the answer sent after the events did not pass them.
    expect(records[0]).toBe(heartbeat);
    expect(messages).toEqual([heartbeat, picture, events, after, restored]);
  });

  it("an app from before parts is paced the same way, with its messages whole and in order", async () => {
    const { open, flow } = await world();
    const device = createIdentity();
    const oldPhone = await open(device, "c1", false);
    flow(device, "slow", 2_000_000);
    await until(() => oldPhone.host.transport.bufferedAmount!() >= 2_000_000);
    const messages = [response(1, { data: "P".repeat(500_000) }), response(2, {}), notification("n", {})];
    for (const message of messages) oldPhone.host.transport.send(message);
    await settle();
    expect(oldPhone.frames()).toEqual([]);
    flow(device, "ok", 0);
    await until(() => oldPhone.frames().length === 3);
    expect(oldPhone.read().records).toEqual(messages);
  });

  it("is forgotten with what waited for it when it goes offline, and a new channel from it starts clean", async () => {
    const { open, flow, presence } = await world();
    const device = createIdentity();
    const phone = await open(device, "c1");
    flow(device, "slow", 1_500_000);
    await until(() => phone.host.transport.bufferedAmount!() > 0);
    phone.host.transport.send(response(1, { data: "P".repeat(500_000) }));
    await settle();
    expect(phone.frames()).toEqual([]);

    // The gateway closed it: presence first, then nothing left to wait for.
    presence(device, false);
    flow(device, "ok", 0);
    await until(() => phone.host.closed);
    await settle();
    expect(phone.frames()).toEqual([]);

    presence(device, true);
    const back = await open(device, "c2");
    expect(back.host.transport.bufferedAmount!()).toBe(0);
    back.host.transport.send(response(1, {}));
    await until(() => back.frames().length === 1);
    expect(back.read().messages).toEqual([response(1, {})]);
  });

  it("is forgotten when the gateway connection breaks: what a gateway said holds for that connection only", async () => {
    const { open, flow, reconnect } = await world();
    const device = createIdentity();
    const phone = await open(device, "c1");
    flow(device, "slow", 1_500_000);
    await until(() => phone.host.transport.bufferedAmount!() > 0);
    phone.host.transport.send(response(1, { data: "P".repeat(200_000) }));
    await reconnect();
    expect(phone.host.closed).toBe(true);

    const back = await open(device, "c2");
    expect(back.host.transport.bufferedAmount!()).toBe(0);
    back.host.transport.send(response(2, {}));
    await until(() => back.frames().length === 1);
    expect(back.read().messages).toEqual([response(2, {})]);
  });

  it("stays held for a channel opened while it is still backed up", async () => {
    const { open, flow } = await world();
    const device = createIdentity();
    const first = await open(device, "c1");
    flow(device, "slow", 1_500_000);
    await until(() => first.host.transport.bufferedAmount!() > 0);
    const second = await open(device, "c2");
    expect(second.host.transport.bufferedAmount!()).toBeGreaterThanOrEqual(1_500_000);
    second.host.transport.send(response(1, {}));
    await settle();
    expect(second.frames()).toEqual([]);
    flow(device, "ok", 0);
    await until(() => second.frames().length === 1);
  });

  it("sends what a channel had waiting before the close the host announces, unless the device is backed up", async () => {
    const { open, flow } = await world();
    const device = createIdentity();
    const phone = await open(device, "c1");
    const last = response(1, { data: "L".repeat(200_000) });
    phone.host.transport.send(last);
    phone.host.transport.close();
    await until(() => phone.closes().length === 1);
    expect(phone.read().messages).toEqual([last]);

    const held = await open(device, "c2");
    flow(device, "slow", 1_500_000);
    await until(() => held.host.transport.bufferedAmount!() > 0);
    held.host.transport.send(last);
    held.host.transport.close();
    await until(() => held.closes().length === 1);
    expect(held.frames()).toEqual([]);
  });
});
