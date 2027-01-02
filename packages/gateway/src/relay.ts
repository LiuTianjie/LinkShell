import { createServer, type IncomingMessage, type Server } from "node:http";
import { randomBytes, randomInt, randomUUID } from "node:crypto";
import type { Duplex } from "node:stream";
import WebSocket, { WebSocketServer } from "ws";
import {
  clientFrameSchema,
  gatewayChallengeMessage,
  idOf,
  RELAY_PATH,
  verifySignature,
  type DeviceEntry,
  type MachineEntry,
  type PeerRole,
  type RelayEvents,
  type ServerFrame,
} from "@linkshell/wire";
import type { VerifyToken } from "./accounts.js";
import { isLoopback, normalizeIp, RateLimiter } from "./rate-limit.js";
import { GatewayStore, type PeerRecord } from "./store.js";
import { turnCredentials, type TurnOptions } from "./turn.js";

export interface GatewayOptions {
  port: number;
  host?: string;
  databasePath: string;
  /** Validates account tokens; without it, accounts are off and only pairing works. */
  verifyToken?: VerifyToken;
  log?: (message: string) => void;
  /** Called with every frame the gateway routes, for tests that check it only sees ciphertext. */
  onRouted?: (frame: string) => void;
  pairingTtlMs?: number;
  heartbeatMs?: number;
  /** Opt in to connected-computer/TURN revalidation; omitted preserves admission-only behavior. */
  admissionCheckMs?: number;
  /**
   * Final say on a connecting peer, after its key (and token, if any) checked
   * out: return a message to refuse it. The official gateway uses this to
   * require a subscription for computers.
   */
  admit?: (peer: { role: PeerRole; userId?: string }) => Promise<string | undefined>;
  /**
   * Optional membership check for signed-in devices, reported on `ready` so the phone/desktop
   * can explain why account computers are offline when membership has lapsed.
   */
  checkMembership?: (userId: string) => Promise<boolean | undefined>;
  /** The TURN server peers may use for video that finds no direct path (`turn.credentials`). */
  turn?: TurnOptions;
  /**
   * The most that may wait to be written to one receiver. A frame that would take it past this
   * closes the receiver with 1013/backpressure and returns `undeliverable` (default 64 MB: the
   * largest frame a peer may send, and room beside it). Below it a receiver is closed for not
   * taking anything (`stallMs`), never for being slow.
   */
  maxBufferedBytes?: number;
  /**
   * The most that may wait for all receivers together (default 256 MB). Past it the receiver whose
   * backlog would hold the most memory for the longest is closed, until the rest fits.
   */
  maxTotalBufferedBytes?: number;
  /** A backlog none of which was written for this long closes its receiver (default 30 s). */
  stallMs?: number;
  /**
   * A receiver with more than this waiting is `slow` (default 1 MB): senders that said `flow` are
   * told, and told `ok` once it is back under `flowLowWaterBytes` (default 256 KB).
   */
  flowHighWaterBytes?: number;
  flowLowWaterBytes?: number;
  /** How often backlogs are looked at, while there are any (default 50 ms). */
  flowCheckMs?: number;
  /** `false`: never send `flow` frames, as a gateway from before them. The closing rules stay. */
  flowControl?: boolean;
  /**
   * Grace period after sending 1013/backpressure before hard-terminating a receiver that does
   * not finish the close handshake (default 1500 ms; 0 terminates immediately).
   */
  backpressureTerminateMs?: number;
  /**
   * Grace period after sending 1001 ("going away") on `stop()` before hard-terminating peers
   * that do not complete the WebSocket close handshake (default 500 ms).
   */
  shutdownGraceMs?: number;
  /** Per-IP `pair.claim` cap for non-loopback clients (default 60 per minute). */
  pairClaimIpLimit?: { max: number; windowMs: number };
}

export interface GatewayStats {
  peers: {
    total: number;
    machines: number;
    devices: number;
  };
  pollSessions: number;
  bufferedBytes: number;
  rateLimitedCount: number;
  backpressureDrops: number;
}

/** The relay owns authentication/routing; transports only carry opaque v2 frames. */
export interface GatewaySocket {
  readonly readyState: number;
  readonly bufferedAmount: number;
  on(event: "message", listener: (data: { toString(): string }) => void): unknown;
  on(event: "close" | "pong", listener: () => void): unknown;
  on(event: "error", listener: (error: Error) => void): unknown;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  terminate(): void;
  ping(): void;
  pause(): void;
  resume(): void;
  /** Its peer authenticated: a transport may hold connections that haven't to a tighter limit. */
  authenticated?(): void;
}

interface Peer {
  record: PeerRecord;
  formFactor?: MachineEntry["formFactor"];
  socket: GatewaySocket;
  email?: string;
  admissionCheckedAt: number;
  admissionCheck?: Promise<string | undefined>;
  admissionRefusal?: string;
  /** Pre-serialized `"from"` frame prefixes to avoid re-encoding identity metadata per routed frame. */
  fromPrefixPaired: string;
  fromPrefixAccount: string;
  /** It said `flow` in `auth`: it is told when a peer it sends to backs up. */
  flow: boolean;
  /** Set while frames routed to it wait to be written. */
  backlog?: Backlog;
}

/** What is known about a receiver that has routed frames waiting. */
interface Backlog {
  /** Above the high-water mark and not yet back under the low one. */
  slow: boolean;
  /** Senders told `slow`, owed an `ok`. */
  told: Set<Peer>;
  /** `bufferedAmount` at the last look, and what was routed to it since. */
  seen: number;
  routed: number;
  lookedAt: number;
  /** When some of it was last written out. */
  progressAt: number;
  /** Bytes a second it has been taking lately; 0 when none. */
  rate: number;
}

export interface GatewayFlowStats {
  /** Receivers with more waiting than the high-water mark. */
  slowReceivers: number;
  /** Receivers closed because their backlog stopped moving. */
  stallDrops: number;
}

interface Offer {
  code: string;
  machineId: string;
  expiresAt: number;
  attempts: number;
}

class RelayError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

const AUTH_TIMEOUT_MS = 10_000;
const PAIR_DECISION_MS = 30_000;
const MAX_CLAIM_ATTEMPTS = 8;
const MAX_BUFFERED_BYTES = 64 * 1024 * 1024;
const MAX_TOTAL_BUFFERED_BYTES = 256 * 1024 * 1024;
const STALL_MS = 30_000;
const FLOW_HIGH_WATER_BYTES = 1024 * 1024;
const FLOW_LOW_WATER_BYTES = 256 * 1024;
const FLOW_CHECK_MS = 50;
const BACKPRESSURE_TERMINATE_MS = 1_500;
const IDLE_CHECKPOINT_MS = 5 * 60_000;

/**
 * Gateway v2: authenticates peers by key, routes their end-to-end encrypted
 * frames to peers they may reach (paired, or same account), and brokers
 * pairing. It has no way to read what it routes.
 */
export class Gateway {
  readonly store: GatewayStore;
  private server?: Server;
  private readonly peers = new Map<string, Peer>();
  private readonly sockets = new Set<GatewaySocket>();
  private readonly pollSockets = new Set<GatewaySocket>();
  private readonly authTimers = new Map<GatewaySocket, ReturnType<typeof setTimeout>>();
  /** Machines that said they have an access password, as of their last sign-in (memory only: the schema stays as it is). */
  private readonly locked = new Set<string>();
  /** Hosts persist this marker; retaining it while offline keeps legacy aliases from returning. */
  private readonly namingConfigured = new Set<string>();
  private readonly offers = new Map<string, Offer>();
  private readonly decisions = new Map<string, { machineId: string; resolve: (accept: boolean) => void; reject: (error: Error) => void }>();
  private readonly pendingTerminations = new Map<GatewaySocket, ReturnType<typeof setTimeout>>();
  private readonly claimTimes = new Map<string, number[]>();
  private readonly claimIpLimiter: RateLimiter;
  private readonly socketIps = new WeakMap<GatewaySocket, string>();
  private readonly turnTimes = new Map<string, number[]>();
  /** Rate-limits repeated auth/admission refusal logs per peer+code. */
  private readonly refusalLogs = new Map<string, number>();
  private heartbeat?: ReturnType<typeof setInterval>;
  private lastCheckpointAt = 0;
  private rateLimitedCount = 0;
  private backpressureDrops = 0;
  private stallDrops = 0;
  /** Receivers with routed frames waiting; the timer runs only while there are any. */
  private readonly backlogged = new Set<Peer>();
  private flowTimer?: ReturnType<typeof setInterval>;
  /** Sockets that answered the last ping. */
  private readonly alive = new WeakSet<GatewaySocket>();
  private stopped = false;
  private readonly log: (message: string) => void;

  constructor(private readonly options: GatewayOptions) {
    this.store = new GatewayStore(options.databasePath);
    const claimLimit = options.pairClaimIpLimit ?? { max: 60, windowMs: 60_000 };
    this.claimIpLimiter = new RateLimiter(claimLimit.max, claimLimit.windowMs);
    this.log = options.log ?? ((message) => process.stderr.write(`${new Date().toISOString()} [gateway] ${message}\n`));
    this.wss.on("error", (error) => {
      this.log(`websocket server error: ${error instanceof Error ? error.message : String(error)}`);
    });
  }

  private readonly wss = new WebSocketServer({ noServer: true, perMessageDeflate: false, maxPayload: 48 * 1024 * 1024 });

  /** Runs on its own port. */
  async start(): Promise<number> {
    const server = createServer((request, response) => {
      if (request.url === "/healthz") {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ ok: true, peers: this.peers.size }));
        return;
      }
      response.writeHead(404);
      response.end();
    });
    server.on("upgrade", (request: IncomingMessage, socket, head) => {
      if (!request.url?.startsWith(RELAY_PATH)) {
        socket.destroy();
        return;
      }
      this.handleUpgrade(request, socket, head);
    });
    server.on("error", (error) => {
      this.log(`http server error: ${error instanceof Error ? error.message : String(error)}`);
    });
    this.server = server;
    await new Promise<void>((resolve) => server.listen(this.options.port, this.options.host ?? "0.0.0.0", resolve));
    this.attach();
    const address = server.address();
    return typeof address === "object" && address ? address.port : this.options.port;
  }

  /**
   * Runs inside another HTTP server, which passes it upgrades for
   * `RELAY_PATH` through `handleUpgrade`.
   */
  attach(): void {
    if (this.heartbeat) return;
    this.heartbeat = setInterval(() => this.sweep(), this.options.heartbeatMs ?? 30_000);
    this.heartbeat.unref();
  }

  handleUpgrade(request: IncomingMessage, socket: Duplex, head: Buffer, remoteIp?: string): void {
    this.wss.handleUpgrade(request, socket, head, (ws) => this.acceptTransport(ws, remoteIp));
  }

  get connected(): number {
    return this.peers.size;
  }

  /** Bytes accepted from senders and not yet written to their receivers. */
  get bufferedBytes(): number {
    let total = 0;
    for (const peer of this.peers.values()) total += peer.socket.bufferedAmount;
    return total;
  }

  /** Records an external rate-limit refusal (e.g. HTTP/WS connection limiter) into gateway metrics. */
  recordRateLimit(): void {
    this.rateLimitedCount += 1;
  }

  /** Read-only operational snapshot for `/healthz` and diagnostics. */
  getStats(): GatewayStats {
    let machines = 0;
    let devices = 0;
    for (const peer of this.peers.values()) {
      if (peer.record.role === "machine") machines += 1;
      else devices += 1;
    }
    return {
      peers: { total: machines + devices, machines, devices },
      pollSessions: this.pollSockets.size,
      bufferedBytes: this.bufferedBytes,
      rateLimitedCount: this.rateLimitedCount,
      backpressureDrops: this.backpressureDrops,
    };
  }

  /** Counters for the backlog rules, beside `getStats()`. */
  getFlowStats(): GatewayFlowStats {
    let slowReceivers = 0;
    for (const peer of this.backlogged) if (peer.backlog?.slow) slowReceivers += 1;
    return { slowReceivers, stallDrops: this.stallDrops };
  }

  /** Drops connections that didn't answer the previous ping, pings the rest; forgets what has run out. */
  private sweep(): void {
    const now = Date.now();
    for (const [code, offer] of this.offers) if (offer.expiresAt < now) this.offers.delete(code);
    for (const [deviceId, times] of this.claimTimes) if (times.every((t) => now - t >= 60_000)) this.claimTimes.delete(deviceId);
    for (const [key, loggedAt] of this.refusalLogs) if (now - loggedAt >= 60_000) this.refusalLogs.delete(key);
    this.pruneTurnTimes(now);
    for (const peer of this.peers.values()) {
      if (this.options.admit && this.options.admissionCheckMs !== undefined && peer.record.role === "machine" && now - peer.admissionCheckedAt >= this.options.admissionCheckMs) {
        void this.checkAdmission(peer).catch((error) => this.log(`admission recheck failed: ${String(error)}`));
      }
      // A receiver working through a backlog gets this ping, and so answers it, only after the
      // backlog: bytes leaving for it are the sign of life meanwhile.
      const draining = peer.backlog !== undefined && now - peer.backlog.progressAt < (this.options.heartbeatMs ?? 30_000);
      if (!this.alive.has(peer.socket) && !draining) {
        try {
          peer.socket.terminate();
        } catch {
          // Socket already gone.
        }
        continue;
      }
      this.alive.delete(peer.socket);
      try {
        peer.socket.ping();
      } catch {
        try {
          peer.socket.terminate();
        } catch {
          // Socket already gone.
        }
      }
    }
    if (now - this.lastCheckpointAt >= IDLE_CHECKPOINT_MS) {
      this.lastCheckpointAt = now;
      // PASSIVE keeps WAL bounded while peers stay connected; TRUNCATE reclaims space once idle.
      this.store.checkpoint(this.peers.size === 0 ? "TRUNCATE" : "PASSIVE");
    }
  }

  async stop(): Promise<void> {
    this.stopped = true;
    clearInterval(this.heartbeat);
    this.heartbeat = undefined;
    clearInterval(this.flowTimer);
    this.flowTimer = undefined;
    this.backlogged.clear();
    for (const timer of this.pendingTerminations.values()) clearTimeout(timer);
    this.pendingTerminations.clear();
    for (const timer of this.authTimers.values()) clearTimeout(timer);
    this.authTimers.clear();
    for (const pending of [...this.decisions.values()]) {
      pending.reject(new RelayError("machine_offline", "网关正在关闭"));
    }
    this.decisions.clear();
    // Send clean 1001 ("going away") to every connected socket before closing the HTTP server so
    // connected Hosts and Phones trigger instant auto-reconnect instead of hanging on half-open TCP.
    const openSockets = new Set<GatewaySocket>(this.sockets);
    for (const peer of this.peers.values()) openSockets.add(peer.socket);
    const graceMs = this.options.shutdownGraceMs ?? 500;
    const closing: Promise<void>[] = [];
    for (const socket of openSockets) {
      if (socket.readyState === WebSocket.CLOSED) continue;
      closing.push(
        new Promise<void>((resolveClose) => {
          let settled = false;
          const finish = () => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            resolveClose();
          };
          const timer = setTimeout(() => {
            if (socket.readyState !== WebSocket.CLOSED) {
              try {
                socket.terminate();
              } catch {
                // Socket already gone.
              }
            }
            finish();
          }, graceMs);
          timer.unref();
          socket.on("close", finish);
          try {
            socket.close(1001, "going away");
          } catch {
            try {
              socket.terminate();
            } catch {
              // Socket already gone.
            }
            finish();
          }
          if (socket.readyState === WebSocket.CLOSED) finish();
        }),
      );
    }
    if (closing.length > 0) await Promise.all(closing);
    this.peers.clear();
    this.sockets.clear();
    this.pollSockets.clear();
    this.locked.clear();
    this.namingConfigured.clear();
    this.claimIpLimiter.destroy();
    await new Promise<void>((resolveClose) => {
      if (!this.server) return resolveClose();
      this.server.close(() => resolveClose());
      this.server.closeIdleConnections?.();
    });
    this.store.close();
  }

  // ── connection ────────────────────────────────────────────────────

  acceptTransport(socket: GatewaySocket, remoteIp?: string): void {
    if (this.stopped) {
      try {
        socket.close(1001, "going away");
      } catch {
        // Ignore already-closed socket.
      }
      return;
    }
    if (remoteIp) this.socketIps.set(socket, normalizeIp(remoteIp));
    this.sockets.add(socket);
    if (typeof socket.authenticated === "function") this.pollSockets.add(socket);
    this.alive.add(socket);
    socket.on("pong", () => this.alive.add(socket));
    const nonce = randomBytes(32).toString("base64url");
    let peer: Peer | undefined;
    let authenticating = false;
    let cleaned = false;
    const timer = setTimeout(() => {
      this.authTimers.delete(socket);
      if (!peer) socket.close(4001, "auth timeout");
    }, AUTH_TIMEOUT_MS);
    this.authTimers.set(socket, timer);

    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      clearTimeout(timer);
      this.authTimers.delete(socket);
      this.sockets.delete(socket);
      this.pollSockets.delete(socket);
      const terminateTimer = this.pendingTerminations.get(socket);
      if (terminateTimer) {
        clearTimeout(terminateTimer);
        this.pendingTerminations.delete(socket);
      }
      if (this.stopped || !peer || this.peers.get(peer.record.id)?.socket !== socket) return;
      this.dropPeer(peer);
    };

    const failSocket = (label: string, error: unknown) => {
      this.log(`${label}${peer ? ` (${peer.record.role} ${peer.record.id.slice(0, 8)})` : ""}: ${error instanceof Error ? error.message : String(error)}`);
      cleanup();
      try {
        socket.terminate();
      } catch {
        // Socket already gone.
      }
    };

    // Attach error/close isolation BEFORE sending the initial challenge frame.
    socket.on("error", (error) => failSocket("socket error", error));
    socket.on("close", cleanup);

    const send = (frame: ServerFrame) => {
      if (socket.readyState !== WebSocket.OPEN) return;
      try {
        socket.send(JSON.stringify(frame));
      } catch (error) {
        failSocket("socket send error", error);
      }
    };
    send({ t: "challenge", nonce });

    socket.on("message", async (data) => {
      // A peer sending a long message answers pings only between its frames; what it sends says as much.
      this.alive.add(socket);
      if (!peer) {
        const byteLength = typeof data === "string"
          ? Buffer.byteLength(data)
          : Buffer.isBuffer(data)
            ? data.byteLength
            : Array.isArray(data)
              ? data.reduce((sum, buf) => sum + buf.byteLength, 0)
              : data instanceof ArrayBuffer
                ? data.byteLength
                : Buffer.byteLength(data.toString());
        if (byteLength > 64 * 1024) {
          socket.close(1009, "message too big");
          return;
        }
      }
      let raw: unknown;
      try {
        raw = JSON.parse(data.toString());
      } catch {
        send({ t: "error", code: "bad_frame", message: "无法解析的消息" });
        return;
      }
      // Hot path for already-authenticated peers: bypass Zod object validation for routed `to` and `ping` frames.
      if (peer && raw && typeof raw === "object") {
        const obj = raw as Record<string, unknown>;
        if (obj.t === "to" && typeof obj.to === "string" && typeof obj.d === "string" && obj.d.length <= 40 * 1024 * 1024) {
          if (this.peers.get(peer.record.id)?.socket !== socket) return;
          if (peer.admissionRefusal) return;
          this.route(peer, obj.to, obj.d);
          return;
        }
        if (obj.t === "ping") {
          if (this.peers.get(peer.record.id)?.socket !== socket) return;
          if (peer.admissionRefusal) return;
          send({ t: "pong" });
          return;
        }
      }
      const parsed = clientFrameSchema.safeParse(raw);
      if (!parsed.success) {
        send({ t: "error", code: "bad_frame", message: "无法解析的消息" });
        return;
      }
      const frame = parsed.data;
      if (!peer) {
        if (frame.t !== "auth" || authenticating) {
          socket.close(4001, "auth first");
          return;
        }
        authenticating = true;
        let authenticated: { peer: Peer; membershipActive?: boolean };
        try {
          authenticated = await this.authenticate(frame, nonce, socket);
        } catch (error) {
          const code = error instanceof RelayError ? error.code : "auth_failed";
          const message = error instanceof Error ? error.message : String(error);
          this.logRefusal(
            `${frame.identity.id}:${code}`,
            `${frame.role} ${frame.identity.id.slice(0, 8)} "${frame.name}" refused (${code}): ${message}`,
          );
          send({ t: "error", code, message });
          socket.close(4001, code);
          return;
        }
        peer = authenticated.peer;
        clearTimeout(timer);
        this.authTimers.delete(socket);
        if (socket.readyState !== WebSocket.OPEN) return;
        send({
          t: "ready",
          userId: peer.record.userId,
          email: peer.email,
          ...(authenticated.membershipActive !== undefined ? { membershipActive: authenticated.membershipActive } : {}),
          // Not on the watch's polled transport: its channels never split messages, and its frames stay as they were.
          ...(this.options.flowControl !== false && !this.pollSockets.has(socket) ? { flow: 1 } : {}),
        });
        if (socket.readyState !== WebSocket.OPEN) return;
        socket.authenticated?.();
        this.announce(peer.record, true);
        return;
      }
      // Replaced by a newer connection with this identity: what still arrives on this one is from a
      // connection that is over, and must not reach channels opened on the new one.
      if (this.peers.get(peer.record.id)?.socket !== socket) return;
      if (peer.admissionRefusal) return;
      switch (frame.t) {
        case "ping":
          send({ t: "pong" });
          return;
        case "to":
          this.route(peer, frame.to, frame.d);
          return;
        case "req":
          try {
            const result = await this.handle(peer, frame.method, (frame.params ?? {}) as Record<string, unknown>);
            send({ t: "res", id: frame.id, result });
          } catch (error) {
            const code = error instanceof RelayError ? error.code : "internal";
            send({ t: "res", id: frame.id, error: { code, message: error instanceof Error ? error.message : String(error) } });
          }
          return;
        case "auth":
          return;
      }
    });
  }

  private async authenticate(frame: Extract<import("@linkshell/wire").ClientFrame, { t: "auth" }>, nonce: string, socket: GatewaySocket) {
    const { identity, role } = frame;
    if (idOf(identity.signKey) !== identity.id) throw new RelayError("bad_identity", "身份标识和密钥对不上");
    if (!verifySignature(identity.signKey, gatewayChallengeMessage(nonce), frame.signature)) {
      throw new RelayError("bad_signature", "签名校验失败");
    }
    const existing = this.store.peer(identity.id);
    if (existing && existing.role !== role) throw new RelayError("bad_identity", "这把密钥已经以另一种身份登记过");
    let userId: string | undefined;
    let email: string | undefined;
    let inheritedAccount = false;
    if (frame.token) {
      if (!this.options.verifyToken) throw new RelayError("accounts_disabled", "这个网关不支持账号登录");
      const account = await this.options.verifyToken(frame.token);
      if (account) {
        userId = account.userId;
        email = account.email;
      } else if (existing?.userId) {
        // Once a peer's Ed25519 key is bound to an account, keep that binding if its local OAuth
        // token later expires or fails to refresh while the computer is unattended.
        userId = existing.userId;
        inheritedAccount = true;
      } else {
        throw new RelayError("token_invalid", "账号登录已失效，请重新登录");
      }
    } else if (existing?.userId && this.options.verifyToken) {
      userId = existing.userId;
      inheritedAccount = true;
    }
    const refusal = await this.options.admit?.({ role: role as PeerRole, userId });
    if (refusal) throw new RelayError("not_admitted", refusal);
    // Run the optional device membership hint BEFORE registering in `this.peers` so concurrent peers
    // cannot route frames to this socket prior to `ready`, and a disconnect during lookup never kicks `previous`.
    let membershipActive: boolean | undefined;
    if (role === "device" && userId && this.options.checkMembership) {
      try {
        membershipActive = await this.options.checkMembership(userId);
      } catch {
        // Best-effort hint: never block device sign-in on a membership lookup failure.
      }
    }
    // An explicit logout may have revoked the saved binding during either lookup.
    // Only a freshly verified token may establish it again, never this old snapshot.
    if (inheritedAccount && this.store.peer(identity.id)?.userId !== userId) {
      throw new RelayError("token_invalid", "账号绑定已解除，请重新登录");
    }
    if (socket.readyState !== WebSocket.OPEN) throw new RelayError("closed", "认证过程中连接断开了");
    const record: PeerRecord = {
      id: identity.id,
      role: role as PeerRole,
      signKey: identity.signKey,
      boxKey: identity.boxKey,
      name: frame.name,
      platform: frame.platform,
      userId,
      lastSeen: Date.now(),
    };
    // Capture previous account-reachable peers BEFORE upsertPeer overwrites userId so that when
    // a computer/device switches from Account A to Account B, Account A's peers immediately learn
    // it went offline and dropped from their list instead of seeing a ghost "online" entry.
    const accountSwitched = Boolean(existing?.userId && existing.userId !== record.userId);
    const previousReachable = accountSwitched ? this.store.reachable(record.id) : [];
    this.store.upsertPeer(record);
    if (accountSwitched && previousReachable.length > 0) {
      const stillReachableIds = new Set(this.store.reachable(record.id).map(({ peer: other }) => other.id));
      for (const { peer: dropped } of previousReachable) {
        if (stillReachableIds.has(dropped.id)) continue;
        this.event(dropped.id, "presence", { id: record.id, online: false });
        if (role === "machine") {
          this.event(dropped.id, "machines.changed", {});
        }
      }
    }
    const formFactor = role === "machine" && !frame.locked ? frame.formFactor : undefined;
    if (role === "machine") {
      const was = this.locked.has(record.id);
      const nameWasConfigured = this.namingConfigured.has(record.id);
      if (frame.locked) this.locked.add(record.id);
      else this.locked.delete(record.id);
      if (frame.namingConfigured) this.namingConfigured.add(record.id);
      if (was !== Boolean(frame.locked) || nameWasConfigured !== this.namingConfigured.has(record.id) || existing?.name !== record.name || this.peers.get(record.id)?.formFactor !== formFactor) {
        for (const { peer: device } of this.store.reachable(record.id)) this.event(device.id, "machines.changed", {});
      }
    }
    const previous = this.peers.get(record.id);
    const fromJson = JSON.stringify({ id: record.id, signKey: record.signKey, boxKey: record.boxKey });
    const peer: Peer = {
      record,
      socket,
      email,
      formFactor,
      admissionCheckedAt: Date.now(),
      fromPrefixPaired: `{"t":"from","from":${fromJson},"via":"paired","d":`,
      fromPrefixAccount: `{"t":"from","from":${fromJson},"via":"account","d":`,
      flow: (frame.flow ?? 0) >= 1,
    };
    this.peers.set(record.id, peer);
    // One live connection per identity: the newest wins.
    previous?.socket.close(4000, "replaced by a newer connection");
    // The old connection's close won't announce anything, since this one is registered by then.
    // Announce offline before the caller announces online so both machines (when a device
    // replaces) and devices (when a machine replaces) drop stale channels right away instead of
    // waiting for ping timeouts.
    if (previous) this.announce(record, false);
    // What waited for the old connection is gone with it; nobody should go on waiting for it to drain.
    if (previous) this.forgetBacklog(previous);
    this.log(`${role} ${record.id.slice(0, 8)} "${record.name}" online${userId ? " (account)" : ""}`);
    return { peer, membershipActive };
  }

  private logRefusal(key: string, message: string): void {
    const now = Date.now();
    const last = this.refusalLogs.get(key);
    if (last !== undefined && now - last < 60_000) return;
    if (this.refusalLogs.size >= 1024) {
      for (const [k, loggedAt] of this.refusalLogs) if (now - loggedAt >= 60_000) this.refusalLogs.delete(k);
    }
    if (this.refusalLogs.size < 1024) this.refusalLogs.set(key, now);
    this.log(message);
  }

  private checkAdmission(peer: Peer): Promise<string | undefined> {
    if (!this.options.admit || this.options.admissionCheckMs === undefined || peer.record.role !== "machine") return Promise.resolve(undefined);
    if (peer.admissionRefusal) return Promise.resolve(peer.admissionRefusal);
    const userId = peer.record.userId;
    peer.admissionCheck ??= this.options.admit({ role: peer.record.role, userId }).then((refusal) => {
      // A logout or replacement connection can finish while the lookup is pending.
      if (this.peers.get(peer.record.id) !== peer || peer.record.userId !== userId) return undefined;
      peer.admissionCheckedAt = Date.now();
      if (refusal) {
        peer.admissionRefusal = refusal;
        this.logRefusal(
          `${peer.record.id}:not_admitted`,
          `machine ${peer.record.id.slice(0, 8)} "${peer.record.name}" kicked (not_admitted): ${refusal}`,
        );
        peer.socket.send(JSON.stringify({ t: "error", code: "not_admitted", message: refusal } satisfies ServerFrame));
        peer.socket.close(4003, "not_admitted");
      }
      return refusal;
    }).finally(() => { peer.admissionCheck = undefined; });
    return peer.admissionCheck;
  }

  // ── routing ───────────────────────────────────────────────────────

  private route(from: Peer, to: string, data: string): void {
    const via = this.store.route(from.record.id, to);
    const target = this.peers.get(to);
    const undeliverable = (reason: string) => {
      if (from.socket.readyState === WebSocket.OPEN) {
        try {
          from.socket.send(JSON.stringify({ t: "undeliverable", to, reason } satisfies ServerFrame));
        } catch {
          // Sender socket closed concurrently; its error/close handler cleans up.
        }
      }
    };
    if (!via) return undeliverable("not_allowed");
    if (!target || target.socket.readyState !== WebSocket.OPEN) return undeliverable("offline");
    const limit = this.options.maxBufferedBytes ?? MAX_BUFFERED_BYTES;
    const frame = `${via === "paired" ? from.fromPrefixPaired : from.fromPrefixAccount}${JSON.stringify(data)}}`;
    const buffered = target.socket.bufferedAmount;
    const bytes = buffered > 0 || target.backlog ? Buffer.byteLength(frame) : 0;
    if (
      buffered > limit ||
      (buffered > 0 && buffered + bytes > limit)
    ) {
      // Never pause the sender's multiplexed socket: closing only the receiver that is past the
      // limit avoids freezing other devices and heartbeats sharing the machine's WebSocket.
      this.log(`${target.record.role} ${target.record.id.slice(0, 8)} has ${buffered} bytes waiting, past the limit; closing it`);
      this.closeBacklogged(target, "backpressure");
      return undeliverable("backpressure");
    }
    this.options.onRouted?.(frame);
    try {
      target.socket.send(frame);
    } catch (error) {
      this.log(`route send failed (${target.record.role} ${target.record.id.slice(0, 8)}): ${error instanceof Error ? error.message : String(error)}`);
      this.dropPeer(target);
      try {
        target.socket.terminate();
      } catch {
        // Socket already gone.
      }
      return undeliverable("offline");
    }
    const waiting = target.socket.bufferedAmount;
    if (waiting <= 0) return;
    const backlog = this.watch(target, waiting, bytes);
    if (waiting > (this.options.flowHighWaterBytes ?? FLOW_HIGH_WATER_BYTES)) backlog.slow = true;
    if (backlog.slow && from.flow && this.options.flowControl !== false && !backlog.told.has(from)) {
      backlog.told.add(from);
      this.tellFlow(from, target, "slow", waiting);
    }
    if (this.fitTotal().has(target)) return undeliverable("backpressure");
  }

  // ── backlogs ──────────────────────────────────────────────────────
  //
  // A receiver on a slow link is not a broken one. What waits for it is bounded by its senders
  // slowing down (those that can be told), and it is closed only when nothing reaches it at all,
  // or when holding what waits for it would cost the gateway its memory.

  /** Starts, or carries on, watching what waits for `peer`; `bytes` were just routed to it. */
  private watch(peer: Peer, waiting: number, bytes: number): Backlog {
    if (peer.backlog) {
      peer.backlog.routed += bytes;
      return peer.backlog;
    }
    const now = Date.now();
    const backlog: Backlog = { slow: false, told: new Set(), seen: waiting, routed: 0, lookedAt: now, progressAt: now, rate: 0 };
    peer.backlog = backlog;
    this.backlogged.add(peer);
    if (!this.flowTimer) {
      this.flowTimer = setInterval(() => this.lookAtBacklogs(), this.options.flowCheckMs ?? FLOW_CHECK_MS);
      this.flowTimer.unref();
    }
    return backlog;
  }

  /** Stops watching `peer` and releases the senders waiting for it to drain. */
  private forgetBacklog(peer: Peer): void {
    const backlog = peer.backlog;
    if (!backlog) return;
    peer.backlog = undefined;
    this.backlogged.delete(peer);
    for (const sender of backlog.told) this.tellFlow(sender, peer, "ok", 0);
    if (this.backlogged.size === 0) {
      clearInterval(this.flowTimer);
      this.flowTimer = undefined;
    }
  }

  private tellFlow(sender: Peer, receiver: Peer, state: "slow" | "ok", buffered: number): void {
    if (this.peers.get(sender.record.id) !== sender || sender.socket.readyState !== WebSocket.OPEN) return;
    try {
      sender.socket.send(JSON.stringify({ t: "flow", to: receiver.record.id, state, buffered } satisfies ServerFrame));
    } catch {
      // Sender socket failed concurrently; its error/close handler cleans up.
    }
  }

  private lookAtBacklogs(): void {
    const now = Date.now();
    const low = this.options.flowLowWaterBytes ?? FLOW_LOW_WATER_BYTES;
    const stallMs = this.options.stallMs ?? STALL_MS;
    for (const peer of [...this.backlogged]) {
      const backlog = peer.backlog;
      if (!backlog || this.peers.get(peer.record.id) !== peer || peer.socket.readyState !== WebSocket.OPEN) {
        this.forgetBacklog(peer);
        continue;
      }
      const waiting = peer.socket.bufferedAmount;
      // Frames routed since the last look are counted, the gateway's own small ones are not: that
      // can only make a receiver look a little slower than it is.
      const written = backlog.seen + backlog.routed - waiting;
      const elapsed = Math.max(1, now - backlog.lookedAt);
      if (written > 0) backlog.progressAt = now;
      const rate = (Math.max(0, written) * 1000) / elapsed;
      backlog.rate = backlog.rate > 0 ? backlog.rate * 0.7 + rate * 0.3 : rate;
      backlog.seen = waiting;
      backlog.routed = 0;
      backlog.lookedAt = now;
      if (waiting <= 0) {
        this.forgetBacklog(peer);
        continue;
      }
      if (backlog.slow && waiting <= low) {
        backlog.slow = false;
        for (const sender of backlog.told) this.tellFlow(sender, peer, "ok", waiting);
        backlog.told.clear();
      }
      // The watch's transport is polled, not written: it has its own rules for one that stops asking (`poll.ts`).
      if (now - backlog.progressAt >= stallMs && !this.pollSockets.has(peer.socket)) {
        this.stallDrops += 1;
        this.log(`${peer.record.role} ${peer.record.id.slice(0, 8)} took nothing of ${waiting} waiting bytes for ${Math.round(stallMs / 1000)} s; closing it`);
        this.closeBacklogged(peer, "stalled");
      }
    }
    this.fitTotal();
  }

  /** Closes receivers until what waits for the rest fits the gateway's memory; returns those closed. */
  private fitTotal(): Set<Peer> {
    const closed = new Set<Peer>();
    const limit = this.options.maxTotalBufferedBytes ?? MAX_TOTAL_BUFFERED_BYTES;
    for (;;) {
      let total = 0;
      let worst: Peer | undefined;
      let worstCost = -1;
      let worstWaiting = 0;
      for (const peer of this.backlogged) {
        const waiting = peer.socket.bufferedAmount;
        total += waiting;
        if (this.pollSockets.has(peer.socket)) continue;
        // Memory held times how long it will be held: a large backlog that drains fast costs less
        // than a smaller one that doesn't drain. One that isn't moving costs the most; of those, the largest.
        const rate = peer.backlog?.rate ?? 0;
        const cost = rate > 0 ? (waiting * waiting) / rate : Number.POSITIVE_INFINITY;
        if (cost > worstCost || (cost === worstCost && waiting > worstWaiting)) {
          worst = peer;
          worstCost = cost;
          worstWaiting = waiting;
        }
      }
      if (total <= limit || !worst) return closed;
      this.log(`${total} bytes wait for receivers, past the gateway's limit; closing ${worst.record.role} ${worst.record.id.slice(0, 8)} (${worstWaiting} bytes)`);
      this.closeBacklogged(worst, "gateway busy");
      closed.add(worst);
    }
  }

  /**
   * Closes a receiver over what waits for it. 1013 tells a live client why; one that is TCP-dead
   * never completes the closing handshake, so it is terminated after a grace period.
   */
  private closeBacklogged(target: Peer, reason: "backpressure" | "stalled" | "gateway busy"): void {
    this.backpressureDrops += 1;
    this.dropPeer(target);
    // Also when it was no longer the connection registered for its peer, which `dropPeer` leaves alone.
    this.forgetBacklog(target);
    try {
      target.socket.close(1013, reason);
    } catch {
      // Socket already closing/closed.
    }
    const graceMs = this.options.backpressureTerminateMs ?? BACKPRESSURE_TERMINATE_MS;
    if (graceMs <= 0) {
      try {
        target.socket.terminate();
      } catch {
        // Socket already gone.
      }
      return;
    }
    const previous = this.pendingTerminations.get(target.socket);
    if (previous) clearTimeout(previous);
    const terminateTimer = setTimeout(() => {
      this.pendingTerminations.delete(target.socket);
      if (target.socket.readyState !== WebSocket.CLOSED) {
        try {
          target.socket.terminate();
        } catch {
          // Socket already gone.
        }
      }
    }, graceMs);
    terminateTimer.unref();
    this.pendingTerminations.set(target.socket, terminateTimer);
  }

  private dropPeer(peer: Peer): void {
    if (this.peers.get(peer.record.id) !== peer) return;
    this.peers.delete(peer.record.id);
    // Keep `locked` and `namingConfigured` across offline periods so offline entries retain
    // their lock indicator and don't revert to legacy aliases.
    this.pruneTurnTimes(Date.now(), peer.record.id);
    for (const pending of [...this.decisions.values()]) {
      if (pending.machineId === peer.record.id) {
        pending.reject(new RelayError("machine_offline", "电脑已离线"));
      }
    }
    this.store.touch(peer.record.id);
    this.announce(peer.record, false);
    // After the presence event: a sender drops what it queued for this peer instead of sending it now.
    this.forgetBacklog(peer);
  }

  private pruneTurnTimes(now: number, id?: string): void {
    if (id !== undefined) {
      const times = this.turnTimes.get(id);
      if (!times) return;
      const recent = times.filter((t) => now - t < 60_000);
      if (recent.length === 0) this.turnTimes.delete(id);
      else if (recent.length !== times.length) this.turnTimes.set(id, recent);
      return;
    }
    for (const [machineId, times] of this.turnTimes) {
      const recent = times.filter((t) => now - t < 60_000);
      if (recent.length === 0) this.turnTimes.delete(machineId);
      else if (recent.length !== times.length) this.turnTimes.set(machineId, recent);
    }
  }

  private event<N extends keyof RelayEvents>(peerId: string, name: N, data: RelayEvents[N]): void {
    const peer = this.peers.get(peerId);
    if (peer?.socket.readyState === WebSocket.OPEN) {
      try {
        peer.socket.send(JSON.stringify({ t: "event", name, data } satisfies ServerFrame));
      } catch {
        // Peer socket failed concurrently; its error/close handler cleans up.
      }
    }
  }

  /** Tells everyone who can reach `record` that it came or went. */
  private announce(record: PeerRecord, online: boolean): void {
    for (const { peer } of this.store.reachable(record.id)) this.event(peer.id, "presence", { id: record.id, online });
  }

  private machineEntry(peer: PeerRecord, via: "paired" | "account"): MachineEntry {
    return {
      id: peer.id,
      signKey: peer.signKey,
      boxKey: peer.boxKey,
      name: peer.name,
      platform: peer.platform,
      online: this.peers.has(peer.id),
      formFactor: this.peers.get(peer.id)?.formFactor,
      via,
      ...(this.locked.has(peer.id) ? { locked: true } : {}),
      ...(this.namingConfigured.has(peer.id) ? { namingConfigured: true } : {}),
    };
  }

  private deviceEntry(peer: PeerRecord, pairedAt?: number): DeviceEntry {
    return { id: peer.id, signKey: peer.signKey, boxKey: peer.boxKey, name: peer.name, online: this.peers.has(peer.id), pairedAt };
  }

  // ── control methods ───────────────────────────────────────────────

  private async handle(peer: Peer, method: string, params: Record<string, unknown>): Promise<unknown> {
    const role = peer.record.role;
    const need = (wanted: PeerRole) => {
      if (role !== wanted) throw new RelayError("forbidden", `${method} 只能由${wanted === "machine" ? "电脑" : "设备"}调用`);
    };
    switch (method) {
      case "pair.offer": {
        need("machine");
        for (const [code, offer] of this.offers) if (offer.machineId === peer.record.id) this.offers.delete(code);
        let code: string;
        do code = String(randomInt(0, 1_000_000)).padStart(6, "0");
        while (this.offers.has(code));
        const expiresAt = Date.now() + (this.options.pairingTtlMs ?? 10 * 60_000);
        this.offers.set(code, { code, machineId: peer.record.id, expiresAt, attempts: 0 });
        return { code, expiresAt };
      }
      case "pair.decide": {
        need("machine");
        const pending = this.decisions.get(String(params.requestId));
        if (!pending || pending.machineId !== peer.record.id) throw new RelayError("not_found", "找不到这次配对请求");
        pending.resolve(params.accept === true);
        return {};
      }
      case "pair.claim":
        need("device");
        return this.claim(peer, params);
      case "turn.credentials": {
        // The computer asks and gives them to the viewer it sends its picture to: a device has no use for its own.
        need("machine");
        const userId = peer.record.userId;
        const refusal = await this.checkAdmission(peer);
        if (refusal) throw new RelayError("not_admitted", refusal);
        if (peer.record.userId !== userId) throw new RelayError("not_admitted", "账号已退出，请重新登录");
        if (this.peers.get(peer.record.id) !== peer || peer.socket.readyState !== WebSocket.OPEN) throw new RelayError("closed", "连接已经断开");
        const now = Date.now();
        const recent = (this.turnTimes.get(peer.record.id) ?? []).filter((t) => now - t < 60_000);
        if (recent.length >= 30) {
          this.rateLimitedCount += 1;
          throw new RelayError("rate_limited", "请求凭据太频繁了，请稍等一分钟");
        }
        this.turnTimes.set(peer.record.id, [...recent, now]);
        return this.options.turn ? turnCredentials(this.options.turn, peer.record.id, now) : { servers: [], ttl: 0 };
      }
      case "machines.list":
        need("device");
        return {
          machines: this.store
            .reachable(peer.record.id)
            .map(({ peer: machine, via }) => this.machineEntry(machine, via))
            .sort((a, b) => Number(b.online) - Number(a.online) || a.name.localeCompare(b.name)),
        };
      case "machines.update": {
        need("machine");
        if (typeof params.name !== "string" || !params.name.trim() || params.name.length > 120) {
          throw new RelayError("invalid_params", "名称需要 1 到 120 个字符");
        }
        const name = params.name.trim();
        const newlyConfigured = params.namingConfigured === true && !this.namingConfigured.has(peer.record.id);
        if (peer.record.name !== name || newlyConfigured) {
          const updated = { ...peer.record, name };
          this.store.upsertPeer(updated);
          peer.record = updated;
          if (params.namingConfigured === true) this.namingConfigured.add(peer.record.id);
          for (const { peer: device } of this.store.reachable(peer.record.id)) this.event(device.id, "machines.changed", {});
        }
        return {};
      }
      case "machines.forget": {
        need("device");
        const machineId = String(params.machineId ?? "");
        const unpaired = this.store.unlink(machineId, peer.record.id);
        if (unpaired) this.event(machineId, "presence", { id: peer.record.id, online: false });
        // A computer that is listed because it signed in to this account, and is gone (reinstalled,
        // given away): taken off the account, so the list stops showing it. One that is connected
        // stays: it is signed in right now, and would only be back at once.
        const machine = this.store.peer(machineId);
        const ours = machine?.role === "machine" && peer.record.userId !== undefined && machine.userId === peer.record.userId;
        if (ours && !this.peers.has(machineId)) this.store.disown(machineId);
        return {};
      }
      case "account.leave": {
        // A peer's binding outlives a missing/expired token. Explicit logout ends it
        // for computers as well as phones; a later tokenless reconnect cannot revive it.
        if (!peer.record.userId) return {};
        const reachable = this.store.reachable(peer.record.id).filter(({ via }) => via === "account");
        this.store.disown(peer.record.id);
        peer.record.userId = undefined;
        peer.email = undefined;
        // Their channels from it close now, not when it next reconnects.
        for (const { peer: other } of reachable) {
          this.event(other.id, "presence", { id: peer.record.id, online: false });
          if (role === "machine") {
            this.event(other.id, "machines.changed", {});
            this.event(peer.record.id, "presence", { id: other.id, online: false });
          }
        }
        return {};
      }
      case "devices.list":
        need("machine");
        return {
          devices: this.store.reachable(peer.record.id).map(({ peer: device, pairedAt }) => this.deviceEntry(device, pairedAt)),
        };
      case "devices.revoke": {
        need("machine");
        const deviceId = String(params.deviceId ?? "");
        if (this.store.unlink(peer.record.id, deviceId)) {
          this.event(deviceId, "machines.changed", {});
          this.peers.get(deviceId)?.socket.close(4003, "unpaired");
        }
        return {};
      }
      default:
        throw new RelayError("unknown_method", `未知方法 ${method}`);
    }
  }

  private async claim(device: Peer, params: Record<string, unknown>): Promise<{ machine: MachineEntry }> {
    // Generous per-IP cap stops rotating-key brute force without affecting legitimate humans.
    const ip = this.socketIps.get(device.socket);
    if (ip && !isLoopback(ip) && !this.claimIpLimiter.allow(ip)) {
      this.rateLimitedCount += 1;
      throw new RelayError("rate_limited", "尝试配对太频繁了，请稍等一分钟");
    }
    // Throttle guessing: a handful of claims per device per minute.
    const now = Date.now();
    const recent = (this.claimTimes.get(device.record.id) ?? []).filter((t) => now - t < 60_000);
    if (recent.length >= 6) {
      this.rateLimitedCount += 1;
      throw new RelayError("rate_limited", "尝试配对太频繁了，请稍等一分钟");
    }
    this.claimTimes.set(device.record.id, [...recent, now]);

    const code = typeof params.code === "string" ? params.code.replace(/\D/g, "") : undefined;
    const machineId = typeof params.machineId === "string" ? params.machineId : undefined;
    const proof = typeof params.proof === "string" ? params.proof : "";
    // MachineId-only (QR) claims must carry a plausible base64url HMAC proof before touching any offer.
    if (!code && !/^[A-Za-z0-9_-]{32,128}$/.test(proof)) {
      throw new RelayError("pairing_refused", "配对校验信息无效");
    }
    const offer = code
      ? this.offers.get(code)
      : machineId
        ? [...this.offers.values()].find((candidate) => candidate.machineId === machineId)
        : undefined;
    if (!offer || offer.expiresAt < now) {
      if (offer) this.offers.delete(offer.code);
      throw new RelayError("pairing_expired", "配对码不对或已过期");
    }
    // Only 6-digit code claims count against MAX_CLAIM_ATTEMPTS so bogus machineId guesses
    // cannot DoS-delete an active pairing offer.
    if (code && ++offer.attempts > MAX_CLAIM_ATTEMPTS) {
      this.offers.delete(offer.code);
      throw new RelayError("pairing_expired", "这个配对码尝试次数过多，请在电脑上重新开始配对");
    }
    const machine = this.peers.get(offer.machineId);
    if (!machine) throw new RelayError("machine_offline", "电脑现在不在线");

    // The machine checks the proof (it holds the QR secret) and decides.
    const requestId = randomUUID();
    const accepted = await new Promise<boolean>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.decisions.delete(requestId);
        resolve(false);
      }, PAIR_DECISION_MS);
      this.decisions.set(requestId, {
        machineId: machine.record.id,
        resolve: (accept) => {
          clearTimeout(timer);
          this.decisions.delete(requestId);
          resolve(accept);
        },
        reject: (error) => {
          clearTimeout(timer);
          this.decisions.delete(requestId);
          reject(error);
        },
      });
      this.event(machine.record.id, "pair.request", {
        requestId,
        device: { id: device.record.id, signKey: device.record.signKey, boxKey: device.record.boxKey, name: device.record.name },
        proof: String(params.proof ?? ""),
        code: offer.code,
      });
    });
    if (!accepted) {
      this.event(machine.record.id, "pair.done", { requestId, accepted: false });
      throw new RelayError("pairing_refused", "电脑拒绝了这次配对");
    }
    this.offers.delete(offer.code);
    this.store.link(machine.record.id, device.record.id);
    this.event(machine.record.id, "pair.done", {
      requestId,
      accepted: true,
      device: this.deviceEntry(device.record, Date.now()),
    });
    this.log(`paired device ${device.record.id.slice(0, 8)} with machine ${machine.record.id.slice(0, 8)}`);
    return { machine: this.machineEntry(machine.record, "paired") };
  }
}
