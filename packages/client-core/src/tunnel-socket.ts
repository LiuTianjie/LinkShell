import { idOf, openTunnel, randomBytes, toBase64, type Identity, type PublicIdentity, type RelayClient, type SecureChannel } from "@linkshell/wire";
import type { SocketLike } from "./host-link.js";
import { t } from "./i18n.js";

// A SocketLike that is an end-to-end encrypted channel to one machine through
// a v2 gateway. HostLink uses it exactly like a WebSocket, so reconnects and
// catch-up work the same whether the phone is on the LAN or across the world.

const CONNECTING = 0;
const OPEN = 1;
const CLOSED = 3;
const HANDSHAKE_TIMEOUT_MS = 15_000;

export class TunnelSocket implements SocketLike {
  readyState = CONNECTING;
  onopen: ((event: unknown) => void) | null = null;
  onclose: ((event: unknown) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;

  private readonly ch = toBase64(randomBytes(12));
  private channel?: SecureChannel;
  private cleanup: (() => void)[] = [];
  private timer?: ReturnType<typeof setTimeout>;

  get bufferedAmount(): number {
    return this.relay.bufferedAmount ?? 0;
  }

  constructor(
    private readonly relay: RelayClient,
    device: Identity,
    private readonly machine: PublicIdentity,
  ) {
    // The id is the hash of the signing key: a key that doesn't hash to it isn't this computer's.
    if (idOf(machine.signKey) !== machine.id) {
      this.cleanup = [];
      queueMicrotask(() => this.fail("电脑的身份校验没有通过，请重新配对", "bad_identity"));
      return;
    }
    const opening = openTunnel(device, machine, this.ch);
    let helloSent = false;
    this.cleanup.push(
      relay.onFrame((from, _via, frame) => {
        if (from.id !== machine.id || frame.ch !== this.ch) return;
        switch (frame.k) {
          case "welcome":
            try {
              this.channel = opening.accept(frame);
            } catch (error) {
              this.fail(error instanceof Error ? error.message : String(error));
              return;
            }
            clearTimeout(this.timer);
            this.readyState = OPEN;
            this.onopen?.({});
            return;
          case "data": {
            if (!this.channel) return;
            let text: string;
            try {
              text = this.channel.open(frame.box);
            } catch {
              this.fail("收到的数据校验失败，连接已断开");
              return;
            }
            this.onmessage?.({ data: text });
            return;
          }
          case "refuse":
            this.fail(frame.code === "not_paired" ? "这台电脑不再信任这台设备，请重新配对" : frame.message, frame.code);
            return;
          case "close":
            this.finish(1000, frame.reason ?? "closed");
            return;
          default:
            return;
        }
      }),
      relay.onUndeliverable((to, reason, channel) => {
        if (to !== machine.id) return;
        if (channel !== undefined && channel !== this.ch) return;
        const message =
          reason === "offline"
            ? "电脑不在线"
            : reason === "not_allowed"
              ? "没有权限连接这台电脑"
              : reason === "backpressure"
                ? "连接繁忙，正在重连"
                : reason;
        this.fail(message, reason);
      }),
      ...(typeof relay.on === "function"
        ? [
            relay.on("presence", (presence) => {
              if (presence.id !== machine.id) return;
              const reset = Boolean((presence as { reset?: boolean }).reset);
              if (!presence.online) {
                this.fail("电脑不在线", "offline");
                return;
              }
              // A fresh machine session on the gateway dropped every channel it held (including a
              // hello sent before it reconnected), so fail over now instead of waiting on a timer.
              if (reset || this.readyState === OPEN || helloSent) {
                this.fail("连接已断开", "reset");
              }
            }),
          ]
        : []),
      relay.onStatus((status) => {
        // A new gateway connection is a new device session there: the computer has already
        // dropped this channel, and frames sent on it would vanish while it looked open.
        if (status === "offline" || status === "stopped" || (status === "connecting" && this.readyState === OPEN)) this.fail("与网关的连接断开了");
      }),
    );
    // Wait for the gateway, then say hello.
    void relay.waitOnline(HANDSHAKE_TIMEOUT_MS).then((online) => {
      if (this.readyState !== CONNECTING) return;
      if (!online) {
        this.fail(relay.lastError?.message ?? "连不上网关");
        return;
      }
      helloSent = true;
      if (relay.send(machine.id, opening.hello) === false) {
        this.fail("与网关的连接断开了");
        return;
      }
      // The key's words: `socketErrorKind` reads them back as "unresponsive" and shows them in the reader's language.
      this.timer = setTimeout(() => this.fail(t("zh", "socket.unresponsive")), HANDSHAKE_TIMEOUT_MS);
    });
  }

  send(data: string): void {
    if (this.readyState !== OPEN || !this.channel) return;
    // Never silently drop a sealed frame: SecureChannel's counter already advanced and would desync the tunnel.
    if (this.relay.send(this.machine.id, { k: "data", ch: this.ch, box: this.channel.seal(data) }) === false) {
      this.fail("与网关的连接断开了");
    }
  }

  close(): void {
    if (this.readyState === CLOSED) return;
    if (this.readyState === OPEN) this.relay.send(this.machine.id, { k: "close", ch: this.ch });
    this.finish(1000, "closed");
  }

  terminate(): void {
    this.finish(1000, "closed");
  }

  private fail(message: string, code?: string): void {
    if (this.readyState === CLOSED) return;
    this.onerror?.({ message, code });
    this.finish(4000, message);
  }

  private finish(code: number, reason: string): void {
    if (this.readyState === CLOSED) return;
    this.readyState = CLOSED;
    clearTimeout(this.timer);
    for (const stop of this.cleanup.splice(0)) stop();
    this.onclose?.({ code, reason });
  }
}
