#!/usr/bin/env node
// Builds the Rust ultra-low-latency transport static library (`liblinkshell_transport.a`)
// for macOS (`arm64`, `x86_64`, or universal via `lipo`) into
// `apps/mac/Sources/LinkShellTransportShim/lib/liblinkshell_transport.a`.

import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readdirSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const macRoot = resolve(here, "..");
const repoRoot = resolve(macRoot, "../..");
const crateDir = join(repoRoot, "packages/transport-rs");
const shimDir = join(macRoot, "Sources/LinkShellTransportShim");
const libDir = join(shimDir, "lib");
const includeDir = join(shimDir, "include");
const outLib = join(libDir, "liblinkshell_transport.a");
const srcHeader = join(crateDir, "include/linkshell_transport.h");
const dstHeader = join(includeDir, "linkshell_transport.h");

const universal = process.argv.includes("--universal");
const force = process.argv.includes("--force");
const hostArch = process.arch === "arm64" ? "arm64" : "x86_64";
const arches = universal ? ["arm64", "x86_64"] : [hostArch];
const tripleOf = (arch) => (arch === "arm64" ? "aarch64-apple-darwin" : "x86_64-apple-darwin");

function newestMtimeMs(dir) {
  let newest = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "target") continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) newest = Math.max(newest, newestMtimeMs(full));
    else newest = Math.max(newest, statSync(full).mtimeMs);
  }
  return newest;
}

function existingArches(file) {
  if (!existsSync(file)) return [];
  try {
    return execFileSync("/usr/bin/lipo", ["-archs", file], { encoding: "utf8" }).trim().split(/\s+/);
  } catch {
    return [];
  }
}

export function buildMacRustTransport({ isUniversal = universal, isForce = force } = {}) {
  const targetArches = isUniversal ? ["arm64", "x86_64"] : [hostArch];
  mkdirSync(libDir, { recursive: true });
  mkdirSync(includeDir, { recursive: true });
  cpSync(srcHeader, dstHeader);

  if (!isForce && existsSync(outLib)) {
    const have = existingArches(outLib);
    const allPresent = targetArches.every((arch) => have.includes(arch));
    if (allPresent && statSync(outLib).mtimeMs >= newestMtimeMs(crateDir)) {
      return outLib;
    }
  }

  const env = {
    ...process.env,
    MACOSX_DEPLOYMENT_TARGET: "13.0",
  };
  const builtLibs = [];
  for (const arch of targetArches) {
    const triple = tripleOf(arch);
    console.log(`[transport-rs] cargo build --release --target ${triple}`);
    execFileSync(
      "cargo",
      ["build", "--release", "--target", triple, "--manifest-path", join(crateDir, "Cargo.toml")],
      { stdio: "inherit", env },
    );
    const built = join(crateDir, "target", triple, "release", "liblinkshell_transport.a");
    if (!existsSync(built)) throw new Error(`Missing built Rust archive: ${built}`);
    builtLibs.push(built);
  }

  if (builtLibs.length === 1) {
    cpSync(builtLibs[0], outLib);
  } else {
    execFileSync("/usr/bin/lipo", ["-create", ...builtLibs, "-output", outLib], { stdio: "inherit" });
  }
  console.log(`[transport-rs] ready: ${outLib} (${existingArches(outLib).join(" + ")})`);
  return outLib;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  buildMacRustTransport();
}
