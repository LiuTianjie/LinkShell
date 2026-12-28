#!/usr/bin/env node
// Builds the universal (arm64 + x86_64) CoreAudio HAL AudioServerPlugIn bundle
// `LinkShellMic.driver` from `apps/mac/Driver/LinkShellMic/LinkShellMicDriver.cpp`.

import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const macRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const DRIVER_BUNDLE_ID = "com.bd.linkshell.mic.driver";
const FACTORY_UUID = "7B3D2C10-5E6A-4D2B-9A47-9D2C4F81A201";
const AUDIO_SERVER_PLUGIN_TYPE_UUID = "443ABAB8-E7B3-491A-B985-BEB9187030DB";
const MINIMUM_SYSTEM = "13.0";
const ARCHES = ["arm64", "x86_64"];

const run = (command, args) => {
  const isCodesignTs = command === "/usr/bin/codesign" && args.includes("--timestamp");
  const maxAttempts = isCodesignTs ? 6 : 1;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      return execFileSync(command, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    } catch (err) {
      if (attempt >= maxAttempts) throw err;
      const delayMs = attempt * 1500;
      console.warn(`[build-mic-driver] codesign --timestamp failed (attempt ${attempt}/${maxAttempts}), retrying in ${delayMs}ms...`);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delayMs);
    }
  }
};

export function buildMicDriver({ outDir, version, signArgs }) {
  const source = join(macRoot, "Driver/LinkShellMic/LinkShellMicDriver.cpp");
  const driverBundle = join(outDir, "LinkShellMic.driver");
  const contentsDir = join(driverBundle, "Contents");
  const macosDir = join(contentsDir, "MacOS");
  const work = mkdtempSync(join(tmpdir(), "linkshell-mic-driver-"));

  try {
    const slices = [];
    for (const arch of ARCHES) {
      const slice = join(work, `LinkShellMic.${arch}`);
      run("/usr/bin/clang++", [
        "-std=c++17",
        "-O2",
        "-Wall",
        "-Wextra",
        "-Werror",
        "-fvisibility=hidden",
        "-bundle",
        "-arch",
        arch,
        `-mmacosx-version-min=${MINIMUM_SYSTEM}`,
        source,
        "-framework",
        "CoreAudio",
        "-framework",
        "CoreFoundation",
        "-o",
        slice,
      ]);
      slices.push(slice);
    }

    rmSync(driverBundle, { recursive: true, force: true });
    mkdirSync(macosDir, { recursive: true });
    const binary = join(macosDir, "LinkShellMic");
    run("/usr/bin/lipo", ["-create", ...slices, "-output", binary]);
    chmodSync(binary, 0o755);

    writeFileSync(
      join(contentsDir, "Info.plist"),
      `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleDevelopmentRegion</key><string>en</string>
  <key>CFBundleExecutable</key><string>LinkShellMic</string>
  <key>CFBundleIdentifier</key><string>${DRIVER_BUNDLE_ID}</string>
  <key>CFBundleInfoDictionaryVersion</key><string>6.0</string>
  <key>CFBundleName</key><string>LinkShellMic</string>
  <key>CFBundlePackageType</key><string>BNDL</string>
  <key>CFBundleShortVersionString</key><string>${version}</string>
  <key>CFBundleSignature</key><string>BNDL</string>
  <key>CFBundleSupportedPlatforms</key>
  <array><string>MacOSX</string></array>
  <key>CFBundleVersion</key><string>${version}</string>
  <key>LSMinimumSystemVersion</key><string>${MINIMUM_SYSTEM}</string>
  <key>CFPlugInFactories</key>
  <dict>
    <key>${FACTORY_UUID}</key><string>LinkShellMicPlugInFactory</string>
  </dict>
  <key>CFPlugInTypes</key>
  <dict>
    <key>${AUDIO_SERVER_PLUGIN_TYPE_UUID}</key>
    <array><string>${FACTORY_UUID}</string></array>
  </dict>
</dict>
</plist>
`,
    );

    if (signArgs && signArgs.length > 0) {
      run("/usr/bin/codesign", [...signArgs, "--identifier", DRIVER_BUNDLE_ID, driverBundle]);
    }
    return driverBundle;
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const outIdx = process.argv.indexOf("--out");
  const outDir = outIdx >= 0 ? resolve(process.argv[outIdx + 1]) : join(macRoot, "build");
  mkdirSync(outDir, { recursive: true });
  const version = "1.0.0";
  const built = buildMicDriver({ outDir, version, signArgs: ["--force", "--sign", "-"] });
  console.log(`[build-mic-driver] built ${built}`);
}
