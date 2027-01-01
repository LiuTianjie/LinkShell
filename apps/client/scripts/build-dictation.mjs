// Fetch only the pinned code, never a moving branch.
// Cache verified inputs across clean Expo prebuilds. The app downloads only the packs it needs.
import { createHash } from "node:crypto";
import { execFileSync, execFile } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { detectAndroidNdk, detectToolchainBin, parseRequestedAbis } from "./build-transport-android.mjs";

const layout = fileURLToPath(new URL("../modules/link-layout/", import.meta.url));
const root = join(layout, "asr");
const manifest = join(root, "upstream.json");
const { revision, files } = JSON.parse(readFileSync(manifest, "utf8"));
const assets = process.argv[2] === "ios" ? join(layout, "ios/Models") : join(root, "assets/LinkDictation");
const vendor = join(root, "vendor");
const sha = (data) => createHash("sha256").update(data).digest("hex");
const platform = process.argv[2];
if (!["ios", "android"].includes(platform)) throw Error("Expected ios or android");
const run = (cmd, args, env = process.env) => execFileSync(cmd, args, { stdio: "inherit", env, cwd: root });
function write(path, data) {
  const temp = path + "." + process.pid;
  writeFileSync(temp, data);
  renameSync(temp, path);
}
async function prepare(path) {
  const target = join(vendor, path);
  mkdirSync(dirname(target), { recursive: true });
  if (!existsSync(target) || sha(readFileSync(target)) !== files[path]) {
    const temp = target + "." + process.pid;
    try {
      console.log("[dictation] fetching", path);
      await promisify(execFile)("curl", ["-fsSL", "--retry", "3", "--max-time", "300", "-o", temp,
        "https://raw.githubusercontent.com/dkaraush/tinyasr/" + revision + "/" + path]);
      if (sha(readFileSync(temp)) !== files[path]) throw Error("Unexpected TinyASR content: " + path);
      renameSync(temp, target);
    } finally { rmSync(temp, { force: true }); }
  }
}
mkdirSync(assets, { recursive: true });
const todo = Object.keys(files);
await Promise.all(Array.from({ length: 6 }, async () => {
  while (todo.length) await prepare(todo.shift());
}));
const notice = "TinyASR · Telegram · https://github.com/dkaraush/tinyasr @ " + revision + "\n"
  + readFileSync(join(vendor, "LICENSE"), "utf8") + "\nSilero VAD\n" + readFileSync(join(root, "SILERO-LICENSE.txt"), "utf8");
const license = join(assets, "NOTICES.txt");
if (!existsSync(license) || readFileSync(license, "utf8") !== notice) write(license, notice);
const models = JSON.parse(readFileSync(join(root, "models.json"), "utf8"));
if (models.revision !== revision) throw Error("TinyASR code and model revisions differ");
const table = Object.entries(models.files).map(([name, f]) => {
  if (!/^[a-z0-9_.-]+$/.test(name) || !/^[a-f0-9]{64}$/.test(f.sha256) ||
    !/^[a-f0-9]{64}$/.test(f.installedSha256)) throw Error("Invalid model entry");
  return `    ("${name}", ${f.bytes}, "${f.sha256}", ${f.installedBytes}, "${f.installedSha256}"),`;
});
const generated = join(vendor, "models.rs");
const content = "&[\n" + table.join("\n") + "\n]\n";
if (!existsSync(generated) || readFileSync(generated, "utf8") !== content) write(generated, content);

function build(triple) {
  run("cargo", ["build", "--locked", "--release", "--target", triple],
    { ...process.env, CARGO_TARGET_ARMV7_LINUX_ANDROIDEABI_RUSTFLAGS: "-Ctarget-feature=+neon", IPHONEOS_DEPLOYMENT_TARGET: "16.4", CARGO_TARGET_DIR: join(root, "target") });
  return join(root, "target", triple, "release/liblink_dictation.a");
}
const headers = join(root, "include");
const fresh = (output, inputs) => existsSync(output) && inputs.every((p) => statSync(p).mtimeMs < statSync(output).mtimeMs);
const common = [fileURLToPath(import.meta.url), join(headers, "LinkDictation.h"), join(headers, "module.modulemap")];
if (platform === "ios") {
  // Hiding symbols in a relocatable object still leaves two Rust unwind
  // personalities in the executable alongside ObjC and C++. Give dictation
  // its own Mach-O image so each image has a single Rust runtime.
  const output = join(layout, "ios/Frameworks/LinkDictation.xcframework");
  const slices = [
    { sdk: "iphoneos", platform: "iPhoneOS", libs: [build("aarch64-apple-ios")] },
    { sdk: "iphonesimulator", platform: "iPhoneSimulator", libs: [build("aarch64-apple-ios-sim"), build("x86_64-apple-ios")] },
  ];
  const inputs = [...common, ...slices.flatMap(({ libs }) => libs)];
  if (!fresh(join(output, "Info.plist"), inputs)) {
    const stage = mkdtempSync(join(root, "target/dictation-ios-"));
    try {
      const symbols = join(stage, "exports");
      writeFileSync(symbols, ["new", "push", "asset", "text", "finish", "free"].map((name) => "_ls_dictation_" + name + "\n").join(""));
      const frameworks = [];
      for (const { sdk, platform, libs } of slices) {
        const dir = join(stage, sdk, "LinkDictation.framework");
        mkdirSync(join(dir, "Headers"), { recursive: true });
        mkdirSync(join(dir, "Modules"));
        copyFileSync(join(headers, "LinkDictation.h"), join(dir, "Headers/LinkDictation.h"));
        writeFileSync(join(dir, "Modules/module.modulemap"), "framework " + readFileSync(join(headers, "module.modulemap"), "utf8"));
        writeFileSync(join(dir, "Info.plist"), `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
  <key>CFBundleExecutable</key><string>LinkDictation</string>
  <key>CFBundleIdentifier</key><string>com.bd.linkshell.dictation</string>
  <key>CFBundleName</key><string>LinkDictation</string>
  <key>CFBundleInfoDictionaryVersion</key><string>6.0</string>
  <key>CFBundlePackageType</key><string>FMWK</string>
  <key>CFBundleShortVersionString</key><string>1.0</string>
  <key>CFBundleVersion</key><string>1</string>
  <key>MinimumOSVersion</key><string>16.4</string>
  <key>CFBundleSupportedPlatforms</key><array><string>${platform}</string></array>
</dict></plist>
`);
        const binary = join(dir, "LinkDictation");
        const parts = libs.map((lib, i) => {
          const arch = i === 0 ? "arm64" : "x86_64";
          const dest = libs.length === 1 ? binary : join(stage, arch);
          const target = arch + "-apple-ios16.4" + (sdk === "iphonesimulator" ? "-simulator" : "");
          run("xcrun", ["--sdk", sdk, "clang", "-target", target, "-dynamiclib",
            "-install_name", "@rpath/LinkDictation.framework/LinkDictation",
            "-Xlinker", "-exported_symbols_list", "-Xlinker", symbols,
            "-Xlinker", "-force_load", "-Xlinker", lib, "-Wl,-dead_strip", "-o", dest]);
          return dest;
        });
        if (parts.length > 1) run("lipo", ["-create", ...parts, "-output", binary]);
        frameworks.push("-framework", dir);
      }
      const next = join(stage, "LinkDictation.xcframework");
      run("xcrun", ["xcodebuild", "-create-xcframework", ...frameworks, "-output", next]);
      mkdirSync(dirname(output), { recursive: true });
      rmSync(output, { recursive: true, force: true });
      renameSync(next, output);
    } finally {
      rmSync(stage, { recursive: true, force: true });
    }
  }
} else {
  const bin = detectToolchainBin(detectAndroidNdk());
  const main = resolve(layout, "android/src/main");
  const jni = join(main, "cpp/dictation.c");
  for (const target of parseRequestedAbis(process.argv.slice(3))) {
    const lib = build(target.rustTriple);
    const output = join(main, "jniLibs", target.abi, "liblink_dictation.so");
    if (fresh(output, [...common, jni, lib])) continue;
    mkdirSync(dirname(output), { recursive: true });
    run(join(bin, target.clangTriple + "24-clang"), ["-shared", "-fPIC", "-O2", "-Wall", "-Werror",
      "-I" + headers, jni, lib, "-Wl,--gc-sections,--exclude-libs,ALL,-z,max-page-size=16384", "-s",
      "-llog", "-lm", "-ldl", ...target.extraLibs, "-o", output]);
  }
}
