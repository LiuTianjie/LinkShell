#!/usr/bin/env node
// Builds the Rust ultra-low-latency transport (`packages/transport-rs`) into an iOS static
// `.framework` XCFramework (`ios-arm64` + universal `ios-arm64_x86_64-simulator`) at
// `apps/client/modules/link-screen/ios/Frameworks/LinkShellTransport.xcframework`.

import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const clientRoot = resolve(here, "..");
const repoRoot = resolve(clientRoot, "../..");
const crateDir = join(repoRoot, "packages/transport-rs");
const srcHeader = join(crateDir, "include/linkshell_transport.h");
const frameworksDir = join(clientRoot, "modules/link-screen/ios/Frameworks");
const outXcframework = join(frameworksDir, "LinkShellTransport.xcframework");

const DEVICE_TRIPLE = "aarch64-apple-ios";
const SIM_TRIPLES = ["aarch64-apple-ios-sim", "x86_64-apple-ios"];
const MIN_IOS_VERSION = "16.4";

const force = process.argv.includes("--force");
const simOnly = process.argv.includes("--sim-only");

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
    return execFileSync("/usr/bin/lipo", ["-archs", file], { encoding: "utf8" }).trim().split(/\s+/).filter(Boolean);
  } catch {
    return [];
  }
}

function infoPlist(platformName) {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleDevelopmentRegion</key>
  <string>en</string>
  <key>CFBundleExecutable</key>
  <string>LinkShellTransport</string>
  <key>CFBundleIdentifier</key>
  <string>com.bd.linkshell.transport</string>
  <key>CFBundleInfoDictionaryVersion</key>
  <string>6.0</string>
  <key>CFBundleName</key>
  <string>LinkShellTransport</string>
  <key>CFBundlePackageType</key>
  <string>FMWK</string>
  <key>CFBundleShortVersionString</key>
  <string>1.0</string>
  <key>CFBundleSupportedPlatforms</key>
  <array>
    <string>${platformName}</string>
  </array>
  <key>CFBundleVersion</key>
  <string>1</string>
  <key>MinimumOSVersion</key>
  <string>${MIN_IOS_VERSION}</string>
</dict>
</plist>
`;
}

const MODULE_MAP = `framework module LinkShellTransport {
  umbrella header "linkshell_transport.h"
  export *
  module * { export * }
}
`;

function createStaticFrameworkBundle(bundleDir, archivePath, platformName) {
  const headersDir = join(bundleDir, "Headers");
  const modulesDir = join(bundleDir, "Modules");
  mkdirSync(headersDir, { recursive: true });
  mkdirSync(modulesDir, { recursive: true });
  cpSync(archivePath, join(bundleDir, "LinkShellTransport"));
  cpSync(srcHeader, join(headersDir, "linkshell_transport.h"));
  writeFileSync(join(modulesDir, "module.modulemap"), MODULE_MAP);
  writeFileSync(join(bundleDir, "Info.plist"), infoPlist(platformName));
}

function isUpToDate(onlySim) {
  const plist = join(outXcframework, "Info.plist");
  if (!existsSync(plist)) return false;
  const srcNewest = Math.max(newestMtimeMs(crateDir), statSync(fileURLToPath(import.meta.url)).mtimeMs);
  if (statSync(plist).mtimeMs < srcNewest) return false;
  if (!onlySim) {
    const devBin = join(outXcframework, "ios-arm64/LinkShellTransport.framework/LinkShellTransport");
    if (!existingArches(devBin).includes("arm64")) return false;
  }
  const simBin = join(outXcframework, "ios-arm64_x86_64-simulator/LinkShellTransport.framework/LinkShellTransport");
  const simArches = existingArches(simBin);
  if (onlySim) {
    const hostArch = process.arch === "arm64" ? "arm64" : "x86_64";
    const singleSimBin = join(outXcframework, `ios-${hostArch}-simulator/LinkShellTransport.framework/LinkShellTransport`);
    return simArches.includes(hostArch) || existingArches(singleSimBin).includes(hostArch);
  }
  return simArches.includes("arm64") && simArches.includes("x86_64");
}

function cargoBuild(triple, env) {
  console.log(`[transport-rs/ios] cargo build --release --target ${triple}`);
  execFileSync(
    "cargo",
    ["build", "--release", "--target", triple, "--manifest-path", join(crateDir, "Cargo.toml")],
    { stdio: "inherit", env },
  );
  const built = join(crateDir, "target", triple, "release", "liblinkshell_transport.a");
  if (!existsSync(built)) throw new Error(`Missing built Rust archive: ${built}`);
  return built;
}

export function buildIosRustTransport({ isForce = force, isSimOnly = simOnly } = {}) {
  if (!existsSync(srcHeader)) {
    throw new Error(`Missing Rust transport header: ${srcHeader}`);
  }
  if (!isForce && isUpToDate(isSimOnly)) {
    console.log(`[transport-rs/ios] up to date: ${outXcframework}`);
    return outXcframework;
  }

  const env = {
    ...process.env,
    IPHONEOS_DEPLOYMENT_TARGET: MIN_IOS_VERSION,
  };

  const stage = mkdtempSync(join(tmpdir(), "linkshell-transport-ios-"));
  try {
    const frameworkArgs = [];

    if (!isSimOnly) {
      const deviceLib = cargoBuild(DEVICE_TRIPLE, env);
      const deviceFramework = join(stage, "device/LinkShellTransport.framework");
      createStaticFrameworkBundle(deviceFramework, deviceLib, "iPhoneOS");
      frameworkArgs.push("-framework", deviceFramework);
    }

    const hostSimTriple = process.arch === "arm64" ? "aarch64-apple-ios-sim" : "x86_64-apple-ios";
    const simTriples = isSimOnly ? [hostSimTriple] : SIM_TRIPLES;
    const simLibs = simTriples.map((triple) => cargoBuild(triple, env));
    const simFatLib = join(stage, "liblinkshell_transport_sim.a");
    if (simLibs.length === 1) {
      cpSync(simLibs[0], simFatLib);
    } else {
      execFileSync("/usr/bin/lipo", ["-create", ...simLibs, "-output", simFatLib], { stdio: "inherit" });
    }
    const simFramework = join(stage, "simulator/LinkShellTransport.framework");
    createStaticFrameworkBundle(simFramework, simFatLib, "iPhoneSimulator");
    frameworkArgs.push("-framework", simFramework);

    mkdirSync(frameworksDir, { recursive: true });
    rmSync(outXcframework, { recursive: true, force: true });
    console.log(`[transport-rs/ios] xcodebuild -create-xcframework -> ${outXcframework}`);
    execFileSync(
      "xcodebuild",
      ["-create-xcframework", ...frameworkArgs, "-output", outXcframework],
      { stdio: "inherit" },
    );
    console.log(`[transport-rs/ios] ready: ${outXcframework}`);
    return outXcframework;
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  buildIosRustTransport();
}
