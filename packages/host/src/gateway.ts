import type { MachineFormFactor } from "@linkshell/wire";
import { existsSync, readFileSync, renameSync, rmSync } from "node:fs";
import { hostname, platform } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import WebSocket from "ws";
import {
  answerTunnel,
  checkPairingProof,
  codeSecret,
  createIdentity,
  encodePairingLink,
  FragmentAssembler,
  PROGRESS_RECORD,
  RELAY_PATH,
  RelayClient,
  RelayRequestError,
  RpcError,
  toBase64,
  TunnelOutbox,
  type GatewayStatus,
  type Identity,
  type PublicIdentity,
  type RelaySocket,
  type SecureChannel,
  type TunnelFrame,
  type TurnCredentials,
} from "@linkshell/wire";
import type { RpcTransport } from "./rpc/server.js";
import { writePrivateFileAtomic } from "./private-file.js";

// This machine on a v2 gateway: its identity, the devices it has paired with,
// and the encrypted channels devices open to it. Each channel is served as an
// ordinary client connection; the gateway only ever carries ciphertext.

interface PairedDevice extends PublicIdentity {
  name: string;
  pairedAt: number;
}

interface Pairing {
  secret: string;
  code: string;
  expiresAt: number;
}

/**
 * Channels one device may hold here. Its apps keep one per computer, opened again on every
 * reconnect; the old one is normally closed by the device or by its gateway connection being
 * replaced, but neither is guaranteed (a watch that lost its link can't say goodbye). Each
 * leftover keeps its subscriptions and terminal attaches streaming to the device until then.
 */
const MAX_TUNNELS_PER_DEVICE = 4;
/** Answering frames for channels this computer doesn't have: at most this many per device per window. */
const UNKNOWN_CHANNEL_REPLIES = 8;
const UNKNOWN_CHANNEL_WINDOW_MS = 10_000;
/** Matches Gateway's `PAIR_DECISION_MS` so unconfirmed staged pairings expire cleanly. */
const PENDING_PAIR_TTL_MS = 30_000;

interface PendingPair {
  device: PublicIdentity & { name: string };
  code: string;
  expiresAt: number;
  timer: ReturnType<typeof setTimeout>;
}

/** While a device's long message arrives in parts, it is told so this often: it hears nothing else meanwhile. */
const PROGRESS_EVERY_MS = 1000;
/** A device's queue this long means something keeps producing for a device that isn't taking it: said once in the log. */
const QUEUE_NOTICE_CHARS = 32 * 1024 * 1024;

interface Tunnel {
  channel: SecureChannel;
  deviceId: string;
  via: "paired" | "account";
  ch: string;
  /** Set when the device agreed to long messages in parts: puts the ones it sends back together. */
  parts?: FragmentAssembler;
  progressAt: number;
  message?: (text: string) => void;
  close?: () => void;
  closed: boolean;
}

/**
 * What this computer sends one device. The slow stretch is usually the gateway's connection to
 * the device, which only the gateway sees: while it says the device is backed up, frames for it
 * wait here instead of there, and everything that paces itself by `bufferedAmount` sees them.
 */
interface DeviceFlow {
  outbox: TunnelOutbox<Tunnel>;
  /** What waited for the device at the gateway when it last said `slow`; 0 once it says `ok`. */
  reported: number;
  noticed: boolean;
}

export interface GatewayLinkOptions {
  /** Gateway base URL (ws:// or wss://, or http(s):// which is converted). */
  url: string;
  home: string;
  /** Account token (from `linkshell login`); the machine then belongs to that account. */
  token?: () => Promise<string | undefined> | string | undefined;
  name?: string;
  namingConfigured?: boolean;
  formFactor?: MachineFormFactor;
  /** This computer has an access password: devices see a lock before they connect. */
  locked?: () => boolean;
  /** Serves a decrypted channel as a client connection. */
  serve: (transport: RpcTransport) => void;
  onChange?: (status: GatewayStatus) => void;
  onPaired?: (device: { id: string; name: string }) => void;
  log: (message: string) => void;
}

function relayUrl(base: string): string {
  const url = new URL(base.replace(/^http/, "ws"));
  if (!url.pathname.endsWith(RELAY_PATH)) url.pathname = url.pathname.replace(/\/$/, "") + RELAY_PATH;
  return url.toString();
}

export function ensureIdentity(home: string): Identity {
  return loadIdentity(home);
}

function loadIdentity(home: string): Identity {
  const path = join(home, "identity.json");
  try {
    const stored = JSON.parse(readFileSync(path, "utf8")) as Identity;
    if (stored.id && stored.signSecret && stored.boxSecret) return stored;
  } catch {
    // First run or damaged file: create below.
  }
  if (existsSync(path)) {
    try {
      renameSync(path, `${path}.corrupt.${Date.now()}`);
    } catch {
      // Best-effort forensic backup before regenerating.
    }
  }
  const identity = createIdentity();
  writePrivateFileAtomic(path, `${JSON.stringify(identity, null, 2)}\n`);
  return identity;
}

export class GatewayLink {
  readonly identity: Identity;
  private readonly relay: RelayClient;
  private readonly devicesPath: string;
  private readonly pendingRevocationsPath: string;
  private readonly pendingAccountLeavePath: string;
  private devices: PairedDevice[];
  private readonly pendingRevocations: Set<string>;
  private readonly pendingPairs = new Map<string, PendingPair>();
  private revocationFlush?: Promise<void>;
  private pendingAccountLeaveFlush?: Promise<void>;
  private pairing?: Pairing;
  private readonly tunnels = new Map<string, Tunnel>();
  private readonly flows = new Map<string, DeviceFlow>();
  private readonly online = new Set<string>();
  private name: string;
  private namingConfigured: boolean;
  private nameDirty = false;
  private nameUpdate?: Promise<void>;
  private nameRetry?: ReturnType<typeof setTimeout>;
  private nameUpdateUnsupported = false;
  private turnCache?: { credentials: TurnCredentials; refreshAt: number; expiresAt: number };
  private turnFetch?: Promise<TurnCredentials | undefined>;
  private turnUnsupported = false;
  /** After a failed request, the gateway is not asked again before this. */
  private turnRetryAt = 0;
  private stopped = false;
  private accountLeaving = false;
  private leaveInFlight = 0;
  private lifecycle = 0;
  /** Channels told `close` because they are unknown here, per device, in the current window. */
  private readonly unknownReplies = new Map<string, { since: number; channels: Set<string> }>();

  constructor(private readonly options: GatewayLinkOptions) {
    this.identity = loadIdentity(options.home);
    this.devicesPath = join(options.home, "paired-devices.json");
    this.pendingRevocationsPath = join(options.home, "pending-revocations.json");
    this.pendingAccountLeavePath = join(options.home, "pending-account-leave.json");
    this.devices = this.loadDevices();
    this.pendingRevocations = new Set(this.loadPendingRevocations());
    this.name = options.name ?? (process.env.LINKSHELL_MACHINE_NAME || hostname()).replace(/\.local$/, "");
    this.namingConfigured = options.namingConfigured ?? false;
    this.relay = new RelayClient({
      url: relayUrl(options.url),
      identity: this.identity,
      role: "machine",
      name: () => this.name,
      namingConfigured: () => this.namingConfigured,
      platform: platform(),
      formFactor: options.formFactor,
      token: options.token,
      locked: options.locked,
      flow: true,
      createSocket: (url) => new WebSocket(url, { perMessageDeflate: false }) as unknown as RelaySocket,
    });
    this.relay.onStatus((status, error) => {
      if (status === "online") {
        // A fresh online connection after an earlier logout/re-login must never stay stuck refusing account tunnels.
        if (this.leaveInFlight === 0) this.accountLeaving = false;
        this.options.log(`[gateway] online as ${this.identity.id.slice(0, 8)}${this.relay.account ? ` (${this.relay.account.email ?? "account"})` : ""}`);
        void this.flushPendingAccountLeave();
        void this.flushPendingRevocations();
        void this.refreshPresence();
        void this.flushName();
        // Fetched now, so the first screen of the day doesn't wait for the gateway to start its picture.
        this.turnUnsupported = false;
        this.turnRetryAt = 0;
        void this.turn();
      } else if (error && status === "offline") {
        this.options.log(`[gateway] ${error.code}: ${error.message}`);
        for (const tunnel of this.tunnels.values()) this.closeTunnel(tunnel, "gateway disconnected");
        // What the gateway said about its devices was about connections that are gone with this one.
        for (const flow of this.flows.values()) flow.outbox.clear();
        this.flows.clear();
      }
      this.changed();
    });
    this.relay.onFrame((from, via, frame) => this.onFrame(from, via, frame));
    this.relay.onFlow((deviceId, state, buffered) => this.onFlow(deviceId, state, buffered));
    this.relay.on("pair.request", (request) => void this.onPairRequest(request));
    this.relay.on("pair.done", (done) => this.onPairDone(done));
    this.relay.on("presence", ({ id, online }) => {
      if (online) this.online.add(id);
      else {
        this.online.delete(id);
        for (const tunnel of this.tunnels.values()) if (tunnel.deviceId === id) this.closeTunnel(tunnel, "device went offline");
      }
      this.changed();
    });
  }

  start(): void {
    this.stopped = false;
    this.relay.start();
  }

  stop(): void {
    this.stopped = true;
    this.lifecycle++;
    this.nameDirty = false;
    clearTimeout(this.nameRetry);
    this.nameRetry = undefined;
    for (const pending of this.pendingPairs.values()) clearTimeout(pending.timer);
    this.pendingPairs.clear();
    // Devices keep their own gateway socket open. Close their tunnels before
    // leaving so they reconnect now instead of waiting for an RPC heartbeat.
    for (const tunnel of this.tunnels.values()) this.closeTunnel(tunnel, "host stopping", true);
    this.relay.stop();
  }

  get url(): string {
    return this.options.url;
  }

  /** Signs in to the gateway again: the account on this computer changed. */
  reauthenticate(): void {
    this.accountLeaving = false;
    for (const tunnel of this.tunnels.values()) this.closeTunnel(tunnel, "gateway reconnecting", true);
    this.relay.reauthenticate();
  }

  /** Explicit logout revokes the gateway's durable account binding before disconnecting. */
  async leaveAccount(): Promise<void> {
    this.leaveInFlight += 1;
    this.accountLeaving = true;
    // Persist the logout intent before calling the gateway so an offline logout is automatically
    // flushed on reconnect and can never silently resurrect the old account via tokenless fallback.
    this.savePendingAccountLeave();
    for (const tunnel of this.tunnels.values()) {
      if (tunnel.via === "account") this.closeTunnel(tunnel, "account signed out", true);
    }
    try {
      if (!(await this.relay.waitOnline(2_500))) throw RpcError.app("offline", "无法连接网关以解除账号绑定");
      await this.relay.request("account.leave", {}, 3_500);
      this.clearPendingAccountLeave();
    } catch (error) {
      // Never leave the host permanently refusing account tunnels on transient logout errors once a new sign-in clears the marker.
      if (!this.stopped) this.accountLeaving = false;
      throw error;
    } finally {
      this.leaveInFlight = Math.max(0, this.leaveInFlight - 1);
    }
  }

  private hasPendingAccountLeave(): boolean {
    return existsSync(this.pendingAccountLeavePath);
  }

  private savePendingAccountLeave(): void {
    try {
      writePrivateFileAtomic(this.pendingAccountLeavePath, `${JSON.stringify({ requestedAt: Date.now() })}\n`);
    } catch {
      // Best-effort durable marker.
    }
  }

  private clearPendingAccountLeave(): void {
    try {
      rmSync(this.pendingAccountLeavePath, { force: true });
    } catch {
      // Already removed.
    }
  }

  /**
   * Flushes a deferred offline logout (`pending-account-leave.json`) as soon as the gateway is online,
   * preventing the gateway's tokenless `existing.userId` inheritance from resurrecting a logged-out account.
   */
  private flushPendingAccountLeave(): Promise<void> {
    if (this.pendingAccountLeaveFlush) return this.pendingAccountLeaveFlush;
    if (this.stopped || this.relay.status !== "online" || !this.hasPendingAccountLeave()) {
      return Promise.resolve();
    }
    const lifecycle = this.lifecycle;
    this.pendingAccountLeaveFlush = (async () => {
      const activeToken = await Promise.resolve(this.options.token?.()).catch(() => undefined);
      if (this.stopped || lifecycle !== this.lifecycle) return;
      if (activeToken) {
        // User signed back in; supersede the stale offline-logout marker.
        this.clearPendingAccountLeave();
        return;
      }
      for (const tunnel of this.tunnels.values()) {
        if (tunnel.via === "account") this.closeTunnel(tunnel, "account signed out", true);
      }
      if (!this.relay.account) {
        this.clearPendingAccountLeave();
        return;
      }
      try {
        await this.relay.request("account.leave", {}, 3_500);
        if (this.stopped || lifecycle !== this.lifecycle) return;
        this.clearPendingAccountLeave();
        this.options.log("[gateway] flushed deferred offline account logout");
        this.reauthenticate();
      } catch (error) {
        this.options.log(`[gateway] deferred account logout failed; will retry on reconnect: ${error instanceof Error ? error.message : String(error)}`);
      }
    })().finally(() => {
      this.pendingAccountLeaveFlush = undefined;
    });
    return this.pendingAccountLeaveFlush;
  }

  /** Keep active tunnels intact when a recent gateway supports metadata updates. */
  async rename(name: string): Promise<void> {
    this.name = name;
    this.namingConfigured = true;
    this.nameDirty = true;
    this.changed();
    await this.flushName();
  }

  /** Serialize metadata writes so a slower previous rename cannot replace the newest one. */
  private flushName(): Promise<void> | undefined {
    if (this.stopped || this.nameRetry || !this.nameDirty || this.relay.status !== "online") return;
    if (this.nameUpdate) return this.nameUpdate;
    const lifecycle = this.lifecycle;
    this.nameDirty = false;
    this.nameUpdate = this.updateName(this.name, lifecycle).finally(() => {
      this.nameUpdate = undefined;
      void this.flushName();
    });
    return this.nameUpdate;
  }

  private async updateName(name: string, lifecycle: number): Promise<void> {
    if (this.nameUpdateUnsupported) {
      this.reauthenticate();
      return;
    }
    try {
      await this.relay.request("machines.update", { name, namingConfigured: true }, 5000);
    } catch (error) {
      if (this.stopped || lifecycle !== this.lifecycle) return;
      if (error instanceof RelayRequestError && error.code === "unknown_method") {
        // Old gateways only learn a name at authentication; its getter already holds the latest choice.
        this.nameUpdateUnsupported = true;
        this.nameDirty = false;
        this.reauthenticate();
      } else {
        this.nameDirty = true;
        this.options.log(`[gateway] retrying name update: ${error instanceof Error ? error.message : String(error)}`);
        this.nameRetry = setTimeout(() => {
          this.nameRetry = undefined;
          void this.flushName();
        }, 1000);
        this.nameRetry.unref();
      }
    }
  }

  status(): GatewayStatus {
    const status = this.relay.status;
    return {
      url: this.options.url,
      status: status === "stopped" ? "off" : status,
      error: status === "online" ? undefined : this.relay.lastError,
      machine: { id: this.identity.id, name: this.name },
      account: this.relay.account,
      devices: this.devices.map((device) => ({
        id: device.id,
        name: device.name,
        pairedAt: device.pairedAt,
        online: this.online.has(device.id),
      })),
    };
  }

  /**
   * This gateway's TURN server (and STUN) for video that finds no direct path, with credentials; undefined when
   * there is none to lend: a self-hosted gateway, an older one, or one that can't be reached. The answer is kept
   * until half of its life is gone, so a screen that starts on it has hours left and never waits for the gateway.
   */
  async turn(): Promise<TurnCredentials | undefined> {
    if (this.stopped || this.turnUnsupported || this.relay.status !== "online") return undefined;
    const cached = this.turnCache;
    if (cached && Date.now() < cached.refreshAt) return cached.credentials.servers.length ? cached.credentials : undefined;
    if (Date.now() < this.turnRetryAt) return this.usableTurn();
    this.turnFetch ??= this.fetchTurn().finally(() => { this.turnFetch = undefined; });
    return this.turnFetch;
  }

  private async fetchTurn(): Promise<TurnCredentials | undefined> {
    try {
      const credentials = await this.relay.request("turn.credentials", {}, 5000);
      const lent = credentials.servers.length > 0;
      const now = Date.now();
      // A gateway without TURN is asked again in ten minutes: it may be given one.
      this.turnCache = { credentials, refreshAt: now + (lent ? (credentials.ttl * 1000) / 2 : 10 * 60_000), expiresAt: now + credentials.ttl * 1000 };
      return lent ? credentials : undefined;
    } catch (error) {
      if (error instanceof RelayRequestError && error.code === "unknown_method") {
        this.turnUnsupported = true;
        return undefined;
      }
      this.options.log(`[gateway] no TURN credentials: ${error instanceof Error ? error.message : String(error)}`);
      this.turnRetryAt = Date.now() + 60_000;
      return this.usableTurn();
    }
  }

  /** What is kept, while it still works. */
  private usableTurn(): TurnCredentials | undefined {
    const cached = this.turnCache;
    return cached && cached.credentials.servers.length && Date.now() < cached.expiresAt ? cached.credentials : undefined;
  }

  /** Opens a pairing window; the returned link goes in the QR code. */
  async startPairing(): Promise<{ link: string; code: string; expiresAt: number; gateway: string }> {
    if (!(await this.relay.waitOnline(8000))) {
      throw RpcError.app("offline", `连不上网关（${this.options.url}）${this.relay.lastError ? `: ${this.relay.lastError.message}` : ""}`);
    }
    const offer = await this.relay.request("pair.offer", {});
    const secret = toBase64(randomBytes(16));
    this.pairing = { secret, code: offer.code, expiresAt: offer.expiresAt };
    const link = encodePairingLink({ gateway: this.options.url, signKey: this.identity.signKey, secret, code: offer.code });
    return { link, code: offer.code, expiresAt: offer.expiresAt, gateway: this.options.url };
  }

  async revoke(deviceId: string): Promise<void> {
    this.devices = this.devices.filter((device) => device.id !== deviceId);
    this.saveDevices();
    this.online.delete(deviceId);
    for (const tunnel of this.tunnels.values()) if (tunnel.deviceId === deviceId) this.closeTunnel(tunnel, "unpaired");
    this.pendingRevocations.add(deviceId);
    this.savePendingRevocations();
    this.changed();
    if (this.relay.status === "online") {
      try {
        await this.relay.request("devices.revoke", { deviceId }, 5000);
        if (this.pendingRevocations.delete(deviceId)) {
          this.savePendingRevocations();
        }
      } catch (error) {
        this.options.log(`[gateway] deferred revoke for ${deviceId.slice(0, 8)}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }

  private flushPendingRevocations(): Promise<void> | undefined {
    if (this.stopped || this.pendingRevocations.size === 0 || this.relay.status !== "online") return;
    if (this.revocationFlush) return this.revocationFlush;
    const lifecycle = this.lifecycle;
    this.revocationFlush = (async () => {
      for (const deviceId of [...this.pendingRevocations]) {
        if (this.stopped || lifecycle !== this.lifecycle || this.relay.status !== "online") break;
        // A concurrent re-pair may have already removed this id from pendingRevocations.
        if (!this.pendingRevocations.has(deviceId)) continue;
        try {
          await this.relay.request("devices.revoke", { deviceId }, 5000);
          if (this.pendingRevocations.delete(deviceId)) {
            this.savePendingRevocations();
          }
        } catch (error) {
          this.options.log(`[gateway] pending revoke retry deferred for ${deviceId.slice(0, 8)}: ${error instanceof Error ? error.message : String(error)}`);
          break;
        }
      }
    })().finally(() => {
      this.revocationFlush = undefined;
    });
    return this.revocationFlush;
  }

  // ── pairing ───────────────────────────────────────────────────────

  private async onPairRequest(request: { requestId: string; device: PublicIdentity & { name: string }; proof: string; code: string }) {
    const now = Date.now();
    for (const [id, entry] of this.pendingPairs) {
      if (entry.expiresAt <= now) {
        clearTimeout(entry.timer);
        this.pendingPairs.delete(id);
      }
    }
    const pairing = this.pairing;
    const valid =
      !!pairing &&
      pairing.expiresAt > now &&
      request.code === pairing.code &&
      (checkPairingProof(pairing.secret, request.device, request.proof) || checkPairingProof(codeSecret(pairing.code), request.device, request.proof));
    if (!valid) {
      this.options.log(`[gateway] refused a pairing attempt from "${request.device.name}"`);
      await this.relay.request("pair.decide", { requestId: request.requestId, accept: false }).catch(() => {});
      return;
    }
    // Stage until Gateway confirms `pair.done(accepted: true)` after persisting its own link.
    const previous = this.pendingPairs.get(request.requestId);
    if (previous) clearTimeout(previous.timer);
    const timer = setTimeout(() => {
      this.pendingPairs.delete(request.requestId);
    }, PENDING_PAIR_TTL_MS);
    timer.unref?.();
    this.pendingPairs.set(request.requestId, {
      device: request.device,
      code: request.code,
      expiresAt: now + PENDING_PAIR_TTL_MS,
      timer,
    });
    try {
      await this.relay.request("pair.decide", { requestId: request.requestId, accept: true });
    } catch (error) {
      const staged = this.pendingPairs.get(request.requestId);
      if (staged) {
        clearTimeout(staged.timer);
        this.pendingPairs.delete(request.requestId);
      }
      this.options.log(`[gateway] pair.decide failed for "${request.device.name}": ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private onPairDone(done: { requestId: string; accepted: boolean; device?: { id: string; name: string; pairedAt?: number } }): void {
    const staged = this.pendingPairs.get(done.requestId);
    if (!staged) return;
    clearTimeout(staged.timer);
    this.pendingPairs.delete(done.requestId);
    if (!done.accepted || staged.expiresAt <= Date.now()) {
      this.options.log(`[gateway] pairing not confirmed for "${staged.device.name}"`);
      return;
    }
    const pairedAt = done.device?.pairedAt ?? Date.now();
    this.devices = [
      ...this.devices.filter((device) => device.id !== staged.device.id),
      { ...staged.device, pairedAt },
    ];
    this.saveDevices();
    // Re-pairing this device supersedes any queued revocation so reconnect won't unpair it again.
    if (this.pendingRevocations.delete(staged.device.id)) {
      this.savePendingRevocations();
    }
    if (this.pairing?.code === staged.code) {
      this.pairing = undefined;
    }
    this.online.add(staged.device.id);
    this.options.log(`[gateway] paired with "${staged.device.name}"`);
    this.options.onPaired?.({ id: staged.device.id, name: staged.device.name });
    this.changed();
  }

  // ── channels ──────────────────────────────────────────────────────

  private onFrame(from: PublicIdentity, via: "paired" | "account", frame: TunnelFrame): void {
    const key = `${from.id}:${frame.ch}`;
    switch (frame.k) {
      case "hello": {
        const device = this.authorize(from, via);
        if (!device) {
          this.relay.send(from.id, { k: "refuse", ch: frame.ch, code: "not_paired", message: "这台设备没有和这台电脑配对" });
          return;
        }
        let answer;
        try {
          // Parts only through a gateway that won't close the device for the backlog they make.
          answer = answerTunnel(this.identity, device, frame, { fragments: this.relay.flowControlled });
        } catch {
          this.relay.send(from.id, { k: "refuse", ch: frame.ch, code: "bad_hello", message: "加密握手失败，请重新配对" });
          return;
        }
        const previous = this.tunnels.get(key);
        if (previous) this.closeTunnel(previous, "reopened");
        const held = [...this.tunnels.values()].filter((tunnel) => tunnel.deviceId === from.id);
        // Oldest first (insertion order): a leftover from an earlier connection, not the one in use.
        for (const stale of held.slice(0, Math.max(0, held.length - MAX_TUNNELS_PER_DEVICE + 1))) {
          this.closeTunnel(stale, "superseded by a newer channel", true);
        }
        const tunnel: Tunnel = {
          channel: answer.channel,
          deviceId: from.id,
          via,
          ch: frame.ch,
          parts: answer.fragments ? new FragmentAssembler() : undefined,
          progressAt: 0,
          closed: false,
        };
        this.tunnels.set(key, tunnel);
        const flow = this.flowFor(from.id);
        if (!this.relay.send(from.id, answer.welcome)) {
          this.closeTunnel(tunnel, "gateway send failed");
          return;
        }
        this.options.serve({
          local: false,
          deviceId: from.id,
          // The whole way to the device, not just this computer's own socket: what waits here for
          // it, and what the gateway last said waits there.
          bufferedAmount: () => this.relay.bufferedAmount + flow.outbox.queued + flow.reported,
          send: (text) => {
            if (tunnel.closed) return;
            if (!flow.outbox.send(tunnel, text, tunnel.parts !== undefined)) {
              // As before parts: a message past what one frame holds never arrives, and its request times out.
              this.options.log(`[gateway] a ${text.length}-character message for ${from.id.slice(0, 8)} is longer than a channel carries; not sent`);
              return;
            }
            if (!flow.noticed && flow.outbox.queued > QUEUE_NOTICE_CHARS) {
              flow.noticed = true;
              this.options.log(`[gateway] ${flow.outbox.queued} characters wait for ${from.id.slice(0, 8)}, which is taking them slowly`);
            }
          },
          close: () => this.closeTunnel(tunnel, "closed by host", true),
          onMessage: (listener) => (tunnel.message = listener),
          onClose: (listener) => (tunnel.close = listener),
        });
        return;
      }
      case "data": {
        const tunnel = this.tunnels.get(key);
        if (!tunnel) {
          this.closeUnknown(from, via, frame.ch);
          return;
        }
        let text: string | undefined;
        try {
          text = tunnel.channel.open(frame.box);
          if (tunnel.parts) text = tunnel.parts.accept(text);
        } catch {
          // Tampered, replayed or out of order, or a part that can't follow the last: the channel can't be trusted any more.
          this.closeTunnel(tunnel, "bad frame", true);
          return;
        }
        if (text !== undefined) tunnel.message?.(text);
        else if (tunnel.parts && tunnel.parts.pending > 0 && Date.now() - tunnel.progressAt >= PROGRESS_EVERY_MS) {
          // The device's pings and heartbeats are queued behind its own upload: this is what it hears instead.
          tunnel.progressAt = Date.now();
          this.flows.get(from.id)?.outbox.send(tunnel, PROGRESS_RECORD, true);
        }
        return;
      }
      case "close": {
        const tunnel = this.tunnels.get(key);
        if (tunnel) this.closeTunnel(tunnel, frame.reason ?? "closed by device");
        return;
      }
      default:
        return;
    }
  }

  /**
   * Whose hello to accept: devices paired here (with the keys stored at
   * pairing, not whatever the gateway says now), or, when this machine is
   * signed in, devices the gateway says share its account.
   */
  private authorize(from: PublicIdentity, via: "paired" | "account"): PublicIdentity | undefined {
    const paired = this.devices.find((device) => device.id === from.id);
    if (paired) return paired.signKey === from.signKey && paired.boxKey === from.boxKey ? paired : undefined;
    if (via === "account" && this.relay.account && !this.accountLeaving && !this.hasPendingAccountLeave()) return from;
    return undefined;
  }

  /**
   * A device is using a channel this computer doesn't have: it was dropped here (this computer's
   * gateway connection was replaced, the host restarted) without the device hearing of it. Saying
   * so lets it open a new one at once, instead of waiting out each request's timeout.
   */
  private closeUnknown(from: PublicIdentity, via: "paired" | "account", ch: string): void {
    // Only a device that could have had a channel here; anyone else just gets silence.
    if (!this.authorize(from, via)) return;
    const now = Date.now();
    for (const [id, window] of this.unknownReplies) if (now - window.since > UNKNOWN_CHANNEL_WINDOW_MS) this.unknownReplies.delete(id);
    let window = this.unknownReplies.get(from.id);
    if (!window) this.unknownReplies.set(from.id, (window = { since: now, channels: new Set() }));
    // Once per channel and a few channels per window: a flood of frames gets a trickle of replies.
    if (window.channels.has(ch) || window.channels.size >= UNKNOWN_CHANNEL_REPLIES) return;
    window.channels.add(ch);
    this.relay.send(from.id, { k: "close", ch, reason: "unknown channel" });
  }

  private flowFor(deviceId: string): DeviceFlow {
    let flow = this.flows.get(deviceId);
    if (flow) return flow;
    const outbox = new TunnelOutbox<Tunnel>({
      // Sealed as it leaves, so the channel's counter follows the order on the wire.
      write: (tunnel, record) => this.relay.send(tunnel.deviceId, { k: "data", ch: tunnel.ch, box: tunnel.channel.seal(record) }),
      buffered: () => this.relay.bufferedAmount,
      // A record that didn't leave is missing from the channel for good.
      failed: (tunnel) => this.closeTunnel(tunnel, "gateway send failed"),
    });
    this.flows.set(deviceId, (flow = { outbox, reported: 0, noticed: false }));
    return flow;
  }

  /** The gateway on what waits there for a device this computer sends to. Gateways from before `flow` never say. */
  private onFlow(deviceId: string, state: "slow" | "ok", buffered: number): void {
    if (state === "slow") {
      const flow = this.flowFor(deviceId);
      flow.reported = Math.max(0, buffered);
      flow.outbox.hold(true);
      return;
    }
    const flow = this.flows.get(deviceId);
    if (!flow) return;
    flow.reported = 0;
    flow.noticed = false;
    flow.outbox.hold(false);
    this.releaseFlow(deviceId);
  }

  /** Forgets a device that has no channel here and isn't backed up. */
  private releaseFlow(deviceId: string): void {
    const flow = this.flows.get(deviceId);
    if (!flow || flow.outbox.holding || flow.outbox.queued > 0) return;
    for (const tunnel of this.tunnels.values()) if (tunnel.deviceId === deviceId) return;
    flow.outbox.clear();
    this.flows.delete(deviceId);
  }

  private closeTunnel(tunnel: Tunnel, reason: string, notify = false): void {
    if (tunnel.closed) return;
    tunnel.closed = true;
    this.tunnels.delete(`${tunnel.deviceId}:${tunnel.ch}`);
    const flow = this.flows.get(tunnel.deviceId);
    if (flow) {
      // Told of the close, the device should first get what was sent before it; one that is backed up
      // gets the close alone, and asks again for what it misses.
      if (notify && !flow.outbox.holding) flow.outbox.flush(tunnel);
      flow.outbox.drop(tunnel);
    }
    tunnel.parts?.clear();
    if (notify) this.relay.send(tunnel.deviceId, { k: "close", ch: tunnel.ch, reason });
    tunnel.close?.();
    this.releaseFlow(tunnel.deviceId);
  }

  private async refreshPresence(): Promise<void> {
    try {
      const { devices } = await this.relay.request("devices.list", {});
      this.online.clear();
      for (const device of devices) if (device.online) this.online.add(device.id);
      this.changed();
    } catch {
      // Presence events will correct it.
    }
  }

  private changed(): void {
    this.options.onChange?.(this.status());
  }

  private loadDevices(): PairedDevice[] {
    if (!existsSync(this.devicesPath)) return [];
    try {
      const parsed = JSON.parse(readFileSync(this.devicesPath, "utf8")) as PairedDevice[];
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }

  private saveDevices(): void {
    writePrivateFileAtomic(this.devicesPath, `${JSON.stringify(this.devices, null, 2)}\n`);
  }

  private loadPendingRevocations(): string[] {
    if (!existsSync(this.pendingRevocationsPath)) return [];
    try {
      const parsed = JSON.parse(readFileSync(this.pendingRevocationsPath, "utf8")) as unknown;
      if (!Array.isArray(parsed)) return [];
      const pairedIds = new Set(this.devices.map((device) => device.id));
      return parsed.filter((entry): entry is string => typeof entry === "string" && entry.length > 0 && !pairedIds.has(entry));
    } catch {
      return [];
    }
  }

  private savePendingRevocations(): void {
    writePrivateFileAtomic(this.pendingRevocationsPath, `${JSON.stringify([...this.pendingRevocations], null, 2)}\n`);
  }
}
