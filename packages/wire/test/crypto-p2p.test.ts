import { xchacha20poly1305 } from "@noble/ciphers/chacha.js";
import { ed25519 } from "@noble/curves/ed25519.js";
import { afterEach, describe, expect, it } from "vitest";
import {
  __setForceNobleCryptoForTests,
  channelKeys,
  createIdentity,
  ephemeralKey,
  fromBase64,
  hchacha20,
  isNativeNodeCryptoActive,
  randomBytes,
  SecureChannel,
  sign,
  signBytes,
  toBase64,
  utf8,
  verifySignature,
  verifySignatureBytes,
  xchacha20Poly1305Decrypt,
  xchacha20Poly1305Encrypt,
} from "../src/crypto.js";
import { decodeDirectFrame, encodeDirectFrame } from "../src/direct.js";

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false;
  return Buffer.from(a.buffer, a.byteOffset, a.byteLength).equals(
    Buffer.from(b.buffer, b.byteOffset, b.byteLength),
  );
}

function makeChannelPair() {
  const device = createIdentity();
  const machine = createIdentity();
  const de = ephemeralKey();
  const me = ephemeralKey();
  const deviceKeys = channelKeys({
    initiator: true,
    local: device,
    localEphemeral: de.secret,
    remoteBoxKey: machine.boxKey,
    remoteEphemeral: me.public,
  });
  const machineKeys = channelKeys({
    initiator: false,
    local: machine,
    localEphemeral: me.secret,
    remoteBoxKey: device.boxKey,
    remoteEphemeral: de.public,
  });
  return { deviceKeys, machineKeys };
}

describe("Native OpenSSL vs @noble cross-implementation crypto & DirectFrame parity", () => {
  afterEach(() => {
    __setForceNobleCryptoForTests(false);
  });

  it("matches draft-irtf-cfrg-xchacha §2.2.1 HChaCha20 official RFC test vector", () => {
    const key = new Uint8Array(32);
    for (let i = 0; i < 32; i++) key[i] = i;
    const nonce16 = new Uint8Array([
      0x00, 0x00, 0x00, 0x09, 0x00, 0x00, 0x00, 0x4a,
      0x00, 0x00, 0x00, 0x00, 0x31, 0x41, 0x59, 0x27,
    ]);
    const expected = new Uint8Array([
      0x82, 0x41, 0x3b, 0x42, 0x27, 0xb2, 0x7b, 0xfe,
      0xd3, 0x0e, 0x42, 0x50, 0x8a, 0x87, 0x7d, 0x73,
      0xa0, 0xf9, 0xe4, 0xd5, 0x8a, 0x74, 0xa8, 0x53,
      0xc1, 0x2e, 0xc4, 0x13, 0x26, 0xd3, 0xec, 0xdc,
    ]);
    expect(hchacha20(key, nonce16)).toEqual(expected);
    expect(() => hchacha20(new Uint8Array(31), nonce16)).toThrow();
    expect(() => hchacha20(key, new Uint8Array(15))).toThrow();
  });

  it("verifies Node C++ OpenSSL is active by default and toggles cleanly to @noble fallback", () => {
    expect(isNativeNodeCryptoActive()).toBe(true);
    __setForceNobleCryptoForTests(true);
    expect(isNativeNodeCryptoActive()).toBe(false);
    __setForceNobleCryptoForTests(false);
    expect(isNativeNodeCryptoActive()).toBe(true);
  });

  it.each([0, 17, 65536, 1048576])(
    "produces bit-for-bit identical XChaCha20-Poly1305 ciphertext/tags across native <-> noble for %i-byte payloads (with & without AAD)",
    (size) => {
      const key = randomBytes(32);
      const nonce = randomBytes(24);
      // Respect WebCrypto getRandomValues 65536-byte entropy limit per call.
      const plaintext = size <= 65536 ? randomBytes(size) : new Uint8Array(size);
      if (size > 65536) {
        const seed = randomBytes(64);
        for (let i = 0; i < size; i++) {
          plaintext[i] = (seed[i & 63]! ^ Math.imul(i, 131)) & 0xff;
        }
      }
      const aadList: (Uint8Array | undefined)[] = [undefined, new Uint8Array(0), utf8(`ls-aad-${size}`)];

      for (const aad of aadList) {
        // 1. Native OpenSSL encrypt -> @noble decrypt
        __setForceNobleCryptoForTests(false);
        expect(isNativeNodeCryptoActive()).toBe(true);
        const nativeBox = xchacha20Poly1305Encrypt(key, nonce, plaintext, aad);

        const directNobleBox = xchacha20poly1305(key, nonce, aad).encrypt(plaintext);
        expect(bytesEqual(nativeBox, directNobleBox)).toBe(true);

        __setForceNobleCryptoForTests(true);
        expect(isNativeNodeCryptoActive()).toBe(false);
        const openedByNoble = xchacha20Poly1305Decrypt(key, nonce, nativeBox, aad);
        expect(bytesEqual(openedByNoble, plaintext)).toBe(true);

        // 2. @noble encrypt -> Native OpenSSL decrypt
        const nobleBox = xchacha20Poly1305Encrypt(key, nonce, plaintext, aad);
        expect(bytesEqual(nobleBox, nativeBox)).toBe(true);

        __setForceNobleCryptoForTests(false);
        const openedByNative = xchacha20Poly1305Decrypt(key, nonce, nobleBox, aad);
        expect(bytesEqual(openedByNative, plaintext)).toBe(true);

        // 3. Tampered auth tag & tampered AAD must fail in both engines!
        const tamperedTag = new Uint8Array(nativeBox);
        tamperedTag[tamperedTag.length - 1]! ^= 0x80;
        expect(() => xchacha20Poly1305Decrypt(key, nonce, tamperedTag, aad)).toThrow();
        __setForceNobleCryptoForTests(true);
        expect(() => xchacha20Poly1305Decrypt(key, nonce, tamperedTag, aad)).toThrow();

        if (size > 0) {
          const tamperedBody = new Uint8Array(nativeBox);
          tamperedBody[size >> 1]! ^= 0x01;
          __setForceNobleCryptoForTests(false);
          expect(() => xchacha20Poly1305Decrypt(key, nonce, tamperedBody, aad)).toThrow();
          __setForceNobleCryptoForTests(true);
          expect(() => xchacha20Poly1305Decrypt(key, nonce, tamperedBody, aad)).toThrow();
        }

        const wrongAad = utf8("wrong-associated-data");
        __setForceNobleCryptoForTests(false);
        expect(() => xchacha20Poly1305Decrypt(key, nonce, nativeBox, wrongAad)).toThrow();
        __setForceNobleCryptoForTests(true);
        expect(() => xchacha20Poly1305Decrypt(key, nonce, nativeBox, wrongAad)).toThrow();
      }
    },
  );

  it("interoperates SecureChannel seal/open in both directions (native <-> noble) across 0B..1MiB frames and rejects replay/tamper", () => {
    const { deviceKeys, machineKeys } = makeChannelPair();
    const sender = new SecureChannel(deviceKeys);
    const receiver = new SecureChannel(machineKeys);

    const payloads = [
      "",
      "17-byte-ascii-msg",
      "中文🚀".repeat(10_922), // ~65 KiB UTF-8
      "A".repeat(1024 * 1024), // 1 MiB
    ];

    for (let i = 0; i < payloads.length; i++) {
      const msg = payloads[i]!;
      // Alternate native->noble and noble->native on the exact same counter-keyed channel!
      const sealNative = i % 2 === 0;
      __setForceNobleCryptoForTests(!sealNative);
      const sealed = sender.seal(msg);

      __setForceNobleCryptoForTests(sealNative);
      expect(receiver.open(sealed)).toBe(msg);

      // Replay of an already-opened counter must be rejected in both modes.
      __setForceNobleCryptoForTests(false);
      expect(() => receiver.open(sealed)).toThrow("replayed or out-of-order frame");
      __setForceNobleCryptoForTests(true);
      expect(() => receiver.open(sealed)).toThrow("replayed or out-of-order frame");
    }

    // Tampered frame does NOT advance receiver counter; authentic frame still opens cleanly.
    __setForceNobleCryptoForTests(false);
    const validNext = sender.seal("authentic-after-tamper");
    const flipped = validNext.slice(0, -2) + (validNext.endsWith("A") ? "BB" : "AA");
    expect(() => receiver.open(flipped)).toThrow();
    expect(() => receiver.open("malformed-no-dot")).toThrow();
    __setForceNobleCryptoForTests(true);
    expect(receiver.open(validNext)).toBe("authentic-after-tamper");
  });

  it("produces bit-for-bit identical Ed25519 signatures and verifies cross-engine with KeyObject LRU caching", () => {
    const id = createIdentity();
    const rawSecret = fromBase64(id.signSecret);
    const rawPub = fromBase64(id.signKey);
    const messages = ["", "linkshell-gateway-v2:nonce-abc", "payload-".repeat(2048)];

    for (const msg of messages) {
      const msgBytes = utf8(msg);

      __setForceNobleCryptoForTests(false);
      const sigNativeStr = sign(id, msg);
      const sigNativeBytes = signBytes(rawSecret, msgBytes);

      __setForceNobleCryptoForTests(true);
      const sigNobleStr = sign(id, msg);
      const sigNobleBytes = signBytes(rawSecret, msgBytes);
      const directNoble = ed25519.sign(msgBytes, rawSecret);

      expect(sigNativeStr).toBe(sigNobleStr);
      expect(sigNativeBytes).toEqual(sigNobleBytes);
      expect(sigNativeBytes).toEqual(directNoble);

      // Verify native -> noble and noble -> native (exercising both cold and warm KeyObject cache).
      expect(verifySignature(id.signKey, msg, sigNativeStr)).toBe(true);
      expect(verifySignatureBytes(rawPub, msgBytes, sigNativeBytes)).toBe(true);

      __setForceNobleCryptoForTests(false);
      expect(verifySignature(id.signKey, msg, sigNobleStr)).toBe(true);
      expect(verifySignature(id.signKey, msg, sigNobleStr)).toBe(true); // cache hit
      expect(verifySignatureBytes(rawPub, msgBytes, sigNobleBytes)).toBe(true);

      // Tampered signature, wrong message, wrong key, and all-zero torsion key must all fail in both engines.
      const badSigBytes = new Uint8Array(sigNativeBytes);
      badSigBytes[63]! ^= 0x01;
      const badSigStr = toBase64(badSigBytes);
      const zeroKey = new Uint8Array(32);
      const zeroSig = new Uint8Array(64);

      for (const forceNoble of [false, true]) {
        __setForceNobleCryptoForTests(forceNoble);
        expect(verifySignature(id.signKey, msg, badSigStr)).toBe(false);
        expect(verifySignature(id.signKey, msg + "!", sigNativeStr)).toBe(false);
        expect(verifySignature(createIdentity().signKey, msg, sigNativeStr)).toBe(false);
        expect(verifySignatureBytes(rawPub, msgBytes, badSigBytes)).toBe(false);
        expect(verifySignatureBytes(zeroKey, msgBytes, zeroSig)).toBe(false);
        expect(verifySignatureBytes(new Uint8Array(31), msgBytes, sigNativeBytes)).toBe(false);
        expect(verifySignatureBytes(rawPub, msgBytes, new Uint8Array(63))).toBe(false);
      }
    }
  });

  it("round-trips DirectFrame data & close frames without extra DataView/TextEncoder allocations", () => {
    const payload = new Uint8Array([1, 2, 3, 4, 5]);
    const encodedData = encodeDirectFrame({ type: "data", stream: 0xdead_beef, data: payload });
    const decodedData = decodeDirectFrame(encodedData);
    expect(decodedData).toEqual({ type: "data", stream: 0xdead_beef, data: payload });
    // Decoded payload is a zero-copy subarray view into `encodedData.buffer`.
    expect(decodedData?.type === "data" && decodedData.data.buffer === encodedData.buffer).toBe(true);

    const encodedCleanClose = encodeDirectFrame({ type: "close", stream: 42 });
    expect(encodedCleanClose.byteLength).toBe(5);
    expect(decodeDirectFrame(encodedCleanClose)).toEqual({ type: "close", stream: 42, error: undefined });

    const encodedErrClose = encodeDirectFrame({ type: "close", stream: 99, error: "连接已重置" });
    expect(decodeDirectFrame(encodedErrClose)).toEqual({ type: "close", stream: 99, error: "连接已重置" });
    expect(decodeDirectFrame(new Uint8Array(4))).toBeUndefined();
  });
});
