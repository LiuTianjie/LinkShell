import { SecureChannel, type ChannelCodec } from "@linkshell/wire";

let checked = false;
let codec: ChannelCodec | undefined;

/** Old binaries and Android providers without ChaChaPoly keep using the JS codec.
 * Check interop once with public sample data, before passing any session keys. */
export function mobileChannelCodec(): ChannelCodec | undefined {
  if (checked) return codec;
  checked = true;
  try {
    const { requireOptionalNativeModule } = require("expo") as typeof import("expo");
    const native = requireOptionalNativeModule<ChannelCodec>("LinkChannel");
    if (!native) return undefined;
    const keys = { send: new Uint8Array(32), receive: new Uint8Array(32) };
    const js = new SecureChannel(keys);
    const platform = new SecureChannel(keys, native);
    const text = "LinkShell · € 👋";
    const frame = js.seal(text);
    if (platform.seal(text) === frame && platform.open(frame) === text) codec = native;
  } catch {
    // Only capability detection falls back. Never retry a failed live open.
  }
  return codec;
}
