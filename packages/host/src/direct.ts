import { RTCPeerConnection, type RTCDataChannel } from "werift";
import { DIRECT_LABEL, decodeDirectFrame, encodeDirectFrame, type DirectFrame } from "@linkshell/wire";

// The host's end of the direct channel (see wire/direct.ts): one WebRTC
// connection per device connection, made when the device offers one, carrying
// the bulk streams that would otherwise go through the gateway.

/** Stop reading a stream's source while this much is waiting to go out… */
const HIGH_WATER = 1024 * 1024;
/** …and read on once it is down to this. */
const LOW_WATER = 256 * 1024;
/** Cap on frames queued in memory while waiting for `bufferedAmount` to drain. */
const MAX_QUEUE_BYTES = 2 * 1024 * 1024;
/** Fallback poll interval in case werift misses a `bufferedAmountLow` transition. */
const DRAIN_POLL_MS = 25;
/** How long to look for addresses before answering with the ones found. */
const GATHER_MS = 2500;
const GATHER_LAN_ONLY_MAX_MS = 600;
const GATHER_BOTH_GRACE_MS = 50;
const GATHER_LAN_ONLY_GRACE_MS = 350;
const GATHER_HOST_ONLY_GRACE_MS = 1200;

function normalizeIceServers(iceServers: readonly string[]): string[] {
  return iceServers
    .map((s) => s.trim())
    .filter((s) => s.length > 0 && s.toLowerCase() !== "off");
}

function isPrivateOrLocalCandidateAddress(addr: string): boolean {
  const lower = addr.toLowerCase();
  if (lower.endsWith(".local")) return true;
  if (lower.includes(":")) {
    // IPv6 loopback (::1), link-local (fe80::/10), ULA (fc00::/7), or IPv4-mapped private.
    if (lower === "::1" || lower === "::") return true;
    if (/^fe[89ab][0-9a-f]:/.test(lower)) return true;
    if (/^f[cd][0-9a-f]{2}:/.test(lower)) return true;
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(lower);
    if (mapped) return isPrivateOrLocalCandidateAddress(mapped[1]!);
    return false;
  }
  const parts = lower.split(".");
  if (parts.length !== 4) return true;
  const [a, b] = parts.map(Number);
  if (a === undefined || b === undefined || !Number.isFinite(a) || !Number.isFinite(b)) return true;
  if (a === 10 || a === 127 || a === 0) return true;
  if (a === 192 && b === 168) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 169 && b === 254) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // RFC 6598 CGNAT / Tailscale
  return false;
}

/**
 * True when the remote offer SDP embeds at least one private/local `typ host` candidate and zero
 * WAN reflexive/relay candidates (`srflx` / `prflx` / `relay`) or public-IP host candidates.
 */
export function isRemoteHostOnlySdp(sdp: string): boolean {
  let sawHost = false;
  for (const rawLine of sdp.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith("a=candidate:") && !line.startsWith("candidate:")) continue;
    if (/\btyp\s+(?:srflx|prflx|relay)\b/i.test(line)) return false;
    if (/\btyp\s+host\b/i.test(line)) {
      const value = line.replace(/^a=/, "").replace(/^candidate:/, "");
      const fields = value.split(/\s+/);
      const addr = fields[4];
      if (addr && !isPrivateOrLocalCandidateAddress(addr)) return false;
      sawHost = true;
    }
  }
  return sawHost;
}

export interface DirectStreamHandler {
  data(bytes: Uint8Array): void;
  /** The device finished its end, or the channel went away (`lost`). */
  close(lost: boolean): void;
}

export class DirectPeer {
  private connection?: RTCPeerConnection;
  private channel?: RTCDataChannel;
  private readonly streams = new Map<number, DirectStreamHandler>();
  private readonly waiting = new Set<() => void>();
  private readonly pending: Buffer[] = [];
  private pendingBytes = 0;
  private drainTimer?: ReturnType<typeof setInterval>;
  private nextStream = 1;

  private readonly iceServers: string[];

  constructor(
    iceServers: string[],
    private readonly log: (message: string) => void,
  ) {
    this.iceServers = normalizeIceServers(iceServers);
  }

  /** Whether streams can go on the channel right now. */
  get open(): boolean {
    return this.channel?.readyState === "open";
  }

  /** Answers a device's offer. The connection an earlier offer made is replaced. */
  async answer(sdp: string): Promise<string> {
    this.close();
    const connection = new RTCPeerConnection({ iceServers: this.iceServers.map((urls) => ({ urls })) });
    this.connection = connection;
    connection.onDataChannel.subscribe((channel) => {
      if (channel.label !== DIRECT_LABEL || this.connection !== connection) return;
      this.channel = channel;
      channel.bufferedAmountLowThreshold = LOW_WATER;
      channel.bufferedAmountLow.subscribe(() => this.drained());
      channel.onMessage.subscribe((message) => {
        if (typeof message === "string") return;
        const frame = decodeDirectFrame(message);
        if (frame) this.receive(frame);
      });
      channel.stateChanged.subscribe((state) => {
        if (state === "open") this.log("[direct] channel open");
        if (state === "closed" && this.channel === channel) this.lose(connection);
      });
    });
    connection.connectionStateChange.subscribe((state) => {
      if (state === "failed" || state === "closed") this.lose(connection);
    });
    try {
      await connection.setRemoteDescription({ type: "offer", sdp });
      await connection.setLocalDescription(await connection.createAnswer());
      await gathered(connection, this.iceServers.length > 0, isRemoteHostOnlySdp(sdp));
      if (this.connection !== connection) throw new Error("direct connection superseded");
      const answer = connection.localDescription?.sdp;
      if (!answer) throw new Error("no answer could be made");
      return answer;
    } catch (error) {
      if (this.connection === connection) this.close();
      else void connection.close().catch(() => {});
      throw error;
    }
  }

  /** A stream on the channel: its number, for the device to use too. */
  attach(handler: DirectStreamHandler): number {
    const stream = this.nextStream++;
    this.streams.set(stream, handler);
    return stream;
  }

  detach(stream: number): void {
    this.streams.delete(stream);
  }

  /**
   * Sends a direct frame, queuing within `MAX_QUEUE_BYTES` if the data channel is backed up.
   * Returns `false` if the channel is closed, failed, or the backpressure queue is full.
   */
  send(frame: DirectFrame): boolean {
    if (!this.open || !this.channel) return false;
    const raw = encodeDirectFrame(frame);
    const encoded = Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength);
    if (this.pending.length > 0 || (this.channel.bufferedAmount ?? 0) > HIGH_WATER) {
      if (this.pendingBytes + encoded.byteLength > MAX_QUEUE_BYTES) {
        // Ordered multiplexed streams cannot tolerate silently dropped mid-stream frames; tear down
        // the direct channel so clients cleanly fall back to relay instead of hanging on corrupt framing.
        this.log(`[direct] send queue full (${this.pendingBytes} bytes); closing direct channel`);
        this.failChannel();
        return false;
      }
      this.pending.push(encoded);
      this.pendingBytes += encoded.byteLength;
      this.ensureDrainPoll();
      return true;
    }
    return this.writeNow(encoded);
  }

  /** True while the device isn't keeping up: hold the stream's source until `whenDrained`. */
  get backedUp(): boolean {
    return (this.channel?.bufferedAmount ?? 0) + this.pendingBytes > HIGH_WATER;
  }

  whenDrained(resume: () => void): () => void {
    if (!this.open) return () => {};
    if (!this.backedUp) {
      queueMicrotask(() => {
        if (this.open) resume();
      });
      return () => {};
    }
    this.waiting.add(resume);
    this.ensureDrainPoll();
    return () => {
      this.waiting.delete(resume);
      this.maybeStopDrainPoll();
    };
  }

  close(): void {
    const connection = this.connection;
    if (!connection) return;
    this.lose(connection);
  }

  private writeNow(encoded: Buffer): boolean {
    const channel = this.channel;
    if (!channel || channel.readyState !== "open") return false;
    try {
      channel.send(encoded);
      return true;
    } catch (error) {
      this.log(`[direct] send failed: ${error instanceof Error ? error.message : String(error)}`);
      this.failChannel();
      return false;
    }
  }

  private flushPending(): void {
    while (this.pending.length > 0 && this.open && (this.channel?.bufferedAmount ?? 0) <= HIGH_WATER) {
      const next = this.pending.shift()!;
      this.pendingBytes -= next.byteLength;
      if (!this.writeNow(next)) {
        // Ordered multiplexed streams cannot tolerate silently dropped mid-stream frames; tear down
        // the direct channel so clients cleanly fall back to relay instead of hanging on corrupt framing.
        this.failChannel();
        break;
      }
    }
  }

  private ensureDrainPoll(): void {
    if (this.drainTimer) return;
    this.drainTimer = setInterval(() => {
      if (!this.open) {
        this.stopDrainPoll();
        return;
      }
      this.flushPending();
      if ((this.channel?.bufferedAmount ?? 0) + this.pendingBytes <= LOW_WATER) {
        this.drained();
      }
      this.maybeStopDrainPoll();
    }, DRAIN_POLL_MS);
    this.drainTimer.unref?.();
  }

  private maybeStopDrainPoll(): void {
    if (this.waiting.size === 0 && this.pending.length === 0) this.stopDrainPoll();
  }

  private stopDrainPoll(): void {
    if (!this.drainTimer) return;
    clearInterval(this.drainTimer);
    this.drainTimer = undefined;
  }

  private receive(frame: DirectFrame): void {
    const handler = this.streams.get(frame.stream);
    if (!handler) return;
    if (frame.type === "data") handler.data(frame.data);
    else {
      this.streams.delete(frame.stream);
      handler.close(false);
    }
  }

  private drained(): void {
    this.flushPending();
    if (this.backedUp) return;
    const waiting = [...this.waiting];
    this.waiting.clear();
    this.maybeStopDrainPoll();
    for (const resume of waiting) resume();
  }

  private failChannel(): void {
    if (this.connection) {
      this.lose(this.connection);
      return;
    }
    this.stopDrainPoll();
    const channel = this.channel;
    this.channel = undefined;
    this.pending.length = 0;
    this.pendingBytes = 0;
    const streams = [...this.streams.values()];
    this.streams.clear();
    this.waiting.clear();
    for (const handler of streams) handler.close(true);
    try {
      channel?.close();
    } catch {
      // Channel already closed.
    }
  }

  /** The connection is gone: so is every stream on it. */
  private lose(connection: RTCPeerConnection): void {
    if (this.connection !== connection) return;
    this.stopDrainPoll();
    this.connection = undefined;
    this.channel = undefined;
    this.pending.length = 0;
    this.pendingBytes = 0;
    const streams = [...this.streams.values()];
    this.streams.clear();
    this.waiting.clear();
    if (streams.length > 0) this.log(`[direct] channel lost with ${streams.length} stream${streams.length === 1 ? "" : "s"} open`);
    for (const handler of streams) handler.close(true);
    void connection.close().catch(() => {});
  }
}

/**
 * Resolves once the connection has gathered its addresses, or early once usable host/srflx
 * candidates have arrived instead of stalling 1.5-2.5 s on unreachable STUN/IPv6 servers.
 */
function gathered(
  connection: RTCPeerConnection,
  hasIceServers: boolean,
  remoteHostOnly = false,
): Promise<void> {
  if (connection.iceGatheringState === "complete") return Promise.resolve();
  return new Promise((resolve) => {
    let settled = false;
    let hasHost = false;
    let hasSrflx = false;
    let settleTimer: ReturnType<typeof setTimeout> | undefined;
    let stateSub: { unSubscribe?: () => void } | undefined;
    let candSub: { unSubscribe?: () => void } | undefined;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(hardTimer);
      if (settleTimer) clearTimeout(settleTimer);
      stateSub?.unSubscribe?.();
      candSub?.unSubscribe?.();
      resolve();
    };
    const armSettle = (delayMs: number) => {
      if (settleTimer) clearTimeout(settleTimer);
      settleTimer = setTimeout(finish, delayMs);
      settleTimer.unref?.();
    };
    const hostOnlyGraceMs = !hasIceServers
      ? GATHER_BOTH_GRACE_MS
      : remoteHostOnly
        ? GATHER_LAN_ONLY_GRACE_MS
        : GATHER_HOST_ONLY_GRACE_MS;
    const maxGatherMs = !hasIceServers || remoteHostOnly ? GATHER_LAN_ONLY_MAX_MS : GATHER_MS;
    const observeLine = (line: string | undefined) => {
      if (!line) return;
      if (line.includes(" typ host")) hasHost = true;
      if (line.includes(" typ srflx") || line.includes(" typ relay")) hasSrflx = true;
      if (hasHost && hasSrflx) {
        armSettle(GATHER_BOTH_GRACE_MS);
      } else if (hasHost && !settleTimer) {
        armSettle(hostOnlyGraceMs);
      }
    };
    const hardTimer = setTimeout(finish, maxGatherMs);
    hardTimer.unref?.();
    stateSub = connection.iceGatheringStateChange.subscribe((state) => {
      if (state === "complete") finish();
    });
    candSub = connection.onIceCandidate.subscribe((candidate) => {
      if (!candidate) {
        finish();
        return;
      }
      observeLine(candidate.candidate);
    });
    // Also inspect candidates already embedded in localDescription during setLocalDescription.
    const existing = connection.localDescription?.sdp;
    if (existing) {
      for (const line of existing.split(/\r?\n/)) {
        if (line.startsWith("a=candidate:")) observeLine(line);
      }
    }
    if (connection.iceGatheringState === "complete") finish();
  });
}
