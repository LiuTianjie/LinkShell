// Telling which known computer an mDNS advertisement belongs to. Each client has its own
// shape for a discovered host and for a computer; they map both to what is compared here.

export type LanMatchReason = "machineId" | "fingerprint" | "url";

// SHA-256 by hand (FIPS 180-4) so fingerprints are computed synchronously on Hermes, in a
// browser and in Node alike, without a dependency.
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

const SHA256_INIT = new Uint32Array([
  0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
]);

function rotr(value: number, bits: number): number {
  return (value >>> bits) | (value << (32 - bits));
}

function encodeUtf8(input: string): Uint8Array {
  if (typeof TextEncoder !== "undefined") {
    return new TextEncoder().encode(input);
  }
  const bytes: number[] = [];
  for (let i = 0; i < input.length; i += 1) {
    let code = input.charCodeAt(i);
    if (code < 0x80) {
      bytes.push(code);
    } else if (code < 0x800) {
      bytes.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f));
    } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < input.length) {
      const next = input.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        code = 0x10000 + (((code - 0xd800) << 10) | (next - 0xdc00));
        i += 1;
        bytes.push(
          0xf0 | (code >> 18),
          0x80 | ((code >> 12) & 0x3f),
          0x80 | ((code >> 6) & 0x3f),
          0x80 | (code & 0x3f),
        );
      } else {
        bytes.push(0xef, 0xbf, 0xbd);
      }
    } else {
      bytes.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f));
    }
  }
  return new Uint8Array(bytes);
}

function sha256Hex(input: string): string {
  const bytes = encodeUtf8(input);
  const bitLen = bytes.length * 8;
  const paddedLength = Math.ceil((bytes.length + 9) / 64) * 64;
  const buffer = new Uint8Array(paddedLength);
  buffer.set(bytes);
  buffer[bytes.length] = 0x80;
  const view = new DataView(buffer.buffer);
  view.setUint32(paddedLength - 8, Math.floor(bitLen / 0x100000000), false);
  view.setUint32(paddedLength - 4, bitLen >>> 0, false);

  const hash = new Uint32Array(SHA256_INIT);
  const w = new Uint32Array(64);

  for (let offset = 0; offset < paddedLength; offset += 64) {
    for (let i = 0; i < 16; i += 1) {
      w[i] = view.getUint32(offset + i * 4, false);
    }
    for (let i = 16; i < 64; i += 1) {
      const s0 = rotr(w[i - 15]!, 7) ^ rotr(w[i - 15]!, 18) ^ (w[i - 15]! >>> 3);
      const s1 = rotr(w[i - 2]!, 17) ^ rotr(w[i - 2]!, 19) ^ (w[i - 2]! >>> 10);
      w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) >>> 0;
    }

    let [a, b, c, d, e, f, g, h] = hash as unknown as [
      number,
      number,
      number,
      number,
      number,
      number,
      number,
      number,
    ];
    for (let i = 0; i < 64; i += 1) {
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + SHA256_K[i]! + w[i]!) >>> 0;
      const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;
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

/** The normalized `ws://host:port` of an advertised address (IPv6 in brackets), or nothing when either part is unusable. */
export function lanWsUrl(host: string | undefined, port: number | undefined): string | undefined {
  const address = host?.trim();
  if (!address) return undefined;
  if (port === undefined || !Number.isInteger(port) || port < 1 || port > 65535) return undefined;
  const hostPart = address.includes(":") && !address.startsWith("[") ? `[${address}]` : address;
  try {
    const parsed = new URL(`ws://${hostPart}:${port}`);
    return `${parsed.protocol}//${parsed.host}`;
  } catch {
    return undefined;
  }
}

/**
 * Whether an advertisement is a computer: by an id it announces, by the fingerprint of one of
 * the computer's ids, or by its address being one the computer is already reached at.
 * `urls` are compared as given; each client normalizes its own.
 */
export function matchLanHost(
  host: { machineId?: string; fingerprint?: string; url?: string },
  computer: { ids: readonly (string | undefined)[]; urls: readonly (string | undefined)[] },
): LanMatchReason | undefined {
  const ids = computer.ids.map((id) => id?.trim()).filter((id): id is string => Boolean(id));
  const machineId = host.machineId?.trim();
  if (machineId && ids.includes(machineId)) return "machineId";

  const fingerprint = host.fingerprint?.trim().toLowerCase();
  if (fingerprint) {
    for (const id of ids) {
      if (fingerprint === lanHostFingerprint(id) || fingerprint === lanHostMachineFallbackFingerprint(id)) {
        return "fingerprint";
      }
    }
  }

  if (host.url && computer.urls.some((url) => url === host.url)) return "url";
  return undefined;
}

const MATCH_PRIORITY: Record<LanMatchReason, number> = { machineId: 3, fingerprint: 2, url: 1 };

/** The advertisement that identifies a computer most firmly, among those with an address to dial. */
export function bestLanHost<Host>(
  hosts: readonly Host[],
  matchOf: (host: Host) => LanMatchReason | undefined,
  urlOf: (host: Host) => string | undefined,
): { host: Host; url: string; matchedBy: LanMatchReason } | undefined {
  let best: { host: Host; url: string; matchedBy: LanMatchReason } | undefined;
  for (const host of hosts) {
    const matchedBy = matchOf(host);
    if (!matchedBy) continue;
    const url = urlOf(host);
    if (!url) continue;
    if (!best || MATCH_PRIORITY[matchedBy] > MATCH_PRIORITY[best.matchedBy]) {
      best = { host, url, matchedBy };
    }
  }
  return best;
}
