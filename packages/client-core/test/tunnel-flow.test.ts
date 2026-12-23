import { afterEach, describe, expect, it, vi } from "vitest";
import {
  answerTunnel,
  createIdentity,
  FragmentAssembler,
  publicIdentity,
  splitMessage,
  type Identity,
  type PublicIdentity,
  type RelayClient,
  type RelayStatus,
  type SecureChannel,
  type TunnelFrame,
} from "@linkshell/wire";
import { HostLink, type SocketLike } from "../src/host-link.js";
import { TunnelSocket } from "../src/tunnel-socket.js";

// The device's end of a channel with computers and gateways of either age, and what a HostLink
// takes for a dead connection while a long message is crossing.

class FakeRelay {
  status: RelayStatus = "online";
  /** What the gateway's `ready` said. */
  flowControlled = true;
  bufferedAmount = 0;
  readonly sent: { to: string; frame: TunnelFrame }[] = [];
  private readonly frameListeners = new Set<(from: PublicIdentity, via: "paired" | "account", frame: TunnelFrame) => void>();

  onFrame(fn: (from: PublicIdentity, via: "paired" | "account", frame: TunnelFrame) => void) {
    this.frameListeners.add(fn);
    return () => this.frameListeners.delete(fn);
  }
  onUndeliverable() {
    return () => {};
  }
  onStatus() {
    return () => {};
  }
  on() {
    return () => {};
  }
  waitOnline() {
    return Promise.resolve(true);
  }
  send(to: string, frame: TunnelFrame) {
    this.sent.push({ to, frame });
  }
  emit(from: PublicIdentity, frame: TunnelFrame) {
    for (const fn of this.frameListeners) fn(from, "paired", frame);
  }
}

afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
});

/** Opens a channel; `host` answers as a computer of that age would. */
async function channel(options: { hostFragments: boolean; gatewayFlow?: boolean; appFragments?: boolean }) {
  const device: Identity = createIdentity();
  const machine = createIdentity();
  const machinePub = publicIdentity(machine);
  const relay = new FakeRelay();
  relay.flowControlled = options.gatewayFlow ?? true;
  const socket = new TunnelSocket(relay as unknown as RelayClient, device, machinePub, options.appFragments === undefined ? {} : { fragments: options.appFragments });
  const received: string[] = [];
  const errors: unknown[] = [];
  socket.onmessage = (event) => received.push(String(event.data));
  socket.onerror = (event) => errors.push(event);
  await Promise.resolve();
  await Promise.resolve();
  const hello = relay.sent[0]!.frame as Extract<TunnelFrame, { k: "hello" }>;
  const answered = answerTunnel(machine, publicIdentity(device), hello, options.hostFragments ? { fragments: true } : {});
  relay.emit(machinePub, answered.welcome);
  expect(socket.readyState).toBe(1);
  const hostChannel: SecureChannel = answered.channel;
  let read = 1;
  return {
    relay,
    socket,
    hello,
    received,
    errors,
    agreed: answered.fragments,
    /** Records the computer has received since the last call, opened. */
    records() {
      const frames = relay.sent.slice(read);
      read += frames.length;
      return frames.filter((entry) => entry.frame.k === "data").map((entry) => hostChannel.open((entry.frame as Extract<TunnelFrame, { k: "data" }>).box));
    },
    fromHost: (record: string) => relay.emit(machinePub, { k: "data", ch: hello.ch, box: hostChannel.seal(record) }),
  };
}

const prompt = (chars: number) => JSON.stringify({ jsonrpc: "2.0", id: 3, method: "sessions.prompt", params: { image: "I".repeat(chars) } });
const answer = (chars: number) => JSON.stringify({ jsonrpc: "2.0", id: 3, result: { data: "D".repeat(chars) } });

describe("TunnelSocket and long messages", () => {
  it("new app, new computer, new gateway: sends and receives in parts", async () => {
    const link = await channel({ hostFragments: true });
    expect(link.hello).toMatchObject({ frag: 1 });
    expect(link.agreed).toBe(true);

    const upload = prompt(300_000);
    link.socket.send(upload);
    link.socket.send('{"jsonrpc":"2.0","method":"after"}');
    const records = link.records();
    expect(records.length).toBe(Math.ceil(upload.length / (64 * 1024)) + 1);
    const assembler = new FragmentAssembler();
    expect(records.map((record) => assembler.accept(record)).filter((text) => text !== undefined)).toEqual([upload, '{"jsonrpc":"2.0","method":"after"}']);

    // Each part of an arriving message shows as an empty message (a sign of life), then the whole.
    const download = answer(200_000);
    const parts = splitMessage(download, 1);
    for (const part of parts) link.fromHost(part);
    expect(link.received.slice(0, -1)).toEqual(parts.slice(0, -1).map(() => ""));
    expect(link.received.at(-1)).toBe(download);
    expect(link.errors).toEqual([]);
  });

  it("shows the computer's word that an upload is arriving as an empty message", async () => {
    const link = await channel({ hostFragments: true });
    link.fromHost("\u0002");
    expect(link.received).toEqual([""]);
    expect(link.errors).toEqual([]);
    expect(link.socket.readyState).toBe(1);
  });

  it("new app, computer from before parts: whole messages both ways", async () => {
    const link = await channel({ hostFragments: false });
    expect(link.hello).toMatchObject({ frag: 1 });
    expect(link.agreed).toBe(false);
    const upload = prompt(300_000);
    link.socket.send(upload);
    expect(link.records()).toEqual([upload]);
    const download = answer(200_000);
    link.fromHost(download);
    expect(link.received).toEqual([download]);
  });

  it("gateway from before flow control: parts are not even offered", async () => {
    const link = await channel({ hostFragments: true, gatewayFlow: false });
    expect(link.hello).not.toHaveProperty("frag");
    expect(link.agreed).toBe(false);
    const upload = prompt(300_000);
    link.socket.send(upload);
    expect(link.records()).toEqual([upload]);
  });

  it("an app that doesn't offer parts gets none from a new computer", async () => {
    const link = await channel({ hostFragments: true, appFragments: false });
    expect(link.hello).not.toHaveProperty("frag");
    expect(link.agreed).toBe(false);
  });

  it("closes on a part that can't follow the last", async () => {
    const link = await channel({ hostFragments: true });
    const parts = splitMessage(answer(200_000), 1);
    link.fromHost(parts[0]!);
    link.fromHost(parts[2]!);
    expect(link.socket.readyState).toBe(3);
    expect(link.errors).toHaveLength(1);
    expect(link.received).toEqual([""]);
  });

  it("counts what it has still to send, and sends it before its own close", async () => {
    const link = await channel({ hostFragments: true });
    // The gateway connection is full: parts wait in the socket.
    link.relay.bufferedAmount = 2_000_000;
    const upload = prompt(300_000);
    link.socket.send(upload);
    expect(link.records()).toEqual([]);
    expect(link.socket.bufferedAmount).toBe(2_000_000 + upload.length);
    link.socket.close();
    const frames = link.relay.sent.slice(1);
    expect(frames.at(-1)!.frame.k).toBe("close");
    expect(frames.slice(0, -1).every((entry) => entry.frame.k === "data")).toBe(true);
    expect(frames.length).toBe(Math.ceil(upload.length / (64 * 1024)) + 1);
  });
});

type RpcFrame = { id?: number; method?: string; params?: Record<string, unknown> };

class MockSocket implements SocketLike {
  readyState = 0;
  bufferedAmount = 0;
  onopen: SocketLike["onopen"] = null;
  onclose: SocketLike["onclose"] = null;
  onerror: SocketLike["onerror"] = null;
  onmessage: SocketLike["onmessage"] = null;
  readonly sent: RpcFrame[] = [];
  /** Answers `machine.info`, as a healthy computer does. */
  answering = true;
  terminated = 0;

  open() {
    this.readyState = 1;
    this.onopen?.({});
  }
  close() {
    this.readyState = 3;
    this.onclose?.({ code: 1000, reason: "closed" });
  }
  terminate() {
    this.terminated += 1;
    this.readyState = 3;
  }
  send(data: string) {
    const frame = JSON.parse(data) as RpcFrame;
    this.sent.push(frame);
    if (this.answering && frame.method === "machine.info" && frame.id !== undefined) {
      this.onmessage?.({ data: JSON.stringify({ jsonrpc: "2.0", id: frame.id, result: { machineId: "host", hostname: "Mac", platform: "darwin", hostVersion: "test", agents: [] } }) });
    }
  }
  heartbeats() {
    return this.sent.filter((frame) => frame.method === "machine.info" && frame.params?.ping === true).length;
  }
}

async function onlineLink(heartbeatMs = 25_000) {
  const sockets: MockSocket[] = [];
  const statuses: string[] = [];
  const link = new HostLink({
    url: "ws://host",
    heartbeatMs,
    minBackoffMs: 1_000_000,
    createSocket: () => {
      const socket = new MockSocket();
      sockets.push(socket);
      return socket;
    },
  });
  link.onStatus((status) => statuses.push(status));
  link.start();
  sockets[0]!.open();
  await vi.advanceTimersByTimeAsync(0);
  expect(link.status).toBe("online");
  statuses.length = 0;
  return { link, sockets, statuses };
}

describe("HostLink liveness while a long message crosses", () => {
  it("stays connected through unanswered heartbeats as long as anything arrives, and reconnects once the link goes silent", async () => {
    vi.useFakeTimers();
    const { link, sockets, statuses } = await onlineLink();
    const socket = sockets[0]!;
    try {
      // A 13 MB picture takes two minutes on this link: its parts arrive, the heartbeat's answer is behind them.
      socket.answering = false;
      const parts = setInterval(() => socket.onmessage?.({ data: "" }), 2000);
      await vi.advanceTimersByTimeAsync(120_000);
      expect(socket.heartbeats()).toBeGreaterThanOrEqual(4);
      expect(statuses).toEqual([]);
      expect(link.status).toBe("online");
      expect(sockets).toHaveLength(1);

      // The link dies. Found by the next heartbeat that hears nothing: at most 25 s + 10 s later.
      clearInterval(parts);
      await vi.advanceTimersByTimeAsync(36_000);
      expect(socket.terminated).toBe(1);
      // Dropped at once and dialled again.
      expect(sockets).toHaveLength(2);
    } finally {
      link.stop();
    }
  });

  it("stays connected while its own long message is going out, and reconnects when that stops moving", async () => {
    vi.useFakeTimers();
    const { link, sockets, statuses } = await onlineLink();
    const socket = sockets[0]!;
    try {
      socket.answering = false;
      void link.call("sessions.prompt", { sessionId: "s", prompt: [{ type: "text", text: "x".repeat(4_000_000) }] } as never, 0).catch(() => {});
      await vi.advanceTimersByTimeAsync(0);
      socket.bufferedAmount = 4_000_000;
      const uploading = setInterval(() => (socket.bufferedAmount -= 20_000), 1000);
      await vi.advanceTimersByTimeAsync(100_000);
      expect(statuses).toEqual([]);
      expect(link.status).toBe("online");

      clearInterval(uploading);
      await vi.advanceTimersByTimeAsync(36_000);
      expect(socket.terminated).toBe(1);
      // Dropped at once and dialled again.
      expect(sockets).toHaveLength(2);
    } finally {
      link.stop();
    }
  });

  it("still gives up on a silent connection after one unanswered heartbeat", async () => {
    vi.useFakeTimers();
    const { link, sockets } = await onlineLink();
    const socket = sockets[0]!;
    try {
      socket.answering = false;
      await vi.advanceTimersByTimeAsync(25_000 + 9_999);
      expect(link.status).toBe("online");
      await vi.advanceTimersByTimeAsync(1);
      expect(socket.terminated).toBe(1);
      // Dropped at once and dialled again.
      expect(sockets).toHaveLength(2);
    } finally {
      link.stop();
    }
  });

  it("a foreground probe takes arriving data for an answer, and silence for none", async () => {
    vi.useFakeTimers();
    const { link, sockets, statuses } = await onlineLink(0);
    const socket = sockets[0]!;
    try {
      socket.answering = false;
      const busy = link.probe(2500);
      socket.onmessage?.({ data: "" });
      await vi.advanceTimersByTimeAsync(2500);
      expect(await busy).toBe(true);
      expect(statuses).toEqual([]);

      const silent = link.probe(2500);
      await vi.advanceTimersByTimeAsync(2500);
      expect(await silent).toBe(false);
      expect(socket.terminated).toBe(1);
    } finally {
      link.stop();
    }
  });
});
