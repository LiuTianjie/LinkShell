import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";

const MH_MAGIC_64 = 0xfeedfacf;
const MH_CIGAM_64 = 0xcffaedfe;
const FAT_MAGIC = 0xcafebabe;
const FAT_MAGIC_64 = 0xcafebabf;
const LC_UUID = 0x1b;

export function formatUuid(bytes) {
  const hex = Buffer.from(bytes).toString("hex").toUpperCase();
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

export function deriveUniqueUuid(namespace, label, origUuidBytes) {
  const origHex = Buffer.from(origUuidBytes).toString("hex");
  const digest = createHash("sha256")
    .update(`${namespace}:${label}:${origHex}`)
    .digest();
  const next = Buffer.from(digest.subarray(0, 16));
  // RFC 4122 v5 version & variant bits so macOS nehelper / dwarfdump recognize a canonical UUID.
  next[6] = (next[6] & 0x0f) | 0x50;
  next[8] = (next[8] & 0x3f) | 0x80;
  return next;
}

function listMachOSlices(buf) {
  if (buf.length < 32) throw new Error("Mach-O binary is too small");
  const magicBE = buf.readUInt32BE(0);
  if (magicBE === FAT_MAGIC) {
    const count = buf.readUInt32BE(4);
    if (count === 0 || 8 + count * 20 > buf.length) {
      throw new Error(`Invalid FAT Mach-O header (nfat_arch=${count})`);
    }
    const slices = [];
    for (let i = 0; i < count; i += 1) {
      const entry = 8 + i * 20;
      const offset = buf.readUInt32BE(entry + 8);
      const size = buf.readUInt32BE(entry + 12);
      if (offset + size > buf.length || size < 32) {
        throw new Error(`Invalid FAT slice #${i} bounds (${offset}+${size})`);
      }
      slices.push({ offset, size });
    }
    return slices;
  }
  if (magicBE === FAT_MAGIC_64) {
    const count = buf.readUInt32BE(4);
    if (count === 0 || 8 + count * 32 > buf.length) {
      throw new Error(`Invalid FAT64 Mach-O header (nfat_arch=${count})`);
    }
    const slices = [];
    for (let i = 0; i < count; i += 1) {
      const entry = 8 + i * 32;
      const offset = Number(buf.readBigUInt64BE(entry + 8));
      const size = Number(buf.readBigUInt64BE(entry + 16));
      if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(size) || offset + size > buf.length || size < 32) {
        throw new Error(`Invalid FAT64 slice #${i} bounds (${offset}+${size})`);
      }
      slices.push({ offset, size });
    }
    return slices;
  }
  return [{ offset: 0, size: buf.length }];
}

function rewriteSliceUuid(buf, slice, namespace, label) {
  const magicLE = buf.readUInt32LE(slice.offset);
  let littleEndian;
  if (magicLE === MH_MAGIC_64) {
    littleEndian = true;
  } else if (magicLE === MH_CIGAM_64) {
    littleEndian = false;
  } else {
    throw new Error(`Unsupported 64-bit Mach-O magic 0x${magicLE.toString(16)} at offset ${slice.offset}`);
  }
  const readU32 = littleEndian
    ? (off) => buf.readUInt32LE(off)
    : (off) => buf.readUInt32BE(off);

  const ncmds = readU32(slice.offset + 16);
  const sizeofcmds = readU32(slice.offset + 20);
  const cmdsStart = slice.offset + 32;
  const cmdsEnd = cmdsStart + sizeofcmds;
  if (cmdsEnd > slice.offset + slice.size) {
    throw new Error(`Mach-O load commands exceed slice bounds (${cmdsEnd} > ${slice.offset + slice.size})`);
  }

  let pos = cmdsStart;
  for (let i = 0; i < ncmds; i += 1) {
    if (pos + 8 > cmdsEnd) break;
    const cmd = readU32(pos);
    const cmdsize = readU32(pos + 4);
    if (cmdsize < 8 || pos + cmdsize > cmdsEnd) {
      throw new Error(`Malformed Mach-O load command #${i} (cmd=0x${cmd.toString(16)}, size=${cmdsize})`);
    }
    if (cmd === LC_UUID) {
      if (cmdsize !== 24) {
        throw new Error(`Unexpected LC_UUID size ${cmdsize} (expected 24)`);
      }
      const orig = Buffer.from(buf.subarray(pos + 8, pos + 24));
      const next = deriveUniqueUuid(namespace, label, orig);
      if (orig.equals(next)) {
        throw new Error(`Derived LC_UUID unexpectedly matched original UUID for ${label}`);
      }
      next.copy(buf, pos + 8);
      return { from: formatUuid(orig), to: formatUuid(next) };
    }
    pos += cmdsize;
  }
  throw new Error(`LC_UUID load command not found in Mach-O slice at offset ${slice.offset}`);
}

/**
 * Rewrites every 64-bit Mach-O `LC_UUID` in `binaryPath` (thin or universal/fat) so stock
 * Electron binaries never collide with `com.github.Electron` in macOS's Local Network Privacy
 * `com.apple.networkextension.uuidcache.plist`. Removes any prior ad-hoc/stock signature first
 * so the caller's subsequent `codesign --force` generates a clean seal.
 */
export function rewriteMachOUuid(binaryPath, { namespace = "com.bd.linkshell.host", label }) {
  if (!label) throw new Error("rewriteMachOUuid requires a deterministic label");
  if (process.platform === "darwin") {
    try {
      execFileSync("/usr/bin/codesign", ["--remove-signature", binaryPath], { stdio: "ignore" });
    } catch {
      // Binary may already be unsigned; continue with UUID rewrite.
    }
  }
  const buf = readFileSync(binaryPath);
  const slices = listMachOSlices(buf);
  const rewritten = slices.map((slice) => rewriteSliceUuid(buf, slice, namespace, label));
  writeFileSync(binaryPath, buf);
  return rewritten;
}
