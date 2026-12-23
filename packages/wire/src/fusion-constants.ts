/**
 * The numbers and names both ends of Fusion's control protocol must agree on (docs/v2/fusion.md).
 *
 * Nothing is imported here on purpose. The desktop's main process ships as its compiled `dist`
 * alone and cannot load this package, so apps/desktop/src/main/fusion/constants.ts is a copy of
 * this file, word for word; apps/desktop/test/fusion-wire.test.mjs fails when the two differ and
 * `node apps/desktop/scripts/sync-fusion-wire.mjs` writes the copy again.
 */
export const FUSION_PROTO = 2;
export const FUSION_PORT = 47391;
/** Not secret: names the pre-shared key so both ends agree on which one is in use. */
export const FUSION_PSK_IDENTITY = "linkshell-fusion-v1";
/** Domain separation: the token is also the `hello` credential, never the raw key. */
export const FUSION_PSK_LABEL = "linkshell-fusion-psk-v1";
export const FUSION_MAX_FRAME = 16 << 20;
/**
 * TLS 1.2 pre-shared-key suites, best first (docs/v2/fusion.md §4.1); OpenSSL names. Electron's
 * BoringSSL (the desktop app on Windows) has no PSK-AES-GCM, so the ones every end has lead; the
 * ECDHE ones add forward secrecy. Checked on 2026-11-15: Network.framework, OpenSSL 3.5 and
 * Electron 44 each negotiate every pair here.
 */
export const FUSION_CIPHERS = ["ECDHE-PSK-CHACHA20-POLY1305", "ECDHE-PSK-AES128-CBC-SHA", "PSK-AES128-GCM-SHA256", "PSK-AES128-CBC-SHA"];
/** Raw clipboard bytes; base64 grows them by 4/3 and the frame must still fit. */
export const FUSION_MAX_CLIPBOARD = 8 << 20;
/** Total raw bytes allowed across one chunked file-clipboard transfer (50 MiB). */
export const FUSION_MAX_FILE_CLIPBOARD = 50 << 20;
/** Files in one `clip.file.start`. */
export const FUSION_MAX_FILE_CLIPBOARD_FILES = 256;
/** Raw bytes per `clip.file.chunk` payload (512 KiB; base64 stays well under `FUSION_MAX_FRAME`). */
export const FUSION_FILE_CLIPBOARD_CHUNK_BYTES = 512 << 10;
/** How long the remote keeps an unexpectedly dropped session for `resume`. */
export const FUSION_RESUME_GRACE_MS = 30_000;
