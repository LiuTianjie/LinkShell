import {
  RPC_METHOD_NOT_FOUND,
  RpcError,
  RpcPeer,
  SendProgress,
  type MachineInfo,
  type MethodName,
  type MethodParams,
  type MethodResult,
  type SessionEvent,
  type SessionSummary,
  type NotificationName,
  type NotificationParams,
} from "@linkshell/wire";
import { SUPPORTED_LOCALES, t, type I18nKey, type Locale } from "./i18n.js";

/** The subset of the WebSocket API LinkShell needs (browser, React Native and `ws` all fit). */
export interface SocketLike {
  readonly readyState: number;
  readonly bufferedAmount?: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  terminate?(): void;
  onopen: ((event: unknown) => void) | null;
  onclose: ((event: unknown) => void) | null;
  onerror: ((event: unknown) => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
}

function dropSocket(socket: SocketLike): void {
  socket.onopen = null;
  socket.onmessage = null;
  socket.onerror = null;
  socket.onclose = null;
  try {
    if (typeof socket.terminate === "function") socket.terminate();
    else socket.close();
  } catch {
    // Ignore teardown errors on an already broken socket.
  }
}

/** `locked`: connected, but the computer has an access password and this device hasn't given it (`unlock`). */
export type LinkStatus = "idle" | "connecting" | "online" | "locked" | "reconnecting" | "stopped";

interface HostLinkOptions {
  url: string;
  createSocket?: (url: string) => SocketLike;
  minBackoffMs?: number;
  maxBackoffMs?: number;
  requestTimeoutMs?: number;
  /** How often to check the connection is alive; 0 disables. */
  heartbeatMs?: number;
  /**
   * This client loads pictures in a session when it shows them
   * (`sessions.image`), so the host sends references instead of the data.
   */
  lazyImages?: boolean;
  /** Keeps the token an unlock returns, so later connections to this computer don't ask for the password again. */
  accessToken?: { load(): string | undefined; save(token: string | undefined): void };
}

const OPEN = 1;
const STUCK_SOCKET_MS = 5_000;
const MIN_CALL_EXECUTION_MS = 15_000;
/**
 * Refusals that hammering the same connection won't get past: usually the user has to pair again,
 * but a transient gateway/account blip can produce them too, so retry slowly instead of giving up.
 */
const TERMINAL_SOCKET_ERROR_CODES = new Set(["not_paired", "bad_identity"]);
const REJECTED_RETRY_MS = [30_000, 60_000] as const;

/**
 * What a connection failure was, read from the raw OS / WebSocket / relay text, or from this
 * module's own translation of it (the link reports its errors already translated).
 */
type SocketErrorKind =
  | "closed"
  | "unsupported"
  | "refused"
  | "timeout"
  | "not_found"
  | "reset"
  | "network"
  /** The link's own heartbeat or a call went unanswered. */
  | "unresponsive"
  /** Refusals: the computer or the gateway no longer accepts this device. */
  | "bad_identity"
  | "not_paired"
  | "not_allowed";

type TransportKind = Exclude<SocketErrorKind, "bad_identity" | "not_paired" | "not_allowed">;

const SOCKET_ERROR_KEYS: Record<TransportKind, I18nKey> = {
  closed: "socket.closed",
  unsupported: "socket.unsupported",
  refused: "socket.refused",
  timeout: "socket.timeout",
  not_found: "socket.notFound",
  reset: "socket.reset",
  network: "socket.network",
  unresponsive: "socket.unresponsive",
};

function transportKind(trimmed: string): TransportKind | undefined {
  if (!trimmed) return "closed";
  if (/No WebSocket implementation available/i.test(trimmed)) return "unsupported";
  if (/ECONNREFUSED|connection refused/i.test(trimmed)) return "refused";
  if (/ETIMEDOUT|ESOCKETTIMEDOUT|timed?\s*out|lan_timeout/i.test(trimmed)) return "timeout";
  if (/ENOTFOUND|EAI_AGAIN|getaddrinfo/i.test(trimmed)) return "not_found";
  if (/ECONNRESET|ECONNABORTED|EPIPE|socket hang up|connection reset/i.test(trimmed)) return "reset";
  if (
    /Network request failed|ENETUNREACH|EHOSTUNREACH|ENETDOWN|EHOSTDOWN|failed to connect|Software caused connection abort|Internet connection appears to be offline|Socket is not connected/i.test(
      trimmed,
    )
  ) {
    return "network";
  }
  if (/WebSocket (is|was) closed|WebSocket is already in CLOSING or CLOSED|network connection was lost/i.test(trimmed)) return "closed";
  for (const kind of Object.keys(SOCKET_ERROR_KEYS) as TransportKind[]) {
    if (SUPPORTED_LOCALES.some((locale) => t(locale, SOCKET_ERROR_KEYS[kind]) === trimmed)) return kind;
  }
  return undefined;
}

export function socketErrorKind(message: string): SocketErrorKind | undefined {
  const trimmed = message.trim();
  const transport = transportKind(trimmed);
  if (transport) return transport;
  if (/^bad_identity$/i.test(trimmed) || /invalid .*signature|identity mismatch/i.test(trimmed)) return "bad_identity";
  if (/^not_paired$/i.test(trimmed)) return "not_paired";
  if (/^not_allowed$/i.test(trimmed)) return "not_allowed";
  return undefined;
}

/** A refusal that retrying cannot get past; the next step is pairing again. */
export function isPairingRefusal(kind: SocketErrorKind | undefined): boolean {
  return kind === "bad_identity" || kind === "not_paired" || kind === "not_allowed";
}

/** Maps raw OS and WebSocket transport errors to user-facing messages (Chinese by default); anything else passes through. */
export function translateSocketError(message: string, locale: Locale = "zh"): string {
  const trimmed = message.trim();
  const kind = transportKind(trimmed);
  return kind ? t(locale, SOCKET_ERROR_KEYS[kind]) : trimmed;
}

/**
 * Written into the status detail in Chinese like every translated socket error, and shown in the
 * reader's language through `socketErrorKind` ("unresponsive"); `action-errors.ts` matches it too.
 */
const UNRESPONSIVE = t("zh", "socket.unresponsive");

function defaultSocket(url: string): SocketLike {
  const Ctor = (globalThis as { WebSocket?: new (url: string) => SocketLike }).WebSocket;
  if (!Ctor) throw new Error("No WebSocket implementation available");
  return new Ctor(url);
}

interface Subscription {
  /** The last seq the client has, read at (re)subscribe time. */
  cursor: () => number;
}

/**
 * One connection to a LinkShell host. Reconnects with backoff, re-subscribes
 * every open session from the last seq it has, and holds calls made while
 * offline until the link is back (or they time out).
 */
export class HostLink {
  private socket?: SocketLike;
  private peer?: RpcPeer;
  private statusValue: LinkStatus = "idle";
  private attempt = 0;
  private reconnectTimer?: ReturnType<typeof setTimeout>;
  private heartbeatTimer?: ReturnType<typeof setInterval>;
  private readonly subscriptions = new Map<string, Subscription>();
  private readonly waiters = new Set<() => void>();
  private readonly statusListeners = new Set<(status: LinkStatus, error?: string) => void>();
  private readonly eventListeners = new Set<(event: SessionEvent) => void>();
  private readonly eventsListeners = new Set<(events: SessionEvent[]) => void>();
  private readonly summaryListeners = new Set<(summary: SessionSummary) => void>();
  private readonly onlineListeners = new Set<(machine?: MachineInfo) => void>();
  private readonly restoredListeners = new Set<(summary: SessionSummary) => void>();
  private readonly notificationListeners = new Map<string, Set<(params: unknown) => void>>();
  lastError?: string;
  /** Set while away (`resumeLatest`): the next subscriptions start at the latest turns. */
  private latest = false;
  private openedAt = 0;
  /** Messages the current socket has delivered, parts of long ones included. */
  private heard = 0;
  private progress = new SendProgress();
  private probePromise?: Promise<boolean>;
  private probeReconnectOnFail = false;
  /** Used when no `accessToken` store is given: lasts as long as this link. */
  private heldToken?: string;
  /** Why the gateway/computer last refused this device (`not_paired` / `bad_identity`), until a connection succeeds. */
  private rejected?: string;
  private rejectedRetries = 0;

  constructor(private readonly options: HostLinkOptions) {}

  get url(): string {
    return this.options.url;
  }

  get status(): LinkStatus {
    return this.statusValue;
  }

  onStatus(listener: (status: LinkStatus, error?: string) => void): () => void {
    this.statusListeners.add(listener);
    return () => this.statusListeners.delete(listener);
  }

  onEvent(listener: (event: SessionEvent) => void): () => void {
    this.eventListeners.add(listener);
    return () => this.eventListeners.delete(listener);
  }

  /** Receives batched session events (from `session.events` or single `session.event` fallback). */
  onEvents(listener: (events: SessionEvent[]) => void): () => void {
    this.eventsListeners.add(listener);
    return () => this.eventsListeners.delete(listener);
  }

  onSummary(listener: (summary: SessionSummary) => void): () => void {
    this.summaryListeners.add(listener);
    return () => this.summaryListeners.delete(listener);
  }

  /** Any other host notification (terminal output, …). */
  on<N extends NotificationName>(name: N, listener: (params: NotificationParams<N>) => void): () => void {
    let set = this.notificationListeners.get(name);
    if (!set) this.notificationListeners.set(name, (set = new Set()));
    const entry = listener as (params: unknown) => void;
    set.add(entry);
    return () => set.delete(entry);
  }

  /** Called every time the link (re)connects, after subscriptions are restored. */
  onOnline(listener: (machine?: MachineInfo) => void): () => void {
    this.onlineListeners.add(listener);
    return () => this.onlineListeners.delete(listener);
  }

  start(): void {
    if (
      this.statusValue === "connecting" ||
      this.statusValue === "online" ||
      this.statusValue === "locked" ||
      this.statusValue === "reconnecting"
    ) {
      return;
    }
    this.attempt = 0;
    this.open();
  }

  stop(): void {
    this.rejected = undefined;
    this.rejectedRetries = 0;
    this.setStatus("stopped");
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = undefined;
    }
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = undefined;
    }
    this.probePromise = undefined;
    this.probeReconnectOnFail = false;
    this.peer?.close("连接已停止");
    const socket = this.socket;
    this.socket = undefined;
    if (socket) dropSocket(socket);
    for (const wake of [...this.waiters]) wake();
  }

  /** Reconnects now (e.g. the app came back to the foreground, or a liveness probe failed). */
  reconnectNow(force = false): void {
    if (this.statusValue === "stopped") return;
    if (!force && (this.statusValue === "online" || this.statusValue === "locked")) return;
    // A connection being made right now is left to finish unless forced: starting another would
    // abandon it half open (on the computer too, which keeps a few channels per device and drops
    // the oldest). One that has been at it for > 5 s is stuck (made before a suspension).
    if (!force && this.socket && Date.now() - this.openedAt < STUCK_SOCKET_MS) return;
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = undefined;
    }
    this.probePromise = undefined;
    this.probeReconnectOnFail = false;
    if (this.socket) {
      const stuck = this.socket;
      this.socket = undefined;
      this.peer?.close("正在重新连接");
      dropSocket(stuck);
    }
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = undefined;
    // Clear any prior refusal backoff (e.g. "电脑不在线") so an immediate reconnect woken by
    // gateway presence or foreground resume lets calls wait on the new handshake instead of failing fast.
    this.rejected = undefined;
    this.rejectedRetries = 0;
    this.attempt = 0;
    this.open();
  }

  /**
   * Checks an online connection still answers (the app came back to the foreground): concurrent
   * checks share one request, and a socket that fails to answer reconnects immediately unless the
   * caller opts out (`{ reconnect: false }`) to reset upstream relays first.
   */
  probe(timeoutMs = 2500, options?: { reconnect?: boolean }): Promise<boolean> {
    const socket = this.socket;
    if (this.statusValue !== "online" || !socket || !this.peer) return Promise.resolve(false);
    const shouldReconnect = options?.reconnect ?? true;
    if (this.probePromise) {
      if (shouldReconnect) this.probeReconnectOnFail = true;
      return this.probePromise;
    }
    this.probeReconnectOnFail = shouldReconnect;
    const moving = this.watchTraffic(socket);
    const active = this.peer
      .request("machine.info", { ping: true }, timeoutMs)
      .then(
        () => true,
        () => {
          // No answer yet, but data moved meanwhile: the answer is behind a long message, not lost.
          if (this.socket === socket && moving()) return true;
          const autoReconnect = this.probeReconnectOnFail;
          if (autoReconnect && this.socket === socket && this.statusValue !== "stopped") this.reconnectNow(true);
          return false;
        },
      )
      .finally(() => {
        if (this.probePromise === active) {
          this.probePromise = undefined;
          this.probeReconnectOnFail = false;
        }
      });
    this.probePromise = active;
    return active;
  }

  /**
   * The app was away (in the background): sessions restored on the next connection start at
   * their latest turns instead of replaying everything they missed, which loads as history
   * when scrolled to. Older hosts ignore it and catch up as before.
   */
  resumeLatest(on = true): void {
    this.latest = on;
  }

  async call<M extends MethodName>(method: M, params: MethodParams<M>, timeoutMs?: number): Promise<MethodResult<M>> {
    const limit = timeoutMs ?? this.options.requestTimeoutMs ?? 30_000;
    const deadline = Date.now() + limit;
    // Interactive authentication can wait for the user indefinitely, while an
    // offline connection still needs a bounded wait before reporting failure.
    await this.waitOnline(limit > 0 ? limit : this.options.requestTimeoutMs || 30_000);
    if (this.statusValue === "locked") throw RpcError.app("locked", "请先输入这台电脑的访问密码");
    if (!this.peer || this.statusValue !== "online") {
      throw RpcError.app("offline", this.rejected ?? "没有连上电脑");
    }
    // Even if reconnecting consumed most of `waitOnline`, leave enough budget for the RPC itself.
    const requestTimeout = limit === 0 ? 0 : Math.max(Math.min(limit, MIN_CALL_EXECUTION_MS), deadline - Date.now());
    return this.peer.request<MethodResult<M>>(method, params, requestTimeout).catch((error: unknown) => {
      // A method this app knows and the computer doesn't: what to do about it, not the RPC error.
      if (error instanceof RpcError && error.code === RPC_METHOD_NOT_FOUND) {
        throw RpcError.app("host_outdated", "电脑上的 LinkShell 比 App 旧，还不支持这个功能：请更新电脑上的 LinkShell", { method });
      }
      throw error;
    });
  }

  /** A session's subscription was restored after a (re)connect: its backlog has been delivered. */
  onRestored(listener: (summary: SessionSummary) => void): () => void {
    this.restoredListeners.add(listener);
    return () => this.restoredListeners.delete(listener);
  }

  /**
   * Streams a session's events from `cursor()` on, now and after every
   * reconnect. Resolves undefined when the link is down: the subscription is
   * made when it comes back, and `onRestored` says so.
   */
  subscribe(sessionId: string, cursor: () => number): Promise<SessionSummary | undefined> {
    const subscription = { cursor };
    this.subscriptions.set(sessionId, subscription);
    if (this.statusValue !== "online") return Promise.resolve(undefined);
    const socket = this.socket;
    return this.sendSubscribe(sessionId).then((result) => {
      if (!result && socket && this.socket === socket && this.subscriptions.get(sessionId) === subscription) void this.restoreLater(sessionId, socket);
      return result?.session;
    });
  }

  unsubscribe(sessionId: string): void {
    if (!this.subscriptions.delete(sessionId)) return;
    if (this.statusValue === "online") void this.peer?.request("sessions.unsubscribe", { sessionId }).catch(() => {});
  }

  // ── internals ──────────────────────────────────────────────────────

  /**
   * Starts watching `socket`; the returned check says whether anything arrived on it since, or
   * whether it wrote out some of a backlog of its own. A request unanswered over a link like that
   * is waiting its turn behind a long message; only a silent link is a dead one.
   */
  private watchTraffic(socket: SocketLike): () => boolean {
    const heard = this.heard;
    this.progress.look(socket.bufferedAmount);
    return () => this.heard !== heard || this.progress.look(socket.bufferedAmount);
  }

  private setStatus(status: LinkStatus, error?: string): void {
    const prevError = this.lastError;
    if (error !== undefined) this.lastError = error;
    if (this.statusValue === status && (error === undefined || prevError === error)) return;
    this.statusValue = status;
    for (const listener of this.statusListeners) listener(status, error);
  }

  private waitOnline(timeoutMs: number): Promise<void> {
    // A refused device fails calls at once with the actionable reason instead of holding them for the whole timeout.
    if (this.statusValue === "online" || this.statusValue === "locked" || this.statusValue === "stopped" || this.rejected) return Promise.resolve();
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        this.waiters.delete(done);
        resolve();
      };
      const timer = setTimeout(done, timeoutMs);
      this.waiters.add(done);
    });
  }

  private open(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = undefined;
    }
    this.setStatus(this.attempt === 0 ? "connecting" : "reconnecting");
    let socket: SocketLike;
    try {
      socket = (this.options.createSocket ?? defaultSocket)(this.options.url);
    } catch (error) {
      this.scheduleReconnect(translateSocketError(error instanceof Error ? error.message : String(error)));
      return;
    }
    this.socket = socket;
    this.openedAt = Date.now();
    this.heard = 0;
    const progress = (this.progress = new SendProgress());
    const peer = new RpcPeer({
      send: (text) => {
        if (socket.readyState !== OPEN) return;
        socket.send(text);
        progress.wrote(text.length);
      },
      onNotification: (method, params) => this.onNotification(method, params),
      requestTimeoutMs: this.options.requestTimeoutMs ?? 30_000,
    });
    this.peer = peer;
    socket.onmessage = (event) => {
      if (this.socket === socket) this.heard += 1;
      const data = event.data;
      peer.receive(typeof data === "string" ? data : String(data));
    };
    let socketError: string | undefined;
    let socketErrorCode: string | undefined;
    socket.onopen = () => void this.onOpen(socket);
    socket.onerror = (event) => {
      // Browsers hide the reason; React Native and `ws` put it on `message`.
      const detail = event as { message?: unknown; code?: unknown } | null;
      if (typeof detail?.message === "string" && detail.message) socketError = translateSocketError(detail.message);
      if (typeof detail?.code === "string" && detail.code) socketErrorCode = detail.code;
    };
    socket.onclose = () => {
      if (this.socket !== socket) return;
      peer.close(socketError ?? "连接已断开");
      this.socket = undefined;
      this.probePromise = undefined;
      if (this.heartbeatTimer) {
        clearInterval(this.heartbeatTimer);
        this.heartbeatTimer = undefined;
      }
      if (this.statusValue === "stopped") return;
      if (socketErrorCode && TERMINAL_SOCKET_ERROR_CODES.has(socketErrorCode)) {
        this.scheduleRejectedRetry(socketError ?? "这台电脑不再信任这台设备，请重新配对");
        return;
      }
      this.scheduleReconnect(socketError ?? "连接已断开");
    };
  }

  private async onOpen(socket: SocketLike): Promise<void> {
    if (this.socket !== socket) return;
    // Watched from the start: restoring a long backlog mustn't leave a dead socket unnoticed.
    const heartbeat = this.options.heartbeatMs ?? 25_000;
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    if (heartbeat > 0) {
      this.heartbeatTimer = setInterval(() => {
        if (this.socket !== socket) return;
        // `{ ping: true }` tells upgraded hosts to skip auth subprocess refreshes on routine heartbeats,
        // while older hosts accept it harmlessly (`z.looseObject({})`).
        const moving = this.watchTraffic(socket);
        this.peer?.request("machine.info", { ping: true }, 10_000).catch(() => {
          // The socket looks open but nothing answers (common after a network change).
          // Force-drop immediately instead of waiting on a half-open socket.close() handshake.
          if (this.socket !== socket || this.statusValue === "stopped") return;
          // Slow is not dead: while a long message is crossing, the answer waits behind it. The
          // next heartbeat asks again, and a link gone silent since fails that one.
          if (moving()) return;
          if (this.statusValue === "online" || this.statusValue === "locked") {
            this.reconnectNow(true);
            return;
          }
          if (this.heartbeatTimer) {
            clearInterval(this.heartbeatTimer);
            this.heartbeatTimer = undefined;
          }
          this.peer?.close(UNRESPONSIVE);
          this.socket = undefined;
          dropSocket(socket);
          this.scheduleReconnect(UNRESPONSIVE);
        });
      }, heartbeat);
    }
    // Pipeline saved-token `access.unlock` alongside `machine.info` in the same RTT so reconnecting
    // to a password-protected host completes in 1 RTT instead of 2 serial RTTs, while keeping strict
    // `locked: true` gating whenever the token is absent, expired, or rejected.
    const savedToken = this.loadToken();
    const pipelinedUnlock = savedToken
      ? this.peer?.request<{ token: string }>("access.unlock", { token: savedToken }, 10_000).then(
          (result) => result,
          () => undefined,
        )
      : undefined;
    // Hosts without a password (and older hosts) don't say `locked`: nothing changes for them.
    let info: (Partial<MachineInfo> & { locked?: boolean }) | undefined;
    try {
      info = await this.peer?.request<Partial<MachineInfo> & { locked?: boolean }>("machine.info", {}, 10_000);
    } catch (error) {
      if (this.socket !== socket) return;
      if (!(error instanceof RpcError && error.code === RPC_METHOD_NOT_FOUND)) {
        if (this.heartbeatTimer) {
          clearInterval(this.heartbeatTimer);
          this.heartbeatTimer = undefined;
        }
        this.peer?.close(UNRESPONSIVE);
        this.socket = undefined;
        dropSocket(socket);
        this.scheduleReconnect(error instanceof RpcError ? translateSocketError(error.message) : UNRESPONSIVE);
        return;
      }
    }
    if (this.socket !== socket) return;
    // Reset backoff only once `machine.info` proves the end-to-end RPC channel works.
    this.attempt = 0;
    this.rejected = undefined;
    this.rejectedRetries = 0;
    if (info?.locked) {
      const unlocked = pipelinedUnlock
        ? await pipelinedUnlock
        : undefined;
      if (this.socket !== socket) return;
      if (!unlocked) {
        if (savedToken) this.saveToken(undefined);
        this.setStatus("locked", "这台电脑设置了访问密码");
        for (const wake of [...this.waiters]) wake();
        return;
      }
      this.saveToken(unlocked.token);
      this.goOnline(socket);
      return;
    }
    if (pipelinedUnlock) {
      void pipelinedUnlock.then((res) => {
        if (this.socket === socket && res) {
          this.saveToken(typeof res.token === "string" && res.token ? res.token : undefined);
        }
      });
    }
    const readyInfo = info && typeof info.machineId === "string" && Array.isArray(info.agents) ? (info as MachineInfo) : undefined;
    this.goOnline(socket, readyInfo);
  }

  /**
   * Gives the computer's access password (status `locked`). A wrong one throws (`wrong_password`,
   * or `busy` after too many tries) and the link stays locked.
   */
  async unlock(password: string): Promise<void> {
    const socket = this.socket;
    if (this.statusValue !== "locked" || !socket || !this.peer) throw RpcError.app("offline", "没有连上电脑");
    const result = await this.peer.request<{ token: string }>("access.unlock", { password }, 20_000);
    if (this.socket !== socket) return;
    this.saveToken(result.token);
    this.goOnline(socket);
  }

  private loadToken(): string | undefined {
    return this.options.accessToken ? this.options.accessToken.load() : this.heldToken;
  }

  private saveToken(token: string | undefined): void {
    if (this.options.accessToken) this.options.accessToken.save(token);
    else this.heldToken = token;
  }

  private goOnline(socket: SocketLike, machine?: MachineInfo): void {
    // Resolve online readiness immediately so RPC calls (`sessions.list`, prompts, permissions,
    // terminals, screen) aren't blocked for up to ~96s when one open session is slow to restore.
    const useLatest = this.latest;
    this.latest = false;
    this.setStatus("online", "");
    for (const wake of [...this.waiters]) wake();
    for (const listener of this.onlineListeners) listener(machine);
    for (const sessionId of [...this.subscriptions.keys()]) {
      void this.restore(sessionId, socket, useLatest);
    }
  }

  /**
   * Subscribes again after a (re)connect; one that fails is tried twice more, then left to
   * `restoreLater` so the reconnect isn't held up by it.
   */
  private async restore(sessionId: string, socket: SocketLike, latest = false): Promise<void> {
    const subscription = this.subscriptions.get(sessionId);
    if (!subscription) return;
    for (let attempt = 0; attempt < 3; attempt++) {
      if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, 2000 * attempt));
      if (this.socket !== socket || this.subscriptions.get(sessionId) !== subscription) return;
      const result = await this.sendSubscribe(sessionId, latest);
      if (this.socket !== socket || this.subscriptions.get(sessionId) !== subscription) return;
      if (result?.session) {
        // Its backlog has arrived — also for a session opened while the link was down, which nothing else answers.
        for (const listener of this.restoredListeners) listener(result.session);
        return;
      }
    }
    void this.restoreLater(sessionId, socket, latest);
  }

  /**
   * Keeps trying, less and less often, for as long as this connection lasts: given up on, the
   * session would show nothing new until it was closed and opened again.
   */
  private async restoreLater(sessionId: string, socket: SocketLike, latest = false): Promise<void> {
    const subscription = this.subscriptions.get(sessionId);
    if (!subscription) return;
    for (let attempt = 0; ; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, Math.min(30_000, 5000 * 2 ** attempt)));
      if (this.socket !== socket || this.subscriptions.get(sessionId) !== subscription) return;
      const result = await this.sendSubscribe(sessionId, latest);
      if (this.socket !== socket || this.subscriptions.get(sessionId) !== subscription) return;
      if (result?.session) {
        for (const listener of this.restoredListeners) listener(result.session);
        return;
      }
    }
  }

  private sendSubscribe(sessionId: string, latest = false) {
    const subscription = this.subscriptions.get(sessionId);
    const peer = this.peer;
    if (!subscription || !peer) return Promise.resolve(undefined);
    const current = () => this.peer === peer && this.subscriptions.get(sessionId) === subscription;
    return peer
      .request<MethodResult<"sessions.subscribe">>("sessions.subscribe", {
        sessionId,
        fromSeq: subscription.cursor(),
        lazyImages: this.options.lazyImages,
        latest: latest || undefined,
        batchEvents: true,
        supportsRetract: true,
      })
      // A closed and reopened conversation owns a new subscription: an older response
      // must not make its unfinished history appear ready.
      .then((result) => current() ? result : undefined)
      .catch((error: unknown) => {
        // Gone on the host (deleted meanwhile): nothing to restore, and nothing to retry.
        if (current() && error instanceof RpcError && error.appCode === "not_found") {
          this.subscriptions.delete(sessionId);
          // Archived sessions and older list pages are not covered by refresh's first page.
          this.onNotification("session.removed", { sessionId });
        }
        return undefined;
      });
  }

  /**
   * The gateway or computer refused this device. Say why right away and fail waiting calls with that
   * reason, but keep a slow capped retry (and let `reconnectNow()` / a return to the foreground try
   * at once) so a transient refusal heals without the user re-selecting the computer.
   */
  private scheduleRejectedRetry(reason: string): void {
    this.rejected = reason;
    this.setStatus("reconnecting", reason);
    for (const wake of [...this.waiters]) wake();
    const delay = REJECTED_RETRY_MS[Math.min(this.rejectedRetries, REJECTED_RETRY_MS.length - 1)]!;
    this.rejectedRetries += 1;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined;
      this.open();
    }, delay);
  }

  private scheduleReconnect(reason: string): void {
    if (this.statusValue === "stopped") return;
    // An ordinary transport failure supersedes an earlier refusal: calls go back to waiting.
    this.rejected = undefined;
    this.setStatus("reconnecting", reason);
    const min = this.options.minBackoffMs ?? 500;
    const max = this.options.maxBackoffMs ?? 15_000;
    const delay = Math.min(max, min * 2 ** this.attempt) * (0.8 + Math.random() * 0.4);
    this.attempt += 1;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined;
      this.open();
    }, delay);
  }

  private onNotification(method: string, params: unknown): void {
    if (method === "session.events") {
      const events = (params as { events?: SessionEvent[] } | null)?.events;
      if (Array.isArray(events) && events.length > 0) {
        const hasBatchConsumer =
          this.eventsListeners.size > 0 || (this.notificationListeners.get("session.events")?.size ?? 0) > 0;
        for (const listener of this.eventsListeners) listener(events);
        if (!hasBatchConsumer && this.eventListeners.size > 0) {
          for (const event of events) {
            for (const listener of this.eventListeners) listener(event);
          }
        }
      }
    } else if (method === "session.event") {
      const event = params as SessionEvent;
      if (this.eventsListeners.size > 0) {
        const single = [event];
        for (const listener of this.eventsListeners) listener(single);
      }
      for (const listener of this.eventListeners) listener(event);
    } else if (method === "session.summary") {
      const summary = (params as { session?: SessionSummary }).session;
      if (summary) for (const listener of this.summaryListeners) listener(summary);
    }
    const namedListeners = this.notificationListeners.get(method);
    if (namedListeners) {
      for (const listener of namedListeners) listener(params);
    }
  }
}
