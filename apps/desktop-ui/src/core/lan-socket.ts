import type { SocketLike } from "@linkshell/client-core";
import type { LanHostEntry } from "../bridge/desktop-bridge";
import type { Computer } from "./connections";

const CONNECTING = 0;
const OPEN = 1;
const CLOSED = 3;

export const DEFAULT_LAN_TIMEOUT_MS = 1800;
export const DEFAULT_HAPPY_EYEBALLS_DELAY_MS = 250;

export type ActiveTransportMode = "lan" | "gateway";
export type LanMatchReason = "machineId" | "fingerprint" | "url";

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

function sha256Hex(input: string): string {
  const bytes = new TextEncoder().encode(input);
  const bitLen = bytes.length * 8;
  const paddedLen = Math.ceil((bytes.length + 9) / 64) * 64;
  const padded = new Uint8Array(paddedLen);
  padded.set(bytes);
  padded[bytes.length] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(paddedLen - 8, Math.floor(bitLen / 0x100000000), false);
  view.setUint32(paddedLen - 4, bitLen >>> 0, false);

  const hash = new Uint32Array([
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
    0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
  ]);
  const w = new Uint32Array(64);

  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i += 1) {
      w[i] = view.getUint32(offset + i * 4, false);
    }
    for (let i = 16; i < 64; i += 1) {
      const w15 = w[i - 15]!;
      const w2 = w[i - 2]!;
      const s0 = ((w15 >>> 7) | (w15 << 25)) ^ ((w15 >>> 18) | (w15 << 14)) ^ (w15 >>> 3);
      const s1 = ((w2 >>> 17) | (w2 << 15)) ^ ((w2 >>> 19) | (w2 << 13)) ^ (w2 >>> 10);
      w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) >>> 0;
    }

    let a = hash[0]!;
    let b = hash[1]!;
    let c = hash[2]!;
    let d = hash[3]!;
    let e = hash[4]!;
    let f = hash[5]!;
    let g = hash[6]!;
    let h = hash[7]!;

    for (let i = 0; i < 64; i += 1) {
      const s1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + s1 + ch + SHA256_K[i]! + w[i]!) >>> 0;
      const s0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (s0 + maj) >>> 0;

      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    hash[0] = (hash[0]! + a) >>> 0;
    hash[1] = (hash[1]! + b) >>> 0;
    hash[2] = (hash[2]! + c) >>> 0;
    hash[3] = (hash[3]! + d) >>> 0;
    hash[4] = (hash[4]! + e) >>> 0;
    hash[5] = (hash[5]! + f) >>> 0;
    hash[6] = (hash[6]! + g) >>> 0;
    hash[7] = (hash[7]! + h) >>> 0;
  }

  return Array.from(hash, (word) => word.toString(16).padStart(8, "0")).join("");
}

/** Matches `packages/host/src/mdns.ts` primary `identity.id` fingerprint (first 24 hex chars). */
export function lanHostFingerprint(identityId: string): string {
  return sha256Hex(identityId).slice(0, 24);
}

/** Matches `packages/host/src/mdns.ts` fallback `linkshell-machine:${machineId}` fingerprint. */
export function lanHostMachineFallbackFingerprint(machineId: string): string {
  return sha256Hex(`linkshell-machine:${machineId}`).slice(0, 24);
}

function isIpv4(address: string): boolean {
  return /^\d{1,3}(?:\.\d{1,3}){3}$/.test(address);
}

function isLinkLocalIpv6(address: string): boolean {
  return /^fe80:/i.test(address);
}

/** Picks the most reliable LAN dial address (IPv4 first, then non-link-local IPv6, then hostname). */
export function preferredLanAddress(entry: Pick<LanHostEntry, "addresses" | "host">): string | undefined {
  const candidates = (entry.addresses ?? [])
    .map((addr) => addr.trim())
    .filter((addr) => addr.length > 0 && addr !== "127.0.0.1" && addr !== "::1");
  const ipv4 = candidates.find(isIpv4);
  if (ipv4) return ipv4;
  const nonLinkLocalIpv6 = candidates.find((addr) => !isLinkLocalIpv6(addr));
  if (nonLinkLocalIpv6) return nonLinkLocalIpv6;
  const fallback = candidates[0] ?? entry.host?.trim();
  return fallback && fallback.length > 0 ? fallback : undefined;
}

export function lanHostEntryPort(entry: Pick<LanHostEntry, "hostPort" | "port" | "srvPort">): number | undefined {
  const port = entry.hostPort ?? (entry.port > 0 ? entry.port : entry.srvPort);
  if (!Number.isInteger(port) || !port || port < 1 || port > 65535) return undefined;
  return port;
}

/** Normalizes a discovered mDNS `LanHostEntry` into a `ws://host:port` gateway URL. */
export function lanHostEntryUrl(entry: Pick<LanHostEntry, "addresses" | "host" | "hostPort" | "port" | "srvPort">): string | undefined {
  const address = preferredLanAddress(entry);
  const port = lanHostEntryPort(entry);
  if (!address || !port) return undefined;
  const hostPart = address.includes(":") && !address.startsWith("[") ? `[${address}]` : address;
  try {
    const parsed = new URL(`ws://${hostPart}:${port}`);
    return `${parsed.protocol}//${parsed.host}`;
  } catch {
    return undefined;
  }
}

function normalizeWsOrigin(raw: string): string | undefined {
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== "ws:" && parsed.protocol !== "wss:") return undefined;
    return `${parsed.protocol}//${parsed.host}`;
  } catch {
    return undefined;
  }
}

export function matchLanHostEntry(
  entry: LanHostEntry,
  computer: Pick<Computer, "gateway" | "machine" | "relayId" | "lanUrl">,
): LanMatchReason | undefined {
  const hostMachineId = entry.machineId?.trim();
  const computerIds = [computer.machine.id?.trim(), computer.relayId?.trim()].filter(
    (id): id is string => Boolean(id),
  );
  if (hostMachineId && computerIds.includes(hostMachineId)) {
    return "machineId";
  }

  const hostFingerprint = entry.fingerprint?.trim().toLowerCase();
  if (hostFingerprint) {
    for (const id of computerIds) {
      if (
        hostFingerprint === lanHostFingerprint(id) ||
        hostFingerprint === lanHostMachineFallbackFingerprint(id)
      ) {
        return "fingerprint";
      }
    }
  }

  const discoveredUrl = lanHostEntryUrl(entry);
  if (discoveredUrl) {
    const gatewayOrigin = normalizeWsOrigin(computer.gateway);
    if (gatewayOrigin && gatewayOrigin === discoveredUrl) return "url";
    if (computer.lanUrl) {
      const lanOrigin = normalizeWsOrigin(computer.lanUrl);
      if (lanOrigin && lanOrigin === discoveredUrl) return "url";
    }
  }
  return undefined;
}

export interface ResolvedLanEndpoint {
  url: string;
  matchedBy: LanMatchReason;
  host: LanHostEntry;
}

export function resolveLanEndpointForComputer(
  computer: Pick<Computer, "gateway" | "machine" | "relayId" | "lanUrl">,
  hosts: readonly LanHostEntry[],
): ResolvedLanEndpoint | undefined {
  const priority: Record<LanMatchReason, number> = { machineId: 3, fingerprint: 2, url: 1 };
  let best: ResolvedLanEndpoint | undefined;
  for (const host of hosts) {
    const matchedBy = matchLanHostEntry(host, computer);
    if (!matchedBy) continue;
    const url = lanHostEntryUrl(host);
    if (!url) continue;
    if (!best || priority[matchedBy] > priority[best.matchedBy]) {
      best = { url, matchedBy, host };
    }
  }
  return best;
}

/**
 * RFC 8305 staggered Happy Eyeballs transport: dials the direct LAN E2EE tunnel at t = 0 ms
 * and starts the cloud Gateway E2EE tunnel after `happyEyeballsDelayMs` (250 ms default) if LAN
 * has not yet opened. First path to OPEN wins and immediately closes the loser.
 */
export class HybridLanGatewaySocket implements SocketLike {
  readyState = CONNECTING;
  onopen: ((event: unknown) => void) | null = null;
  onclose: ((event: unknown) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;

  private active?: SocketLike;
  private lanSocket?: SocketLike;
  private gatewaySocket?: SocketLike;
  private staggerTimer?: ReturnType<typeof setTimeout>;
  private lanTimeoutTimer?: ReturnType<typeof setTimeout>;
  private winner?: ActiveTransportMode;
  private lanDone = false;
  private gatewayDone = false;
  private gatewayStarted = false;
  private lastError?: unknown;

  constructor(options: {
    openLan: () => SocketLike;
    openGateway: () => SocketLike;
    lanTimeoutMs?: number;
    happyEyeballsDelayMs?: number;
    onRouteSelected?: (mode: ActiveTransportMode) => void;
    onLanFailed?: (reason: string) => void;
  }) {
    const lanTimeoutMs = Math.max(0, options.lanTimeoutMs ?? DEFAULT_LAN_TIMEOUT_MS);
    const staggerMs = Math.min(
      lanTimeoutMs,
      Math.max(0, options.happyEyeballsDelayMs ?? DEFAULT_HAPPY_EYEBALLS_DELAY_MS),
    );

    const detachAndClose = (sock: SocketLike | undefined) => {
      if (!sock) return;
      sock.onopen = null;
      sock.onmessage = null;
      sock.onerror = null;
      sock.onclose = null;
      try {
        sock.close();
      } catch {
        // Ignore teardown errors on aborted sockets.
      }
    };

    const clearTimers = () => {
      if (this.staggerTimer !== undefined) {
        clearTimeout(this.staggerTimer);
        this.staggerTimer = undefined;
      }
      if (this.lanTimeoutTimer !== undefined) {
        clearTimeout(this.lanTimeoutTimer);
        this.lanTimeoutTimer = undefined;
      }
    };

    const failIfAllExhausted = (fallbackReason: string) => {
      if (this.winner || this.readyState === CLOSED) return;
      if (!this.lanDone || !this.gatewayDone) return;
      clearTimers();
      this.readyState = CLOSED;
      if (this.lastError !== undefined) {
        this.onerror?.(this.lastError);
      }
      this.onclose?.({ code: 4000, reason: fallbackReason });
    };

    const electWinner = (mode: ActiveTransportMode, sock: SocketLike, ev: unknown) => {
      if (this.winner || this.readyState !== CONNECTING) {
        detachAndClose(sock);
        return;
      }
      this.winner = mode;
      clearTimers();
      const loser = mode === "lan" ? this.gatewaySocket : this.lanSocket;
      if (mode === "lan") this.gatewaySocket = undefined;
      else this.lanSocket = undefined;
      detachAndClose(loser);

      this.active = sock;
      this.readyState = OPEN;
      options.onRouteSelected?.(mode);
      this.onopen?.(ev);
    };

    const startGateway = () => {
      if (this.gatewayStarted || this.winner || this.readyState === CLOSED) return;
      this.gatewayStarted = true;
      if (this.staggerTimer !== undefined) {
        clearTimeout(this.staggerTimer);
        this.staggerTimer = undefined;
      }
      let gw: SocketLike;
      try {
        gw = options.openGateway();
      } catch (error) {
        this.gatewayDone = true;
        this.lastError = error;
        failIfAllExhausted("gateway_fallback_failed");
        return;
      }
      this.gatewaySocket = gw;

      gw.onopen = (ev) => {
        electWinner("gateway", gw, ev);
      };
      gw.onmessage = (ev) => {
        if (this.winner === "gateway" && this.active === gw) this.onmessage?.(ev);
      };
      gw.onerror = (ev) => {
        if (this.winner === "gateway" && this.active === gw) {
          this.onerror?.(ev);
          return;
        }
        if (this.winner || this.readyState === CLOSED) return;
        this.lastError = ev;
        if (!this.gatewayDone) {
          this.gatewayDone = true;
          this.gatewaySocket = undefined;
          detachAndClose(gw);
          failIfAllExhausted("gateway_error");
        }
      };
      gw.onclose = (ev) => {
        if (this.winner === "gateway" && this.active === gw) {
          if (this.readyState === CLOSED) return;
          this.readyState = CLOSED;
          this.active = undefined;
          this.gatewaySocket = undefined;
          this.onclose?.(ev);
          return;
        }
        if (this.winner || this.readyState === CLOSED) return;
        this.gatewayDone = true;
        this.gatewaySocket = undefined;
        failIfAllExhausted("gateway_closed");
      };
    };

    const abortPendingLan = (reason: string) => {
      if (this.lanDone || this.winner || this.readyState === CLOSED) return;
      this.lanDone = true;
      if (this.lanTimeoutTimer !== undefined) {
        clearTimeout(this.lanTimeoutTimer);
        this.lanTimeoutTimer = undefined;
      }
      const pending = this.lanSocket;
      this.lanSocket = undefined;
      detachAndClose(pending);
      options.onLanFailed?.(reason);
      if (!this.gatewayStarted) {
        startGateway();
      } else {
        failIfAllExhausted(reason);
      }
    };

    let lan: SocketLike;
    try {
      lan = options.openLan();
    } catch (error) {
      this.lanDone = true;
      this.lastError = error;
      options.onLanFailed?.("lan_open_threw");
      startGateway();
      return;
    }
    this.lanSocket = lan;

    this.staggerTimer = setTimeout(() => {
      this.staggerTimer = undefined;
      startGateway();
    }, staggerMs);

    this.lanTimeoutTimer = setTimeout(() => {
      this.lanTimeoutTimer = undefined;
      abortPendingLan("lan_timeout");
    }, lanTimeoutMs);

    lan.onopen = (ev) => {
      electWinner("lan", lan, ev);
    };
    lan.onmessage = (ev) => {
      if (this.winner === "lan" && this.active === lan) this.onmessage?.(ev);
    };
    lan.onerror = (ev) => {
      if (this.winner === "lan" && this.active === lan) {
        this.onerror?.(ev);
        return;
      }
      if (this.winner || this.readyState === CLOSED) return;
      this.lastError = ev;
      if (!this.lanDone) {
        abortPendingLan("lan_error");
      }
    };
    lan.onclose = (ev) => {
      if (this.winner === "lan" && this.active === lan) {
        if (this.readyState === CLOSED) return;
        this.readyState = CLOSED;
        this.active = undefined;
        this.lanSocket = undefined;
        this.onclose?.(ev);
        return;
      }
      if (this.winner || this.readyState === CLOSED) return;
      this.lanDone = true;
      this.lanSocket = undefined;
      if (this.lanTimeoutTimer !== undefined) {
        clearTimeout(this.lanTimeoutTimer);
        this.lanTimeoutTimer = undefined;
      }
      const reason =
        ev && typeof ev === "object" && "reason" in ev && typeof (ev as { reason?: unknown }).reason === "string"
          ? (ev as { reason: string }).reason || "lan_closed"
          : "lan_closed";
      options.onLanFailed?.(reason);
      if (!this.gatewayStarted) {
        startGateway();
      } else {
        failIfAllExhausted(reason);
      }
    };
  }

  get bufferedAmount(): number {
    return this.active?.bufferedAmount ?? 0;
  }

  send(data: string): void {
    if (this.readyState !== OPEN || !this.active) return;
    this.active.send(data);
  }

  terminate(): void {
    if (this.readyState === CLOSED) return;
    this.readyState = CLOSED;
    if (this.staggerTimer !== undefined) {
      clearTimeout(this.staggerTimer);
      this.staggerTimer = undefined;
    }
    if (this.lanTimeoutTimer !== undefined) {
      clearTimeout(this.lanTimeoutTimer);
      this.lanTimeoutTimer = undefined;
    }
    const sockets = new Set<SocketLike>();
    if (this.active) sockets.add(this.active);
    if (this.lanSocket) sockets.add(this.lanSocket);
    if (this.gatewaySocket) sockets.add(this.gatewaySocket);
    this.active = undefined;
    this.lanSocket = undefined;
    this.gatewaySocket = undefined;
    for (const sock of sockets) {
      sock.onopen = null;
      sock.onmessage = null;
      sock.onerror = null;
      sock.onclose = null;
      try {
        if (typeof sock.terminate === "function") sock.terminate();
        else sock.close();
      } catch {
        // Ignore teardown errors.
      }
    }
    this.onclose?.({ code: 1000, reason: "closed" });
  }

  close(): void {
    if (this.readyState === CLOSED) return;
    this.readyState = CLOSED;
    if (this.staggerTimer !== undefined) {
      clearTimeout(this.staggerTimer);
      this.staggerTimer = undefined;
    }
    if (this.lanTimeoutTimer !== undefined) {
      clearTimeout(this.lanTimeoutTimer);
      this.lanTimeoutTimer = undefined;
    }
    const sockets = new Set<SocketLike>();
    if (this.active) sockets.add(this.active);
    if (this.lanSocket) sockets.add(this.lanSocket);
    if (this.gatewaySocket) sockets.add(this.gatewaySocket);
    this.active = undefined;
    this.lanSocket = undefined;
    this.gatewaySocket = undefined;
    for (const sock of sockets) {
      sock.onopen = null;
      sock.onmessage = null;
      sock.onerror = null;
      sock.onclose = null;
      try {
        sock.close();
      } catch {
        // Ignore teardown errors.
      }
    }
    this.onclose?.({ code: 1000, reason: "closed" });
  }
}
