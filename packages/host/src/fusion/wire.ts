import { createHmac } from "node:crypto";
import { connect, createServer, type Server, type TLSSocket } from "node:tls";
import { FUSION_CIPHERS, FUSION_MAX_FRAME, FUSION_PSK_IDENTITY, FUSION_PSK_LABEL } from "@linkshell/wire";

/**
 * Fusion's control connection, as `FusionWire.swift` speaks it (docs/v2/fusion.md §4.1): TLS 1.2
 * with a pre-shared key derived from the single-use token, frames of [u32 BE length][JSON].
 *
 * This file exists twice. packages/host/src/fusion/wire.ts is the source; the copy at
 * apps/desktop/src/main/fusion/wire.ts differs only in where the constants are imported from,
 * because the desktop's main process ships as its compiled `dist` alone and has no package to
 * load this from. apps/desktop/test/fusion-wire.test.mjs fails when the two differ and
 * `node apps/desktop/scripts/sync-fusion-wire.mjs` writes the copy again.
 */
const FUSION_CIPHER = FUSION_CIPHERS.join(":");

/** Any JSON object: the connection carries frames, and what they mean is checked by who reads them. */
export type FusionMessage = Record<string, unknown> & { t?: string };

export function fusionPsk(token: string): Buffer {
  return createHmac("sha256", token).update(FUSION_PSK_LABEL).digest();
}

/** Splits a byte stream into frames; a frame too large closes the connection (`protocol`). */
export class FusionFramer {
  private buffer: Buffer = Buffer.alloc(0);
  push(chunk: Buffer, emit: (message: FusionMessage) => void): string | undefined {
    this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : chunk;
    while (this.buffer.length >= 4) {
      const length = this.buffer.readUInt32BE(0);
      if (length <= 0 || length >= FUSION_MAX_FRAME) return "protocol";
      if (this.buffer.length < 4 + length) return undefined;
      const body = this.buffer.subarray(4, 4 + length);
      this.buffer = this.buffer.subarray(4 + length);
      try {
        const message = JSON.parse(body.toString("utf8")) as unknown;
        if (message && typeof message === "object" && !Array.isArray(message)) emit(message as FusionMessage);
      } catch {
        // Not JSON: dropped, as the Swift side drops it.
      }
    }
    return undefined;
  }
}

export function fusionFrame(message: FusionMessage): Buffer {
  const body = Buffer.from(JSON.stringify(message), "utf8");
  const header = Buffer.alloc(4);
  header.writeUInt32BE(body.length, 0);
  return Buffer.concat([header, body]);
}

/** One framed connection over a TLS socket, either side. */
export class FusionConnection {
  onMessage?: (message: FusionMessage) => void;
  onReady?: () => void;
  /** A short word, as FusionWire's: `tls`, `timeout`, `closed`, `protocol`, `unreachable`, … */
  onClose?: (reason: string) => void;
  private readonly framer = new FusionFramer();
  private closed = false;
  private lastHeard = Date.now();
  private watchdog?: ReturnType<typeof setInterval>;

  constructor(readonly socket: TLSSocket, ready = false) {
    socket.setNoDelay(true);
    socket.setKeepAlive(true, 5_000);
    socket.on("data", (chunk: Buffer) => {
      this.lastHeard = Date.now();
      const problem = this.framer.push(chunk, (message) => this.onMessage?.(message));
      if (problem) this.close(problem);
    });
    socket.on("error", (error: NodeJS.ErrnoException) => {
      const code = error.code ?? "";
      this.close(/ECONNREFUSED|EHOSTUNREACH|ENETUNREACH|ETIMEDOUT/.test(code) ? "unreachable" : /SSL|TLS|ERR_SSL/.test(code + error.message) ? "tls" : "failed");
    });
    socket.on("close", () => this.close("closed"));
    if (ready) queueMicrotask(() => this.onReady?.());
    else socket.once("secureConnect", () => this.onReady?.());
  }

  send(message: FusionMessage): void {
    if (this.closed || this.socket.destroyed) return;
    this.socket.write(fusionFrame(message));
  }

  /** Closes the connection when nothing has been heard for `timeoutMs` (the local side pings). */
  startWatchdog(timeoutMs: number): void {
    this.lastHeard = Date.now();
    clearInterval(this.watchdog);
    this.watchdog = setInterval(() => {
      if (Date.now() - this.lastHeard > timeoutMs) this.close("timeout");
    }, 1_000);
    this.watchdog.unref?.();
  }

  close(reason = "closed"): void {
    if (this.closed) return;
    this.closed = true;
    clearInterval(this.watchdog);
    this.socket.destroy();
    this.onClose?.(reason);
  }

  get isClosed(): boolean { return this.closed; }
}

/** The local side: dials the remote's listener (directly, or the tunnel's local end). */
export function connectFusion(host: string, port: number, token: string, options: { waitingTimeoutMs?: number } = {}): FusionConnection {
  const psk = fusionPsk(token);
  const socket = connect({
    host,
    port,
    ciphers: FUSION_CIPHER,
    minVersion: "TLSv1.2",
    maxVersion: "TLSv1.2",
    pskCallback: () => ({ psk, identity: FUSION_PSK_IDENTITY }),
    // No certificate: the key is the authentication (a peer without the token can't finish).
    checkServerIdentity: () => undefined,
  });
  const connection = new FusionConnection(socket);
  // As FusionWire's `.waiting`: a route that never answers is given up.
  let secured = false;
  const timer = setTimeout(() => { if (!secured) connection.close("unreachable"); }, options.waitingTimeoutMs ?? 6_000);
  timer.unref?.();
  socket.once("secureConnect", () => { secured = true; clearTimeout(timer); });
  return connection;
}

/**
 * The remote side: a listener keyed to one token. A TLS-PSK listener's key is fixed once it
 * starts, so every `fusion.start` gets a new one; connections already accepted keep running.
 */
export function listenFusion(token: string, port: number, onConnection: (connection: FusionConnection) => void): Promise<{ server: Server; port: number }> {
  const psk = fusionPsk(token);
  const server = createServer({
    ciphers: FUSION_CIPHER,
    minVersion: "TLSv1.2",
    maxVersion: "TLSv1.2",
    pskCallback: (_socket, identity) => (identity === FUSION_PSK_IDENTITY ? psk : null),
  }, (socket) => onConnection(new FusionConnection(socket, true)));
  server.on("tlsClientError", () => undefined);
  return new Promise((resolve, reject) => {
    const tryListen = (wanted: number) => {
      server.once("error", (error: NodeJS.ErrnoException) => {
        if (wanted !== 0 && error.code === "EADDRINUSE") tryListen(0);
        else reject(error);
      });
      server.listen(wanted, () => {
        server.removeAllListeners("error");
        server.on("error", () => undefined);
        resolve({ server, port: (server.address() as { port: number }).port });
      });
    };
    tryListen(port);
  });
}
