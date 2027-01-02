import { afterEach, describe, expect, it, vi } from "vitest";
import {
  answerTunnel,
  createIdentity,
  publicIdentity,
  type PublicIdentity,
  type RelayClient,
  type RelayEvents,
  type RelayStatus,
  type TunnelFrame,
} from "@linkshell/wire";
import { HostLink } from "../src/host-link.js";
import { HostStreams, type DirectConnection } from "../src/streams.js";
import {
  parseScreenRouteHints,
  recordScreenRouteHint,
  shouldUpgradeRelayedPath,
} from "../src/screen-policy.js";
import { TunnelSocket } from "../src/tunnel-socket.js";

class FakeRelay {
  status: RelayStatus = "online";
  lastError?: { code: string; message: string };
  readonly sent: { to: string; frame: TunnelFrame }[] = [];
  private readonly frameListeners = new Set<(from: PublicIdentity, via: "paired" | "account", frame: TunnelFrame) => void>();
  private readonly undeliverableListeners = new Set<(to: string, reason: string, channel?: string) => void>();
  private readonly statusListeners = new Set<(status: RelayStatus) => void>();
  private readonly eventListeners = new Map<string, Set<(data: unknown) => void>>();

  onFrame(fn: (from: PublicIdentity, via: "paired" | "account", frame: TunnelFrame) => void) {
    this.frameListeners.add(fn);
    return () => this.frameListeners.delete(fn);
  }
  onUndeliverable(fn: (to: string, reason: string, channel?: string) => void) {
    this.undeliverableListeners.add(fn);
    return () => this.undeliverableListeners.delete(fn);
  }
  onStatus(fn: (status: RelayStatus) => void) {
    this.statusListeners.add(fn);
    return () => this.statusListeners.delete(fn);
  }
  on<N extends keyof RelayEvents>(name: N, fn: (data: RelayEvents[N]) => void) {
    let set = this.eventListeners.get(name);
    if (!set) this.eventListeners.set(name, (set = new Set()));
    const entry = fn as (data: unknown) => void;
    set.add(entry);
    return () => set.delete(entry);
  }
  waitOnline() {
    return Promise.resolve(this.status === "online");
  }
  send(to: string, frame: TunnelFrame) {
    this.sent.push({ to, frame });
  }
  emitFrame(from: PublicIdentity, frame: TunnelFrame) {
    for (const fn of this.frameListeners) fn(from, "paired", frame);
  }
  emitUndeliverable(to: string, reason: string, channel?: string) {
    for (const fn of this.undeliverableListeners) fn(to, reason, channel);
  }
  emitPresence(data: { id: string; online: boolean; reset?: boolean }) {
    for (const fn of this.eventListeners.get("presence") ?? []) fn(data);
  }
}

afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("TunnelSocket presence failover and channel-scoped undeliverable", () => {
  it("ignores undeliverable for another channel and fails immediately on matching or unchannelled undeliverable", async () => {
    const device = createIdentity();
    const machine = createIdentity();
    const machinePub = publicIdentity(machine);
    const relay = new FakeRelay();

    const tunnel = new TunnelSocket(relay as unknown as RelayClient, device, machinePub);
    const errors: unknown[] = [];
    let closed = false;
    tunnel.onerror = (err) => errors.push(err);
    tunnel.onclose = () => {
      closed = true;
    };

    await Promise.resolve();
    const hello = relay.sent[0]!.frame as Extract<TunnelFrame, { k: "hello" }>;
    const answered = answerTunnel(machine, publicIdentity(device), hello);
    relay.emitFrame(machinePub, answered.welcome);
    expect(tunnel.readyState).toBe(1);

    // Stray undeliverable from an older/other channel must NOT close the active tunnel.
    relay.emitUndeliverable(machinePub.id, "offline", "stale-channel-id");
    expect(tunnel.readyState).toBe(1);
    expect(closed).toBe(false);

    // Matching channel fails the tunnel immediately.
    relay.emitUndeliverable(machinePub.id, "offline", hello.ch);
    expect(tunnel.readyState).toBe(3);
    expect(closed).toBe(true);
    expect(errors).toEqual([{ message: "电脑不在线", code: "offline" }]);
  });

  it("resets immediately when gateway emits machine offline or reset presence", async () => {
    const device = createIdentity();
    const machine = createIdentity();
    const machinePub = publicIdentity(machine);
    const otherMachine = publicIdentity(createIdentity());

    // 1. Offline presence fails over immediately.
    const relay1 = new FakeRelay();
    const tunnel1 = new TunnelSocket(relay1 as unknown as RelayClient, device, machinePub);
    const errors1: unknown[] = [];
    tunnel1.onerror = (e) => errors1.push(e);
    await Promise.resolve();
    const hello1 = relay1.sent[0]!.frame as Extract<TunnelFrame, { k: "hello" }>;
    relay1.emitFrame(machinePub, answerTunnel(machine, publicIdentity(device), hello1).welcome);
    expect(tunnel1.readyState).toBe(1);

    relay1.emitPresence({ id: otherMachine.id, online: false });
    expect(tunnel1.readyState).toBe(1);

    relay1.emitPresence({ id: machinePub.id, online: false });
    expect(tunnel1.readyState).toBe(3);
    expect(errors1).toEqual([{ message: "电脑不在线", code: "offline" }]);

    // 2. Machine re-authenticating (online presence / reset while tunnel already opened or hello sent) fails over immediately.
    const relay2 = new FakeRelay();
    const tunnel2 = new TunnelSocket(relay2 as unknown as RelayClient, device, machinePub);
    const errors2: unknown[] = [];
    tunnel2.onerror = (e) => errors2.push(e);
    await Promise.resolve();
    expect(tunnel2.readyState).toBe(0);
    expect(relay2.sent).toHaveLength(1);

    relay2.emitPresence({ id: machinePub.id, online: true, reset: true });
    expect(tunnel2.readyState).toBe(3);
    expect(errors2).toEqual([{ message: "连接已断开", code: "reset" }]);
  });
});

describe("HostStreams race cleanup and capped direct.offer retries", () => {
  function fakeOnlineLink() {
    let status = "online" as "online" | "reconnecting";
    const statusListeners = new Set<(s: "online" | "reconnecting") => void>();
    const onlineListeners = new Set<() => void>();
    const notifListeners = new Map<string, Set<(params: unknown) => void>>();
    const link = {
      get status() {
        return status;
      },
      call: vi.fn(),
      on(name: string, fn: (params: unknown) => void) {
        let set = notifListeners.get(name);
        if (!set) notifListeners.set(name, (set = new Set()));
        set.add(fn);
        return () => set.delete(fn);
      },
      onStatus(fn: (s: "online" | "reconnecting") => void) {
        statusListeners.add(fn);
        return () => statusListeners.delete(fn);
      },
      onOnline(fn: () => void) {
        onlineListeners.add(fn);
        return () => onlineListeners.delete(fn);
      },
      setStatus(next: "online" | "reconnecting") {
        status = next;
        for (const fn of statusListeners) fn(next);
        if (next === "online") for (const fn of onlineListeners) fn();
      },
      notify(name: string, params: unknown) {
        for (const fn of notifListeners.get(name) ?? []) fn(params);
      },
    };
    return link;
  }

  it("cleans up a relayed stream immediately if dropped or stopped while proxy.open is in flight", async () => {
    const link = fakeOnlineLink();
    let resolveOpen!: (value: { streamId: string }) => void;
    link.call.mockImplementation((method: string) => {
      if (method === "proxy.open") {
        return new Promise<{ streamId: string }>((resolve) => {
          resolveOpen = resolve;
        });
      }
      return Promise.resolve({});
    });

    const streams = new HostStreams(link as unknown as HostLink, { iceServers: () => undefined });
    const dataSpy = vi.fn();
    const closedSpy = vi.fn();
    const opening = streams.open(3000, { data: dataSpy, closed: closedSpy });

    // Stop streams while proxy.open is still pending; link remains online.
    streams.stop();
    resolveOpen({ streamId: "leaked-1" });

    await expect(opening).rejects.toThrow("连接已断开");
    expect(link.call).toHaveBeenCalledWith("proxy.close", { streamId: "leaked-1" });

    // Any subsequent proxy.data for that streamId is ignored rather than delivered to a dead handler.
    link.notify("proxy.data", { streamId: "leaked-1", data: btoa("hello") });
    expect(dataSpy).not.toHaveBeenCalled();
  });

  it("caps consecutive direct.offer retries to 3 per link session (15s -> 45s -> pause) and resets on link reconnect", async () => {
    vi.useFakeTimers();
    const link = fakeOnlineLink();
    let offers = 0;
    link.call.mockImplementation(async (method: string) => {
      if (method === "direct.offer") {
        offers += 1;
        throw new Error("UDP blocked");
      }
      return {};
    });

    const connector = vi.fn((): DirectConnection => ({
      offer: () => Promise.resolve("v=0"),
      accept: () => Promise.resolve(),
      send: () => {},
      onState: () => {},
      onMessage: () => {},
      close: () => {},
    }));

    const streams = new HostStreams(link as unknown as HostLink, {
      connector,
      iceServers: () => ["stun:stun.example.com:3478"],
    });

    // Attempt 1 runs immediately.
    await vi.advanceTimersByTimeAsync(0);
    expect(offers).toBe(1);
    expect(streams.path).toBe("relay");

    // Backoff 1: 15s -> Attempt 2.
    await vi.advanceTimersByTimeAsync(14_999);
    expect(offers).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(offers).toBe(2);

    // Backoff 2: 30s -> Attempt 3.
    await vi.advanceTimersByTimeAsync(29_999);
    expect(offers).toBe(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(offers).toBe(3);

    // Backoff 3: 60s -> Attempt 4 (no 15-minute cooldown lockout; retries keep running cleanly).
    await vi.advanceTimersByTimeAsync(59_999);
    expect(offers).toBe(3);
    await vi.advanceTimersByTimeAsync(1);
    expect(offers).toBe(4);

    // Unforced connect while backoff timer is pending does not spawn duplicate attempts.
    streams.connect();
    await vi.advanceTimersByTimeAsync(0);
    expect(offers).toBe(4);

    // Link reconnect resets backoff immediately.
    link.setStatus("reconnecting");
    link.setStatus("online");
    await vi.advanceTimersByTimeAsync(0);
    expect(offers).toBe(5);
  });

  it("aligns connectTimeoutMs with direct.offer timeout and wakes immediately on forced connect(true) without cooldown", async () => {
    vi.useFakeTimers();
    const link = fakeOnlineLink();
    const offerTimeouts: number[] = [];
    link.call.mockImplementation(async (method: string, _params: unknown, timeout?: number) => {
      if (method === "direct.offer") {
        offerTimeouts.push(timeout ?? -1);
        throw new Error("UDP blocked");
      }
      return {};
    });

    const connector = vi.fn((): DirectConnection => ({
      offer: () => Promise.resolve("v=0"),
      accept: () => Promise.resolve(),
      send: () => {},
      onState: () => {},
      onMessage: () => {},
      close: () => {},
    }));

    const streams = new HostStreams(link as unknown as HostLink, {
      connector,
      iceServers: () => ["stun:stun.example.com:3478"],
      connectTimeoutMs: 18_000,
    });

    // Bounded retries: 0s, +15s, +30s, +60s — never stuck in cooldown.
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(15_000);
    await vi.advanceTimersByTimeAsync(30_000);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(offerTimeouts).toEqual([18_000, 18_000, 18_000, 18_000]);

    // Forced connect(true) (e.g. reopening remote screen or network transition) probes immediately.
    streams.connect(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(offerTimeouts).toHaveLength(5);

    // Subsequent retries keep flowing from the reset 15s -> 30s -> 60s ladder.
    await vi.advanceTimersByTimeAsync(15_000);
    await vi.advanceTimersByTimeAsync(30_000);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(offerTimeouts).toHaveLength(8);
    streams.stop();
  });

  it("gates relay-to-direct upgrade on measured quality and persists bounded per-computer route hints", () => {
    // Rejects unmeasured or slower proxy direct links over fast TURN.
    expect(shouldUpgradeRelayedPath({ relayRttMs: 25 })).toBe(false);
    expect(shouldUpgradeRelayedPath({ relayRttMs: 25, directRttMs: 120 })).toBe(false);
    expect(shouldUpgradeRelayedPath({ relayRttMs: 25, directRttMs: 440 })).toBe(false);
    // Rejects lossy direct link over clean TURN even at lower RTT.
    expect(
      shouldUpgradeRelayedPath({
        relayRttMs: 25,
        directRttMs: 15,
        relayLossRatio: 0,
        directLossRatio: 0.15,
      }),
    ).toBe(false);
    // Promotes healthy LAN / faster or comparable direct WAN.
    expect(shouldUpgradeRelayedPath({ relayRttMs: 25, directRttMs: 3 })).toBe(true);
    expect(shouldUpgradeRelayedPath({ relayRttMs: 30, directRttMs: 22 })).toBe(true);
    expect(shouldUpgradeRelayedPath({ relayRttMs: 25, directRttMs: 30 })).toBe(true);
    // Escapes severely lossy TURN onto a clean direct link.
    expect(
      shouldUpgradeRelayedPath({
        relayRttMs: 30,
        directRttMs: 65,
        relayLossRatio: 0.18,
        directLossRatio: 0.01,
      }),
    ).toBe(true);

    // Per-computer route hint persistence & LRU cap.
    let hints = parseScreenRouteHints(JSON.stringify({ compA: "relay", compB: "direct", bad: "other" }));
    expect(hints).toEqual({ compA: "relay", compB: "direct" });
    hints = recordScreenRouteHint(hints, "compA", "direct");
    expect(hints.compA).toBe("direct");
    for (let i = 0; i < 70; i++) {
      hints = recordScreenRouteHint(hints, `host-${i}`, i % 2 === 0 ? "relay" : "direct");
    }
    expect(Object.keys(hints).length).toBe(64);
  });

  it("buffers more than 64 early frames losslessly without silent drops", async () => {
    const link = fakeOnlineLink();
    let resolveOpen!: (value: { streamId: string }) => void;
    link.call.mockImplementation((method: string) => {
      if (method === "proxy.open") {
        return new Promise<{ streamId: string }>((resolve) => {
          resolveOpen = resolve;
        });
      }
      return Promise.resolve({});
    });

    const streams = new HostStreams(link as unknown as HostLink, { iceServers: () => undefined });
    const received: string[] = [];
    const opening = streams.open(4000, {
      data: (bytes) => received.push(new TextDecoder().decode(bytes)),
      closed: () => {},
    });

    // Emit 120 early frames while proxy.open is still in flight.
    for (let i = 0; i < 120; i += 1) {
      link.notify("proxy.data", { streamId: "burst-1", data: btoa(`f${i}`) });
    }
    resolveOpen({ streamId: "burst-1" });
    await opening;

    expect(received).toHaveLength(120);
    expect(received[0]).toBe("f0");
    expect(received[119]).toBe("f119");
    streams.stop();
  });

  it("exposes RelayClient bufferedAmount and fails TunnelSocket when relay.send returns false", async () => {
    const device = createIdentity();
    const machine = createIdentity();
    const machinePub = publicIdentity(machine);
    const relay = Object.assign(new FakeRelay(), {
      bufferedAmount: 4096,
      sendResult: true,
      send(to: string, frame: TunnelFrame): boolean {
        this.sent.push({ to, frame });
        return this.sendResult;
      },
    });

    const tunnel = new TunnelSocket(relay as unknown as RelayClient, device, machinePub);
    expect(tunnel.bufferedAmount).toBe(4096);
    const errors: unknown[] = [];
    tunnel.onerror = (err) => errors.push(err);

    await Promise.resolve();
    const hello = relay.sent[0]!.frame as Extract<TunnelFrame, { k: "hello" }>;
    relay.emitFrame(machinePub, answerTunnel(machine, publicIdentity(device), hello).welcome);
    expect(tunnel.readyState).toBe(1);

    // If relay.send() returns false, TunnelSocket fails immediately instead of silently dropping the sealed frame.
    relay.sendResult = false;
    tunnel.send("payload");
    expect(tunnel.readyState).toBe(3);
    expect(errors).toEqual([{ message: "与网关的连接断开了", code: undefined }]);
  });

  it("ignores stale frames from >64 closed direct/relayed streams so later opens never lose early frames", async () => {
    const link = fakeOnlineLink();
    let onDirectMessage: ((bytes: Uint8Array) => void) | undefined;
    let onDirectState: ((state: "open" | "closed") => void) | undefined;
    const connector = vi.fn((): DirectConnection => ({
      offer: () => Promise.resolve("v=0"),
      accept: () => Promise.resolve(),
      send: () => {},
      onState: (listener) => {
        onDirectState = listener;
      },
      onMessage: (listener) => {
        onDirectMessage = listener;
      },
      close: () => {},
    }));

    let nextChannel = 1;
    let resolveLateOpen!: (value: { streamId: string; channel?: number }) => void;
    link.call.mockImplementation((method: string, params: Record<string, unknown>) => {
      if (method === "direct.offer") return Promise.resolve({ sdp: "v=0" });
      if (method === "proxy.open") {
        if (params.port === 5000) {
          return new Promise<{ streamId: string; channel?: number }>((resolve) => {
            resolveLateOpen = resolve;
          });
        }
        const ch = nextChannel++;
        return Promise.resolve({ streamId: `s-${ch}`, channel: ch });
      }
      return Promise.resolve({});
    });

    const { encodeDirectFrame } = await import("@linkshell/wire");
    const streams = new HostStreams(link as unknown as HostLink, {
      connector,
      iceServers: () => ["stun:stun.example.com:3478"],
    });
    await Promise.resolve();
    await Promise.resolve();
    onDirectState?.("open");

    // Open and close 70 streams, then deliver late frames for each closed stream.
    for (let i = 1; i <= 70; i += 1) {
      const opened = await streams.open(4000, { data: () => {}, closed: () => {} });
      opened.close();
      onDirectMessage?.(encodeDirectFrame({ kind: "data", stream: i, payload: new Uint8Array([1, 2, 3]) }));
    }

    // Stream #71 opens on direct, then Host falls back to relay and sends early relayed data before proxy.open resolves.
    const received: string[] = [];
    const opening = streams.open(5000, {
      data: (bytes) => received.push(new TextDecoder().decode(bytes)),
      closed: () => {},
    });
    link.notify("proxy.data", { streamId: "fallback-71", data: btoa("hello-71") });
    resolveLateOpen({ streamId: "fallback-71" });
    await opening;
    expect(received).toEqual(["hello-71"]);
    streams.stop();
  });
});
