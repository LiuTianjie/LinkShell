import { execFile } from "node:child_process";
import { readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";

const STORE_PACKAGES_KEY = "HKCU\\Software\\Classes\\Local Settings\\Software\\Microsoft\\Windows\\CurrentVersion\\AppModel\\Repository\\Packages";
const STORE_CODEX_PACKAGE = /^OpenAI\.Codex_/i;
const STORE_CODEX_SUBKEY = /\\OpenAI\.Codex_[^\\\r\n]*$/i;
const PACKAGE_ROOT_VALUE = /^\s*PackageRootFolder\s+REG_(?:EXPAND_)?SZ\s+(.+?)\s*$/im;

function envValue(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const target = name.toLowerCase();
  return Object.entries(env).find(([key]) => key.toLowerCase() === target)?.[1];
}

function existingFile(path: string): { command: string; modified: number } | undefined {
  try {
    const stat = statSync(path);
    return stat.isFile() ? { command: path, modified: stat.mtimeMs } : undefined;
  } catch {
    return undefined;
  }
}

function dedupeWindowsPaths(paths: readonly string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const path of paths) {
    const key = path.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(path);
  }
  return result;
}

/** Resolves the bundled CLI executable inside a Microsoft Store / MSIX Codex package root. */
export function windowsStoreCodexExecutables(packageRoots: readonly string[]): string[] {
  const found: { command: string; modified: number }[] = [];
  for (const root of packageRoots) {
    if (!root || !isAbsolute(root)) continue;
    for (const candidate of [join(root, "app", "resources", "codex.exe"), join(root, "resources", "codex.exe")]) {
      const entry = existingFile(candidate);
      if (entry) found.push(entry);
    }
  }
  return dedupeWindowsPaths(
    found
      .sort((a, b) => b.modified - a.modified || a.command.localeCompare(b.command))
      .map(entry => entry.command),
  );
}

/** Parses `reg query <AppModel\\Repository\\Packages>` output for OpenAI.Codex subkeys. */
export function parseWindowsAppModelCodexSubkeys(stdout: string): string[] {
  return stdout
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(line => STORE_CODEX_SUBKEY.test(line));
}

/** Parses `reg query <subkey> /v PackageRootFolder` output for the MSIX package install root. */
export function parsePackageRootFolder(stdout: string): string | undefined {
  const match = PACKAGE_ROOT_VALUE.exec(stdout);
  return match?.[1]?.trim() || undefined;
}

function queryRegistry(args: string[], env: NodeJS.ProcessEnv): Promise<string> {
  const systemRoot = envValue(env, "SystemRoot") || "C:\\Windows";
  const regExe = join(systemRoot, "System32", "reg.exe");
  return new Promise((resolve, reject) => {
    execFile(regExe, args, { env, windowsHide: true, timeout: 5_000, maxBuffer: 2 * 1024 * 1024 }, (error, stdout) => {
      if (error) reject(error);
      else resolve(String(stdout));
    });
  });
}

/**
 * Queries the current user's AppModel registry hive (readable without elevation) so Microsoft Store
 * installs under the restricted `Program Files\WindowsApps` folder are still discovered.
 */
export async function windowsStoreCodexCandidates(
  env: NodeJS.ProcessEnv = process.env,
  query: (args: string[], env: NodeJS.ProcessEnv) => Promise<string> = queryRegistry,
): Promise<string[]> {
  try {
    const listing = await query(["query", STORE_PACKAGES_KEY], env);
    const subkeys = parseWindowsAppModelCodexSubkeys(listing);
    if (subkeys.length === 0) return [];
    const roots = await Promise.all(
      subkeys.map(async subkey => {
        try {
          return parsePackageRootFolder(await query(["query", subkey, "/v", "PackageRootFolder"], env));
        } catch {
          return undefined;
        }
      }),
    );
    return windowsStoreCodexExecutables(roots.filter((root): root is string => Boolean(root)));
  } catch {
    return [];
  }
}

/** The Windows desktop apps keep their CLI outside PATH (LocalAppData cache and Microsoft Store WindowsApps). */
export function windowsDesktopCodexCandidates(env: NodeJS.ProcessEnv): string[] {
  const found: { command: string; modified: number }[] = [];

  const localAppData = envValue(env, "LocalAppData") || join(homedir(), "AppData", "Local");
  if (isAbsolute(localAppData)) {
    const root = join(localAppData, "OpenAI", "Codex", "bin");
    try {
      for (const entry of readdirSync(root, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const file = existingFile(join(root, entry.name, "codex.exe"));
        if (file) found.push(file);
      }
    } catch {
      // Directory absent or unreadable.
    }
  }

  // Direct WindowsApps scan works when readable (or in tests); standard users rely on windowsStoreCodexCandidates.
  const programFiles = envValue(env, "ProgramFiles");
  if (programFiles && isAbsolute(programFiles)) {
    const windowsApps = join(programFiles, "WindowsApps");
    try {
      for (const entry of readdirSync(windowsApps, { withFileTypes: true })) {
        if (!entry.isDirectory() || !STORE_CODEX_PACKAGE.test(entry.name)) continue;
        for (const candidate of [
          join(windowsApps, entry.name, "app", "resources", "codex.exe"),
          join(windowsApps, entry.name, "resources", "codex.exe"),
        ]) {
          const file = existingFile(candidate);
          if (file) found.push(file);
        }
      }
    } catch {
      // Restricted ACLs on C:\Program Files\WindowsApps are normal for non-elevated users.
    }
  }

  return dedupeWindowsPaths(
    found
      .sort((a, b) => b.modified - a.modified || a.command.localeCompare(b.command))
      .map(entry => entry.command),
  );
}

interface ParsedSemver {
  core: number[];
  prerelease: string[];
}

function parseSemver(raw: string): ParsedSemver | undefined {
  const cleaned = raw.trim().replace(/^v/i, "").split("+")[0] ?? "";
  const dash = cleaned.indexOf("-");
  const corePart = dash === -1 ? cleaned : cleaned.slice(0, dash);
  const prePart = dash === -1 ? "" : cleaned.slice(dash + 1);
  if (!/^\d+(?:\.\d+)*$/.test(corePart)) return undefined;
  const core = corePart.split(".").map(Number);
  const prerelease = prePart ? prePart.split(".").filter(Boolean) : [];
  return { core, prerelease };
}

/**
 * Compares two Codex CLI version strings using SemVer 2.0.0 ordering (e.g. `0.177.4` > `0.167.0-alpha.4.1`).
 * Returns positive if `a > b`, negative if `a < b`, and 0 when equal or incomparable.
 */
export function compareCodexVersions(a: string, b: string): number {
  const left = parseSemver(a);
  const right = parseSemver(b);
  if (!left && !right) return 0;
  if (!left) return -1;
  if (!right) return 1;

  const maxCore = Math.max(left.core.length, right.core.length);
  for (let i = 0; i < maxCore; i++) {
    const diff = (left.core[i] ?? 0) - (right.core[i] ?? 0);
    if (diff !== 0) return diff;
  }

  if (left.prerelease.length === 0 && right.prerelease.length === 0) return 0;
  if (left.prerelease.length === 0) return 1;
  if (right.prerelease.length === 0) return -1;

  const minPre = Math.min(left.prerelease.length, right.prerelease.length);
  for (let i = 0; i < minPre; i++) {
    const l = left.prerelease[i]!;
    const r = right.prerelease[i]!;
    if (l === r) continue;
    const lNum = /^\d+$/.test(l);
    const rNum = /^\d+$/.test(r);
    if (lNum && rNum) return Number(l) - Number(r);
    if (lNum) return -1;
    if (rNum) return 1;
    return l < r ? -1 : 1;
  }
  return left.prerelease.length - right.prerelease.length;
}

/** The Mac apps ship their own CLI; a host started from Finder may have no `codex` on PATH. */
export function macAppCodexCandidates(home = homedir()): string[] {
  return ["/Applications", join(home, "Applications")].flatMap(apps => [
    join(apps, "Codex.app/Contents/Resources/codex"),
    join(apps, "ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex"),
  ]).filter(command => {
    try {
      return statSync(command).isFile();
    } catch {
      return false;
    }
  });
}
