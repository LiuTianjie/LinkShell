import { afterEach, describe, expect, it, vi } from "vitest";
import { answerTunnel, createIdentity, publicIdentity, type TunnelFrame } from "@linkshell/wire";
import { HostLink, type SocketLike } from "../src/host-link.js";
import {
  HybridLanGatewaySocket,
  LanE2eeSocket,
  type HybridExhaustion,
  type HybridLanGatewaySocketOptions,
} from "../src/lan-socket.js";

class FakeSocket implements SocketLike {
  readyState = 0;
  bufferedAmount = 0;
  onopen: SocketLike["onopen"] = null;
  onclose: SocketLike["onclose"] = null;
  onerror: SocketLike["onerror"] = null;
  onmessage: SocketLike["onmessage"] = null;
  readonly sent: string[] = [];
  closeCalls = 0;

  send(data: string) {
    this.sent.push(data);
  }
  close() {
    this.closeCalls += 1;
    this.readyState = 3;
  }
  open() {
    this.readyState = 1;
    this.onopen?.({ from: this });
  }
  error(event: unknown) {
    this.onerror?.(event);
  }
  drop(event: unknown = { code: 1006 }) {
    this.readyState = 3;
    this.onclose?.(event);
  }
  receive(data: unknown) {
    this.onmessage?.({ data });
  }
}

/** A socket of the kind that can be dropped without a goodbye. */
class TerminableSocket extends FakeSocket {
  terminateCalls = 0;
  terminate() {
    this.terminateCalls += 1;
    this.readyState = 3;
  }
}

function race(overrides: Partial<HybridLanGatewaySocketOptions> = {}) {
  const lan = new FakeSocket();
  const gateway = new FakeSocket();
  const exhausted: HybridExhaustion[] = [];
  const routes: string[] = [];
  const lanFailures: string[] = [];
  const dialled: string[] = [];
  const hybrid = new HybridLanGatewaySocket({
    openLan: () => {
      dialled.push("lan");
      return lan;
    },
    openGateway: () => {
      dialled.push("gateway");
      return gateway;
    },
    happyEyeballsDelayMs: 100,
    lanTimeoutMs: 1000,
    onRouteSelected: (route) => routes.push(route),
    onLanFailed: (reason) => lanFailures.push(reason),
    reportExhausted: (exhaustion) => {
      exhausted.push(exhaustion);
      return { error: exhaustion.lastError, reason: exhaustion.lanCloseReason ?? exhaustion.step };
    },
    ...overrides,
  });
  const events: unknown[][] = [];
  hybrid.onopen = (event) => events.push(["open", event]);
  hybrid.onmessage = (event) => events.push(["message", event.data]);
  hybrid.onerror = (event) => events.push(["error", event]);
  hybrid.onclose = (event) => events.push(["close", event]);
  return { hybrid, lan, gateway, exhausted, routes, lanFailures, dialled, events };
}

afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
});

describe("HybridLanGatewaySocket: which path wins", () => {
  it("dials the LAN alone first and never opens the gateway when the LAN answers within the stagger", () => {
    vi.useFakeTimers();
    const { hybrid, lan, dialled, routes, events } = race();
    expect(dialled).toEqual(["lan"]);
    expect(hybrid.readyState).toBe(0);

    vi.advanceTimersByTime(99);
    lan.open();
    expect(hybrid.readyState).toBe(1);
    expect(routes).toEqual(["lan"]);
    expect(events).toEqual([["open", { from: lan }]]);

    vi.advanceTimersByTime(5000);
    expect(dialled).toEqual(["lan"]);
    expect(hybrid.readyState).toBe(1);
  });

  it("starts the gateway after the stagger and lets a slower LAN still win, closing the gateway", () => {
    vi.useFakeTimers();
    const { hybrid, lan, gateway, dialled, routes } = race();
    vi.advanceTimersByTime(99);
    expect(dialled).toEqual(["lan"]);
    vi.advanceTimersByTime(1);
    expect(dialled).toEqual(["lan", "gateway"]);

    lan.open();
    expect(routes).toEqual(["lan"]);
    expect(gateway.closeCalls).toBe(1);
    expect(gateway.onopen).toBeNull();

    // The loser answering late changes nothing.
    gateway.readyState = 1;
    gateway.onopen?.({});
    expect(routes).toEqual(["lan"]);
    expect(hybrid.readyState).toBe(1);
  });

  it("gives the route to the gateway when it opens first and drops the pending LAN socket", () => {
    vi.useFakeTimers();
    const { hybrid, lan, gateway, routes, lanFailures } = race();
    vi.advanceTimersByTime(100);
    gateway.open();
    expect(routes).toEqual(["gateway"]);
    expect(hybrid.readyState).toBe(1);
    expect(lan.closeCalls).toBe(1);
    // Losing the race is not a LAN failure: the LAN may simply be slower.
    expect(lanFailures).toEqual([]);

    // The LAN timeout that was pending must not end the open connection.
    vi.advanceTimersByTime(5000);
    expect(hybrid.readyState).toBe(1);
  });

  it("starts the gateway at once when the LAN errors, without waiting for the stagger", () => {
    vi.useFakeTimers();
    const { hybrid, lan, gateway, dialled, lanFailures, routes, events } = race();
    vi.advanceTimersByTime(10);
    lan.error({ message: "ECONNREFUSED" });
    expect(dialled).toEqual(["lan", "gateway"]);
    expect(lanFailures).toEqual(["lan_error"]);
    expect(lan.closeCalls).toBe(1);
    // One path is still in the race: nothing is reported yet.
    expect(events).toEqual([]);

    gateway.open();
    expect(routes).toEqual(["gateway"]);
    expect(hybrid.readyState).toBe(1);
  });

  it("starts the gateway at once when the LAN closes, and passes the close reason on", () => {
    vi.useFakeTimers();
    const first = race();
    first.lan.drop({ code: 1006, reason: "bad_identity" });
    expect(first.dialled).toEqual(["lan", "gateway"]);
    expect(first.lanFailures).toEqual(["bad_identity"]);

    const second = race();
    second.lan.drop({ code: 1006, reason: "" });
    expect(second.lanFailures).toEqual(["lan_closed"]);
  });

  it("gives up on a LAN that neither opens nor fails after its timeout, keeping the gateway", () => {
    vi.useFakeTimers();
    const { hybrid, lan, gateway, lanFailures, routes } = race();
    vi.advanceTimersByTime(999);
    expect(lanFailures).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(lanFailures).toEqual(["lan_timeout"]);
    expect(lan.closeCalls).toBe(1);
    expect(hybrid.readyState).toBe(0);

    gateway.open();
    expect(routes).toEqual(["gateway"]);
  });

  it("never waits longer for the gateway than the LAN is given", () => {
    vi.useFakeTimers();
    const { dialled } = race({ happyEyeballsDelayMs: 5000, lanTimeoutMs: 300 });
    vi.advanceTimersByTime(299);
    expect(dialled).toEqual(["lan"]);
    vi.advanceTimersByTime(1);
    expect(dialled).toEqual(["lan", "gateway"]);
  });

  it("falls back to the gateway when the LAN cannot even be dialled", () => {
    vi.useFakeTimers();
    const boom = new Error("no route");
    const { hybrid, gateway, dialled, lanFailures, routes } = race({
      openLan: () => {
        throw boom;
      },
    });
    expect(dialled).toEqual(["gateway"]);
    expect(lanFailures).toEqual(["lan_open_threw"]);
    gateway.open();
    expect(routes).toEqual(["gateway"]);
    expect(hybrid.readyState).toBe(1);
  });
});

describe("HybridLanGatewaySocket: when neither path opens", () => {
  it("ends once, with the error and reason the reporter chose, only after both paths failed", () => {
    vi.useFakeTimers();
    const refusal = { message: "未配对", code: "not_paired" };
    const lanError = { message: "ECONNREFUSED" };
    const { hybrid, lan, gateway, exhausted, events } = race({
      reportExhausted: (exhaustion) => {
        exhausted.push(exhaustion);
        return { error: exhaustion.gatewayError, reason: "chosen" };
      },
    });
    vi.advanceTimersByTime(100);
    gateway.error(refusal);
    expect(events).toEqual([]);
    expect(gateway.closeCalls).toBe(1);

    lan.error(lanError);
    expect(exhausted).toEqual([
      { step: "lan_error", lanCloseReason: undefined, lanError, gatewayError: refusal, lastError: lanError },
    ]);
    expect(events).toEqual([
      ["error", refusal],
      ["close", { code: 4000, reason: "chosen" }],
    ]);
    expect(hybrid.readyState).toBe(3);

    // Nothing left to time out or report twice.
    vi.advanceTimersByTime(5000);
    expect(events).toHaveLength(2);
  });

  it("names the step that ended the last path", () => {
    vi.useFakeTimers();
    const steps = (run: (r: ReturnType<typeof race>) => void) => {
      const r = race();
      run(r);
      return r.exhausted.map((e) => [e.step, e.lanCloseReason]);
    };

    expect(
      steps((r) => {
        r.lan.error({ message: "x" });
        r.gateway.error({ message: "y" });
      }),
    ).toEqual([["gateway_error", undefined]]);

    expect(
      steps((r) => {
        r.lan.error({ message: "x" });
        r.gateway.drop();
      }),
    ).toEqual([["gateway_closed", undefined]]);

    expect(
      steps((r) => {
        vi.advanceTimersByTime(100);
        r.gateway.drop();
        vi.advanceTimersByTime(900);
      }),
    ).toEqual([["lan_timeout", undefined]]);

    expect(
      steps((r) => {
        vi.advanceTimersByTime(100);
        r.gateway.drop();
        r.lan.drop({ reason: "going away" });
      }),
    ).toEqual([["lan_closed", "going away"]]);

    expect(
      steps((r) => {
        vi.advanceTimersByTime(100);
        r.gateway.drop();
        r.lan.drop({});
      }),
    ).toEqual([["lan_closed", undefined]]);
  });

  it("reports a gateway that cannot be dialled after the LAN failed", () => {
    vi.useFakeTimers();
    const boom = new Error("gateway url invalid");
    const lanError = { message: "refused" };
    const { hybrid, lan, exhausted, events } = race({
      openGateway: () => {
        throw boom;
      },
    });
    lan.error(lanError);
    expect(exhausted).toEqual([
      { step: "gateway_fallback_failed", lanCloseReason: undefined, lanError, gatewayError: boom, lastError: boom },
    ]);
    expect(events).toEqual([
      ["error", boom],
      ["close", { code: 4000, reason: "gateway_fallback_failed" }],
    ]);
    expect(hybrid.readyState).toBe(3);
  });

  it("closes without an error event when the reporter has none", () => {
    vi.useFakeTimers();
    const { lan, gateway, events } = race();
    vi.advanceTimersByTime(100);
    gateway.drop();
    lan.drop({ reason: "" });
    expect(events).toEqual([["close", { code: 4000, reason: "lan_closed" }]]);
  });
});

describe("HybridLanGatewaySocket: once a path is open", () => {
  it("carries frames both ways on the winner only", () => {
    vi.useFakeTimers();
    const { hybrid, lan, gateway, events } = race();
    hybrid.send("too early");
    vi.advanceTimersByTime(100);
    gateway.receive("before any winner");
    lan.open();
    events.length = 0;

    hybrid.send('{"id":1}');
    expect(lan.sent).toEqual(['{"id":1}']);
    expect(gateway.sent).toEqual([]);

    lan.receive('{"id":1,"result":{}}');
    expect(events).toEqual([["message", '{"id":1,"result":{}}']]);
  });

  it("forwards the winner's error and close, then stops sending", () => {
    vi.useFakeTimers();
    const { hybrid, lan, events } = race();
    lan.open();
    events.length = 0;

    lan.error({ message: "reset" });
    lan.drop({ code: 1006, reason: "reset" });
    expect(events).toEqual([
      ["error", { message: "reset" }],
      ["close", { code: 1006, reason: "reset" }],
    ]);
    expect(hybrid.readyState).toBe(3);

    hybrid.send("late");
    expect(lan.sent).toEqual([]);
  });

  it("reports the winner's buffered bytes, and none before there is a winner", () => {
    vi.useFakeTimers();
    const { hybrid, lan } = race();
    lan.bufferedAmount = 4096;
    expect(hybrid.bufferedAmount).toBe(0);
    lan.open();
    expect(hybrid.bufferedAmount).toBe(4096);
  });
});

describe("HybridLanGatewaySocket: ending it", () => {
  it("close() mid-race closes both sockets, cancels the timers and closes once", () => {
    vi.useFakeTimers();
    const { hybrid, lan, gateway, events, lanFailures, exhausted } = race();
    vi.advanceTimersByTime(100);
    hybrid.close();
    expect(lan.closeCalls).toBe(1);
    expect(gateway.closeCalls).toBe(1);
    expect(events).toEqual([["close", { code: 1000, reason: "closed" }]]);

    hybrid.close();
    vi.advanceTimersByTime(5000);
    expect(events).toHaveLength(1);
    expect(lanFailures).toEqual([]);
    expect(exhausted).toEqual([]);
  });

  it("close() before the stagger never dials the gateway", () => {
    vi.useFakeTimers();
    const { hybrid, dialled } = race();
    hybrid.close();
    vi.advanceTimersByTime(5000);
    expect(dialled).toEqual(["lan"]);
  });

  it("terminate() drops sockets without a goodbye where they can be, and closes the others", () => {
    vi.useFakeTimers();
    const lan = new TerminableSocket();
    const gateway = new FakeSocket();
    const { hybrid, events } = race({ openLan: () => lan, openGateway: () => gateway });
    vi.advanceTimersByTime(100);
    hybrid.terminate();
    expect(lan.terminateCalls).toBe(1);
    expect(lan.closeCalls).toBe(0);
    expect(gateway.closeCalls).toBe(1);
    expect(events).toEqual([["close", { code: 1000, reason: "closed" }]]);
  });

  it("survives a socket that throws while being closed", () => {
    vi.useFakeTimers();
    const lan = new FakeSocket();
    lan.close = () => {
      throw new Error("already gone");
    };
    const { hybrid, events } = race({ openLan: () => lan });
    hybrid.close();
    expect(events).toEqual([["close", { code: 1000, reason: "closed" }]]);
  });
});

describe("HybridLanGatewaySocket under HostLink", () => {
  class RpcSocket extends FakeSocket {
    override send(data: string) {
      super.send(data);
      const frame = JSON.parse(data) as { id: number; method: string };
      if (frame.method === "machine.info") {
        this.receive(
          JSON.stringify({
            jsonrpc: "2.0",
            id: frame.id,
            result: { machineId: "host", hostname: "Mac", platform: "darwin", hostVersion: "test", agents: [] },
          }),
        );
      }
    }
  }

  it("reconnects with a fresh race after the winning path drops", async () => {
    vi.useFakeTimers();
    const attempts: { lan: RpcSocket; gateway: RpcSocket; route?: string }[] = [];
    const link = new HostLink({
      url: "wss://gateway.example#machine",
      heartbeatMs: 0,
      minBackoffMs: 50,
      maxBackoffMs: 50,
      createSocket: () => {
        const attempt: (typeof attempts)[number] = { lan: new RpcSocket(), gateway: new RpcSocket() };
        attempts.push(attempt);
        return new HybridLanGatewaySocket({
          openLan: () => attempt.lan,
          openGateway: () => attempt.gateway,
          happyEyeballsDelayMs: 100,
          onRouteSelected: (route) => {
            attempt.route = route;
          },
          reportExhausted: ({ lastError, step }) => ({ error: lastError, reason: step }),
        });
      },
    });
    try {
      link.start();
      expect(attempts).toHaveLength(1);
      attempts[0]!.lan.open();
      await vi.advanceTimersByTimeAsync(0);
      expect(link.status).toBe("online");
      expect(attempts[0]!.route).toBe("lan");

      // Wi-Fi goes away: the LAN path drops, the link dials again and this time only the gateway answers.
      attempts[0]!.lan.drop({ code: 1006, reason: "network lost" });
      expect(link.status).toBe("reconnecting");
      await vi.advanceTimersByTimeAsync(1000);
      expect(attempts).toHaveLength(2);

      attempts[1]!.lan.error({ message: "ENETUNREACH" });
      attempts[1]!.gateway.open();
      await vi.advanceTimersByTimeAsync(0);
      expect(attempts[1]!.route).toBe("gateway");
      expect(link.status).toBe("online");
    } finally {
      link.stop();
    }
  });
});

describe("LanE2eeSocket", () => {
  const URL = "ws://192.168.1.42:7878";

  function dial(options: { timeoutMs?: number } = {}) {
    const device = createIdentity();
    const machine = createIdentity();
    const raw = new FakeSocket();
    const urls: string[] = [];
    const socket = new LanE2eeSocket(
      URL,
      (url) => {
        urls.push(url);
        return raw;
      },
      device,
      publicIdentity(machine),
      options.timeoutMs,
    );
    const events: unknown[][] = [];
    socket.onopen = () => events.push(["open"]);
    socket.onmessage = (event) => events.push(["message", event.data]);
    socket.onerror = (event) => events.push(["error", event]);
    socket.onclose = (event) => events.push(["close", event]);
    const sentFrames = () => raw.sent.map((text) => JSON.parse(text) as { from?: unknown; to?: string; frame: TunnelFrame });
    const peer = (payload: unknown) => raw.receive(JSON.stringify(payload));
    /** The computer's side of the handshake: checks the hello and answers it. */
    const welcome = () => {
      const hello = sentFrames()[0]!.frame;
      if (hello.k !== "hello") throw new Error("expected hello");
      const accepted = answerTunnel(machine, publicIdentity(device), hello);
      peer({ frame: accepted.welcome });
      return { hello, channel: accepted.channel };
    };
    return { socket, raw, device, machine, urls, events, sentFrames, peer, welcome };
  }

  it("says hello in an envelope naming both ends, and opens only after a welcome it can verify", () => {
    const { socket, raw, device, machine, urls, events, sentFrames, welcome } = dial();
    expect(urls).toEqual([URL]);
    expect(raw.sent).toEqual([]);

    raw.open();
    const [envelope] = sentFrames();
    expect(envelope!.from).toEqual(publicIdentity(device));
    expect(envelope!.to).toBe(machine.id);
    expect(envelope!.frame.k).toBe("hello");
    // The raw socket being open is not the tunnel being open.
    expect(socket.readyState).toBe(0);
    expect(events).toEqual([]);

    welcome();
    expect(socket.readyState).toBe(1);
    expect(events).toEqual([["open"]]);
  });

  it("seals what it sends and opens what it receives, in an envelope or bare", () => {
    const { socket, raw, events, sentFrames, peer, welcome } = dial();
    raw.open();
    const { hello, channel } = welcome();
    events.length = 0;

    const request = '{"id":1,"method":"sessions.list"}';
    socket.send(request);
    const sent = sentFrames()[1]!;
    expect(Object.keys(sent)).toEqual(["frame"]);
    expect(sent.frame.k).toBe("data");
    if (sent.frame.k !== "data") throw new Error("expected data");
    expect(sent.frame.ch).toBe(hello.ch);
    expect(raw.sent[1]).not.toContain("sessions.list");
    expect(channel.open(sent.frame.box)).toBe(request);

    peer({ frame: { k: "data", ch: hello.ch, box: channel.seal("first") } });
    peer({ k: "data", ch: hello.ch, box: channel.seal("second") });
    expect(events).toEqual([
      ["message", "first"],
      ["message", "second"],
    ]);
  });

  it("ignores frames for another channel and data before the welcome", () => {
    const { socket, raw, events, sentFrames, peer, machine, device } = dial();
    raw.open();
    const hello = sentFrames()[0]!.frame;
    if (hello.k !== "hello") throw new Error("expected hello");
    const accepted = answerTunnel(machine, publicIdentity(device), hello);

    peer({ frame: { k: "data", ch: hello.ch, box: accepted.channel.seal("early") } });
    peer({ frame: { ...accepted.welcome, ch: "someone-else" } });
    peer({ frame: { k: "close", ch: "someone-else" } });
    expect(socket.readyState).toBe(0);
    expect(events).toEqual([]);
  });

  it("refuses a computer whose id is not the hash of its key, without dialling", async () => {
    const device = createIdentity();
    const machine = publicIdentity(createIdentity());
    const createSocket = vi.fn();
    const socket = new LanE2eeSocket(URL, createSocket, device, { ...machine, id: publicIdentity(createIdentity()).id });
    const events: unknown[][] = [];
    socket.onerror = (event) => events.push(["error", event]);
    socket.onclose = (event) => events.push(["close", event]);
    await Promise.resolve();
    expect(createSocket).not.toHaveBeenCalled();
    expect(events).toEqual([
      ["error", { message: "bad_identity", code: "bad_identity" }],
      ["close", { code: 4000, reason: "bad_identity" }],
    ]);
  });

  it("fails on a welcome the computer's signature does not cover", () => {
    const { socket, raw, events, sentFrames, peer, device, machine } = dial();
    raw.open();
    const hello = sentFrames()[0]!.frame;
    if (hello.k !== "hello") throw new Error("expected hello");
    const genuine = answerTunnel(machine, publicIdentity(device), hello).welcome;
    const other = answerTunnel(machine, publicIdentity(device), hello).welcome;
    if (genuine.k !== "welcome" || other.k !== "welcome") throw new Error("expected welcome");
    // A key swapped in on the way: the signature is the computer's, but for another key.
    peer({ frame: { ...genuine, eph: other.eph } });
    expect(socket.readyState).toBe(3);
    expect(events.map((e) => e[0])).toEqual(["error", "close"]);
    expect(raw.closeCalls).toBe(1);
  });

  it("closes on a sealed frame it cannot open, on a frame that is not JSON, and on a refusal", () => {
    const tampered = dial();
    tampered.raw.open();
    const { hello } = tampered.welcome();
    tampered.events.length = 0;
    tampered.peer({ frame: { k: "data", ch: hello.ch, box: "AAAA" } });
    expect(tampered.events).toEqual([
      ["error", { message: "lan_decrypt_failed" }],
      ["close", { code: 4000, reason: "lan_decrypt_failed" }],
    ]);

    const garbled = dial();
    garbled.raw.open();
    garbled.raw.receive("not json");
    expect(garbled.events).toEqual([
      ["error", { message: "invalid_lan_frame" }],
      ["close", { code: 4000, reason: "invalid_lan_frame" }],
    ]);

    const refused = dial();
    refused.raw.open();
    const refusedHello = refused.sentFrames()[0]!.frame;
    refused.peer({ frame: { k: "refuse", ch: refusedHello.ch, code: "not_paired", message: "这台设备没有配对" } });
    expect(refused.events).toEqual([
      ["error", { message: "这台设备没有配对", code: "not_paired" }],
      ["close", { code: 4000, reason: "这台设备没有配对" }],
    ]);
  });

  it("times out a handshake that gets no answer, and not one that completed", () => {
    vi.useFakeTimers();
    const silent = dial({ timeoutMs: 500 });
    silent.raw.open();
    vi.advanceTimersByTime(499);
    expect(silent.events).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(silent.events).toEqual([
      ["error", { message: "lan_timeout" }],
      ["close", { code: 4000, reason: "lan_timeout" }],
    ]);
    expect(silent.raw.closeCalls).toBe(1);

    const answered = dial({ timeoutMs: 500 });
    answered.raw.open();
    answered.welcome();
    vi.advanceTimersByTime(5000);
    expect(answered.socket.readyState).toBe(1);
  });

  it("says goodbye on close() when open, and follows the computer's close", () => {
    const local = dial();
    local.raw.open();
    const { hello } = local.welcome();
    local.events.length = 0;
    local.socket.close();
    expect(local.sentFrames()[1]).toEqual({ frame: { k: "close", ch: hello.ch } });
    expect(local.raw.closeCalls).toBe(1);
    expect(local.events).toEqual([["close", { code: 1000, reason: "closed" }]]);
    local.socket.send("after close");
    expect(local.raw.sent).toHaveLength(2);

    const remote = dial();
    remote.raw.open();
    const remoteHello = remote.welcome().hello;
    remote.events.length = 0;
    remote.peer({ frame: { k: "close", ch: remoteHello.ch, reason: "host stopping" } });
    expect(remote.events).toEqual([["close", { code: 1000, reason: "host stopping" }]]);
    expect(remote.socket.readyState).toBe(3);
  });

  it("ends the tunnel when a sealed frame could not be written, so the next one is not out of step", () => {
    const { socket, raw, events, welcome } = dial();
    raw.open();
    welcome();
    events.length = 0;
    raw.send = () => {
      throw new Error("socket is closing");
    };
    socket.send("payload");
    expect(events).toEqual([
      ["error", { message: "socket is closing" }],
      ["close", { code: 4000, reason: "socket is closing" }],
    ]);
  });

  it("reports the raw socket's error and close", () => {
    const errored = dial();
    errored.raw.error({ message: "ECONNREFUSED" });
    expect(errored.events).toEqual([
      ["error", { message: "ECONNREFUSED" }],
      ["close", { code: 4000, reason: "ECONNREFUSED" }],
    ]);

    const dropped = dial();
    dropped.raw.drop({ code: 1006, reason: "gone" });
    expect(dropped.events).toEqual([["close", { code: 1000, reason: "gone" }]]);
  });
});
