#!/usr/bin/env node
/**
 * Verifies a staged Linux `linkshell-screen` ELF binary before packing/publishing
 * `@linkshell/linux-x64` or `@linkshell/linux-arm64` (runs automatically via `prepack`).
 *
 * Checks:
 * 1. Binary exists, is a regular file, and exceeds minimum plausible size (200 KB)
 * 2. Valid 64-bit little-endian ELF header with exact target e_machine (x86_64 or AArch64)
 * 3. Ensures `0755` executable permissions before npm/pnpm packs the tarball
 * 4. Verifies optional `.sha256` sidecar if present
 * 5. Optional `--check-glibc` (in Linux CI): verifies max required GLIBC symbol <= 2.35
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const scriptsDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(scriptsDir, "..");

const ELF_MAGIC = Buffer.from([0x7f, 0x45, 0x4c, 0x46]);
const ELF_CLASS_64 = 2;
const ELF_DATA_LSB = 1;
const ELF_MACHINES = {
  x64: 0x3e, // EM_X86_64
  arm64: 0xb7, // EM_AARCH64
};

export const DEFAULT_MIN_BINARY_BYTES = 200 * 1024;
export const DEFAULT_MAX_GLIBC = [2, 35, 0];

export function normalizeLinuxArch(arch) {
  if (arch !== "x64" && arch !== "arm64") {
    throw new Error(`Unsupported Linux package architecture "${arch}" (expected x64 or arm64).`);
  }
  return arch;
}

export function validateElfHeader(buffer, arch) {
  const target = normalizeLinuxArch(arch);
  if (!Buffer.isBuffer(buffer) || buffer.length < 64) {
    throw new Error("Binary is too short to contain a 64-bit ELF header.");
  }
  if (!buffer.subarray(0, 4).equals(ELF_MAGIC)) {
    throw new Error("File is not an ELF binary (missing \\x7fELF magic).");
  }
  if (buffer[4] !== ELF_CLASS_64) {
    throw new Error(`Expected 64-bit ELF (EI_CLASS=2), got ${buffer[4]}.`);
  }
  if (buffer[5] !== ELF_DATA_LSB) {
    throw new Error(`Expected little-endian ELF (EI_DATA=1), got ${buffer[5]}.`);
  }
  const machine = buffer.readUInt16LE(18);
  const expected = ELF_MACHINES[target];
  if (machine !== expected) {
    throw new Error(
      `ELF architecture mismatch for ${target}: expected e_machine=0x${expected.toString(16)}, got 0x${machine.toString(16)}.`,
    );
  }
}

export function compareVersionTuple(a, b) {
  for (let i = 0; i < 3; i += 1) {
    const diff = (a[i] ?? 0) - (b[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

export function parseMaxGlibcVersion(readelfOutput) {
  let max = null;
  const regex = /\bGLIBC_(\d+)\.(\d+)(?:\.(\d+))?\b/g;
  for (const match of String(readelfOutput).matchAll(regex)) {
    const tuple = [Number(match[1]), Number(match[2]), Number(match[3] ?? 0)];
    if (!max || compareVersionTuple(tuple, max) > 0) {
      max = tuple;
    }
  }
  return max;
}

export function assertGlibcCompat(readelfOutput, maxAllowed = DEFAULT_MAX_GLIBC) {
  const found = parseMaxGlibcVersion(readelfOutput);
  if (!found) return null;
  if (compareVersionTuple(found, maxAllowed) > 0) {
    throw new Error(
      `Binary requires GLIBC_${found.slice(0, found[2] ? 3 : 2).join(".")}, exceeding max allowed GLIBC_${maxAllowed.slice(0, maxAllowed[2] ? 3 : 2).join(".")}. Build on ubuntu-22.04 / ubuntu-22.04-arm so Ubuntu 22.04 and Debian 12 users can run it.`,
    );
  }
  return found;
}

export function parseSha256File(text) {
  const line = String(text).trim().split(/\r?\n/)[0] ?? "";
  const match = /^([0-9a-f]{64})\b/i.exec(line.trim());
  return match ? match[1].toLowerCase() : undefined;
}

export function verifyLinuxBinary({
  arch,
  binaryPath,
  sha256Path,
  minBytes = DEFAULT_MIN_BINARY_BYTES,
  checkGlibc = false,
  maxGlibc = DEFAULT_MAX_GLIBC,
  fixPermissions = true,
}) {
  const target = normalizeLinuxArch(arch);
  const resolved = resolve(binaryPath);
  if (!existsSync(resolved)) {
    throw new Error(
      `Missing staged Linux binary at ${resolved}.\n` +
        `Stage verified CI binaries first:\n` +
        `  node scripts/stage-linux-packages.mjs`,
    );
  }
  const st = statSync(resolved);
  if (!st.isFile()) {
    throw new Error(`Expected regular file at ${resolved}.`);
  }
  if (st.size < minBytes) {
    throw new Error(`Binary at ${resolved} is unexpectedly small (${st.size} bytes < ${minBytes} bytes).`);
  }
  const bytes = readFileSync(resolved);
  validateElfHeader(bytes, target);

  if (fixPermissions && process.platform !== "win32") {
    const mode = st.mode & 0o777;
    if ((mode & 0o111) !== 0o111) {
      chmodSync(resolved, 0o755);
    }
  }

  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const expectedPath = sha256Path ?? (existsSync(`${resolved}.sha256`) ? `${resolved}.sha256` : undefined);
  if (expectedPath) {
    const expected = parseSha256File(readFileSync(expectedPath, "utf8"));
    if (!expected) {
      throw new Error(`Invalid SHA-256 checksum file: ${expectedPath}`);
    }
    if (expected !== sha256) {
      throw new Error(`SHA-256 mismatch for ${resolved}: expected ${expected}, got ${sha256}`);
    }
  }

  let glibcVersion = null;
  if (checkGlibc) {
    const out = execFileSync("readelf", ["--version-info", resolved], { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
    glibcVersion = assertGlibcCompat(out, maxGlibc);
  }

  return { arch: target, binaryPath: resolved, size: st.size, sha256, glibcVersion };
}

const isMain =
  typeof process.argv[1] === "string" &&
  import.meta.url === pathToFileURL(process.argv[1]).href;

if (isMain) {
  const args = process.argv.slice(2);
  const arch = args.find((arg) => !arg.startsWith("-"));
  const binaryFlagIdx = args.indexOf("--binary");
  const binaryFlag = binaryFlagIdx >= 0 ? args[binaryFlagIdx + 1] : undefined;
  const shaFlagIdx = args.indexOf("--sha256");
  const shaFlag = shaFlagIdx >= 0 ? args[shaFlagIdx + 1] : undefined;
  const checkGlibc = args.includes("--check-glibc");

  if (!arch) {
    process.stderr.write("Usage: node scripts/verify-linux-package.mjs <x64|arm64> [--binary <path>] [--sha256 <path>] [--check-glibc]\n");
    process.exit(1);
  }
  try {
    const target = normalizeLinuxArch(arch);
    const binaryPath = binaryFlag ? resolve(binaryFlag) : join(repoRoot, "apps", "linux", target, "bin", "linkshell-screen");
    const result = verifyLinuxBinary({ arch: target, binaryPath, sha256Path: shaFlag, checkGlibc });
    const glibcNote = result.glibcVersion
      ? `, max GLIBC_${result.glibcVersion.slice(0, result.glibcVersion[2] ? 3 : 2).join(".")}`
      : "";
    process.stdout.write(
      `OK @linkshell/linux-${result.arch}: ${(result.size / (1024 * 1024)).toFixed(2)} MB, sha256=${result.sha256.slice(0, 12)}...${glibcNote}\n`,
    );
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  }
}
