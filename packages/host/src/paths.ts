import { accessSync, constants as fsConstants, lstatSync } from "node:fs";
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import { windowsPipe } from "./local-transport.js";

// Kept apart from host.ts so a CLI command (the desktop sidecar first) can find the host without loading it.

/** macOS sun_path is 104 bytes including the terminator. */
const MAX_SOCKET_PATH = 100;

export interface HostPaths {
  home: string;
  runDir: string;
  hostSocket: string;
  codexSocket: string;
  database: string;
}

/** `~/.linkshell`, or `$LINKSHELL_HOME` (tests, multiple instances). */
export function defaultHome(): string {
  return process.env.LINKSHELL_HOME || join(homedir(), ".linkshell");
}

function usableXdgRuntimeDir(xdg: string | undefined, tag: string): string | undefined {
  const trimmed = xdg?.trim();
  if (!trimmed) return undefined;
  try {
    const stat = lstatSync(trimmed);
    if (stat.isSymbolicLink() || !stat.isDirectory()) return undefined;
    accessSync(trimmed, fsConstants.W_OK);
  } catch {
    return undefined;
  }
  const candidate = join(trimmed, `linkshell-${tag}`);
  return Buffer.byteLength(join(candidate, "codex.sock")) <= MAX_SOCKET_PATH ? candidate : undefined;
}

export function hostPaths(
  home = defaultHome(),
  options?: { platform?: NodeJS.Platform; env?: NodeJS.ProcessEnv; uid?: number },
): HostPaths {
  const targetPlatform = options?.platform ?? process.platform;
  const targetEnv = options?.env ?? process.env;
  const uid = options?.uid ?? process.getuid?.();
  let runDir = join(home, "run");
  if (targetPlatform !== "win32" && Buffer.byteLength(join(runDir, "codex.sock")) > MAX_SOCKET_PATH) {
    // Very long home directories: on Linux prefer `$XDG_RUNTIME_DIR` (survives systemd-tmpfiles-clean)
    // before falling back to `/tmp`, using one short user-scoped directory per home.
    const tag = createHash("sha256").update(home).digest("hex").slice(0, 8);
    runDir =
      (targetPlatform === "linux" ? usableXdgRuntimeDir(targetEnv.XDG_RUNTIME_DIR, tag) : undefined) ??
      join("/tmp", `linkshell-${uid ?? "user"}-${tag}`);
  }
  return {
    home,
    runDir,
    hostSocket: targetPlatform === "win32" ? windowsPipe(home, "host") : join(runDir, "host.sock"),
    codexSocket: targetPlatform === "win32" ? windowsPipe(home, "codex") : join(runDir, "codex.sock"),
    database: join(home, "state.db"),
  };
}
