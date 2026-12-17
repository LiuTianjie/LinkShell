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

  it("resolves LAN-only offers after 250 ms when STUN never responds", async () => {
    vi.useFakeTimers();
    const getPeer = installFakeRtc();
    const conn = browserDirect(["stun:unreachable.invalid:3478"]);
    const peer = getPeer();

    let resolved = false;
    const offerPromise = conn.offer().then((sdp) => {
      resolved = true;
      return sdp;
    });

    await Promise.resolve();
    await Promise.resolve();
    peer.emit("icecandidate", {
      candidate: { candidate: "candidate:1 1 udp 2122260223 10.0.0.5 50000 typ host" },
    });

    await vi.advanceTimersByTimeAsync(240);
    expect(resolved).toBe(false);
    await vi.advanceTimersByTimeAsync(20);
    expect(resolved).toBe(true);
    await expect(offerPromise).resolves.toContain("v=0");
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
