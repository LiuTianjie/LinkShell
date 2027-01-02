import { createHash } from "node:crypto";
import { accessSync, constants as fsConstants, lstatSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

/** macOS sun_path is 104 bytes including the terminator (mirrors packages/host/src/host.ts). */
const MAX_SOCKET_PATH = 100;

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

/** Resolves `<home>/run` using the same short-path fallback rule as `@linkshell/host`'s `hostPaths(home).runDir`. */
export function resolveHostRunDir(
  home: string,
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  uid: number | undefined = process.getuid?.(),
): string {
  let runDir = join(home, "run");
  if (platform !== "win32" && Buffer.byteLength(join(runDir, "codex.sock")) > MAX_SOCKET_PATH) {
    const tag = createHash("sha256").update(home).digest("hex").slice(0, 8);
    runDir =
      (platform === "linux" ? usableXdgRuntimeDir(env.XDG_RUNTIME_DIR, tag) : undefined) ??
      join("/tmp", `linkshell-${uid ?? "user"}-${tag}`);
  }
  return runDir;
}

/**
 * Physical filesystem identity (`dev:ino:mtimeMs`) of a standalone app bundle's manifest.
 * Detects when a user replaces `/Applications/LinkShell.app` (even with the same version) while
 * an old Host process from the trashed/unlinked bundle inode is still running.
 */
export function currentBundleStamp(bundlePath: string | undefined, platform: NodeJS.Platform = process.platform): string | undefined {
  if (!bundlePath) return undefined;
  const manifest =
    platform === "win32"
      ? join(bundlePath, "standalone.json")
      : join(bundlePath, "Contents", "Resources", "standalone.json");
  try {
    const stat = statSync(manifest, { bigint: true });
    if (!stat.isFile()) return undefined;
    if (stat.ino !== 0n) {
      return `${stat.dev.toString()}:${stat.ino.toString()}:${stat.mtimeNs.toString()}`;
    }
    return `0:0:${stat.mtimeNs.toString()}`;
  } catch {
    return undefined;
  }
}

/** Reads the bundle stamp recorded by a live Host PID in `<home>/host-launch.json`. */
export function readHostBundleStamp(home: string, pid: number): string | undefined {
  try {
    const saved = JSON.parse(readFileSync(join(home, "host-launch.json"), "utf8")) as {
      pid?: unknown;
      bundleStamp?: unknown;
    };
    return saved.pid === pid && typeof saved.bundleStamp === "string" && saved.bundleStamp
      ? saved.bundleStamp
      : undefined;
  } catch {
    return undefined;
  }
}

/** Reads the PID recorded in `<runDir>/host.lock` without modifying it. */
export function readHostLockPid(home: string): number | null {
  const candidates = new Set([join(resolveHostRunDir(home), "host.lock"), join(home, "run", "host.lock")]);
  for (const lockFile of candidates) {
    try {
      const raw = readFileSync(lockFile, "utf8").trim();
      if (!raw) continue;
      try {
        const parsed = JSON.parse(raw) as { pid?: unknown };
        if (typeof parsed.pid === "number" && Number.isSafeInteger(parsed.pid) && parsed.pid > 0) {
          return parsed.pid;
        }
      } catch {
        const num = Number(raw);
        if (Number.isSafeInteger(num) && num > 0) return num;
      }
    } catch {}
  }
  return null;
}
