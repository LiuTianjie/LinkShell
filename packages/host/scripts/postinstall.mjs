#!/usr/bin/env node
// Fix native executable permissions on macOS/Linux (node-pty spawn-helper + Linux screen engine)
import { chmodSync, existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);

try {
  const ptyPath = dirname(require.resolve("node-pty/package.json"));
  const candidates = [
    join(ptyPath, "prebuilds", "darwin-arm64", "spawn-helper"),
    join(ptyPath, "prebuilds", "darwin-x64", "spawn-helper"),
    join(ptyPath, "prebuilds", "linux-x64", "spawn-helper"),
    join(ptyPath, "prebuilds", "linux-arm64", "spawn-helper"),
  ];
  for (const p of candidates) {
    if (existsSync(p)) {
      chmodSync(p, 0o755);
    }
  }
} catch {
  // Silently ignore — not critical for install to succeed
}

if (process.platform === "linux") {
  for (const pkg of ["@linkshell/linux-x64/package.json", "@linkshell/linux-arm64/package.json"]) {
    try {
      const bin = join(dirname(require.resolve(pkg)), "bin", "linkshell-screen");
      if (existsSync(bin)) {
        chmodSync(bin, 0o755);
      }
    } catch {
      // Optional platform package may not be installed for the other arch.
    }
  }
}
