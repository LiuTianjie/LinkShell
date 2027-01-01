import { xchacha20poly1305 } from "@noble/ciphers/chacha.js";
import { ed25519, x25519 } from "@noble/curves/ed25519.js";
import { hkdf } from "@noble/hashes/hkdf.js";
import { hmac } from "@noble/hashes/hmac.js";
import { sha256 } from "@noble/hashes/sha2.js";

// End-to-end encryption between a device and a machine, through a gateway
// that only ever sees ciphertext.
//
// Identity: every machine and device has an Ed25519 key (proves who it is to
// the gateway) and an X25519 key (agrees on channel keys). Its id is derived
// from the Ed25519 key, so an id can't be claimed without the key.
//
// Channel: the device opens with a fresh ephemeral key, the machine answers
// with one; both mix ee, es, se and ss Diffie-Hellman results (Noise-KK
// style), so only the two holders of the static keys agree on the keys, and a
// stolen static key doesn't decrypt past channels. Each direction has its own
// XChaCha20-Poly1305 key and a counter nonce that must strictly increase.

// Fast native UTF-8 / base64url paths (Node Buffer, browser/RN TextEncoder/TextDecoder)
// with pure-JS fallbacks for runtimes lacking those globals.
interface NodeBufferInstance extends Uint8Array {
  toString(encoding?: "utf8" | "base64url"): string;
}
interface NodeBufferCtor {
  from(text: string, encoding: "utf8" | "base64url"): NodeBufferInstance;
  from(buffer: ArrayBufferLike, byteOffset: number, byteLength: number): NodeBufferInstance;
  allocUnsafe(size: number): NodeBufferInstance;
}
function nodeBuffer(): NodeBufferCtor | undefined {
  const buf = (globalThis as { Buffer?: unknown }).Buffer;
  return typeof buf === "function" ? (buf as unknown as NodeBufferCtor) : undefined;
}

// Lazy, bundler-safe Node C++ OpenSSL bridge via `process.getBuiltinModule("node:crypto")`.
// Uses zero static `node:crypto` imports or `require()` literals so Vite (Browser) and
// Metro (React Native / Hermes) bundle cleanly without Node polyfills.
interface NodeKeyObject {
  readonly type: string;
}
interface NodeCipherPoly1305 {
  setAAD(buffer: Uint8Array, options: { plaintextLength: number }): void;
  update(data: Uint8Array): NodeBufferInstance;
  final(): NodeBufferInstance;
  getAuthTag(): NodeBufferInstance;
}
interface NodeDecipherPoly1305 {
  setAAD(buffer: Uint8Array, options: { plaintextLength: number }): void;
  setAuthTag(buffer: Uint8Array): void;
  update(data: Uint8Array): NodeBufferInstance;
  final(): NodeBufferInstance;
}
interface NodeCryptoLike {
  createCipheriv(
    algorithm: "chacha20-poly1305",
    key: Uint8Array,
    iv: Uint8Array,
    options: { authTagLength: 16 },
  ): NodeCipherPoly1305;
  createDecipheriv(
    algorithm: "chacha20-poly1305",
    key: Uint8Array,
    iv: Uint8Array,
    options: { authTagLength: 16 },
  ): NodeDecipherPoly1305;
  createPublicKey(key: { key: Uint8Array; format: "der"; type: "spki" }): NodeKeyObject;
  createPrivateKey(key: { key: Uint8Array; format: "der"; type: "pkcs8" }): NodeKeyObject;
  sign(algorithm: null, data: Uint8Array, key: NodeKeyObject): NodeBufferInstance;
  verify(algorithm: null, data: Uint8Array, key: NodeKeyObject, signature: Uint8Array): boolean;
}

let cachedNodeCrypto: NodeCryptoLike | null | undefined;
let forceNobleFallback = false;

/** Test hook to force the pure-JS `@noble` path inside Node.js for cross-engine parity verification. */
export function __setForceNobleCryptoForTests(force: boolean): void {
  forceNobleFallback = force;
}

/** Whether native Node.js C++ OpenSSL acceleration is currently active. */
export function isNativeNodeCryptoActive(): boolean {
  return getNodeCrypto() !== undefined;
}

function getNodeCrypto(): NodeCryptoLike | undefined {
  if (forceNobleFallback) return undefined;
  if (cachedNodeCrypto !== undefined) return cachedNodeCrypto ?? undefined;
  try {
    const proc = (
      globalThis as {
        process?: {
          versions?: { node?: string };
          getBuiltinModule?: (id: string) => unknown;
        };
      }
    ).process;
    if (!proc?.versions?.node || typeof proc.getBuiltinModule !== "function") {
      cachedNodeCrypto = null;
      return undefined;
    }
    const mod = proc.getBuiltinModule("node:crypto") as Partial<NodeCryptoLike> | undefined;
    if (
      mod &&
      typeof mod.createCipheriv === "function" &&
      typeof mod.createDecipheriv === "function" &&
      typeof mod.createPublicKey === "function" &&
      typeof mod.createPrivateKey === "function" &&
      typeof mod.sign === "function" &&
      typeof mod.verify === "function"
    ) {
      cachedNodeCrypto = mod as NodeCryptoLike;
      return cachedNodeCrypto;
    }
  } catch {
    // Browser / React Native Hermes runtime without `node:crypto`.
  }
  cachedNodeCrypto = null;
  return undefined;
}

// RFC 8410 ASN.1 DER prefixes for raw 32-byte Ed25519 SPKI public keys & PKCS#8 private seeds.
const ED25519_SPKI_PREFIX = new Uint8Array([
  0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x03, 0x21, 0x00,
]);
const ED25519_PKCS8_PREFIX = new Uint8Array([
  0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x04, 0x22, 0x04, 0x20,
]);
const MAX_ED25519_PUBKEY_CACHE = 2048;
const MAX_ED25519_PRIVKEY_CACHE = 128;
const ed25519PubKeyCache = new Map<string, NodeKeyObject>();
const ed25519PrivKeyCache = new Map<string, NodeKeyObject>();

function getCachedEd25519PublicKey(
  nc: NodeCryptoLike,
  cacheKey: string,
  rawPub: Uint8Array,
): NodeKeyObject | undefined {
  const hit = ed25519PubKeyCache.get(cacheKey);
  if (hit) {
    ed25519PubKeyCache.delete(cacheKey);
    ed25519PubKeyCache.set(cacheKey, hit);
    return hit;
  }
  if (rawPub.byteLength !== 32) return undefined;
  const der = new Uint8Array(44);
  der.set(ED25519_SPKI_PREFIX, 0);
  der.set(rawPub, 12);
  const keyObj = nc.createPublicKey({ key: der, format: "der", type: "spki" });
  if (ed25519PubKeyCache.size >= MAX_ED25519_PUBKEY_CACHE) {
    const oldest = ed25519PubKeyCache.keys().next().value;
    if (oldest !== undefined) ed25519PubKeyCache.delete(oldest);
  }
  ed25519PubKeyCache.set(cacheKey, keyObj);
  return keyObj;
}

function getCachedEd25519PrivateKey(
  nc: NodeCryptoLike,
  cacheKey: string,
  rawSeed: Uint8Array,
): NodeKeyObject {
  const hit = ed25519PrivKeyCache.get(cacheKey);
  if (hit) {
    ed25519PrivKeyCache.delete(cacheKey);
    ed25519PrivKeyCache.set(cacheKey, hit);
    return hit;
  }
  if (rawSeed.byteLength !== 32) throw new Error("invalid Ed25519 secret key length");
  const der = new Uint8Array(48);
  der.set(ED25519_PKCS8_PREFIX, 0);
  der.set(rawSeed, 16);
  try {
    const keyObj = nc.createPrivateKey({ key: der, format: "der", type: "pkcs8" });
    if (ed25519PrivKeyCache.size >= MAX_ED25519_PRIVKEY_CACHE) {
      const oldest = ed25519PrivKeyCache.keys().next().value;
      if (oldest !== undefined) ed25519PrivKeyCache.delete(oldest);
    }
    ed25519PrivKeyCache.set(cacheKey, keyObj);
    return keyObj;
  } finally {
    der.fill(0);
  }
}

/**
 * HChaCha20 32-byte subkey derivation (draft-irtf-cfrg-xchacha §2.2).
 * Uses 16 local 32-bit integer registers for zero intermediate heap allocations.
 */
export function hchacha20(key: Uint8Array, nonce16: Uint8Array): Uint8Array {
  if (key.byteLength !== 32) throw new Error("HChaCha20 key must be 32 bytes");
  if (nonce16.byteLength !== 16) throw new Error("HChaCha20 nonce must be 16 bytes");
  const kv = new DataView(key.buffer, key.byteOffset, 32);
  const nv = new DataView(nonce16.buffer, nonce16.byteOffset, 16);

  let x0 = 0x61707865;
  let x1 = 0x3320646e;
  let x2 = 0x79622d32;
  let x3 = 0x6b206574;
  let x4 = kv.getUint32(0, true);
  let x5 = kv.getUint32(4, true);
  let x6 = kv.getUint32(8, true);
  let x7 = kv.getUint32(12, true);
  let x8 = kv.getUint32(16, true);
  let x9 = kv.getUint32(20, true);
  let x10 = kv.getUint32(24, true);
  let x11 = kv.getUint32(28, true);
  let x12 = nv.getUint32(0, true);
  let x13 = nv.getUint32(4, true);
  let x14 = nv.getUint32(8, true);
  let x15 = nv.getUint32(12, true);

  for (let i = 0; i < 10; i++) {
    // Column round
    x0 = (x0 + x4) | 0; x12 ^= x0; x12 = (x12 << 16) | (x12 >>> 16);
    x8 = (x8 + x12) | 0; x4 ^= x8; x4 = (x4 << 12) | (x4 >>> 20);
    x0 = (x0 + x4) | 0; x12 ^= x0; x12 = (x12 << 8) | (x12 >>> 24);
    x8 = (x8 + x12) | 0; x4 ^= x8; x4 = (x4 << 7) | (x4 >>> 25);

    x1 = (x1 + x5) | 0; x13 ^= x1; x13 = (x13 << 16) | (x13 >>> 16);
    x9 = (x9 + x13) | 0; x5 ^= x9; x5 = (x5 << 12) | (x5 >>> 20);
    x1 = (x1 + x5) | 0; x13 ^= x1; x13 = (x13 << 8) | (x13 >>> 24);
    x9 = (x9 + x13) | 0; x5 ^= x9; x5 = (x5 << 7) | (x5 >>> 25);

    x2 = (x2 + x6) | 0; x14 ^= x2; x14 = (x14 << 16) | (x14 >>> 16);
    x10 = (x10 + x14) | 0; x6 ^= x10; x6 = (x6 << 12) | (x6 >>> 20);
    x2 = (x2 + x6) | 0; x14 ^= x2; x14 = (x14 << 8) | (x14 >>> 24);
    x10 = (x10 + x14) | 0; x6 ^= x10; x6 = (x6 << 7) | (x6 >>> 25);

    x3 = (x3 + x7) | 0; x15 ^= x3; x15 = (x15 << 16) | (x15 >>> 16);
    x11 = (x11 + x15) | 0; x7 ^= x11; x7 = (x7 << 12) | (x7 >>> 20);
    x3 = (x3 + x7) | 0; x15 ^= x3; x15 = (x15 << 8) | (x15 >>> 24);
    x11 = (x11 + x15) | 0; x7 ^= x11; x7 = (x7 << 7) | (x7 >>> 25);

    // Diagonal round
    x0 = (x0 + x5) | 0; x15 ^= x0; x15 = (x15 << 16) | (x15 >>> 16);
    x10 = (x10 + x15) | 0; x5 ^= x10; x5 = (x5 << 12) | (x5 >>> 20);
    x0 = (x0 + x5) | 0; x15 ^= x0; x15 = (x15 << 8) | (x15 >>> 24);
    x10 = (x10 + x15) | 0; x5 ^= x10; x5 = (x5 << 7) | (x5 >>> 25);

    x1 = (x1 + x6) | 0; x12 ^= x1; x12 = (x12 << 16) | (x12 >>> 16);
    x11 = (x11 + x12) | 0; x6 ^= x11; x6 = (x6 << 12) | (x6 >>> 20);
    x1 = (x1 + x6) | 0; x12 ^= x1; x12 = (x12 << 8) | (x12 >>> 24);
    x11 = (x11 + x12) | 0; x6 ^= x11; x6 = (x6 << 7) | (x6 >>> 25);

    x2 = (x2 + x7) | 0; x13 ^= x2; x13 = (x13 << 16) | (x13 >>> 16);
    x8 = (x8 + x13) | 0; x7 ^= x8; x7 = (x7 << 12) | (x7 >>> 20);
    x2 = (x2 + x7) | 0; x13 ^= x2; x13 = (x13 << 8) | (x13 >>> 24);
    x8 = (x8 + x13) | 0; x7 ^= x8; x7 = (x7 << 7) | (x7 >>> 25);

    x3 = (x3 + x4) | 0; x14 ^= x3; x14 = (x14 << 16) | (x14 >>> 16);
    x9 = (x9 + x14) | 0; x4 ^= x9; x4 = (x4 << 12) | (x4 >>> 20);
    x3 = (x3 + x4) | 0; x14 ^= x3; x14 = (x14 << 8) | (x14 >>> 24);
    x9 = (x9 + x14) | 0; x4 ^= x9; x4 = (x4 << 7) | (x4 >>> 25);
  }

  const out = new Uint8Array(32);
  const ov = new DataView(out.buffer);
  ov.setUint32(0, x0 >>> 0, true);
  ov.setUint32(4, x1 >>> 0, true);
  ov.setUint32(8, x2 >>> 0, true);
  ov.setUint32(12, x3 >>> 0, true);
  ov.setUint32(16, x12 >>> 0, true);
  ov.setUint32(20, x13 >>> 0, true);
  ov.setUint32(24, x14 >>> 0, true);
  ov.setUint32(28, x15 >>> 0, true);
  return out;
}

function opensslChaChaEncrypt(
  nc: NodeCryptoLike,
  subkey: Uint8Array,
  iv12: Uint8Array,
  plaintext: Uint8Array,
  aad?: Uint8Array,
): Uint8Array {
  const cipher = nc.createCipheriv("chacha20-poly1305", subkey, iv12, { authTagLength: 16 });
  if (aad && aad.byteLength > 0) {
    cipher.setAAD(aad, { plaintextLength: plaintext.byteLength });
  }
  const c1 = cipher.update(plaintext);
  const c2 = cipher.final();
  const tag = cipher.getAuthTag();
  const out = new Uint8Array(c1.byteLength + c2.byteLength + 16);
  if (c1.byteLength > 0) out.set(c1, 0);
  if (c2.byteLength > 0) out.set(c2, c1.byteLength);
  out.set(tag, c1.byteLength + c2.byteLength);
  return out;
}

function opensslChaChaDecrypt(
  nc: NodeCryptoLike,
  subkey: Uint8Array,
  iv12: Uint8Array,
  ciphertextWithTag: Uint8Array,
  aad?: Uint8Array,
): Uint8Array {
  if (ciphertextWithTag.byteLength < 16) throw new Error("invalid XChaCha20-Poly1305 ciphertext");
  const ctLen = ciphertextWithTag.byteLength - 16;
  const ciphertext = ciphertextWithTag.subarray(0, ctLen);
  const tag = ciphertextWithTag.subarray(ctLen);
  const decipher = nc.createDecipheriv("chacha20-poly1305", subkey, iv12, { authTagLength: 16 });
  if (aad && aad.byteLength > 0) {
    decipher.setAAD(aad, { plaintextLength: ctLen });
  }
  decipher.setAuthTag(tag);
  const p1 = decipher.update(ciphertext);
  const p2 = decipher.final();
  if (p2.byteLength === 0) {
    return new Uint8Array(p1.buffer, p1.byteOffset, p1.byteLength);
  }
  const out = new Uint8Array(p1.byteLength + p2.byteLength);
  out.set(p1, 0);
  out.set(p2, p1.byteLength);
  return out;
}

/**
 * RFC / draft-irtf-cfrg-xchacha XChaCha20-Poly1305 AEAD seal (`ciphertext || tag16`).
 * Uses HChaCha20 + native OpenSSL `chacha20-poly1305` on Node.js, and `@noble/ciphers` elsewhere.
 */
export function xchacha20Poly1305Encrypt(
  key: Uint8Array,
  nonce: Uint8Array,
  plaintext: Uint8Array,
  aad?: Uint8Array,
): Uint8Array {
  if (key.byteLength !== 32) throw new Error("XChaCha20-Poly1305 key must be 32 bytes");
  if (nonce.byteLength !== 24) throw new Error("XChaCha20-Poly1305 nonce must be 24 bytes");
  const nc = getNodeCrypto();
  if (nc) {
    const subkey = hchacha20(key, nonce.subarray(0, 16));
    const iv12 = new Uint8Array(12);
    iv12.set(nonce.subarray(16, 24), 4);
    try {
      return opensslChaChaEncrypt(nc, subkey, iv12, plaintext, aad);
    } finally {
      subkey.fill(0);
    }
  }
  return xchacha20poly1305(key, nonce, aad).encrypt(plaintext);
}

/**
 * RFC / draft-irtf-cfrg-xchacha XChaCha20-Poly1305 AEAD open.
 * Uses HChaCha20 + native OpenSSL `chacha20-poly1305` on Node.js, and `@noble/ciphers` elsewhere.
 */
export function xchacha20Poly1305Decrypt(
  key: Uint8Array,
  nonce: Uint8Array,
  ciphertextWithTag: Uint8Array,
  aad?: Uint8Array,
): Uint8Array {
  if (key.byteLength !== 32) throw new Error("XChaCha20-Poly1305 key must be 32 bytes");
  if (nonce.byteLength !== 24) throw new Error("XChaCha20-Poly1305 nonce must be 24 bytes");
  const nc = getNodeCrypto();
  if (nc) {
    const subkey = hchacha20(key, nonce.subarray(0, 16));
    const iv12 = new Uint8Array(12);
    iv12.set(nonce.subarray(16, 24), 4);
    try {
      return opensslChaChaDecrypt(nc, subkey, iv12, ciphertextWithTag, aad);
    } finally {
      subkey.fill(0);
    }
  }
  return xchacha20poly1305(key, nonce, aad).decrypt(ciphertextWithTag);
}

let cachedTextEncoder: TextEncoder | undefined;
let cachedTextDecoder: TextDecoder | undefined;
const B64_VALID = /^[A-Za-z0-9+/_-]*$/;

export function utf8(text: string): Uint8Array {
  const BufferCtor = nodeBuffer();
  if (BufferCtor) {
    const buf = BufferCtor.from(text, "utf8");
    return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  }
  if (typeof TextEncoder === "function") {
    if (!cachedTextEncoder) cachedTextEncoder = new TextEncoder();
    return cachedTextEncoder.encode(text);
  }
  const out: number[] = [];
  for (let i = 0; i < text.length; i++) {
    let code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      if (i + 1 < text.length) {
        const next = text.charCodeAt(i + 1);
        if (next >= 0xdc00 && next <= 0xdfff) {
          code = 0x10000 + ((code - 0xd800) << 10) + (next - 0xdc00);
          i++;
        } else {
          code = 0xfffd;
        }
      } else {
        code = 0xfffd;
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      code = 0xfffd;
    }
    if (code < 0x80) out.push(code);
    else if (code < 0x800) out.push(0xc0 | (code >> 6), 0x80 | (code & 63));
    else if (code < 0x10000) out.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 63), 0x80 | (code & 63));
    else out.push(0xf0 | (code >> 18), 0x80 | ((code >> 12) & 63), 0x80 | ((code >> 6) & 63), 0x80 | (code & 63));
  }
  return Uint8Array.from(out);
}

export function fromUtf8(bytes: Uint8Array): string {
  const BufferCtor = nodeBuffer();
  if (BufferCtor) {
    return BufferCtor.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("utf8");
  }
  if (typeof TextDecoder === "function") {
    if (!cachedTextDecoder) cachedTextDecoder = new TextDecoder("utf-8");
    return cachedTextDecoder.decode(bytes);
  }
  let out = "";
  let chunk: number[] = [];
  const flush = () => {
    if (chunk.length === 0) return;
    out += String.fromCharCode(...chunk);
    chunk = [];
  };
  for (let i = 0; i < bytes.length; ) {
    const byte = bytes[i]!;
    let code: number;
    if (byte < 0x80) {
      code = byte;
      i += 1;
    } else if (byte >= 0xc2 && byte <= 0xdf) {
      if (i + 1 < bytes.length) {
        const b1 = bytes[i + 1]!;
        if ((b1 & 0xc0) === 0x80) {
          code = ((byte & 31) << 6) | (b1 & 63);
          i += 2;
        } else {
          code = 0xfffd;
          i += 1;
        }
      } else {
        code = 0xfffd;
        i += 1;
      }
    } else if (byte >= 0xe0 && byte <= 0xef) {
      if (i + 2 < bytes.length) {
        const b1 = bytes[i + 1]!;
        const b2 = bytes[i + 2]!;
        const valid =
          (b1 & 0xc0) === 0x80 &&
          (b2 & 0xc0) === 0x80 &&
          !(byte === 0xe0 && b1 < 0xa0) &&
          !(byte === 0xed && b1 >= 0xa0);
        if (valid) {
          code = ((byte & 15) << 12) | ((b1 & 63) << 6) | (b2 & 63);
          i += 3;
        } else {
          code = 0xfffd;
          i += 1;
        }
      } else {
        code = 0xfffd;
        i += 1;
      }
    } else if (byte >= 0xf0 && byte <= 0xf4) {
      if (i + 3 < bytes.length) {
        const b1 = bytes[i + 1]!;
        const b2 = bytes[i + 2]!;
        const b3 = bytes[i + 3]!;
        const valid =
          (b1 & 0xc0) === 0x80 &&
          (b2 & 0xc0) === 0x80 &&
          (b3 & 0xc0) === 0x80 &&
          !(byte === 0xf0 && b1 < 0x90) &&
          !(byte === 0xf4 && b1 >= 0x90);
        if (valid) {
          code = ((byte & 7) << 18) | ((b1 & 63) << 12) | ((b2 & 63) << 6) | (b3 & 63);
          i += 4;
        } else {
          code = 0xfffd;
          i += 1;
        }
      } else {
        code = 0xfffd;
        i += 1;
      }
    } else {
      code = 0xfffd;
      i += 1;
    }
    if (code > 0xffff) {
      code -= 0x10000;
      chunk.push(0xd800 + (code >> 10), 0xdc00 + (code & 1023));
    } else chunk.push(code);
    if (chunk.length > 8000) flush();
  }
  flush();
  return out;
}

const encoder = { encode: utf8 };

// ── encoding (no Buffer / atob in every runtime) ─────────────────────

const B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
const B64_INDEX = new Int8Array(128).fill(-1);
for (let i = 0; i < B64.length; i++) B64_INDEX[B64.charCodeAt(i)] = i;
B64_INDEX[43] = 62;
B64_INDEX[47] = 63;

/** Unpadded base64url. */
export function toBase64(bytes: Uint8Array): string {
  const BufferCtor = nodeBuffer();
  if (BufferCtor) {
    return BufferCtor.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64url");
  }
  let out = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const n = (bytes[i]! << 16) | ((bytes[i + 1] ?? 0) << 8) | (bytes[i + 2] ?? 0);
    out += B64[(n >> 18) & 63]! + B64[(n >> 12) & 63]!;
    if (i + 1 < bytes.length) out += B64[(n >> 6) & 63]!;
    if (i + 2 < bytes.length) out += B64[n & 63]!;
  }
  return out;
}

export function fromBase64(text: string): Uint8Array {
  const stripped = text.replace(/=+$/, "");
  const BufferCtor = nodeBuffer();
  if (BufferCtor) {
    // Buffer.from(..., "base64url") silently skips invalid characters; reject them up front.
    if (!B64_VALID.test(stripped)) throw new Error("invalid base64");
    const normalized = stripped.replace(/\+/g, "-").replace(/\//g, "_");
    const buf = BufferCtor.from(normalized, "base64url");
    return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  }
  const out = new Uint8Array(Math.floor((stripped.length * 3) / 4));
  let bits = 0;
  let value = 0;
  let index = 0;
  for (let i = 0; i < stripped.length; i++) {
    const digit = B64_INDEX[stripped.charCodeAt(i)];
    if (digit === undefined || digit < 0) throw new Error("invalid base64");
    value = (value << 6) | digit;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out[index++] = (value >> bits) & 0xff;
    }
  }
  return out.subarray(0, index);
}

function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

function equal(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i]! ^ b[i]!;
  return diff === 0;
}

export function randomBytes(length: number): Uint8Array {
  const bytes = new Uint8Array(length);
  globalThis.crypto.getRandomValues(bytes);
  return bytes;
}

// ── identity ─────────────────────────────────────────────────────────

/** The public half, as shared with the gateway and peers. */
export interface PublicIdentity {
  id: string;
  /** Ed25519, base64url. */
  signKey: string;
  /** X25519, base64url. */
  boxKey: string;
}

/** Full identity, secrets included. Stored 0600 on machines, in the keychain on devices. */
export interface Identity extends PublicIdentity {
  signSecret: string;
  boxSecret: string;
}

/** An id is the first 16 bytes of SHA-256 of the Ed25519 key: bound to the key, short enough to show. */
export function idOf(signKey: string): string {
  return toBase64(sha256(fromBase64(signKey)).subarray(0, 16));
}

export function createIdentity(): Identity {
  const signSecret = randomBytes(32);
  const boxSecret = randomBytes(32);
  const signKey = toBase64(ed25519.getPublicKey(signSecret));
  return {
    id: idOf(signKey),
    signKey,
    boxKey: toBase64(x25519.getPublicKey(boxSecret)),
    signSecret: toBase64(signSecret),
    boxSecret: toBase64(boxSecret),
  };
}

export function publicIdentity(identity: Identity): PublicIdentity {
  return { id: identity.id, signKey: identity.signKey, boxKey: identity.boxKey };
}

/** Signs raw message bytes with a 32-byte Ed25519 seed (OpenSSL on Node.js, `@noble` elsewhere). */
export function signBytes(signSecret: Uint8Array, message: Uint8Array): Uint8Array {
  if (signSecret.byteLength !== 32) throw new Error("Ed25519 signSecret must be 32 bytes");
  const nc = getNodeCrypto();
  if (nc) {
    const keyObj = getCachedEd25519PrivateKey(nc, toBase64(signSecret), signSecret);
    const sig = nc.sign(null, message, keyObj);
    return new Uint8Array(sig.buffer, sig.byteOffset, sig.byteLength);
  }
  return ed25519.sign(message, signSecret);
}

/** Verifies a 64-byte Ed25519 signature against a 32-byte public key (OpenSSL on Node.js, `@noble` elsewhere). */
export function verifySignatureBytes(
  signKey: Uint8Array,
  message: Uint8Array,
  signature: Uint8Array,
): boolean {
  if (signKey.byteLength !== 32 || signature.byteLength !== 64) return false;
  try {
    const nc = getNodeCrypto();
    if (nc) {
      const keyObj = getCachedEd25519PublicKey(nc, toBase64(signKey), signKey);
      if (!keyObj) return false;
      return nc.verify(null, message, keyObj, signature);
    }
    return ed25519.verify(signature, message, signKey, { zip215: false });
  } catch {
    return false;
  }
}

export function sign(identity: Identity, message: string): string {
  const msgBytes = encoder.encode(message);
  const nc = getNodeCrypto();
  if (nc) {
    let keyObj = ed25519PrivKeyCache.get(identity.signSecret);
    if (!keyObj) {
      keyObj = getCachedEd25519PrivateKey(nc, identity.signSecret, fromBase64(identity.signSecret));
    } else {
      ed25519PrivKeyCache.delete(identity.signSecret);
      ed25519PrivKeyCache.set(identity.signSecret, keyObj);
    }
    const sig = nc.sign(null, msgBytes, keyObj);
    return toBase64(new Uint8Array(sig.buffer, sig.byteOffset, sig.byteLength));
  }
  return toBase64(ed25519.sign(msgBytes, fromBase64(identity.signSecret)));
}

export function verifySignature(signKey: string, message: string, signature: string): boolean {
  try {
    const sigBytes = fromBase64(signature);
    if (sigBytes.byteLength !== 64) return false;
    const msgBytes = encoder.encode(message);
    const nc = getNodeCrypto();
    if (nc) {
      let keyObj = ed25519PubKeyCache.get(signKey);
      if (keyObj) {
        ed25519PubKeyCache.delete(signKey);
        ed25519PubKeyCache.set(signKey, keyObj);
      } else {
        keyObj = getCachedEd25519PublicKey(nc, signKey, fromBase64(signKey));
        if (!keyObj) return false;
      }
      return nc.verify(null, msgBytes, keyObj, sigBytes);
    }
    return ed25519.verify(sigBytes, msgBytes, fromBase64(signKey), { zip215: false });
  } catch {
    return false;
  }
}

/** What an identity signs to log in to a gateway: its challenge, bound to purpose. */
export function gatewayChallengeMessage(nonce: string): string {
  return `linkshell-gateway-v2:${nonce}`;
}

// ── pairing ──────────────────────────────────────────────────────────

/** Proves to a machine that the claiming device saw its pairing code (the QR's secret). */
export function pairingProof(secret: string, device: PublicIdentity): string {
  return toBase64(hmac(sha256, fromBase64(secret), encoder.encode(`${device.id}.${device.boxKey}`)));
}

/** The pairing secret behind a typed code, for devices that didn't scan the QR. */
export function codeSecret(code: string): string {
  return toBase64(sha256(encoder.encode(`linkshell-pair-code:${code}`)));
}

export function checkPairingProof(secret: string, device: PublicIdentity, proof: string): boolean {
  try {
    return equal(fromBase64(pairingProof(secret, device)), fromBase64(proof));
  } catch {
    return false;
  }
}

// ── channel ──────────────────────────────────────────────────────────

export interface ChannelKeys {
  send: Uint8Array;
  receive: Uint8Array;
}

/** A fresh ephemeral X25519 key pair for one channel. */
export function ephemeralKey(): { secret: Uint8Array; public: string } {
  const secret = randomBytes(32);
  return { secret, public: toBase64(x25519.getPublicKey(secret)) };
}

/**
 * Derives both directions' keys. `initiator` is the device. Both sides pass
 * their own statics and ephemeral secrets and the peer's public halves; the
 * mix is symmetric so they arrive at the same pair of keys.
 */
export function channelKeys(input: {
  initiator: boolean;
  local: Identity;
  localEphemeral: Uint8Array;
  remoteBoxKey: string;
  remoteEphemeral: string;
}): ChannelKeys {
  const localStatic = fromBase64(input.local.boxSecret);
  const remoteStatic = fromBase64(input.remoteBoxKey);
  const remoteEphemeral = fromBase64(input.remoteEphemeral);
  const ee = x25519.getSharedSecret(input.localEphemeral, remoteEphemeral);
  const ss = x25519.getSharedSecret(localStatic, remoteStatic);
  // "es" is initiator-ephemeral × responder-static; "se" the other way round.
  const localEphRemoteStatic = x25519.getSharedSecret(input.localEphemeral, remoteStatic);
  const localStaticRemoteEph = x25519.getSharedSecret(localStatic, remoteEphemeral);
  const es = input.initiator ? localEphRemoteStatic : localStaticRemoteEph;
  const se = input.initiator ? localStaticRemoteEph : localEphRemoteStatic;

  const localEphPublic = x25519.getPublicKey(input.localEphemeral);
  const [ie, re] = input.initiator ? [localEphPublic, remoteEphemeral] : [remoteEphemeral, localEphPublic];
  const [is, rs] = input.initiator
    ? [fromBase64(input.local.boxKey), remoteStatic]
    : [remoteStatic, fromBase64(input.local.boxKey)];
  const transcript = concat(encoder.encode("linkshell/v2/channel"), ie, re, is, rs);
  const okm = hkdf(sha256, concat(ee, es, se, ss), sha256(transcript), encoder.encode("linkshell/v2/keys"), 64);
  const toResponder = okm.subarray(0, 32);
  const toInitiator = okm.subarray(32, 64);
  return input.initiator ? { send: toResponder, receive: toInitiator } : { send: toInitiator, receive: toResponder };
}

const ZERO_NONCE_PREFIX_16 = new Uint8Array(16);

function nonceFor(counter: number): Uint8Array {
  const nonce = new Uint8Array(24);
  const view = new DataView(nonce.buffer);
  view.setUint32(16, Math.floor(counter / 2 ** 32));
  view.setUint32(20, counter >>> 0);
  return nonce;
}

function iv12ForCounter(counter: number): Uint8Array {
  const iv = new Uint8Array(12);
  const view = new DataView(iv.buffer);
  view.setUint32(4, Math.floor(counter / 2 ** 32));
  view.setUint32(8, counter >>> 0);
  return iv;
}

/** Optional platform ChaCha20-Poly1305 with UTF-8 and unpadded base64url framing.
 * Authentication errors must throw. Counters and subkey derivation stay here. */
export interface ChannelCodec {
  seal(key: Uint8Array, iv: Uint8Array, text: string): string;
  open(key: Uint8Array, iv: Uint8Array, frame: string): string;
}

/**
 * One direction-keyed, ordered, encrypted stream of text frames. Frames that
 * fail to authenticate or arrive out of order are rejected.
 *
 * Because `nonceFor(counter)` always leaves `nonce[0..16]` all-zero and puts
 * the 64-bit counter in `nonce[16..24]`, the HChaCha20 subkeys for `send` and
 * `receive` are invariant per `SecureChannel` instance and cached on first use.
 */
export class SecureChannel {
  private sent = 0;
  private received = 0;
  private sendSubkey?: Uint8Array;
  private recvSubkey?: Uint8Array;

  constructor(private readonly keys: ChannelKeys, private readonly codec?: ChannelCodec) {}

  seal(text: string): string {
    const counter = ++this.sent;
    if (this.codec) {
      this.sendSubkey ??= hchacha20(this.keys.send, ZERO_NONCE_PREFIX_16);
      return `${counter}.${this.codec.seal(this.sendSubkey, iv12ForCounter(counter), text)}`;
    }
    const plain = encoder.encode(text);
    const nc = getNodeCrypto();
    if (nc) {
      this.sendSubkey ??= hchacha20(this.keys.send, ZERO_NONCE_PREFIX_16);
      const box = opensslChaChaEncrypt(nc, this.sendSubkey, iv12ForCounter(counter), plain);
      return `${counter}.${toBase64(box)}`;
    }
    const box = xchacha20poly1305(this.keys.send, nonceFor(counter)).encrypt(plain);
    return `${counter}.${toBase64(box)}`;
  }

  open(frame: string): string {
    const dot = frame.indexOf(".");
    if (dot <= 0) throw new Error("replayed or out-of-order frame");
    const counter = Number(frame.slice(0, dot));
    if (!Number.isSafeInteger(counter) || counter <= this.received) throw new Error("replayed or out-of-order frame");
    const payload = frame.slice(dot + 1);
    if (this.codec) {
      if (!/^[A-Za-z0-9_-]+$/.test(payload)) throw new Error("invalid channel frame");
      this.recvSubkey ??= hchacha20(this.keys.receive, ZERO_NONCE_PREFIX_16);
      const text = this.codec.open(this.recvSubkey, iv12ForCounter(counter), payload);
      this.received = counter;
      return text;
    }
    const ciphertextWithTag = fromBase64(payload);
    const nc = getNodeCrypto();
    const plain = nc
      ? opensslChaChaDecrypt(
          nc,
          (this.recvSubkey ??= hchacha20(this.keys.receive, ZERO_NONCE_PREFIX_16)),
          iv12ForCounter(counter),
          ciphertextWithTag,
        )
      : xchacha20poly1305(this.keys.receive, nonceFor(counter)).decrypt(ciphertextWithTag);
    this.received = counter;
    return fromUtf8(plain);
  }
}
