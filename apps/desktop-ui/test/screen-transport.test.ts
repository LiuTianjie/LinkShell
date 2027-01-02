import { afterEach, describe, expect, it, vi } from "vitest";
import { browserDirect } from "../src/core/direct";
import { encodeWs, WsDecoder } from "../src/core/transport";

function serverWsFrame(payload: Uint8Array, opcode: number, fin = true): Uint8Array {
  const header = payload.length < 126 ? 2 : payload.length < 65_536 ? 4 : 10;
  const out = new Uint8Array(header + payload.length);
  out[0] = (fin ? 0x80 : 0) | opcode;
  out[1] = header === 2 ? payload.length : header === 4 ? 126 : 127;
  const view = new DataView(out.buffer);
  if (header === 4) view.setUint16(2, payload.length);
  if (header === 10) view.setBigUint64(2, BigInt(payload.length));
  out.set(payload, header);
  return out;
}

describe("WsDecoder offset cursor & framing", () => {
  it("decodes multi-frame, masked, fragmented, and large frames across arbitrary byte splits", () => {
    const decoder = new WsDecoder();
    const enc = new TextEncoder();
    const dec = new TextDecoder();

    const frame1 = serverWsFrame(enc.encode("hello"), 1);
    const frame2 = encodeWs(enc.encode("masked-payload"), 1);
    const largePayload = new Uint8Array(70_000);
    for (let i = 0; i < largePayload.length; i++) largePayload[i] = i & 0xff;
    const frame3 = serverWsFrame(largePayload, 2);
    const fragA = serverWsFrame(enc.encode("part-1-"), 1, false);
    const fragB = serverWsFrame(enc.encode("part-2"), 0, true);

    const combined = new Uint8Array(
      frame1.length + frame2.length + frame3.length + fragA.length + fragB.length,
    );
    let at = 0;
    for (const part of [frame1, frame2, frame3, fragA, fragB]) {
      combined.set(part, at);
      at += part.length;
    }

    const decoded: { opcode: number; bytes: Uint8Array }[] = [];
    // Push in awkward 7-byte and 1024-byte chunks to exercise partial header & cursor compaction paths.
    let cursor = 0;
    while (cursor < combined.length) {
      const step = cursor < 64 ? 7 : 1024;
      decoded.push(...decoder.push(combined.subarray(cursor, Math.min(combined.length, cursor + step))));
      cursor += step;
    }

    expect(decoded).toHaveLength(4);
    expect(decoded[0]?.opcode).toBe(1);
    expect(dec.decode(decoded[0]!.bytes)).toBe("hello");
    expect(decoded[1]?.opcode).toBe(1);
    expect(dec.decode(decoded[1]!.bytes)).toBe("masked-payload");
    expect(decoded[2]?.opcode).toBe(2);
    expect(decoded[2]!.bytes.length).toBe(70_000);
    expect(decoded[2]!.bytes[0]).toBe(0);
    expect(decoded[2]!.bytes[69_999]).toBe(69_999 & 0xff);
    expect(decoded[3]?.opcode).toBe(1);
    expect(dec.decode(decoded[3]!.bytes)).toBe("part-1-part-2");
  });

  it("handles empty pushes without losing buffered bytes", () => {
    const decoder = new WsDecoder();
    const enc = new TextEncoder();
    const frame = serverWsFrame(enc.encode("ok"), 1);
    expect(decoder.push(new Uint8Array())).toEqual([]);
    expect(decoder.push(frame.subarray(0, 1))).toEqual([]);
    expect(decoder.push(new Uint8Array())).toEqual([]);
    const out = decoder.push(frame.subarray(1));
    expect(out).toHaveLength(1);
    expect(new TextDecoder().decode(out[0]!.bytes)).toBe("ok");
  });
});

describe("browserDirect early ICE offer resolution", () => {
  const originalRtc = globalThis.RTCPeerConnection;

  afterEach(() => {
    vi.useRealTimers();
    globalThis.RTCPeerConnection = originalRtc;
  });

  function installFakeRtc() {
    let lastInstance: FakePeerConnection | undefined;
    class FakePeerConnection {
      iceGatheringState: RTCIceGatheringState = "gathering";
      localDescription: { sdp: string } | null = null;
      config: RTCConfiguration;
      private listeners = new Map<string, Set<(event: unknown) => void>>();

      constructor(config: RTCConfiguration) {
        this.config = config;
        // eslint-disable-next-line @typescript-eslint/no-this-alias
        lastInstance = this;
      }

      createDataChannel() {
        return {
          binaryType: "arraybuffer",
          addEventListener: () => {},
          send: () => {},
        };
      }

      async createOffer() {
        return { type: "offer", sdp: "v=0\r\nm=application 9 UDP/DTLS/SCTP\r\n" };
      }

      async setLocalDescription(desc: { sdp: string }) {
        this.localDescription = desc;
      }

      async setRemoteDescription() {}

      addEventListener(name: string, fn: (event: unknown) => void) {
        const set = this.listeners.get(name) ?? new Set();
        set.add(fn);
        this.listeners.set(name, set);
      }

      removeEventListener(name: string, fn: (event: unknown) => void) {
        this.listeners.get(name)?.delete(fn);
      }

      emit(name: string, event: unknown) {
        for (const fn of [...(this.listeners.get(name) ?? [])]) fn(event);
      }

      close() {}
    }

    globalThis.RTCPeerConnection = FakePeerConnection as unknown as typeof RTCPeerConnection;
    return () => lastInstance!;
  }

  it("resolves offer within 50 ms once host + srflx candidates arrive instead of waiting 2000 ms", async () => {
    vi.useFakeTimers();
    const getPeer = installFakeRtc();
    const conn = browserDirect(["stun:stun.example.com:3478"]);
    const peer = getPeer();
    expect(peer.config.iceCandidatePoolSize).toBe(2);

    let resolved = false;
    const offerPromise = conn.offer().then((sdp) => {
      resolved = true;
      return sdp;
    });

    await Promise.resolve();
    await Promise.resolve();
    peer.emit("icecandidate", {
      candidate: { candidate: "candidate:1 1 udp 2122260223 192.168.1.10 50000 typ host" },
    });
    peer.emit("icecandidate", {
      candidate: { candidate: "candidate:2 1 udp 1686052607 203.0.113.10 50001 typ srflx raddr 192.168.1.10 rport 50000" },
    });

    await vi.advanceTimersByTimeAsync(49);
    expect(resolved).toBe(false);
    await vi.advanceTimersByTimeAsync(2);
    expect(resolved).toBe(true);
    await expect(offerPromise).resolves.toContain("v=0");
  });

  it("waits 650 ms for WAN srflx when STUN servers exist, and settles in 50 ms when no ICE servers are configured", async () => {
    vi.useFakeTimers();
    const getPeer = installFakeRtc();
    const wanConn = browserDirect(["stun:unreachable.invalid:3478"]);
    const wanPeer = getPeer();

    let wanResolved = false;
    const wanPromise = wanConn.offer().then((sdp) => {
      wanResolved = true;
      return sdp;
    });

    await Promise.resolve();
    await Promise.resolve();
    wanPeer.emit("icecandidate", {
      candidate: { candidate: "candidate:1 1 udp 2122260223 10.0.0.5 50000 typ host" },
    });

    // Must NOT truncate WAN STUN gathering at 250 ms.
    await vi.advanceTimersByTimeAsync(640);
    expect(wanResolved).toBe(false);
    await vi.advanceTimersByTimeAsync(20);
    expect(wanResolved).toBe(true);
    await expect(wanPromise).resolves.toContain("v=0");

    // With no ICE servers, host-only LAN offers settle within 50 ms.
    const lanConn = browserDirect([]);
    const lanPeer = getPeer();
    let lanResolved = false;
    const lanPromise = lanConn.offer().then((sdp) => {
      lanResolved = true;
      return sdp;
    });
    await Promise.resolve();
    await Promise.resolve();
    lanPeer.emit("icecandidate", {
      candidate: { candidate: "candidate:1 1 udp 2122260223 192.168.1.9 50001 typ host" },
    });
    await vi.advanceTimersByTimeAsync(49);
    expect(lanResolved).toBe(false);
    await vi.advanceTimersByTimeAsync(2);
    expect(lanResolved).toBe(true);
    await expect(lanPromise).resolves.toContain("v=0");
  });
});

describe("ScreenReceiver early ICE ordering, frame callback stop & scroll placement", () => {
  const originalRtc = globalThis.RTCPeerConnection;

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    globalThis.RTCPeerConnection = originalRtc;
  });

  it("buffers pooled local ICE until rtc.answer is sent and buffers early remote ICE until offer is applied", async () => {
    const addedRemote: RTCIceCandidateInit[] = [];
    let remoteSet = false;
    let resolveSetLocal!: () => void;
    let pcInstance!: FakeSignalingPeer;

    class FakeSignalingPeer {
      localDescription: { type: string; sdp: string } | null = null;
      remoteDescription: { type: string; sdp: string } | null = null;
      iceConnectionState = "new";
      connectionState = "new";
      onicecandidate: ((event: { candidate: { candidate: string; sdpMid?: string | null; sdpMLineIndex?: number | null } | null }) => void) | null = null;
      ontrack: unknown = null;
      ondatachannel: unknown = null;
      onconnectionstatechange: unknown = null;
      oniceconnectionstatechange: unknown = null;

      constructor() {
        // eslint-disable-next-line @typescript-eslint/no-this-alias
        pcInstance = this;
      }

      getTransceivers() {
        return [];
      }

      async setRemoteDescription(desc: { type: string; sdp: string }) {
        this.remoteDescription = desc;
        remoteSet = true;
      }

      async createAnswer() {
        return { type: "answer", sdp: "v=0\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\n" };
      }

      async setLocalDescription(desc: { type: string; sdp: string }) {
        this.localDescription = desc;
        // Simulate pooled LAN host candidate firing DURING setLocalDescription before it resolves!
        this.onicecandidate?.({
          candidate: {
            candidate: "candidate:1 1 udp 2122260223 192.168.1.42 54000 typ host",
            sdpMid: "0",
            sdpMLineIndex: 0,
          },
        });
        await new Promise<void>((resolve) => {
          resolveSetLocal = resolve;
        });
      }

      async addIceCandidate(cand: RTCIceCandidateInit) {
        if (!remoteSet) throw new Error("InvalidStateError: remoteDescription is null");
        addedRemote.push(cand);
      }

      close() {}
    }

    globalThis.RTCPeerConnection = FakeSignalingPeer as unknown as typeof RTCPeerConnection;
    const { ScreenReceiver } = await import("../src/core/screen-client");

    const sentSocket: Record<string, unknown>[] = [];
    const fakeVideo = {
      muted: false,
      playsInline: false,
      videoWidth: 0,
      videoHeight: 0,
      readyState: 0,
      srcObject: null,
      addEventListener: () => {},
      removeEventListener: () => {},
      play: () => Promise.resolve(),
    } as unknown as HTMLVideoElement;
    const fakeCanvas = { width: 0, height: 0, getContext: () => null } as unknown as HTMLCanvasElement;

    const receiver = new ScreenReceiver({
      link: { call: () => new Promise(() => {}) } as never,
      streams: {} as never,
      target: { display: 0, width: 1920, maxFps: 120 },
      active: true,
      control: true,
      hevc: false,
      pacing: "immediate",
      relayed: false,
      video: fakeVideo,
      canvas: fakeCanvas,
      onState: () => {},
      onCursor: () => {},
    });

    const internal = receiver as unknown as {
      socket: { send(text: string): void; close(): void };
      socketOpen: boolean;
      received(data: string): void;
    };
    internal.socket = {
      send: (text) => sentSocket.push(JSON.parse(text)),
      close: () => {},
    };
    internal.socketOpen = true;

    internal.received(JSON.stringify({ rtc: { t: "config", iceServers: [] } }));
    // Remote pooled host candidate arrives BEFORE rtc.offer!
    internal.received(JSON.stringify({
      rtc: {
        t: "ice",
        candidate: "candidate:9 1 udp 2122260223 192.168.1.99 54001 typ host",
        sdpMid: "0",
        sdpMLineIndex: 0,
      },
    }));
    expect(addedRemote).toHaveLength(0);

    internal.received(JSON.stringify({ rtc: { t: "offer", sdp: "v=0\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\n" } }));
    // Flush microtasks through setRemoteDescription -> createAnswer -> setLocalDescription (paused).
    for (let i = 0; i < 6; i++) await Promise.resolve();

    // Early remote candidate must have been flushed only after setRemoteDescription succeeded.
    expect(addedRemote).toHaveLength(1);
    expect(addedRemote[0]?.candidate).toContain("192.168.1.99");

    // Local pooled candidate MUST NOT have been sent before rtc.answer!
    expect(sentSocket).toHaveLength(0);
    expect(pcInstance).toBeTruthy();

    resolveSetLocal();
    for (let i = 0; i < 6; i++) await Promise.resolve();

    // rtc.answer MUST precede rtc.ice!
    expect(sentSocket.map((m) => m.t)).toEqual(["rtc.answer", "rtc.ice"]);
    expect(sentSocket[1]?.candidate).toContain("192.168.1.42");

    receiver.stop();
  });

  it("stops requestVideoFrameCallback once live video delivers its first frame and skips redundant scroll placement moves", async () => {
    const { ScreenReceiver } = await import("../src/core/screen-client");
    const callbacks: (() => void)[] = [];
    const fakeVideo = {
      muted: false,
      playsInline: false,
      videoWidth: 0,
      videoHeight: 0,
      readyState: 0,
      srcObject: null,
      addEventListener: () => {},
      removeEventListener: () => {},
      requestVideoFrameCallback: (cb: () => void) => {
        callbacks.push(cb);
        return callbacks.length;
      },
      cancelVideoFrameCallback: () => {},
      play: () => Promise.resolve(),
    } as unknown as HTMLVideoElement & { videoWidth: number; videoHeight: number; readyState: number };
    const fakeCanvas = { width: 0, height: 0, getContext: () => null } as unknown as HTMLCanvasElement;

    const receiver = new ScreenReceiver({
      link: { call: () => new Promise(() => {}) } as never,
      streams: {} as never,
      target: { display: 0, width: 1920, maxFps: 120 },
      active: true,
      control: true,
      hevc: false,
      pacing: "immediate",
      relayed: false,
      video: fakeVideo,
      canvas: fakeCanvas,
      onState: () => {},
      onCursor: () => {},
    });

    const inputSent: string[] = [];
    const internal = receiver as unknown as {
      pc: object;
      state: Record<string, unknown>;
      channels: Record<string, { readyState: string; bufferedAmount: number; send(data: string): void }>;
      gate: { capabilities(msg: Record<string, unknown>): boolean; request(t: Record<string, unknown>): void; configured(msg: Record<string, unknown>): boolean };
    };
    internal.pc = { close: () => {} };

    // First callback before dimensions exist re-registers.
    expect(callbacks).toHaveLength(1);
    callbacks.shift()!();
    expect(callbacks).toHaveLength(1);

    // Once video delivers a live frame, requestVideoFrameCallback stops looping forever.
    fakeVideo.readyState = 2;
    fakeVideo.videoWidth = 1920;
    fakeVideo.videoHeight = 1080;
    callbacks.shift()!();
    expect(callbacks).toHaveLength(0);

    // Stationary scroll burst sends placement move only once, then scroll events directly.
    internal.gate.capabilities({ t: "capabilities", version: 1, configure: true, pause: true });
    internal.gate.request({ display: 0, width: 1920, maxFps: 120, paused: false });
    internal.gate.configured({ t: "configured", requestId: 1, display: 0, width: 1920, maxFps: 120, paused: false, generation: 2 });
    internal.channels = {
      pointer: { readyState: "open", bufferedAmount: 0, send: () => {} },
      input: { readyState: "open", bufferedAmount: 0, send: (d) => inputSent.push(d) },
    };
    internal.state = {
      ...internal.state,
      phase: "live",
      transport: "video",
      picture: { width: 1920, height: 1080 },
      control: { known: true, available: true, trusted: true },
      canInput: true,
    };

    receiver.scroll(0, -12, 0.5, 0.5, []);
    receiver.scroll(0, -12, 0.5, 0.5, []);
    receiver.scroll(0, -12, 0.5, 0.5, []);
    const types = inputSent.map((raw) => JSON.parse(raw).t);
    expect(types).toEqual(["move", "scroll", "scroll", "scroll"]);

    receiver.stop();
  });
});

describe("ScreenReceiver 4 ms leading-edge pointer coalescing & fast-path serialization", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("sends leading move immediately, coalesces rapid moves within 4 ms, and flushes exact placement before click", async () => {
    vi.useFakeTimers();
    const { ScreenReceiver } = await import("../src/core/screen-client");
    const pointerSent: string[] = [];
    const inputSent: string[] = [];
    const fakeVideo = {
      muted: false,
      playsInline: false,
      videoWidth: 1920,
      videoHeight: 1080,
      srcObject: null,
      addEventListener: () => {},
      removeEventListener: () => {},
      play: () => Promise.resolve(),
    } as unknown as HTMLVideoElement;
    const fakeCanvas = {
      width: 0,
      height: 0,
      getContext: () => null,
    } as unknown as HTMLCanvasElement;

    const receiver = new ScreenReceiver({
      link: { call: () => new Promise(() => {}) } as never,
      streams: {} as never,
      target: { display: 0, width: 1920, maxFps: 120 },
      active: true,
      control: true,
      hevc: false,
      pacing: "immediate",
      relayed: false,
      video: fakeVideo,
      canvas: fakeCanvas,
      onState: () => {},
      onCursor: () => {},
    });

    // Wire live video DataChannel state directly to test hot-path pointer coalescing & serialization.
    const internal = receiver as unknown as {
      state: Record<string, unknown>;
      channels: Record<string, { readyState: string; bufferedAmount: number; send(data: string): void }>;
      gate: { capabilities(msg: Record<string, unknown>): boolean; request(t: Record<string, unknown>): void; configured(msg: Record<string, unknown>): boolean };
    };
    internal.gate.capabilities({ t: "capabilities", version: 1, configure: true, pause: true });
    internal.gate.request({ display: 0, width: 1920, maxFps: 120, paused: false });
    internal.gate.configured({ t: "configured", requestId: 1, display: 0, width: 1920, maxFps: 120, paused: false, generation: 9 });
    internal.channels = {
      pointer: { readyState: "open", bufferedAmount: 0, send: (d) => pointerSent.push(d) },
      input: { readyState: "open", bufferedAmount: 0, send: (d) => inputSent.push(d) },
    };
    internal.state = {
      ...internal.state,
      phase: "live",
      transport: "video",
      picture: { width: 1920, height: 1080 },
      control: { known: true, available: true, trusted: true },
      canInput: true,
    };

    // Leading-edge move sends immediately on the lossy pointer lane with compact fast-path JSON.
    receiver.pointer(0.1, 0.2);
    expect(pointerSent).toEqual(['{"t":"move","x":0.1,"y":0.2,"i":1,"screenGeneration":9}']);

    // Rapid moves within 4 ms coalesce to the latest coordinate.
    receiver.pointer(0.2, 0.3);
    receiver.pointer(0.3, 0.4);
    receiver.pointer(0.4, 0.5);
    expect(pointerSent).toHaveLength(1);

    // After 4 ms, only the latest coalesced coordinate is sent.
    await vi.advanceTimersByTimeAsync(4);
    expect(pointerSent).toEqual([
      '{"t":"move","x":0.1,"y":0.2,"i":1,"screenGeneration":9}',
      '{"t":"move","x":0.4,"y":0.5,"i":2,"screenGeneration":9}',
    ]);

    // A queued move followed immediately by a click flushes on reliable `input` before `down`.
    receiver.pointer(0.6, 0.7);
    receiver.button(true, "left", 0.65, 0.75, 1, []);
    expect(inputSent).toHaveLength(2);
    expect(JSON.parse(inputSent[0]!)).toEqual({ t: "move", x: 0.65, y: 0.75, i: 3, screenGeneration: 9 });
    expect(JSON.parse(inputSent[1]!)).toMatchObject({ t: "down", b: "left", n: 1, i: 4, screenGeneration: 9 });

    // Non-finite coordinates are safely dropped without corrupting JSON.
    receiver.pointer(Number.NaN, 0.5);
    await vi.advanceTimersByTimeAsync(10);
    expect(pointerSent).toHaveLength(2);

    receiver.stop();
  });
});

describe("Round 2 desktop LAN racing, zero-RTT capabilities, physical keys, sustained drag & measure() ICE safety", () => {
  const originalRtc = globalThis.RTCPeerConnection;

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    globalThis.RTCPeerConnection = originalRtc;
  });

  it("matches gateway computers by SHA-256 identity fingerprint and prefers IPv4 addresses over link-local IPv6", async () => {
    const {
      lanHostFingerprint,
      lanHostEntryUrl,
      matchLanHostEntry,
      resolveLanEndpointForComputer,
    } = await import("../src/core/lan-socket");

    const relayId = "ed25519-relay-machine-abc";
    const entry = {
      instanceName: "studio._linkshell._tcp.local",
      machineId: "local-machine-uuid-different-from-relay-id",
      fingerprint: lanHostFingerprint(relayId),
      name: "Mac Studio",
      addresses: ["fe80::1", "192.168.50.88"],
      port: 8787,
      lastSeen: Date.now(),
      ttl: 120,
    };
    const computer = {
      key: `wss://gateway.itool.tech#${relayId}`,
      gateway: "wss://gateway.itool.tech",
      machine: { id: relayId, name: "Mac Studio", online: true, via: "account" as const },
    };

    expect(lanHostEntryUrl(entry)).toBe("ws://192.168.50.88:8787");
    expect(matchLanHostEntry(entry, computer)).toBe("fingerprint");
    const resolved = resolveLanEndpointForComputer(computer, [entry]);
    expect(resolved?.url).toBe("ws://192.168.50.88:8787");
    expect(resolved?.matchedBy).toBe("fingerprint");
  });

  it("connectLanHost upgrades an already-online cloud computer with lanUrl instead of skipping LAN", async () => {
    const { DesktopEngine } = await import("../src/core/engine");
    const { lanHostFingerprint } = await import("../src/core/lan-socket");
    const testEngine = new DesktopEngine({ attachWindowListeners: false });
    const relayId = "relay-id-online-mac";
    testEngine.state.setState({
      computers: [
        {
          key: `wss://gateway.itool.tech#${relayId}`,
          gateway: "wss://gateway.itool.tech",
          machine: {
            id: relayId,
            name: "Studio Mac",
            signKey: "sign-1",
            boxKey: "box-1",
            online: true,
            via: "account",
          },
        },
      ],
    });
    const selectSpy = vi.spyOn(testEngine, "select").mockImplementation(() => {});
    const chosen = testEngine.connectLanHost({
      instanceName: "studio._linkshell._tcp.local",
      machineId: "different-local-uuid",
      fingerprint: lanHostFingerprint(relayId),
      name: "Studio Mac",
      addresses: ["192.168.1.77"],
      port: 8787,
      lastSeen: Date.now(),
      ttl: 120,
    });
    expect(chosen.key).toBe(`wss://gateway.itool.tech#${relayId}`);
    expect(chosen.lanUrl).toBe("ws://192.168.1.77:8787");
    expect(chosen.lanReachable).toBe(true);
    expect(selectSpy).toHaveBeenCalledWith(expect.objectContaining({ lanUrl: "ws://192.168.1.77:8787" }));
  });

  it("races HybridLanGatewaySocket (LAN 0ms vs Gateway 60ms) and falls back immediately on LAN failure", async () => {
    vi.useFakeTimers();
    const { DEFAULT_HAPPY_EYEBALLS_DELAY_MS, HybridLanGatewaySocket } = await import("../src/core/lan-socket");
    expect(DEFAULT_HAPPY_EYEBALLS_DELAY_MS).toBe(60);

    class FakeSock {
      readyState = 0;
      onopen: ((ev: unknown) => void) | null = null;
      onclose: ((ev: unknown) => void) | null = null;
      onerror: ((ev: unknown) => void) | null = null;
      onmessage: ((ev: { data: unknown }) => void) | null = null;
      closed = false;
      sent: string[] = [];
      send(data: string) {
        this.sent.push(data);
      }
      close() {
        this.closed = true;
        this.readyState = 3;
      }
      open() {
        this.readyState = 1;
        this.onopen?.({});
      }
      fail() {
        this.readyState = 3;
        this.onerror?.({ message: "refused" });
      }
    }

    // 1. Fast LAN wins before 60ms stagger -> gateway is never even opened.
    const lan1 = new FakeSock();
    let gw1Opened = false;
    let route1: string | undefined;
    const hybrid1 = new HybridLanGatewaySocket({
      openLan: () => lan1,
      openGateway: () => {
        gw1Opened = true;
        return new FakeSock();
      },
      onRouteSelected: (m) => {
        route1 = m;
      },
    });
    lan1.open();
    await vi.advanceTimersByTimeAsync(500);
    expect(route1).toBe("lan");
    expect(gw1Opened).toBe(false);
    hybrid1.send("ping");
    expect(lan1.sent).toEqual(["ping"]);
    hybrid1.close();

    // 2. LAN immediate refusal -> cloud gateway starts immediately (0 ms delay) and wins.
    const lan2 = new FakeSock();
    const gw2 = new FakeSock();
    let gw2Opened = false;
    let route2: string | undefined;
    let lanFailedReason: string | undefined;
    const hybrid2 = new HybridLanGatewaySocket({
      openLan: () => lan2,
      openGateway: () => {
        gw2Opened = true;
        return gw2;
      },
      onRouteSelected: (m) => {
        route2 = m;
      },
      onLanFailed: (reason) => {
        lanFailedReason = reason;
      },
    });
    lan2.fail();
    expect(gw2Opened).toBe(true);
    expect(lanFailedReason).toBe("lan_error");
    gw2.open();
    expect(route2).toBe("gateway");
    hybrid2.close();

    // 3. Slow LAN -> gateway staggers at 60ms, wins, and aborts pending LAN socket.
    const lan3 = new FakeSock();
    const gw3 = new FakeSock();
    let gw3Opened = false;
    let route3: string | undefined;
    const hybrid3 = new HybridLanGatewaySocket({
      openLan: () => lan3,
      openGateway: () => {
        gw3Opened = true;
        return gw3;
      },
      onRouteSelected: (m) => {
        route3 = m;
      },
    });
    await vi.advanceTimersByTimeAsync(59);
    expect(gw3Opened).toBe(false);
    await vi.advanceTimersByTimeAsync(2);
    expect(gw3Opened).toBe(true);
    gw3.open();
    expect(route3).toBe("gateway");
    expect(lan3.closed).toBe(true);
    hybrid3.close();
  });

  it("defers mDNS LAN reconnectNow(true) while an active remote screen session is open and upgrades once idle", async () => {
    const { DesktopEngine } = await import("../src/core/engine");
    const { lanHostFingerprint } = await import("../src/core/lan-socket");
    const testEngine = new DesktopEngine({ attachWindowListeners: false });
    const relayId = "relay-id-active-screen";
    const key = `wss://gateway.itool.tech#${relayId}`;
    const computer = {
      key,
      gateway: "wss://gateway.itool.tech",
      machine: {
        id: relayId,
        name: "M4 Mini",
        signKey: "sign-1",
        boxKey: "box-1",
        online: true,
        via: "account" as const,
      },
    };
    const reconnectNow = vi.fn();
    const mockConnection = {
      computer,
      transportMode: "gateway" as const,
      link: { status: "online", reconnectNow } as never,
      streams: { start: vi.fn(), stop: vi.fn(), connect: vi.fn() } as never,
      store: { getState: () => ({}) } as never,
      sessions: { close: vi.fn() } as never,
    };

    const internals = testEngine as unknown as {
      active: boolean;
      identity: Record<string, unknown>;
      connections: {
        entries: Map<string, { connection: typeof mockConnection; close: () => void; users: number; streamUsers: number }>;
      };
      lanRelay(address: string): { request: ReturnType<typeof vi.fn>; stop: ReturnType<typeof vi.fn> };
    };
    internals.active = true;
    internals.identity = { id: "dev-1" };
    internals.connections.entries.set(key, {
      connection: mockConnection,
      close: () => {},
      users: 1,
      streamUsers: 1,
    });
    testEngine.state.setState({ computers: [computer], connection: mockConnection });

    let resolveProbe!: (value: { machines: { id: string; online: boolean }[] }) => void;
    const lanRelayRequest = vi.fn(
      () =>
        new Promise<{ machines: { id: string; online: boolean }[] }>((resolve) => {
          resolveProbe = resolve;
        }),
    );
    vi.spyOn(internals, "lanRelay").mockReturnValue({
      request: lanRelayRequest,
      stop: vi.fn(),
    });

    const hostEntry = {
      instanceName: "m4._linkshell._tcp.local",
      machineId: "local-uuid",
      fingerprint: lanHostFingerprint(relayId),
      name: "M4 Mini",
      addresses: ["192.168.1.16"],
      port: 8787,
      lastSeen: Date.now(),
      ttl: 120,
    };

    // 1. Active remote screen hold prevents mDNS discovery from killing the session via reconnectNow(true).
    const releaseScreen = testEngine.holdInteractiveSession(key);
    expect(testEngine.hasActiveLiveSession(key)).toBe(true);
    testEngine.applyLanHosts([hostEntry]);
    expect(lanRelayRequest).not.toHaveBeenCalled();
    expect(reconnectNow).not.toHaveBeenCalled();
    expect(testEngine.state.getState().connection?.computer.lanUrl).toBe("ws://192.168.1.16:8787");

    // 2. Releasing the active screen session triggers the deferred LAN probe; if another screen opens
    //    while the probe is in flight, reconnectNow(true) is deferred again until idle!
    releaseScreen();
    expect(testEngine.hasActiveLiveSession(key)).toBe(false);
    expect(lanRelayRequest).toHaveBeenCalledTimes(1);

    const releaseSecondScreen = testEngine.holdInteractiveSession(key);
    resolveProbe({ machines: [{ id: relayId, online: true }] });
    for (let i = 0; i < 6; i++) await Promise.resolve();
    expect(reconnectNow).not.toHaveBeenCalled();

    // 3. Closing the second screen session executes the deferred upgrade cleanly while idle.
    releaseSecondScreen();
    expect(lanRelayRequest).toHaveBeenCalledTimes(2);
    resolveProbe({ machines: [{ id: relayId, online: true }] });
    for (let i = 0; i < 6; i++) await Promise.resolve();
    expect(reconnectNow).toHaveBeenCalledTimes(1);
    expect(reconnectNow).toHaveBeenCalledWith(true);
  });

  it("tracks live byte streams opened via connection.streams.open and defers mDNS LAN upgrade until stream close", async () => {
    const { HostStreams } = await import("@linkshell/client-core");
    const { DesktopEngine } = await import("../src/core/engine");
    const { lanHostFingerprint } = await import("../src/core/lan-socket");

    const openSpy = vi.spyOn(HostStreams.prototype, "open").mockImplementation(async () => ({
      direct: false,
      write: vi.fn(),
      close: vi.fn(),
    }));
    const startSpy = vi.spyOn(HostStreams.prototype, "start").mockImplementation(() => {});
    const stopSpy = vi.spyOn(HostStreams.prototype, "stop").mockImplementation(() => {});

    try {
      const testEngine = new DesktopEngine({ attachWindowListeners: false });
      const relayId = "relay-id-live-stream";
      const key = `wss://gateway.itool.tech#${relayId}`;
      const computer = {
        key,
        gateway: "wss://gateway.itool.tech",
        machine: {
          id: relayId,
          name: "Stream Host",
          signKey: "sign-s",
          boxKey: "box-s",
          online: true,
          via: "account" as const,
        },
      };
      const internals = testEngine as unknown as {
        active: boolean;
        identity: Record<string, unknown>;
        relay(address: string): Record<string, unknown>;
        lanRelay(address: string): { request: ReturnType<typeof vi.fn>; stop: ReturnType<typeof vi.fn> };
      };
      internals.active = true;
      internals.identity = {
        id: "dev-stream",
        signKey: { publicKey: new Uint8Array(32), secretKey: new Uint8Array(64) },
        boxKey: { publicKey: new Uint8Array(32), secretKey: new Uint8Array(32) },
      };
      vi.spyOn(internals, "relay").mockReturnValue({
        status: "online",
        onStatus: () => () => {},
        on: () => () => {},
        request: vi.fn(async () => ({ machines: [] })),
        start: vi.fn(),
        stop: vi.fn(),
        openTunnel: vi.fn(),
      });
      const lanRelayRequest = vi.fn(async () => ({ machines: [{ id: relayId, online: true }] }));
      vi.spyOn(internals, "lanRelay").mockReturnValue({
        request: lanRelayRequest,
        stop: vi.fn(),
      });

      testEngine.state.setState({ computers: [computer] });
      const retained = testEngine.retainComputer(computer);
      Object.defineProperty(retained.connection.link, "status", { configurable: true, get: () => "online" });
      const reconnectSpy = vi.spyOn(retained.connection.link, "reconnectNow").mockImplementation(() => {});

      const hostEntry = {
        instanceName: "stream._linkshell._tcp.local",
        machineId: "stream-uuid",
        fingerprint: lanHostFingerprint(relayId),
        name: "Stream Host",
        addresses: ["192.168.1.44"],
        port: 8787,
        lastSeen: Date.now(),
        ttl: 120,
      };

      const stream = await retained.connection.streams.open(49100, {
        data: () => {},
        closed: () => {},
      });
      expect(testEngine.hasActiveLiveSession(key)).toBe(true);

      testEngine.applyLanHosts([hostEntry]);
      for (let i = 0; i < 6; i++) await Promise.resolve();
      expect(reconnectSpy).not.toHaveBeenCalled();

      stream.close();
      expect(testEngine.hasActiveLiveSession(key)).toBe(false);
      for (let i = 0; i < 6; i++) await Promise.resolve();
      expect(lanRelayRequest).toHaveBeenCalledTimes(1);
      expect(reconnectSpy).toHaveBeenCalledTimes(1);
      expect(reconnectSpy).toHaveBeenCalledWith(true);

      retained.release();
      testEngine.stop();
    } finally {
      openSpy.mockRestore();
      startSpy.mockRestore();
      stopSpy.mockRestore();
    }
  });

  it("keeps answerSent and remoteDescriptionSet intact across periodic measure() calls", async () => {
    const addedRemote: RTCIceCandidateInit[] = [];
    let pcInstance!: FakeMeasurePeer;
    class FakeMeasurePeer {
      localDescription: { type: string; sdp: string } | null = null;
      remoteDescription: { type: string; sdp: string } | null = null;
      onicecandidate: ((event: { candidate: { candidate: string; sdpMid?: string | null; sdpMLineIndex?: number | null } | null }) => void) | null = null;
      ontrack: unknown = null;
      ondatachannel: unknown = null;
      onconnectionstatechange: unknown = null;
      oniceconnectionstatechange: unknown = null;
      constructor() {
        // eslint-disable-next-line @typescript-eslint/no-this-alias
        pcInstance = this;
      }
      getTransceivers() {
        return [];
      }
      async setRemoteDescription(desc: { type: string; sdp: string }) {
        this.remoteDescription = desc;
      }
      async createAnswer() {
        return { type: "answer", sdp: "v=0\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\n" };
      }
      async setLocalDescription(desc: { type: string; sdp: string }) {
        this.localDescription = desc;
      }
      async addIceCandidate(cand: RTCIceCandidateInit) {
        addedRemote.push(cand);
      }
      async getStats() {
        return new Map() as unknown as RTCStatsReport;
      }
      close() {}
    }

    globalThis.RTCPeerConnection = FakeMeasurePeer as unknown as typeof RTCPeerConnection;
    const { ScreenReceiver } = await import("../src/core/screen-client");
    const sentSocket: Record<string, unknown>[] = [];
    const fakeVideo = {
      muted: false,
      playsInline: false,
      videoWidth: 1920,
      videoHeight: 1080,
      readyState: 2,
      srcObject: null,
      addEventListener: () => {},
      removeEventListener: () => {},
      play: () => Promise.resolve(),
    } as unknown as HTMLVideoElement;
    const fakeCanvas = { width: 0, height: 0, getContext: () => null } as unknown as HTMLCanvasElement;

    const receiver = new ScreenReceiver({
      link: { call: () => new Promise(() => {}) } as never,
      streams: {} as never,
      target: { display: 0, width: 1920, maxFps: 120 },
      active: true,
      control: true,
      hevc: false,
      pacing: "immediate",
      relayed: false,
      video: fakeVideo,
      canvas: fakeCanvas,
      onState: () => {},
      onCursor: () => {},
    });

    const internal = receiver as unknown as {
      socket: { send(text: string): void; close(): void };
      socketOpen: boolean;
      received(data: string): void;
      measure(): Promise<void>;
    };
    internal.socket = { send: (text) => sentSocket.push(JSON.parse(text)), close: () => {} };
    internal.socketOpen = true;

    internal.received(JSON.stringify({ rtc: { t: "config", iceServers: [] } }));
    internal.received(JSON.stringify({ rtc: { t: "offer", sdp: "v=0\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\n" } }));
    for (let i = 0; i < 10; i++) await Promise.resolve();
    expect(sentSocket.map((m) => m.t)).toEqual(["rtc.answer"]);

    // Periodic stats measure() must NEVER clear answerSent or remoteDescriptionSet!
    await internal.measure();

    // Subsequent trickle ICE (both local and remote) must flow immediately.
    pcInstance.onicecandidate?.({
      candidate: { candidate: "candidate:7 1 udp 2122260223 10.0.0.2 55000 typ host", sdpMid: "0", sdpMLineIndex: 0 },
    });
    internal.received(JSON.stringify({
      rtc: { t: "ice", candidate: "candidate:8 1 udp 2122260223 10.0.0.3 55001 typ host", sdpMid: "0", sdpMLineIndex: 0 },
    }));
    for (let i = 0; i < 4; i++) await Promise.resolve();

    expect(sentSocket.map((m) => m.t)).toEqual(["rtc.answer", "rtc.ice"]);
    expect(addedRemote).toHaveLength(1);
    receiver.stop();
  });

  it("adopts initial capabilities generation in 0 RTTs, routes mid-stream scroll & sustained drag to lossy pointer, supports physical keys + onShape", async () => {
    vi.useFakeTimers();
    const { ScreenGate, ScreenReceiver } = await import("../src/core/screen-client");

    // 1. ScreenGate zero-RTT adoption vs mismatch vs legacy fallback.
    const gate = new ScreenGate();
    const needsConfigure = gate.capabilities(
      { version: 1, configure: true, pause: true, keys: true, generation: 1, display: 0, width: 2560, maxFps: 120, paused: false },
      { display: 0, width: 2560, maxFps: 120, paused: false },
    );
    expect(needsConfigure).toBe(false);
    expect(gate.allowsInput).toBe(true);
    expect(gate.generation).toBe(1);
    expect(gate.supportsPhysicalKeys).toBe(true);

    const mismatchedGate = new ScreenGate();
    expect(
      mismatchedGate.capabilities(
        { version: 1, configure: true, pause: true, generation: 1, display: 0, width: 1920, maxFps: 60, paused: false },
        { display: 0, width: 2560, maxFps: 120, paused: false },
      ),
    ).toBe(true);

    // 2. ScreenReceiver hot paths: mid-stream scroll, sustained drag > 40ms, physicalKey + releaseAll, onShape without onState.
    const pointerSent: Record<string, unknown>[] = [];
    const inputSent: Record<string, unknown>[] = [];
    const states: unknown[] = [];
    const shapes: unknown[] = [];
    const fakeVideo = {
      muted: false,
      playsInline: false,
      videoWidth: 1920,
      videoHeight: 1080,
      srcObject: null,
      addEventListener: () => {},
      removeEventListener: () => {},
      play: () => Promise.resolve(),
    } as unknown as HTMLVideoElement;
    const fakeCanvas = { width: 0, height: 0, getContext: () => null } as unknown as HTMLCanvasElement;

    const receiver = new ScreenReceiver({
      link: { call: () => new Promise(() => {}) } as never,
      streams: {} as never,
      target: { display: 0, width: 1920, maxFps: 120 },
      active: true,
      control: true,
      hevc: false,
      pacing: "immediate",
      relayed: false,
      video: fakeVideo,
      canvas: fakeCanvas,
      onState: (s) => states.push(s),
      onCursor: () => {},
      onShape: (shape) => shapes.push(shape),
    });

    const internal = receiver as unknown as {
      state: Record<string, unknown>;
      channels: Record<string, { readyState: string; bufferedAmount: number; send(data: string): void }>;
      received(data: string): void;
      told(message: Record<string, unknown>): void;
    };
    internal.channels = {
      pointer: { readyState: "open", bufferedAmount: 0, send: (d) => pointerSent.push(JSON.parse(d)) },
      input: { readyState: "open", bufferedAmount: 0, send: (d) => inputSent.push(JSON.parse(d)) },
    };
    internal.state = {
      ...internal.state,
      phase: "live",
      transport: "video",
      picture: { width: 1920, height: 1080 },
      control: { known: true, available: true, trusted: true },
      canInput: true,
    };
    internal.received(JSON.stringify({
      session: { t: "capabilities", version: 1, configure: true, pause: true, keys: true, generation: 1, display: 0, width: 1920, maxFps: 120, paused: false },
    }));
    expect(receiver.supportsPhysicalKeys).toBe(true);

    // Direct onShape avoids React state updates!
    const statesBeforeShape = states.length;
    internal.told({ t: "shape", id: "ibeam", png: "AAAA", w: 16, h: 16, hotX: 8, hotY: 8, scale: 2 });
    expect(shapes).toHaveLength(1);
    expect(states.length).toBe(statesBeforeShape);

    // Mid-stream scroll (replaceable = true) uses lossy pointer lane.
    receiver.scroll(0, -24, 0.5, 0.5, [], false);
    receiver.scroll(0, -24, 0.5, 0.5, [], true);
    expect(inputSent.map((m) => m.t)).toEqual(["move", "scroll"]);
    expect(pointerSent.map((m) => m.t)).toEqual(["scroll"]);

    // Physical key + middle button + releaseAll.
    inputSent.length = 0;
    pointerSent.length = 0;
    receiver.physicalKey(true, "Space", false);
    receiver.button(true, "middle", 0.3, 0.3, 1, []);
    // Short drag (< 40ms) stays on reliable input.
    await vi.advanceTimersByTimeAsync(10);
    receiver.pointer(0.35, 0.35);
    expect(pointerSent).toHaveLength(0);
    expect(inputSent.at(-1)?.t).toBe("move");
    // Sustained drag (>= 40ms after down) routes intermediate moves to lossy pointer.
    await vi.advanceTimersByTimeAsync(45);
    receiver.pointer(0.45, 0.45);
    expect(pointerSent.at(-1)).toMatchObject({ t: "move", x: 0.45, y: 0.45 });
    // releaseAll releases both held middle button and held Space key reliably.
    inputSent.length = 0;
    receiver.releaseAll();
    expect(inputSent).toEqual([
      expect.objectContaining({ t: "up", b: "middle" }),
      expect.objectContaining({ t: "keyup", c: "Space" }),
    ]);

    // macOS Meta shortcut physicalKey(releaseNow=true) emits keydown+keyup immediately without sticking
    // (preceded by a reliable move confirmation since the last pointer update went over the lossy lane).
    inputSent.length = 0;
    receiver.physicalKey(true, "MetaLeft", false, false);
    receiver.physicalKey(true, "KeyC", false, true);
    expect(inputSent).toEqual([
      expect.objectContaining({ t: "move", x: 0.45, y: 0.45 }),
      expect.objectContaining({ t: "keydown", c: "MetaLeft" }),
      expect.objectContaining({ t: "keydown", c: "KeyC" }),
      expect.objectContaining({ t: "keyup", c: "KeyC" }),
    ]);
    // Held non-modifier keys flush cleanly when Meta releases while keeping modifiers intact.
    inputSent.length = 0;
    receiver.physicalKey(true, "KeyV", false, false);
    receiver.releaseNonModifierPhysicalKeys((code) => code === "MetaLeft");
    expect(inputSent).toEqual([
      expect.objectContaining({ t: "keydown", c: "KeyV" }),
      expect.objectContaining({ t: "keyup", c: "KeyV" }),
    ]);
    inputSent.length = 0;
    receiver.releaseAll();
    expect(inputSent).toEqual([expect.objectContaining({ t: "keyup", c: "MetaLeft" })]);

    receiver.stop();
  });

  it("forces reconnectNow(true) on online cloud-to-LAN upgrades, preserves peer id on fingerprint match, and forwards bufferedAmount/terminate", async () => {
    const { DesktopEngine } = await import("../src/core/engine");
    const { HybridLanGatewaySocket, lanHostFingerprint } = await import("../src/core/lan-socket");

    // 1. HybridLanGatewaySocket forwards bufferedAmount and terminate().
    let lanTerminated = false;
    let gwTerminated = false;
    const lanSock = {
      readyState: 1,
      bufferedAmount: 4096,
      onopen: null as ((ev: unknown) => void) | null,
      onclose: null as ((ev: unknown) => void) | null,
      onerror: null as ((ev: unknown) => void) | null,
      onmessage: null as ((ev: { data: unknown }) => void) | null,
      send() {},
      close() { this.readyState = 3; },
      terminate() { lanTerminated = true; this.readyState = 3; },
    };
    const hybrid = new HybridLanGatewaySocket({
      openLan: () => lanSock,
      openGateway: () => ({
        readyState: 0,
        bufferedAmount: 0,
        onopen: null,
        onclose: null,
        onerror: null,
        onmessage: null,
        send() {},
        close() {},
        terminate() { gwTerminated = true; },
      }),
    });
    lanSock.onopen?.({});
    expect(hybrid.bufferedAmount).toBe(4096);
    hybrid.terminate();
    expect(lanTerminated).toBe(true);
    expect(gwTerminated).toBe(false);

    // 2. connectLanHost on an already-online cloud connection MUST call reconnectNow(true) (force=true).
    const testEngine = new DesktopEngine({ attachWindowListeners: false });
    const relayId = "ed25519-peer-id-online";
    const key = `wss://gateway.itool.tech#${relayId}`;
    const reconnectNow = vi.fn();
    const computer = {
      key,
      gateway: "wss://gateway.itool.tech",
      machine: {
        id: relayId,
        name: "Workstation",
        signKey: "sign-a",
        boxKey: "box-a",
        online: true,
        via: "account" as const,
      },
    };
    testEngine.state.setState({
      computers: [computer],
      connection: {
        computer,
        transportMode: "gateway",
        link: { reconnectNow },
      } as never,
    });
    vi.spyOn(testEngine, "select").mockImplementation(() => {});

    testEngine.connectLanHost({
      instanceName: "workstation._linkshell._tcp.local",
      machineId: "local-machine-json-uuid",
      fingerprint: lanHostFingerprint(relayId),
      name: "Workstation",
      addresses: ["192.168.10.20"],
      port: 8787,
      lastSeen: Date.now(),
      ttl: 120,
    });
    expect(reconnectNow).toHaveBeenCalledWith(true);

    // 3. Offline cloud match by fingerprint creates direct LAN computer keyed by existing Ed25519 peer id, NOT mDNS UUID.
    const offlinePeerId = "ed25519-peer-id-offline";
    const offlineEngine = new DesktopEngine({ attachWindowListeners: false });
    offlineEngine.state.setState({
      computers: [
        {
          key: `wss://gateway.itool.tech#${offlinePeerId}`,
          gateway: "wss://gateway.itool.tech",
          machine: {
            id: offlinePeerId,
            name: "Offline Mac",
            signKey: "sign-b",
            boxKey: "box-b",
            online: false,
            via: "paired",
          },
        },
      ],
    });
    vi.spyOn(offlineEngine, "select").mockImplementation(() => {});
    vi.spyOn(offlineEngine, "refresh").mockResolvedValue(undefined);
    const created = offlineEngine.connectLanHost({
      instanceName: "offline._linkshell._tcp.local",
      machineId: "different-local-uuid-999",
      fingerprint: lanHostFingerprint(offlinePeerId),
      name: "Offline Mac",
      addresses: ["192.168.10.30"],
      port: 8787,
      lastSeen: Date.now(),
      ttl: 120,
    });
    expect(created.machine.id).toBe(offlinePeerId);
    expect(created.key).toBe(`ws://192.168.10.30:8787#${offlinePeerId}`);
  });
});

describe("screen route hints and WebRTC background direct reprobe", () => {
  it("encodes fastRelay=1 in nativeScreenQuery and persists per-computer route hints", async () => {
    const { nativeScreenQuery, createScreenPreferencesStore } = await import("../src/core/screen-client");
    expect(nativeScreenQuery("tok", 0, "1920", "120", true, undefined, false, true, { fastRelay: true }))
      .toContain("fastRelay=1");
    expect(nativeScreenQuery("tok", 0, "1920", "120", true, undefined, false, true, { fastRelay: false }))
      .not.toContain("fastRelay=");

    const store = createScreenPreferencesStore();
    store.getState().setComputerRouteHint("comp-hotel", "relay");
    expect(store.getState().byComputer["comp-hotel"]?.routeHint).toBe("relay");
    store.getState().setComputerRouteHint("comp-hotel", "direct");
    expect(store.getState().byComputer["comp-hotel"]?.routeHint).toBe("direct");
  });

  it("reprobes WebRTC direct on resume when relayed, renegotiates without dropping video, and skips reprobe when measured direct is slower than TURN", async () => {
    const originalRtc = globalThis.RTCPeerConnection;
    try {
      let statsMode: "relay-only" | "relay-with-slow-direct" = "relay-only";
      let pcInstance!: FakeReprobePeer;
      class FakeReprobePeer {
        connectionState: RTCPeerConnectionState = "connected";
        iceConnectionState: RTCIceConnectionState = "connected";
        iceGatheringState: RTCIceGatheringState = "complete";
        localDescription: { sdp: string } | null = null;
        onicecandidate: ((event: { candidate: { candidate: string; sdpMid: string | null; sdpMLineIndex: number | null } | null }) => void) | null = null;
        ontrack: ((event: unknown) => void) | null = null;
        ondatachannel: ((event: unknown) => void) | null = null;
        onconnectionstatechange: (() => void) | null = null;
        oniceconnectionstatechange: (() => void) | null = null;
        constructor() {
          // eslint-disable-next-line @typescript-eslint/no-this-alias
          pcInstance = this;
        }
        async setRemoteDescription() {}
        async createAnswer() {
          return { type: "answer", sdp: "v=0\r\na=answer\r\n" };
        }
        async setLocalDescription(desc: { sdp: string }) {
          this.localDescription = desc;
        }
        async addIceCandidate() {}
        getTransceivers() {
          return [];
        }
        async getStats() {
          const entries: Record<string, unknown>[] = [
            { id: "tr", type: "transport", selectedCandidatePairId: "pair-relay" },
            { id: "lc-relay", type: "local-candidate", candidateType: "relay", address: "198.51.100.1" },
            { id: "rc-relay", type: "remote-candidate", candidateType: "relay", address: "198.51.100.2" },
            {
              id: "pair-relay",
              type: "candidate-pair",
              localCandidateId: "lc-relay",
              remoteCandidateId: "rc-relay",
              nominated: true,
              state: "succeeded",
              currentRoundTripTime: 0.025,
            },
          ];
          if (statsMode === "relay-with-slow-direct") {
            entries.push(
              { id: "lc-dir", type: "local-candidate", candidateType: "srflx", address: "203.0.113.1" },
              { id: "rc-dir", type: "remote-candidate", candidateType: "srflx", address: "203.0.113.2" },
              {
                id: "pair-dir",
                type: "candidate-pair",
                localCandidateId: "lc-dir",
                remoteCandidateId: "rc-dir",
                nominated: false,
                state: "succeeded",
                currentRoundTripTime: 0.28,
              },
            );
          }
          return new Map(entries.map((entry) => [String(entry.id), entry]));
        }
        close() {}
      }

      globalThis.RTCPeerConnection = FakeReprobePeer as unknown as typeof RTCPeerConnection;
      const { ScreenReceiver } = await import("../src/core/screen-client");
      const sentSocket: Record<string, unknown>[] = [];
      const streamsConnect = vi.fn();
      const fakeVideo = {
        muted: false,
        playsInline: false,
        videoWidth: 1920,
        videoHeight: 1080,
        readyState: 2,
        srcObject: null,
        addEventListener: () => {},
        removeEventListener: () => {},
        play: () => Promise.resolve(),
      } as unknown as HTMLVideoElement;
      const fakeCanvas = { width: 0, height: 0, getContext: () => null } as unknown as HTMLCanvasElement;

      const receiver = new ScreenReceiver({
        link: { call: () => new Promise(() => {}) } as never,
        streams: { path: "relay", connect: streamsConnect } as never,
        target: { display: 0, width: 1920, maxFps: 120 },
        active: true,
        control: true,
        hevc: false,
        pacing: "immediate",
        relayed: true,
        video: fakeVideo,
        canvas: fakeCanvas,
        onState: () => {},
        onCursor: () => {},
      });

      const internal = receiver as unknown as {
        socket: { send(text: string): void; close(): void };
        socketOpen: boolean;
        received(data: string): void;
        measure(): Promise<void>;
        connectedOnce: boolean;
        state: { transport: string; stats?: { path?: string; rttMs?: number } };
      };
      internal.socket = { send: (text) => sentSocket.push(JSON.parse(text)), close: () => {} };
      internal.socketOpen = true;

      internal.received(JSON.stringify({ rtc: { t: "config", iceServers: [] } }));
      internal.received(JSON.stringify({ rtc: { t: "offer", sdp: "v=0\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\n" } }));
      for (let i = 0; i < 8; i++) await Promise.resolve();
      pcInstance.onconnectionstatechange?.();
      receiver.state.transport = "video";
      await internal.measure();
      expect(receiver.state.stats?.path).toBe("relay");

      // 1. When a measured non-relay direct pair is slower than TURN (280ms vs 25ms), resuming must NOT emit rtc.reprobe.
      statsMode = "relay-with-slow-direct";
      sentSocket.length = 0;
      receiver.setActive(false);
      receiver.setActive(true);
      for (let i = 0; i < 8; i++) await Promise.resolve();
      expect(streamsConnect).toHaveBeenCalledWith(true);
      expect(sentSocket.some((m) => m.t === "rtc.reprobe")).toBe(false);

      // 2. When no slower direct pair exists, resuming on relay emits rtc.reprobe and answers ICE restart cleanly.
      statsMode = "relay-only";
      sentSocket.length = 0;
      receiver.setActive(false);
      receiver.setActive(true);
      for (let i = 0; i < 8; i++) await Promise.resolve();
      expect(sentSocket.some((m) => m.t === "rtc.reprobe")).toBe(true);

      // Incoming ICE-restart offer renegotiates in place without dropping the stream.
      sentSocket.length = 0;
      internal.received(JSON.stringify({ rtc: { t: "offer", sdp: "v=0\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\n" } }));
      for (let i = 0; i < 8; i++) await Promise.resolve();
      expect(sentSocket.map((m) => m.t)).toEqual(["rtc.answer"]);
      expect(receiver.state.phase).not.toBe("error");
      receiver.stop();
    } finally {
      globalThis.RTCPeerConnection = originalRtc;
    }
  });
});
