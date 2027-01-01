#!/usr/bin/env node
// Builds the Rust ultra-low-latency transport static library (`liblinkshell_transport.a`)
// and links the Android JNI C bridge (`linkshell_transport_jni.c`) into
// `apps/client/modules/link-screen/android/src/main/jniLibs/<abi>/liblinkshell_transport_jni.so`
// for arm64-v8a, armeabi-v7a, and x86_64 using Android NDK 27+.

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const clientRoot = resolve(here, "..");
const repoRoot = resolve(clientRoot, "../..");
const crateDir = join(repoRoot, "packages/transport-rs");
const includeDir = join(crateDir, "include");
const androidModuleDir = join(clientRoot, "modules/link-screen/android");
const jniSource = join(androidModuleDir, "src/main/cpp/linkshell_transport_jni.c");
const jniLibsRoot = join(androidModuleDir, "src/main/jniLibs");

const ANDROID_API_LEVEL = 24;

const TARGETS = [
  {
    abi: "arm64-v8a",
    rustTriple: "aarch64-linux-android",
    clangTriple: "aarch64-linux-android",
    extraLibs: [],
  },
  {
    abi: "armeabi-v7a",
    rustTriple: "armv7-linux-androideabi",
    clangTriple: "armv7a-linux-androideabi",
    extraLibs: ["-latomic"],
  },
  {
    abi: "x86_64",
    rustTriple: "x86_64-linux-android",
    clangTriple: "x86_64-linux-android",
    extraLibs: [],
  },
];

function compareVersionsDesc(a, b) {
  const pa = a.split(".").map((n) => Number.parseInt(n, 10) || 0);
  const pb = b.split(".").map((n) => Number.parseInt(n, 10) || 0);
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    const diff = (pb[i] ?? 0) - (pa[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return b.localeCompare(a);
}

export function detectAndroidNdk() {
  const explicit = process.env.ANDROID_NDK_HOME || process.env.ANDROID_NDK_ROOT;
  if (explicit && existsSync(join(explicit, "toolchains/llvm/prebuilt"))) {
    return explicit;
  }
  const sdkRoot =
    process.env.ANDROID_HOME ||
    process.env.ANDROID_SDK_ROOT ||
    join(homedir(), "Library/Android/sdk");
  const ndkBase = join(sdkRoot, "ndk");
  if (!existsSync(ndkBase)) {
    throw new Error(
      `Android NDK not found. Set ANDROID_NDK_HOME or install an NDK under ${ndkBase}.`,
    );
  }
  const versions = readdirSync(ndkBase, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && existsSync(join(ndkBase, entry.name, "toolchains/llvm/prebuilt")))
    .map((entry) => entry.name)
    .sort(compareVersionsDesc);
  if (versions.length === 0) {
    throw new Error(`No valid Android NDK toolchains found under ${ndkBase}.`);
  }
  return join(ndkBase, versions[0]);
}

export function detectToolchainBin(ndkDir) {
  const prebuiltRoot = join(ndkDir, "toolchains/llvm/prebuilt");
  const candidates = ["darwin-arm64", "darwin-x86_64", "linux-x86_64", "linux-aarch64"];
  for (const tag of candidates) {
    const binDir = join(prebuiltRoot, tag, "bin");
    if (existsSync(binDir)) return binDir;
  }
  const entries = readdirSync(prebuiltRoot, { withFileTypes: true }).filter((e) => e.isDirectory());
  for (const entry of entries) {
    const binDir = join(prebuiltRoot, entry.name, "bin");
    if (existsSync(binDir)) return binDir;
  }
  throw new Error(`Could not locate LLVM prebuilt toolchain bin directory under ${prebuiltRoot}.`);
}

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

export function parseRequestedAbis(argv) {
  const arg = argv.find((a) => a.startsWith("--abis="));
  if (!arg) return TARGETS;
  const wanted = new Set(
    arg
      .slice("--abis=".length)
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
  );
  const filtered = TARGETS.filter((t) => wanted.has(t.abi));
  if (filtered.length === 0) {
    throw new Error(`No recognized ABIs in ${arg}. Valid values: ${TARGETS.map((t) => t.abi).join(", ")}`);
  }
  return filtered;
}

export function buildAndroidRustTransport({
  isForce = process.argv.includes("--force"),
  targets = parseRequestedAbis(process.argv.slice(2)),
} = {}) {
  if (!existsSync(jniSource)) {
    throw new Error(`Missing JNI C bridge source: ${jniSource}`);
  }
  const ndkDir = detectAndroidNdk();
  const toolchainBin = detectToolchainBin(ndkDir);
  const llvmAr = join(toolchainBin, "llvm-ar");
  const llvmStrip = join(toolchainBin, "llvm-strip");

  const sourceMtime = Math.max(newestMtimeMs(crateDir), statSync(jniSource).mtimeMs);
  const outputs = targets.map((t) => join(jniLibsRoot, t.abi, "liblinkshell_transport_jni.so"));
  if (!isForce && outputs.every((out) => existsSync(out) && statSync(out).mtimeMs >= sourceMtime)) {
    console.log(`[transport-android] up to date (${targets.map((t) => t.abi).join(", ")})`);
    return outputs;
  }

  console.log(`[transport-android] NDK: ${ndkDir}`);
  console.log(`[transport-android] Toolchain: ${toolchainBin}`);

  for (const target of targets) {
    const clang = join(toolchainBin, `${target.clangTriple}${ANDROID_API_LEVEL}-clang`);
    if (!existsSync(clang)) {
      throw new Error(`Missing NDK clang compiler: ${clang}`);
    }
    const tripleUpper = target.rustTriple.replace(/-/g, "_").toUpperCase();
    const tripleLower = target.rustTriple.replace(/-/g, "_");
    const cargoEnv = {
      ...process.env,
      ANDROID_NDK_HOME: ndkDir,
      [`CARGO_TARGET_${tripleUpper}_LINKER`]: clang,
      [`CARGO_TARGET_${tripleUpper}_AR`]: llvmAr,
      [`CC_${tripleLower}`]: clang,
      [`AR_${tripleLower}`]: llvmAr,
    };

    console.log(`[transport-android] cargo build --release --target ${target.rustTriple}`);
    execFileSync(
      "cargo",
      [
        "build",
        "--release",
        "--target",
        target.rustTriple,
        "--manifest-path",
        join(crateDir, "Cargo.toml"),
      ],
      { stdio: "inherit", env: cargoEnv },
    );

    const staticLib = join(crateDir, "target", target.rustTriple, "release", "liblinkshell_transport.a");
    if (!existsSync(staticLib)) {
      throw new Error(`Missing built Rust staticlib: ${staticLib}`);
    }

    const abiOutDir = join(jniLibsRoot, target.abi);
    mkdirSync(abiOutDir, { recursive: true });
    const outSo = join(abiOutDir, "liblinkshell_transport_jni.so");

    const clangArgs = [
      "-shared",
      "-fPIC",
      "-O2",
      "-Wall",
      "-Wextra",
      "-Werror",
      "-fvisibility=hidden",
      `-I${includeDir}`,
      jniSource,
      staticLib,
      "-Wl,--gc-sections",
      "-Wl,--exclude-libs,ALL",
      "-Wl,-z,max-page-size=16384",
      "-llog",
      "-lm",
      "-ldl",
      ...target.extraLibs,
      "-o",
      outSo,
    ];

    console.log(`[transport-android] linking ${target.abi}/liblinkshell_transport_jni.so`);
    execFileSync(clang, clangArgs, { stdio: "inherit", env: cargoEnv });

    if (existsSync(llvmStrip)) {
      execFileSync(llvmStrip, ["--strip-unneeded", outSo], { stdio: "inherit" });
    }
    const sizeKb = (statSync(outSo).size / 1024).toFixed(1);
    console.log(`[transport-android] ready: ${outSo} (${sizeKb} KB)`);
  }

  return outputs;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  buildAndroidRustTransport();
}
