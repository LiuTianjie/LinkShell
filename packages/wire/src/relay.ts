import { z } from "zod";
import { machineFormFactorSchema } from "./model.js";
import {
  channelKeys,
  ephemeralKey,
  SecureChannel,
  sign,
  verifySignature,
  type ChannelCodec,
  type Identity,
  type PublicIdentity,
} from "./crypto.js";

// Gateway v2 frames. The gateway authenticates peers by their keys, routes
// opaque frames between a device and a machine it is allowed to reach, and
// brokers pairing. Everything inside a routed frame is end-to-end encrypted:
// the gateway never sees RPC, session content or terminal output.

export const RELAY_PATH = "/v2/connect";

export const publicIdentitySchema = z.object({ id: z.string(), signKey: z.string(), boxKey: z.string() });

export const peerRoleSchema = z.enum(["machine", "device"]);
export type PeerRole = z.infer<typeof peerRoleSchema>;

/** A machine as a device sees it in the gateway's list. */
export const machineEntrySchema = publicIdentitySchema.extend({
  name: z.string(),
  /** An explicit host-owned name/reset supersedes older device-local aliases. */
  namingConfigured: z.boolean().optional(),
  platform: z.string().optional(),
  formFactor: machineFormFactorSchema.optional(),
  online: z.boolean(),
  /** How this device may reach it: it paired, or both belong to the same account. */
  via: z.enum(["paired", "account"]),
  /** It has an access password (as it last told the gateway while online). */
  locked: z.boolean().optional(),
});
export type MachineEntry = z.infer<typeof machineEntrySchema>;

export const deviceEntrySchema = publicIdentitySchema.extend({
  name: z.string(),
  online: z.boolean(),
  pairedAt: z.number().optional(),
});
export type DeviceEntry = z.infer<typeof deviceEntrySchema>;

// ── peer → gateway ───────────────────────────────────────────────────

export const clientFrameSchema = z.discriminatedUnion("t", [
  /** Answer to the challenge: a signature over it proves the key. */
  z.object({
    t: z.literal("auth"),
    role: peerRoleSchema,
    identity: publicIdentitySchema,
    signature: z.string(),
    name: z.string().max(120),
    namingConfigured: z.boolean().optional(),
    platform: z.string().max(40).optional(),
    formFactor: machineFormFactorSchema.optional(),
    /** Account access token, when signed in. */
    token: z.string().optional(),
    /** A machine with an access password, so devices can show a lock. Older gateways drop it. */
    locked: z.boolean().optional(),
    /** This peer reads `flow` frames and slows down for them. Older gateways drop it and never send one. */
    flow: z.number().int().optional(),
  }),
  z.object({ t: z.literal("req"), id: z.number().int(), method: z.string(), params: z.unknown().optional() }),
  /** An encrypted frame for a peer. */
  z.object({ t: z.literal("to"), to: z.string(), d: z.string().max(40 * 1024 * 1024) }),
  z.object({ t: z.literal("ping") }),
]);
export type ClientFrame = z.infer<typeof clientFrameSchema>;

// ── gateway → peer ───────────────────────────────────────────────────

export const serverFrameSchema = z.discriminatedUnion("t", [
  z.object({ t: z.literal("challenge"), nonce: z.string() }),
  z.object({
    t: z.literal("ready"),
    userId: z.string().optional(),
    email: z.string().optional(),
    /** Present on official gateways for signed-in devices so clients can explain offline machines when membership lapses. */
    membershipActive: z.boolean().optional(),
    /**
     * This gateway keeps a slow receiver connected while it is taking data, and sends `flow`
     * frames to peers that asked. Channels split long messages only through such a gateway: one
     * from before closes a receiver with 4 MB waiting, which many parts reach where one frame didn't.
     */
    flow: z.number().int().optional(),
  }),
  z.object({
    t: z.literal("res"),
    id: z.number().int(),
    result: z.unknown().optional(),
    error: z.object({ code: z.string(), message: z.string() }).optional(),
  }),
  z.object({ t: z.literal("event"), name: z.string(), data: z.unknown().optional() }),
  /** An encrypted frame from a peer, with the keys the gateway verified it holds. */
  z.object({ t: z.literal("from"), from: publicIdentitySchema, via: z.enum(["paired", "account"]), d: z.string() }),
  /** A frame couldn't be delivered: the peer is offline or not reachable. */
  z.object({ t: z.literal("undeliverable"), to: z.string(), reason: z.string(), channel: z.string().optional() }),
  z.object({ t: z.literal("pong") }),
  /**
   * To a peer that said `flow` in `auth`: what it sends to `to` is piling up here (`slow`), or has
   * drained again (`ok`). `buffered` is what waited for `to` when this was sent.
   */
  z.object({ t: z.literal("flow"), to: z.string(), state: z.enum(["slow", "ok"]), buffered: z.number() }),
  z.object({ t: z.literal("error"), code: z.string(), message: z.string() }),
]);
export type ServerFrame = z.infer<typeof serverFrameSchema>;

/** One entry of an `iceServers` list as WebRTC takes it. */
export interface RelayIceServer {
  urls: string[];
  username?: string;
  credential?: string;
}

/** What the gateway lends a computer so its video can find a way through a network that blocks a direct path. */
export interface TurnCredentials {
  /** Empty when this gateway has no TURN server: STUN and the direct path are all there is. */
  servers: RelayIceServer[];
  /** Seconds the username and credential stay valid. */
  ttl: number;
  /** The most a picture sent through the relay should use, in kilobits a second. */
  maxKbps?: number;
}

/** Control methods and their results. */
export interface RelayMethods {
  /** Machine: short-lived credentials for the gateway's own TURN server (and its STUN). Older gateways answer `unknown_method`. */
  "turn.credentials": { params: Record<string, never>; result: TurnCredentials };
  /** Machine: open a pairing window. The QR carries `secret`; the code is for typing. */
  "pair.offer": { params: { secretHash?: string }; result: { code: string; expiresAt: number } };
  /** Machine: accept or refuse a claim it received as a `pair.request` event. */
  "pair.decide": { params: { requestId: string; accept: boolean }; result: Record<string, never> };
  /** Device: claim a pairing by code (typed) or by machine id (scanned). */
  "pair.claim": {
    params: { code?: string; machineId?: string; proof: string };
    result: { machine: MachineEntry };
  };
  "machines.list": { params: Record<string, never>; result: { machines: MachineEntry[] } };
  /** Machine: refresh its display metadata without replacing its authenticated connection. */
  "machines.update": { params: { name: string; namingConfigured?: boolean }; result: Record<string, never> };
  "machines.forget": { params: { machineId: string }; result: Record<string, never> };
  "devices.list": { params: Record<string, never>; result: { devices: DeviceEntry[] } };
  "devices.revoke": { params: { deviceId: string }; result: Record<string, never> };
  /** Take this peer off its account (signing out); explicit pairings stay. */
  "account.leave": { params: Record<string, never>; result: Record<string, never> };
}
export type RelayMethod = keyof RelayMethods;

/** Events the gateway pushes. */
export interface RelayEvents {
  /** To a machine: a device wants to pair. */
  "pair.request": { requestId: string; device: PublicIdentity & { name: string }; proof: string; code: string };
  /** To a machine: pairing finished (accepted or not). */
  "pair.done": { requestId: string; accepted: boolean; device?: DeviceEntry };
  /** A reachable peer came online or went offline. */
  presence: { id: string; online: boolean };
  /** To a device: the list of reachable machines changed (paired, revoked, account). */
  "machines.changed": Record<string, never>;
}

/**
 * What `linkshell pair` puts in the QR code, kept short so the code stays
 * scannable: the gateway, the machine's signing key (its id derives from it,
 * and every channel is checked against it), a one-time secret and the code.
 * The machine's name and box key come from the gateway; a wrong box key can't
 * break a channel's secrecy because the ephemeral keys are signed.
 */
export interface PairingLink {
  gateway: string;
  signKey: string;
  secret: string;
  code: string;
}

export const PAIRING_LINK_PREFIX = "linkshell://pair?";

export function encodePairingLink(link: PairingLink): string {
  const params = new URLSearchParams({ g: link.gateway, k: link.signKey, s: link.secret, c: link.code });
  return PAIRING_LINK_PREFIX + params.toString();
}

export function decodePairingLink(text: string): PairingLink | undefined {
  const trimmed = text.trim();
  if (!trimmed.startsWith(PAIRING_LINK_PREFIX)) return undefined;
  const params = new URLSearchParams(trimmed.slice(PAIRING_LINK_PREFIX.length));
  const gateway = params.get("g");
  const signKey = params.get("k");
  const secret = params.get("s");
  const code = params.get("c");
  if (!gateway || !signKey || !secret || !code || !/^(wss?|https?):\/\//.test(gateway)) return undefined;
  return { gateway, signKey, secret, code };
}

// ── end-to-end channel over the relay ────────────────────────────────

/**
 * Frames inside `to` / `from`. A device opens channel `ch` with `hello`, the
 * machine answers `welcome`; both sign their ephemeral key with their
 * long-term key, so neither can be impersonated by the gateway. After that
 * every frame is `data`, sealed with the channel keys.
 *
 * `frag` on both `hello` and `welcome` means either side may send a long message as several
 * `data` frames (`tunnel-stream.ts`). A peer from before it drops the field and gets, and sends,
 * whole messages; so does one whose gateway didn't say `flow` in `ready`, which doesn't offer it. It is not signed: changing it can only lose messages, which a gateway that
 * drops frames can do anyway, and what a `data` frame holds is decided inside the seal.
 */
export const tunnelFrameSchema = z.discriminatedUnion("k", [
  z.object({ k: z.literal("hello"), ch: z.string(), eph: z.string(), sig: z.string(), frag: z.number().int().optional() }),
  z.object({ k: z.literal("welcome"), ch: z.string(), eph: z.string(), sig: z.string(), frag: z.number().int().optional() }),
  z.object({ k: z.literal("data"), ch: z.string(), box: z.string() }),
  z.object({ k: z.literal("close"), ch: z.string(), reason: z.string().optional() }),
  z.object({ k: z.literal("refuse"), ch: z.string(), code: z.string(), message: z.string() }),
]);
export type TunnelFrame = z.infer<typeof tunnelFrameSchema>;

function helloMessage(kind: "hello" | "welcome", channel: string, from: string, to: string, eph: string): string {
  return `linkshell-tunnel-v2:${kind}:${channel}:${from}:${to}:${eph}`;
}

/** The version of message splitting this build speaks (`frag` in `hello` / `welcome`). */
export const TUNNEL_FRAGMENTS = 1;

export interface TunnelOptions {
  codec?: ChannelCodec;
  /** Offer (device) or accept (machine) long messages in several frames. Off unless asked for. */
  fragments?: boolean;
}

/** Device side: start a channel to `machine`. */
export function openTunnel(device: Identity, machine: PublicIdentity, channel: string, options: TunnelOptions = {}) {
  const eph = ephemeralKey();
  const hello: TunnelFrame = {
    k: "hello",
    ch: channel,
    eph: eph.public,
    sig: sign(device, helloMessage("hello", channel, device.id, machine.id, eph.public)),
    ...(options.fragments ? { frag: TUNNEL_FRAGMENTS } : {}),
  };
  return {
    hello,
    /** Whether the machine's answer agreed to split messages: only when this side offered. */
    fragments(welcome: Extract<TunnelFrame, { k: "welcome" }>): boolean {
      return options.fragments === true && (welcome.frag ?? 0) >= 1;
    },
    /** Checks the machine's answer and returns the channel, or throws. */
    accept(welcome: Extract<TunnelFrame, { k: "welcome" }>): SecureChannel {
      if (!verifySignature(machine.signKey, helloMessage("welcome", channel, machine.id, device.id, welcome.eph), welcome.sig)) {
        throw new Error("电脑的密钥对不上，已拒绝连接：请重新配对");
      }
      return new SecureChannel(
        channelKeys({ initiator: true, local: device, localEphemeral: eph.secret, remoteBoxKey: machine.boxKey, remoteEphemeral: welcome.eph }),
        options.codec,
      );
    },
  };
}

/** Machine side: answer a device's hello. Throws when the signature is wrong. */
export function answerTunnel(machine: Identity, device: PublicIdentity, hello: Extract<TunnelFrame, { k: "hello" }>, options: TunnelOptions = {}) {
  if (!verifySignature(device.signKey, helloMessage("hello", hello.ch, device.id, machine.id, hello.eph), hello.sig)) {
    throw new Error("设备的握手签名无效");
  }
  const eph = ephemeralKey();
  const fragments = options.fragments === true && (hello.frag ?? 0) >= 1;
  const welcome: TunnelFrame = {
    k: "welcome",
    ch: hello.ch,
    eph: eph.public,
    sig: sign(machine, helloMessage("welcome", hello.ch, machine.id, device.id, eph.public)),
    ...(fragments ? { frag: TUNNEL_FRAGMENTS } : {}),
  };
  const channel = new SecureChannel(
    channelKeys({ initiator: false, local: machine, localEphemeral: eph.secret, remoteBoxKey: device.boxKey, remoteEphemeral: hello.eph }),
    options.codec,
  );
  return { welcome, channel, fragments };
}
