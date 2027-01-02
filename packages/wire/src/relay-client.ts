import type { MachineFormFactor } from "./model.js";
import { gatewayChallengeMessage, publicIdentity, sign, type Identity, type PublicIdentity } from "./crypto.js";
import {
  serverFrameSchema,
  tunnelFrameSchema,
  type ClientFrame,
  type PeerRole,
  type RelayEvents,
  type RelayMethod,
  type RelayMethods,
  type TunnelFrame,
} from "./relay.js";
import { SendProgress } from "./tunnel-stream.js";

// One connection from a machine or device to a v2 gateway: authenticates,
// reconnects, makes control requests and carries tunnel frames. Runs on
// Node (ws) and in React Native (WebSocket) alike.

export interface RelaySocket {
  readonly readyState: number;
  readonly bufferedAmount?: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  terminate?: () => void;
  onopen: ((event: unknown) => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onclose: ((event: { code?: number; reason?: string }) => void) | null;
  onerror: ((event: unknown) => void) | null;
}

export type RelayStatus = "connecting" | "online" | "offline" | "stopped";

export interface RelayClientOptions {
  url: string;
  identity: Identity;
  role: PeerRole;
  name: string | (() => string);
  namingConfigured?: () => boolean;
  platform?: string;
  formFactor?: MachineFormFactor;
  /** Account token, fetched fresh for each connection. */
  token?: () => Promise<string | undefined> | string | undefined;
  /** A machine with an access password (read at each connection). */
  locked?: () => boolean;
  /** Ask the gateway to say when what this peer sends to another is piling up there (`onFlow`). */
  flow?: boolean;
  createSocket: (url: string) => RelaySocket;
  minBackoffMs?: number;
  maxBackoffMs?: number;
  requestTimeoutMs?: number;
  /**
   * How often to ping the gateway while online (default 10 s; 0 disables). A connection that
   * hears nothing for 2.5× this interval (~25–30 s) is taken for dead: after a network change
   * or a sleep the socket can look open for minutes while the gateway has long dropped it.
   * One whose send buffer is draining is not: its pings wait behind what it is sending.
   */
  pingMs?: number;
}

/** Errors no retry soon will fix (wrong key, no account support, no subscription). */
const LASTING_ERRORS = new Set(["bad_identity", "accounts_disabled", "not_admitted"]);
const LASTING_RETRY_MS = 2 * 60_000;
const HANDSHAKE_TIMEOUT_MS = 15_000;
const STABLE_ONLINE_MS = 15_000;
const CONNECT_STUCK_MS = 5_000;

export class RelayRequestError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

const OPEN = 1;

export class RelayClient {
  private socket?: RelaySocket;
  private statusValue: RelayStatus = "offline";
  private attempt = 0;
  private replacedCount = 0;
  private openedAt = 0;
  private onlineAt = 0;
  private timer?: ReturnType<typeof setTimeout>;
  private handshakeTimer?: ReturnType<typeof setTimeout>;
  private stableTimer?: ReturnType<typeof setTimeout>;
  private pinger?: ReturnType<typeof setInterval>;
  private probeTimer?: ReturnType<typeof setTimeout>;
  private probeDeadline = 0;
  /** When the current socket last received anything. */
  private heardAt = 0;
  private heardSeq = 0;
  /** When the current socket was last seen writing out a backlog of its own. */
  private sendingAt = 0;
  private progress = new SendProgress();
  private nextId = 1;
  private readonly pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> }>();
  private readonly statusListeners = new Set<(status: RelayStatus, error?: { code: string; message: string }) => void>();
  private readonly frameListeners = new Set<(from: PublicIdentity, via: "paired" | "account", frame: TunnelFrame) => void>();
  private readonly undeliverableListeners = new Set<(to: string, reason: string, channel?: string) => void>();
  private readonly flowListeners = new Set<(to: string, state: "slow" | "ok", buffered: number) => void>();
  private readonly eventListeners = new Map<string, Set<(data: unknown) => void>>();
  private readonly waiters = new Set<() => void>();
  /** The gateway of the current connection said `flow` in `ready`: long messages may cross it in parts. */
  private gatewayFlow = false;
  /** Account the gateway recognised on the last connection. */
  account?: { userId: string; email?: string; membershipActive?: boolean };
  lastError?: { code: string; message: string };

  constructor(private readonly options: RelayClientOptions) {}

  get status(): RelayStatus {
    return this.statusValue;
  }

  get identity(): PublicIdentity {
    return publicIdentity(this.options.identity);
  }

  /** Whether this gateway keeps slow receivers connected (see `ready.flow`). False while not online. */
  get flowControlled(): boolean {
    return this.statusValue === "online" && this.gatewayFlow;
  }

  /** Unflushed bytes queued on the underlying WebSocket, for upstream backpressure. */
  get bufferedAmount(): number {
    return this.socket?.bufferedAmount ?? 0;
  }

  onStatus(listener: (status: RelayStatus, error?: { code: string; message: string }) => void): () => void {
    this.statusListeners.add(listener);
    return () => this.statusListeners.delete(listener);
  }

  onFrame(listener: (from: PublicIdentity, via: "paired" | "account", frame: TunnelFrame) => void): () => void {
    this.frameListeners.add(listener);
    return () => this.frameListeners.delete(listener);
  }

  onUndeliverable(listener: (to: string, reason: string, channel?: string) => void): () => void {
    this.undeliverableListeners.add(listener);
    return () => this.undeliverableListeners.delete(listener);
  }

  /** The gateway's word on a peer this one sends to: backed up (`slow`) or drained (`ok`). Only with `flow`. */
  onFlow(listener: (to: string, state: "slow" | "ok", buffered: number) => void): () => void {
    this.flowListeners.add(listener);
    return () => this.flowListeners.delete(listener);
  }

  on<N extends keyof RelayEvents>(name: N, listener: (data: RelayEvents[N]) => void): () => void {
    let set = this.eventListeners.get(name);
    if (!set) this.eventListeners.set(name, (set = new Set()));
    const entry = listener as (data: unknown) => void;
    set.add(entry);
    return () => set.delete(entry);
  }

  start(): void {
    if (this.statusValue === "connecting" || this.statusValue === "online") return;
    clearTimeout(this.timer);
    this.replacedCount = 0;
    this.open();
  }

  stop(): void {
    this.setStatus("stopped");
    clearTimeout(this.timer);
    this.clearHandshakeTimer();
    this.clearStableTimer();
    this.onlineAt = 0;
    this.stopPinging();
    this.socket?.close(1000, "stopped");
    this.socket = undefined;
    this.failPending("stopped");
    for (const wake of this.waiters) wake();
  }

  /**
   * Reconnect now instead of waiting out the backoff (app foregrounded, network back).
   * With `{ force: true }`, drops an active or half-open socket and redials immediately;
   * without `force`, probes an online socket and replaces a hung connecting socket.
   */
  reconnectNow(options?: { force?: boolean }): void {
    if (this.statusValue === "stopped") return;
    if (options?.force) {
      this.replaceAndOpen("reconnecting");
      return;
    }
    if (this.statusValue === "online") {
      // A half-open socket still reports "online"; probe immediately so it drops fast if dead.
      this.probe();
      return;
    }
    if (this.statusValue === "connecting") {
      if (!this.socket || Date.now() - this.openedAt >= CONNECT_STUCK_MS) {
        this.replaceAndOpen("connect stalled");
      }
      return;
    }
    clearTimeout(this.timer);
    this.attempt = 0;
    this.replacedCount = 0;
    this.open();
  }

  /**
   * Checks an online connection still works (the app came back to the foreground, the computer
   * woke up): a connection that hears nothing within `timeoutMs` is dropped and made again.
   */
  probe(timeoutMs = 8000): void {
    if (this.statusValue !== "online" || !this.socket) return;
    const deadline = Date.now() + timeoutMs;
    if (this.probeTimer) {
      if (deadline >= this.probeDeadline) return;
      clearTimeout(this.probeTimer);
      this.probeTimer = undefined;
    }
    const socket = this.socket;
    const seen = this.heardSeq;
    this.sending(socket);
    if (!this.sendFrame({ t: "ping" })) {
      this.drop(socket, "网关没有响应");
      return;
    }
    this.probeDeadline = deadline;
    this.probeTimer = setTimeout(() => {
      this.probeTimer = undefined;
      this.probeDeadline = 0;
      // The ping is behind whatever this side is still sending: a buffer that drained since is an answer too.
      if (this.socket === socket && this.heardSeq === seen && !this.sending(socket)) this.drop(socket, "网关没有响应");
    }, timeoutMs);
  }

  /** Connects afresh so the gateway sees the current account (after a login or logout). */
  reauthenticate(): void {
    if (this.statusValue === "stopped") return;
    clearTimeout(this.timer);
    this.clearHandshakeTimer();
    this.clearStableTimer();
    this.onlineAt = 0;
    this.stopPinging();
    this.attempt = 0;
    this.replacedCount = 0;
    const socket = this.socket;
    this.socket = undefined;
    socket?.close(1000, "signing in again");
    this.failPending("与网关的连接断开了");
    this.open();
  }

  /** Waits (up to `timeoutMs`) for the gateway connection. */
  waitOnline(timeoutMs: number): Promise<boolean> {
    if (this.statusValue === "online") return Promise.resolve(true);
    if (this.statusValue === "stopped") return Promise.resolve(false);
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        this.waiters.delete(done);
        resolve(this.statusValue === "online");
      };
      const timer = setTimeout(done, timeoutMs);
      this.waiters.add(done);
    });
  }

  async request<M extends RelayMethod>(method: M, params: RelayMethods[M]["params"], timeoutMs?: number): Promise<RelayMethods[M]["result"]> {
    const limit = timeoutMs ?? this.options.requestTimeoutMs ?? 20_000;
    if (!(await this.waitOnline(limit))) throw new RelayRequestError("offline", "没有连上网关");
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new RelayRequestError("timeout", `网关没有及时响应（${method}）`));
      }, limit);
      this.pending.set(id, { resolve: resolve as (value: unknown) => void, reject, timer });
      if (!this.sendFrame({ t: "req", id, method, params })) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(new RelayRequestError("offline", "与网关的连接断开了"));
      }
    });
  }

  /** Sends a tunnel frame to a peer. Returns false when not connected. */
  send(to: string, frame: TunnelFrame): boolean {
    if (this.statusValue !== "online") return false;
    return this.sendFrame({ t: "to", to, d: JSON.stringify(frame) });
  }

  // ── internals ─────────────────────────────────────────────────────

  private sendFrame(frame: ClientFrame): boolean {
    if (!this.socket || this.socket.readyState !== OPEN) return false;
    try {
      const text = JSON.stringify(frame);
      this.socket.send(text);
      this.progress.wrote(text.length);
      return true;
    } catch {
      return false;
    }
  }

  /** Looks at the send buffer; true when it shrank by real writes since the last look. */
  private sending(socket: RelaySocket): boolean {
    const advanced = this.progress.look(socket.bufferedAmount);
    if (advanced) this.sendingAt = Date.now();
    return advanced;
  }

  private replaceAndOpen(reason: string): void {
    clearTimeout(this.timer);
    this.clearHandshakeTimer();
    this.clearStableTimer();
    this.onlineAt = 0;
    this.stopPinging();
    const socket = this.socket;
    this.socket = undefined;
    if (socket) {
      socket.onclose = null;
      socket.onmessage = null;
      try {
        if (typeof socket.terminate === "function") socket.terminate();
        else socket.close(4002, reason);
      } catch {
        // Already closed.
      }
    }
    this.failPending("与网关的连接断开了");
    this.attempt = 0;
    this.replacedCount = 0;
    this.open();
  }

  private setStatus(status: RelayStatus, error?: { code: string; message: string }): void {
    if (error) this.lastError = error;
    if (status === "online") this.lastError = undefined;
    if (this.statusValue === status && !error) return;
    this.statusValue = status;
    for (const listener of this.statusListeners) listener(status, error);
    if (status === "online" || status === "stopped") for (const wake of this.waiters) wake();
  }

  private failPending(reason: string): void {
    for (const [id, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.reject(new RelayRequestError("offline", reason));
      this.pending.delete(id);
    }
  }

  private open(): void {
    this.setStatus("connecting");
    let socket: RelaySocket;
    try {
      socket = this.options.createSocket(this.options.url);
    } catch (error) {
      this.scheduleReconnect({ code: "connect_failed", message: error instanceof Error ? error.message : String(error) });
      return;
    }
    this.socket = socket;
    const now = Date.now();
    this.openedAt = now;
    this.heardAt = now;
    this.sendingAt = 0;
    this.progress = new SendProgress();
    this.clearHandshakeTimer();
    this.handshakeTimer = setTimeout(() => {
      this.handshakeTimer = undefined;
      if (this.socket !== socket || this.statusValue === "stopped") return;
      this.socket = undefined;
      this.clearStableTimer();
      this.onlineAt = 0;
      this.stopPinging();
      socket.onclose = null;
      socket.onmessage = null;
      try {
        if (typeof socket.terminate === "function") socket.terminate();
        else socket.close(4002, "handshake timeout");
      } catch {
        // Already closed.
      }
      this.failPending("连接网关超时");
      this.scheduleReconnect({ code: "handshake_timeout", message: "连接网关超时" });
    }, HANDSHAKE_TIMEOUT_MS);
    let fatal: { code: string; message: string } | undefined;
    socket.onmessage = (event) => {
      if (this.socket !== socket) return;
      this.heardAt = Date.now();
      this.heardSeq += 1;
      let raw: unknown;
      try {
        raw = JSON.parse(String(event.data));
      } catch {
        return;
      }
      if (!raw || typeof raw !== "object") return;
      const obj = raw as Record<string, unknown>;
      // Fast-path hot inbound frames (`pong` and encrypted `from`/`data`) to avoid
      // per-message Zod allocations on steady-state tunnel traffic.
      if (obj.t === "pong") return;
      if (obj.t === "from") {
        const sender = obj.from as Record<string, unknown> | null | undefined;
        const via = obj.via;
        const payload = obj.d;
        if (
          sender &&
          typeof sender === "object" &&
          typeof sender.id === "string" &&
          typeof sender.signKey === "string" &&
          typeof sender.boxKey === "string" &&
          (via === "paired" || via === "account") &&
          typeof payload === "string"
        ) {
          let innerRaw: unknown;
          try {
            innerRaw = JSON.parse(payload);
          } catch {
            return;
          }
          let inner: TunnelFrame;
          if (
            innerRaw &&
            typeof innerRaw === "object" &&
            (innerRaw as Record<string, unknown>).k === "data" &&
            typeof (innerRaw as Record<string, unknown>).ch === "string" &&
            typeof (innerRaw as Record<string, unknown>).box === "string"
          ) {
            inner = {
              k: "data",
              ch: (innerRaw as Record<string, unknown>).ch as string,
              box: (innerRaw as Record<string, unknown>).box as string,
            };
          } else {
            const parsedInner = tunnelFrameSchema.safeParse(innerRaw);
            if (!parsedInner.success) return;
            inner = parsedInner.data;
          }
          const fromId: PublicIdentity = {
            id: sender.id,
            signKey: sender.signKey,
            boxKey: sender.boxKey,
          };
          for (const listener of this.frameListeners) listener(fromId, via, inner);
          return;
        }
      }
      const parsed = serverFrameSchema.safeParse(raw);
      if (!parsed.success) return;
      const frame = parsed.data;
      switch (frame.t) {
        case "challenge":
          void this.authenticate(frame.nonce, socket);
          return;
        case "ready":
          this.clearHandshakeTimer();
          this.attempt = 0;
          this.onlineAt = Date.now();
          this.gatewayFlow = (frame.flow ?? 0) >= 1;
          this.account = frame.userId
            ? {
                userId: frame.userId,
                email: frame.email,
                ...(frame.membershipActive !== undefined ? { membershipActive: frame.membershipActive } : {}),
              }
            : undefined;
          this.setStatus("online");
          this.startPinging(socket);
          this.clearStableTimer();
          if (this.replacedCount > 0) {
            this.stableTimer = setTimeout(() => {
              this.stableTimer = undefined;
              if (this.socket === socket && this.statusValue === "online") this.replacedCount = 0;
            }, STABLE_ONLINE_MS);
          }
          return;
        case "res": {
          const entry = this.pending.get(frame.id);
          if (!entry) return;
          clearTimeout(entry.timer);
          this.pending.delete(frame.id);
          if (frame.error) entry.reject(new RelayRequestError(frame.error.code, frame.error.message));
          else entry.resolve(frame.result);
          return;
        }
        case "event":
          for (const listener of this.eventListeners.get(frame.name) ?? []) listener(frame.data);
          return;
        case "from": {
          let inner: TunnelFrame;
          try {
            const parsed = tunnelFrameSchema.safeParse(JSON.parse(frame.d));
            if (!parsed.success) return;
            inner = parsed.data;
          } catch {
            return;
          }
          for (const listener of this.frameListeners) listener(frame.from, frame.via, inner);
          return;
        }
        case "undeliverable":
          for (const listener of this.undeliverableListeners) listener(frame.to, frame.reason, frame.channel);
          return;
        case "flow":
          for (const listener of this.flowListeners) listener(frame.to, frame.state, frame.buffered);
          return;
        case "error":
          fatal = { code: frame.code, message: frame.message };
          return;
        case "pong":
          return;
      }
    };
    socket.onerror = () => {};
    socket.onclose = (event) => {
      if (this.socket !== socket) return;
      this.socket = undefined;
      this.clearHandshakeTimer();
      const wasOnline = this.statusValue === "online";
      if (wasOnline && this.onlineAt > 0 && Date.now() - this.onlineAt >= STABLE_ONLINE_MS) {
        this.replacedCount = 0;
      }
      this.onlineAt = 0;
      this.clearStableTimer();
      this.stopPinging();
      this.failPending("与网关的连接断开了");
      if (this.statusValue === "stopped") return;
      // Transient dual-socket handoffs can trigger 4000; retry a few times with wide jitter.
      // A phone/device stops permanently when replaced >3 times, while a computer (`role === "machine"`)
      // drops to a slow 60–120s self-healing cadence so a surviving Host never stays permanently offline
      // after a transient upgrade or duplicate-process storm subsides.
      if (event.code === 4000) {
        this.replacedCount += 1;
        this.setStatus("offline", { code: "replaced", message: "这台设备已在别处连上网关" });
        if (this.replacedCount > 3) {
          if (this.options.role !== "machine") return;
          const slowDelay = 60_000 + Math.random() * 60_000;
          this.timer = setTimeout(() => this.open(), slowDelay);
          return;
        }
        const delay = 5_000 + Math.random() * 10_000;
        this.timer = setTimeout(() => this.open(), delay);
        return;
      }
      this.scheduleReconnect(fatal ?? { code: "disconnected", message: event.reason || "与网关的连接断开了" }, wasOnline);
    };
  }

  private clearHandshakeTimer(): void {
    clearTimeout(this.handshakeTimer);
    this.handshakeTimer = undefined;
  }

  private clearStableTimer(): void {
    clearTimeout(this.stableTimer);
    this.stableTimer = undefined;
  }

  private startPinging(socket: RelaySocket): void {
    this.stopPinging();
    const every = this.options.pingMs ?? 10_000;
    if (every <= 0) return;
    let tickAt = Date.now();
    this.pinger = setInterval(() => {
      if (this.socket !== socket) return;
      const now = Date.now();
      // The timer ran late by far: the computer slept, or the app was suspended. Whatever the
      // socket says, ask the gateway before trusting it.
      const slept = now - tickAt > every * 2;
      tickAt = now;
      this.sending(socket);
      // Detect silent half-open TCP drops within ~25–30s (at default 10s ping cadence).
      if (now - Math.max(this.heardAt, this.sendingAt) > every * 2.5) {
        this.drop(socket, "网关没有响应");
        return;
      }
      if (slept) this.probe();
      else if (!this.sendFrame({ t: "ping" })) this.drop(socket, "网关没有响应");
    }, every);
  }

  private stopPinging(): void {
    clearInterval(this.pinger);
    this.pinger = undefined;
    clearTimeout(this.probeTimer);
    this.probeTimer = undefined;
    this.probeDeadline = 0;
  }

  /**
   * Gives up on a connection that stopped answering. A closing handshake on a dead path only
   * ends when it times out, so this doesn't wait for one: the connection is over here, now.
   */
  private drop(socket: RelaySocket, message: string): void {
    if (this.socket !== socket) return;
    this.socket = undefined;
    this.clearHandshakeTimer();
    const wasOnline = this.statusValue === "online";
    if (wasOnline && this.onlineAt > 0 && Date.now() - this.onlineAt >= STABLE_ONLINE_MS) {
      this.replacedCount = 0;
    }
    this.onlineAt = 0;
    this.clearStableTimer();
    this.stopPinging();
    socket.onclose = null;
    socket.onmessage = null;
    const terminate = (socket as { terminate?: () => void }).terminate;
    try {
      if (typeof terminate === "function") terminate.call(socket);
      else socket.close(4002, message);
    } catch {
      // Already closed.
    }
    this.failPending("与网关的连接断开了");
    if (this.statusValue === "stopped") return;
    this.attempt = 0;
    this.scheduleReconnect({ code: "disconnected", message }, wasOnline);
  }

  private async authenticate(nonce: string, socket: RelaySocket): Promise<void> {
    let token: string | undefined;
    try {
      token = (await this.options.token?.()) ?? undefined;
    } catch {
      token = undefined;
    }
    // A token refresh may outlive reauthentication; its nonce belongs to the socket that asked.
    if (this.socket !== socket) return;
    const locked = this.options.locked?.();
    this.sendFrame({
      t: "auth",
      role: this.options.role,
      identity: publicIdentity(this.options.identity),
      signature: sign(this.options.identity, gatewayChallengeMessage(nonce)),
      name: (typeof this.options.name === "function" ? this.options.name() : this.options.name).slice(0, 120),
      ...(this.options.namingConfigured?.() ? { namingConfigured: true } : {}),
      platform: this.options.platform,
      ...(this.options.role === "machine" && this.options.formFactor && !locked ? { formFactor: this.options.formFactor } : {}),
      token,
      ...(locked ? { locked: true } : {}),
      ...(this.options.flow ? { flow: 1 } : {}),
    });
  }

  private scheduleReconnect(error: { code: string; message: string }, wasOnline = this.statusValue === "online"): void {
    this.setStatus("offline", error);
    const min = this.options.minBackoffMs ?? 500;
    const max = this.options.maxBackoffMs ?? 30_000;
    // Still tried now and then (a subscription can be bought, a key re-registered), and at once
    // on reconnectNow, but not every 30 s for as long as the program runs.
    const floor = LASTING_ERRORS.has(error.code) ? LASTING_RETRY_MS : 0;
    // Spread out peers dropping together when a gateway restarts.
    const delay =
      wasOnline && this.attempt === 0 && !floor
        ? Math.min(max, min + Math.random() * (min * 5))
        : Math.max(floor, Math.min(max, min * 2 ** this.attempt)) * (0.75 + Math.random() * 0.5);
    this.attempt += 1;
    this.timer = setTimeout(() => this.open(), delay);
  }
}
