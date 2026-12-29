import { fromUtf8, utf8 } from "./crypto.js";

// The direct channel: bulk streams (the screen, port previews) go from the
// computer to the device peer to peer, over a WebRTC data channel, instead of
// through the gateway. The offer and answer travel over the end-to-end
// encrypted RPC channel, so the gateway can neither read them nor stand in for
// either side; it carries only what little sets the connection up. When no
// direct path can be made, the streams stay on the RPC channel as before.

/** The data channel both sides use. */
export const DIRECT_LABEL = "linkshell-bulk";

/** The most stream bytes in one message: every WebRTC stack takes this size. */
export const DIRECT_CHUNK = 16 * 1024;

/** Hard cap on decoded direct frames so a malformed frame cannot exhaust receiver memory. */
export const DIRECT_MAX_FRAME_BYTES = 16 * 1024 * 1024;

/**
 * STUN servers used when a host names none: they only tell each side its
 * public address. (Several, because none of them is reachable everywhere.)
 *
 * No stun.l.google.com: on a network that routes its traffic through a proxy
 * (common in China) it answers with the proxy's address, not the host's own,
 * so the candidate it yields names a place the phone can't reach — a slow,
 * useless srflx. The two Chinese servers answer in tens of milliseconds here;
 * Cloudflare is the one abroad, for a host whose network reaches it directly.
 */
export const DEFAULT_ICE_SERVERS = ["stun:110.40.187.233:3478", "stun:stun.chat.bilibili.com:3478", "stun:stun.miwifi.com:3478"];

export type DirectFrame =
  | { type: "data"; stream: number; data: Uint8Array }
  /** The sender's end of the stream is finished (`error`: why, when it broke). */
  | { type: "close"; stream: number; error?: string };

const DATA = 1;
const CLOSE = 2;
const EMPTY_BYTES = new Uint8Array(0);

export function encodeDirectFrame(frame: DirectFrame): Uint8Array {
  const payload = frame.type === "data" ? frame.data : frame.error ? utf8(frame.error) : EMPTY_BYTES;
  const bytes = new Uint8Array(5 + payload.byteLength);
  const stream = frame.stream >>> 0;
  bytes[0] = frame.type === "data" ? DATA : CLOSE;
  bytes[1] = (stream >>> 24) & 0xff;
  bytes[2] = (stream >>> 16) & 0xff;
  bytes[3] = (stream >>> 8) & 0xff;
  bytes[4] = stream & 0xff;
  if (payload.byteLength > 0) bytes.set(payload, 5);
  return bytes;
}

export function decodeDirectFrame(bytes: Uint8Array): DirectFrame | undefined {
  if (bytes.byteLength < 5 || bytes.byteLength > DIRECT_MAX_FRAME_BYTES) return undefined;
  const stream = ((bytes[1]! << 24) | (bytes[2]! << 16) | (bytes[3]! << 8) | bytes[4]!) >>> 0;
  const payload = bytes.subarray(5);
  if (bytes[0] === DATA) return { type: "data", stream, data: payload };
  if (bytes[0] === CLOSE) return { type: "close", stream, error: payload.byteLength ? fromUtf8(payload) : undefined };
  return undefined;
}
