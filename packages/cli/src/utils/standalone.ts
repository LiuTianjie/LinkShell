import { existsSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join, dirname, resolve } from "node:path";

/** Only an entry point physically inside a complete app may claim app-managed updates. */
export function standaloneBundle(entry = process.argv[1] ?? ""): string | undefined {
  let path: string;
  try { path = realpathSync(entry); } catch { return undefined; }
  if (process.platform === "win32") {
    // root/runtime/cli/dist/cli/src/index.js; never trust an environment variable alone.
    const root = dirname(dirname(dirname(dirname(dirname(dirname(path))))));
    if (path.toLowerCase() !== join(root, "runtime/cli/dist/cli/src/index.js").toLowerCase()) return undefined;
    return existsSync(join(root, "standalone.json")) && existsSync(join(root, "runtime/node.exe")) && existsSync(join(root, "LinkShell.exe")) ? root : undefined;
  }
  const marker = ".app/Contents/Resources/runtime/cli/";
  const index = path.lastIndexOf(marker);
  if (index < 0) return undefined;
  const app = path.slice(0, index + 4);
  return existsSync(join(app, "Contents/Resources/standalone.json")) && existsSync(join(app, "Contents/MacOS/node")) ? app : undefined;
}

/** Reads the bundle version from `standalone.json` when available. */
export function standaloneVersion(bundlePath = standaloneBundle()): string | undefined {
  if (!bundlePath) return undefined;
  const manifest = process.platform === "win32"
    ? join(bundlePath, "standalone.json")
    : join(bundlePath, "Contents/Resources/standalone.json");
  try {
    const parsed = JSON.parse(readFileSync(manifest, "utf8")) as { cliVersion?: unknown; version?: unknown };
    if (typeof parsed.cliVersion === "string" && parsed.cliVersion.trim()) return parsed.cliVersion.trim();
    if (typeof parsed.version === "string" && parsed.version.trim()) return parsed.version.trim();
  } catch {}
  return undefined;
}

/** True when `bundlePath` is an installed macOS Applications standalone bundle (`/Applications` or `~/Applications`). */
export function isMacApplicationsBundle(bundlePath: string | undefined, userHome = homedir()): boolean {
  if (!bundlePath || !bundlePath.endsWith(".app")) return false;
  const normalized = resolve(bundlePath);
  const candidates = [
    "/Applications/LinkShell.app",
    resolve(join(userHome, "Applications/LinkShell.app")),
  ];
  return candidates.includes(normalized);
}
