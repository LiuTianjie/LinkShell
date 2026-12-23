import { afterEach, describe, expect, it, vi } from "vitest";
import { createIdentity, publicIdentity } from "../src/crypto.js";
import { RelayClient, type RelaySocket } from "../src/relay-client.js";
import { answerTunnel, clientFrameSchema, openTunnel, serverFrameSchema, tunnelFrameSchema, type ClientFrame } from "../src/relay.js";
import {
  FragmentAssembler,
  FragmentError,
  FRAGMENT_CHARS,
  MAX_MESSAGE_CHARS,
  PROGRESS_RECORD,
  SendProgress,
  splitMessage,
  TunnelOutbox,
} from "../src/tunnel-stream.js";

afterEach(() => {
  vi.useRealTimers();
});

function reassemble(records: string[], assembler = new FragmentAssembler()): (string | undefined)[] {
  return records.map((record) => assembler.accept(record));
}

const response = (id: number, result: unknown) => JSON.stringify({ jsonrpc: "2.0", id, result });
const notification = (method: string, params: unknown) => JSON.stringify({ jsonrpc: "2.0", method, params });

describe("long messages in parts", () => {
  it("puts a message back together exactly, and hands a whole message through untouched", () => {
    const text = JSON.stringify({ jsonrpc: "2.0", id: 7, result: { data: "ab".repeat(100_000) } });
    const records = splitMessage(text, 1);
    expect(records.length).toBe(Math.ceil(text.length / FRAGMENT_CHARS));
    const out = reassemble(records);
    expect(out.slice(0, -1).every((entry) => entry === undefined)).toBe(true);
    expect(out.at(-1)).toBe(text);

    const assembler = new FragmentAssembler();
    expect(assembler.accept('{"jsonrpc":"2.0","method":"x"}')).toBe('{"jsonrpc":"2.0","method":"x"}');
    expect(assembler.pending).toBe(0);
  });

  it("carries a 20 MB message", () => {
    const text = `{"jsonrpc":"2.0","id":1,"result":{"data":"${"A".repeat(20 * 1024 * 1024)}"}}`;
    const assembler = new FragmentAssembler();
    let whole: string | undefined;
    for (const record of splitMessage(text, 3)) whole = assembler.accept(record);
    expect(whole?.length).toBe(text.length);
    expect(whole === text).toBe(true);
    expect(assembler.pendingChars).toBe(0);
  });

  it("never cuts between the halves of a surrogate pair, so each part survives UTF-8 on its own", () => {
    const text = "😀".repeat(1000) + "x" + "😀".repeat(1000);
    for (const size of [1, 2, 3, 7, 64]) {
      const records = splitMessage(text, 1, size);
      const viaUtf8 = records.map((record) => new TextDecoder().decode(new TextEncoder().encode(record)));
      expect(reassemble(viaUtf8).at(-1)).toBe(text);
    }
  });

  it("keeps messages apart by number when their parts alternate", () => {
    const a = "a".repeat(250);
    const b = "b".repeat(250);
    const ra = splitMessage(a, 1, 100);
    const rb = splitMessage(b, 2, 100);
    const out = reassemble([ra[0]!, rb[0]!, ra[1]!, rb[1]!, rb[2]!, ra[2]!]);
    expect(out).toEqual([undefined, undefined, undefined, undefined, b, a]);
  });

  it("refuses a part out of order, a missing part, a message started twice, an empty or unreadable part", () => {
    const records = splitMessage("x".repeat(500), 9, 100);
    expect(() => reassemble([records[0]!, records[2]!])).toThrow(FragmentError);
    expect(() => reassemble([records[1]!])).toThrow(FragmentError);
    expect(() => reassemble([records[0]!, records[0]!])).toThrow(FragmentError);
    expect(() => reassemble([records[0]!, records[1]!, records[1]!])).toThrow(FragmentError);
    expect(() => reassemble(["\u00019.0.0\n"])).toThrow(FragmentError);
    expect(() => reassemble(["\u0001nonsense"])).toThrow(FragmentError);
    expect(() => reassemble(["\u00019.0.2\nabc"])).toThrow(FragmentError);
  });

  it("holds no more than one message's size, however many messages a peer starts", () => {
    const assembler = new FragmentAssembler({ maxMessageChars: 1000 });
    const tooLong = splitMessage("x".repeat(1001), 1, 100);
    expect(() => reassemble(tooLong, assembler)).toThrow("too long");

    const shared = new FragmentAssembler({ maxMessageChars: 1000 });
    const first = splitMessage("a".repeat(900), 1, 300);
    const second = splitMessage("b".repeat(900), 2, 300);
    shared.accept(first[0]!);
    shared.accept(first[1]!);
    shared.accept(second[0]!);
    expect(() => shared.accept(second[1]!)).toThrow("too long");

    const many = new FragmentAssembler({ maxMessages: 2 });
    many.accept(splitMessage("a".repeat(20), 1, 10)[0]!);
    many.accept(splitMessage("a".repeat(20), 2, 10)[0]!);
    expect(() => many.accept(splitMessage("a".repeat(20), 3, 10)[0]!)).toThrow("too many");
    expect(MAX_MESSAGE_CHARS).toBe(40 * 1024 * 1024);
  });

  it("takes a progress record for nothing to deliver, in the middle of a message or outside one", () => {
    const assembler = new FragmentAssembler();
    const records = splitMessage("x".repeat(300), 1, 100);
    expect(reassemble([PROGRESS_RECORD, records[0]!, PROGRESS_RECORD, records[1]!, records[2]!], assembler)).toEqual([undefined, undefined, undefined, undefined, "x".repeat(300)]);
  });

  it("forgets unfinished messages when its channel closes", () => {
    const assembler = new FragmentAssembler();
    assembler.accept(splitMessage("x".repeat(300), 1, 100)[0]!);
    expect(assembler.pending).toBe(1);
    expect(assembler.pendingChars).toBe(100);
    assembler.clear();
    expect(assembler.pending).toBe(0);
    expect(assembler.pendingChars).toBe(0);
  });
});

describe("the handshake agrees on parts", () => {
  const device = createIdentity();
  const machine = createIdentity();

  it("new device and new computer: both sides split", () => {
    const opening = openTunnel(device, publicIdentity(machine), "c1", { fragments: true });
    expect(opening.hello).toMatchObject({ k: "hello", frag: 1 });
    const hello = tunnelFrameSchema.parse(JSON.parse(JSON.stringify(opening.hello)));
    if (hello.k !== "hello") throw new Error("hello expected");
    const answer = answerTunnel(machine, publicIdentity(device), hello, { fragments: true });
    expect(answer.fragments).toBe(true);
    expect(answer.welcome).toMatchObject({ k: "welcome", frag: 1 });
    if (answer.welcome.k !== "welcome") throw new Error("welcome expected");
    expect(opening.fragments(answer.welcome)).toBe(true);

    // Parts ride the channel like any message: sealed in order, opened in order.
    const sending = answer.channel;
    const receiving = opening.accept(answer.welcome);
    const text = response(1, { data: "z".repeat(300_000) });
    const assembler = new FragmentAssembler();
    let whole: string | undefined;
    for (const record of splitMessage(text, 1)) whole = assembler.accept(receiving.open(sending.seal(record)));
    expect(whole).toBe(text);
  });

  it("new device, computer from before parts: whole messages", () => {
    const opening = openTunnel(device, publicIdentity(machine), "c2", { fragments: true });
    if (opening.hello.k !== "hello") throw new Error("hello expected");
    const answer = answerTunnel(machine, publicIdentity(device), opening.hello);
    expect(answer.fragments).toBe(false);
    expect(answer.welcome).not.toHaveProperty("frag");
    if (answer.welcome.k !== "welcome") throw new Error("welcome expected");
    expect(opening.fragments(answer.welcome)).toBe(false);
    expect(opening.accept(answer.welcome).open(answer.channel.seal("hi"))).toBe("hi");
  });

  it("device from before parts, new computer: whole messages", () => {
    const opening = openTunnel(device, publicIdentity(machine), "c3");
    expect(opening.hello).not.toHaveProperty("frag");
    if (opening.hello.k !== "hello") throw new Error("hello expected");
    const answer = answerTunnel(machine, publicIdentity(device), opening.hello, { fragments: true });
    expect(answer.fragments).toBe(false);
    expect(answer.welcome).not.toHaveProperty("frag");
  });

  it("a welcome that claims parts nobody offered is not believed", () => {
    const opening = openTunnel(device, publicIdentity(machine), "c4");
    if (opening.hello.k !== "hello") throw new Error("hello expected");
    const answer = answerTunnel(machine, publicIdentity(device), opening.hello);
    if (answer.welcome.k !== "welcome") throw new Error("welcome expected");
    expect(opening.fragments({ ...answer.welcome, frag: 1 })).toBe(false);
  });

  it("frames keep parsing for peers that don't know the new fields, which are dropped", () => {
    const auth = { t: "auth", role: "machine", identity: publicIdentity(machine), signature: "s", name: "Mac", flow: 1, notInventedYet: true };
    const parsed = clientFrameSchema.parse(auth);
    expect(parsed).toMatchObject({ t: "auth", flow: 1 });
    // What an older gateway does with `flow` is what this one does with a field it doesn't know.
    expect(parsed).not.toHaveProperty("notInventedYet");
    expect(tunnelFrameSchema.parse({ k: "hello", ch: "c", eph: "e", sig: "s", later: 2 })).toEqual({ k: "hello", ch: "c", eph: "e", sig: "s" });
    expect(serverFrameSchema.parse({ t: "flow", to: "d", state: "slow", buffered: 1500000 })).toEqual({ t: "flow", to: "d", state: "slow", buffered: 1500000 });
    expect(serverFrameSchema.safeParse({ t: "flow", to: "d", state: "paused", buffered: 1 }).success).toBe(false);
  });
});

describe("TunnelOutbox", () => {
  function outbox(options: { buffered?: () => number; fragmentChars?: number; highWater?: number; fail?: () => boolean } = {}) {
    const wire: { owner: string; record: string }[] = [];
    const failed: string[] = [];
    const box = new TunnelOutbox<string>({
      write: (owner, record) => {
        if (options.fail?.()) return false;
        wire.push({ owner, record });
        return true;
      },
      buffered: options.buffered ?? (() => 0),
      failed: (owner) => {
        failed.push(owner);
        box.drop(owner);
      },
      fragmentChars: options.fragmentChars ?? 100,
      highWater: options.highWater,
      retryMs: 5,
    });
    /** What a receiver on channel `owner` gets, whole messages in order of completion. */
    const received = (owner: string) => {
      const assembler = new FragmentAssembler();
      return wire.filter((entry) => entry.owner === owner).map((entry) => assembler.accept(entry.record)).filter((text): text is string => text !== undefined);
    };
    return { box, wire, failed, received };
  }

  it("sends at once when nothing holds it back, whole on a channel without parts", () => {
    const { box, wire } = outbox();
    const long = response(1, "x".repeat(1000));
    expect(box.send("old", long, false)).toBe(true);
    expect(wire).toEqual([{ owner: "old", record: long }]);
    expect(box.queued).toBe(0);
  });

  it("splits a long message only on a channel that agreed to parts", () => {
    const { box, wire, received } = outbox();
    const long = response(1, "x".repeat(1000));
    box.send("new", long, true);
    expect(wire.length).toBe(Math.ceil(long.length / 100));
    expect(wire.every((entry) => entry.record.startsWith("\u0001"))).toBe(true);
    expect(received("new")).toEqual([long]);
  });

  it("holds everything while the far side is backed up, counts it, and sends it in order afterwards", () => {
    const { box, wire, received } = outbox();
    box.hold(true);
    const messages = [notification("session.event", { seq: 1 }), response(4, "x".repeat(350)), notification("session.event", { seq: 2 })];
    for (const message of messages) box.send("c", message, true);
    expect(wire).toEqual([]);
    expect(box.queued).toBe(messages.reduce((sum, message) => sum + message.length, 0));
    box.hold(false);
    expect(box.queued).toBe(0);
    expect(received("c")).toEqual(messages);
  });

  it("lets a short answer go ahead of the remaining parts of a long answer", () => {
    const { box, wire, received } = outbox();
    box.hold(true);
    const picture = response(1, "p".repeat(1000));
    const pong = response(2, {});
    box.send("c", picture, true);
    box.send("c", pong, true);
    box.hold(false);
    expect(wire[0]!.record).toBe(pong);
    expect(received("c")).toEqual([pong, picture]);
  });

  it("puts a short answer right after the part that is on its way", () => {
    // The connection takes one part and is then full until the test drains it.
    let buffered = 0;
    const wire: string[] = [];
    const box = new TunnelOutbox<string>({
      write: (_owner, record) => {
        wire.push(record);
        buffered = 200;
        return true;
      },
      buffered: () => buffered,
      failed: () => {},
      fragmentChars: 100,
      highWater: 150,
      retryMs: 1_000_000,
    });
    const picture = response(1, "p".repeat(1000));
    const pong = response(2, {});
    box.send("c", picture, true);
    expect(wire.length).toBe(1);
    box.send("c", pong, true);
    expect(wire.length).toBe(1);
    buffered = 0;
    box.pump();
    expect(wire[1]).toBe(pong);
    const assembler = new FragmentAssembler();
    for (;;) {
      buffered = 0;
      box.pump();
      if (box.queued === 0) break;
    }
    expect(wire.map((record) => assembler.accept(record)).filter((text) => text !== undefined)).toEqual([pong, picture]);
    box.clear();
  });

  it("never lets anything overtake a notification, nor a notification overtake anything of its channel", () => {
    const { box, received } = outbox();
    box.hold(true);
    const events = notification("session.events", { events: "e".repeat(600) });
    const next = notification("session.event", { seq: 9 });
    const answer = response(3, { session: "restored" });
    const picture = response(4, "p".repeat(600));
    const later = response(5, {});
    box.send("c", events, true);
    box.send("c", next, true);
    box.send("c", answer, true);
    box.send("c", picture, true);
    box.send("c", notification("session.event", { seq: 10 }), true);
    box.send("c", later, true);
    box.hold(false);
    expect(received("c")).toEqual([events, next, answer, picture, notification("session.event", { seq: 10 }), later]);
  });

  it("keeps strict order on a channel without parts", () => {
    const { box, received } = outbox();
    box.hold(true);
    const messages = [response(1, "p".repeat(1000)), response(2, {}), notification("n", {})];
    for (const message of messages) box.send("old", message, false);
    box.hold(false);
    expect(received("old")).toEqual(messages);
  });

  it("does not make one channel's short messages wait for another channel's long one", () => {
    const { box, wire } = outbox();
    box.hold(true);
    box.send("a", notification("big", "x".repeat(1000)), true);
    const small = notification("small", {});
    box.send("b", small, true);
    box.hold(false);
    expect(wire[0]).toEqual({ owner: "b", record: small });
  });

  it("stops while the connection's buffer is full and goes on by itself when it drains", async () => {
    let buffered = 10_000;
    const { box, wire, received } = outbox({ buffered: () => buffered, highWater: 1000 });
    const message = response(1, "x".repeat(500));
    box.send("c", message, true);
    expect(wire).toEqual([]);
    expect(box.queued).toBe(message.length);
    buffered = 0;
    await vi.waitFor(() => expect(received("c")).toEqual([message]));
    expect(box.queued).toBe(0);
  });

  it("flushes a closing channel's messages first and forgets a closed one's", () => {
    const { box, wire, received } = outbox();
    box.hold(true);
    const kept = response(1, "k".repeat(300));
    box.send("closing", kept, true);
    box.send("other", notification("n", {}), true);
    box.flush("closing");
    expect(received("closing")).toEqual([kept]);
    expect(wire.some((entry) => entry.owner === "other")).toBe(false);
    box.send("gone", response(2, "g".repeat(300)), true);
    const before = box.queued;
    box.drop("gone");
    expect(box.queued).toBeLessThan(before);
    box.hold(false);
    expect(wire.some((entry) => entry.owner === "gone")).toBe(false);
    expect(box.queued).toBe(0);
  });

  it("reports a record the connection refused, once, and refuses a message no channel carries", () => {
    let refuse = true;
    const { box, failed, wire } = outbox({ fail: () => refuse });
    box.send("c", response(1, "x".repeat(300)), true);
    expect(failed).toEqual(["c"]);
    expect(box.queued).toBe(0);
    refuse = false;
    expect(box.send("c", "x".repeat(MAX_MESSAGE_CHARS + 1), true)).toBe(false);
    expect(wire).toEqual([]);
    // A channel without parts takes it as before: the relay is what refuses it there.
    expect(box.send("c", "x".repeat(MAX_MESSAGE_CHARS + 1), false)).toBe(true);
  });
});

describe("SendProgress", () => {
  it("counts a shrinking backlog, not a socket that reports no buffer or one that only grows", () => {
    const silent = new SendProgress();
    silent.wrote(100);
    expect(silent.look(undefined)).toBe(false);
    silent.wrote(100);
    expect(silent.look(0)).toBe(false);

    const stuck = new SendProgress();
    stuck.wrote(5000);
    expect(stuck.look(5000)).toBe(false);
    stuck.wrote(20);
    expect(stuck.look(5026)).toBe(false);
    expect(stuck.look(5026)).toBe(false);

    // A socket whose number never changes, while pings keep being handed to it.
    const frozen = new SendProgress();
    frozen.wrote(5000);
    expect(frozen.look(5000)).toBe(false);
    frozen.wrote(12);
    expect(frozen.look(5000)).toBe(false);

    const draining = new SendProgress();
    draining.wrote(5000);
    expect(draining.look(5000)).toBe(false);
    expect(draining.look(3000)).toBe(true);
    draining.wrote(4000);
    expect(draining.look(6500)).toBe(true);
    expect(draining.look(6500)).toBe(false);
  });
});

class Socket implements RelaySocket {
  readyState = 1;
  bufferedAmount = 0;
  sent: ClientFrame[] = [];
  terminated = 0;
  onopen: RelaySocket["onopen"] = null;
  onmessage: RelaySocket["onmessage"] = null;
  onclose: RelaySocket["onclose"] = null;
  onerror: RelaySocket["onerror"] = null;
  send(data: string) { this.sent.push(JSON.parse(data) as ClientFrame); }
  close(code?: number, reason?: string) { this.readyState = 3; this.onclose?.({ code, reason }); }
  terminate() { this.terminated += 1; this.readyState = 3; }
  message(frame: unknown) { this.onmessage?.({ data: JSON.stringify(frame) }); }
}

function online(options: { flow?: boolean } = {}) {
  const sockets: Socket[] = [];
  const client = new RelayClient({
    identity: createIdentity(), name: "Test", role: "machine", url: "ws://127.0.0.1/v2/connect", flow: options.flow,
    createSocket: () => { const socket = new Socket(); sockets.push(socket); return socket; },
  });
  client.start();
  sockets[0]!.message({ t: "challenge", nonce: "n" });
  return { client, sockets };
}

describe("RelayClient and the gateway's flow frames", () => {
  it("says `flow` in auth only when asked to, and passes the gateway's word on", async () => {
    const plain = online();
    const asking = online({ flow: true });
    try {
      await vi.waitFor(() => expect(asking.sockets[0]!.sent.length).toBe(1));
      expect(plain.sockets[0]!.sent[0]).not.toHaveProperty("flow");
      expect(asking.sockets[0]!.sent[0]).toMatchObject({ t: "auth", flow: 1 });
      asking.sockets[0]!.message({ t: "ready" });
      const heard: unknown[] = [];
      asking.client.onFlow((to, state, buffered) => heard.push([to, state, buffered]));
      asking.sockets[0]!.message({ t: "flow", to: "phone", state: "slow", buffered: 1200000 });
      asking.sockets[0]!.message({ t: "flow", to: "phone", state: "ok", buffered: 1000 });
      expect(heard).toEqual([["phone", "slow", 1200000], ["phone", "ok", 1000]]);
    } finally {
      plain.client.stop();
      asking.client.stop();
    }
  });

  it("keeps a connection that hears nothing while its own long message is going out, and drops it once that stops", async () => {
    vi.useFakeTimers();
    const { client, sockets } = online();
    try {
      await vi.advanceTimersByTimeAsync(0);
      const socket = sockets[0]!;
      socket.message({ t: "ready" });
      expect(client.status).toBe("online");
      // A long upload: the buffer shrinks, but the pings are behind it and no pong comes back.
      client.send("peer", { k: "data", ch: "c", box: "x".repeat(5_000_000) });
      socket.bufferedAmount = 5_000_000;
      for (let second = 0; second < 120; second += 10) {
        vi.advanceTimersByTime(10_000);
        socket.bufferedAmount -= 300_000;
        expect(client.status).toBe("online");
      }
      expect(socket.terminated).toBe(0);
      // The link dies: nothing leaves any more, nothing arrives.
      vi.advanceTimersByTime(40_000);
      expect(socket.terminated).toBe(1);
      expect(client.status).toBe("offline");
    } finally {
      client.stop();
    }
  });

  it("still takes a silent connection with nothing to send for dead in about 30 s", async () => {
    vi.useFakeTimers();
    const { client, sockets } = online();
    try {
      await vi.advanceTimersByTimeAsync(0);
      sockets[0]!.message({ t: "ready" });
      vi.advanceTimersByTime(20_000);
      expect(client.status).toBe("online");
      vi.advanceTimersByTime(10_000);
      expect(sockets[0]!.terminated).toBe(1);
      expect(client.status).toBe("offline");
    } finally {
      client.stop();
    }
  });

  it("a probe is answered by a draining send buffer as well as by a pong", async () => {
    vi.useFakeTimers();
    const { client, sockets } = online();
    try {
      await vi.advanceTimersByTimeAsync(0);
      const socket = sockets[0]!;
      socket.message({ t: "ready" });
      client.send("peer", { k: "data", ch: "c", box: "x".repeat(2_000_000) });
      socket.bufferedAmount = 2_000_000;
      client.probe(8000);
      socket.bufferedAmount = 1_500_000;
      vi.advanceTimersByTime(8000);
      expect(client.status).toBe("online");
      // Stuck buffer: the next probe finds nothing moved.
      client.probe(8000);
      vi.advanceTimersByTime(8000);
      expect(socket.terminated).toBe(1);
    } finally {
      client.stop();
    }
  });
});
