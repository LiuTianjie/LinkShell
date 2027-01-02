import { accessSync, constants, existsSync, lstatSync, realpathSync, statSync } from "node:fs";
import { delimiter, dirname, extname, isAbsolute, join } from "node:path";

export interface BinaryFingerprint {
  /** Resolved executable path (before dereferencing symlinks). */
  path?: string;
  /** Real path after dereferencing symlinks. */
  realPath?: string;
  /** Stable metadata fingerprint combining link/target path, inode, mtime, and size. */
  fingerprint?: string;
}

function readPathEnv(env: NodeJS.ProcessEnv): { key: string; value: string } {
  if (process.platform === "win32") {
    const entry = Object.entries(env).find(([key]) => key.toLowerCase() === "path");
    if (entry) return { key: entry[0], value: entry[1] ?? "" };
    return { key: "Path", value: "" };
  }
  return { key: "PATH", value: env.PATH ?? "" };
}

/**
 * Appends standard user-local install directories under `env.HOME` / `env.USERPROFILE`
 * that exist on disk now, so a long-running host can discover agents installed into a
 * directory created after startup (e.g. `~/.local/bin`, `~/.bun/bin`, `~/.opencode/bin`).
 * Only inspects `env`'s explicit home directory so isolated test environments stay untouched.
 */
export function envWithLiveUserPaths(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const home = process.platform === "win32" ? (env.USERPROFILE || env.HOME) : env.HOME;
  if (!home || !isAbsolute(home)) return env;
  const { key, value } = readPathEnv(env);
  const present = value.split(delimiter).filter(Boolean);
  const normalizedPresent = new Set(
    present.map((entry) => (process.platform === "win32" ? entry.trim().replace(/[\\/]+$/, "").toLowerCase() : entry)),
  );
  const candidates =
    process.platform === "win32"
      ? [
          join(home, ".local", "bin"),
          join(home, ".qoder", "bin"),
          join(home, ".trae", "bin"),
          join(home, ".kimi", "bin"),
          ...(env.LOCALAPPDATA ? [join(env.LOCALAPPDATA, "codebuddy", "bin")] : []),
        ]
      : [
          join(home, ".local/bin"),
          join(home, ".npm-global/bin"),
          join(home, ".bun/bin"),
          join(home, ".volta/bin"),
          join(home, "Library/pnpm"),
          join(home, ".local/share/pnpm"),
          join(home, ".fnm/aliases/default/bin"),
          join(home, ".local/share/mise/shims"),
          join(home, ".asdf/shims"),
          join(home, ".cargo/bin"),
          join(home, ".qoder/bin"),
          join(home, ".codebuddy/bin"),
          join(home, ".trae/bin"),
          join(home, ".kimi/bin"),
          join(home, ".opencode/bin"),
        ];
  const extras = candidates.filter((dir) => {
    const normalized = process.platform === "win32" ? dir.trim().replace(/[\\/]+$/, "").toLowerCase() : dir;
    return !normalizedPresent.has(normalized) && existsSync(dir);
  });
  if (extras.length === 0) return env;
  return { ...env, [key]: [...present, ...extras].join(delimiter) };
}

/** Whether a file can be run. Windows has no execute bit, so there the file only has to exist. */
export function isExecutable(filePath: string): boolean {
  try {
    accessSync(filePath, process.platform === "win32" ? constants.F_OK : constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** Resolves a command name or explicit path to the first runnable file on PATH. */
function resolveCommandPath(command: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  if (!command) return undefined;
  const hasPathSep = command.includes("/") || (process.platform === "win32" && command.includes("\\"));
  const { value: pathValue } = readPathEnv(env);
  const extensions =
    process.platform === "win32" && !extname(command)
      ? (env.PATHEXT || ".COM;.EXE;.BAT;.CMD").split(";").filter(Boolean)
      : [""];
  const dirs = hasPathSep || isAbsolute(command) ? [dirname(command)] : pathValue.split(delimiter);
  for (const dir of dirs) {
    if (!dir) continue;
    for (const extension of extensions) {
      const candidate = (hasPathSep || isAbsolute(command) ? command : join(dir, command)) + extension;
      try {
        if (process.platform !== "win32") accessSync(candidate, constants.X_OK);
        if (!statSync(candidate).isFile()) continue;
        return candidate;
      } catch {
        // Keep searching PATH.
      }
    }
  }
  return undefined;
}

/**
 * Lightweight filesystem fingerprint for a CLI executable (microsecond-level `stat` only,
 * zero subprocesses). Detects binary replacement, symlink retargeting, and PATH shadowing.
 */
export function binaryFingerprint(command: string, env: NodeJS.ProcessEnv = process.env): BinaryFingerprint {
  const resolved = resolveCommandPath(command, env);
  if (!resolved) return {};
  let realPath = resolved;
  try {
    realPath = realpathSync(resolved);
  } catch {
    // Keep resolved path when realpath fails.
  }
  try {
    const targetStat = statSync(realPath);
    let linkPart = "";
    try {
      const linkStat = lstatSync(resolved);
      linkPart = `${linkStat.dev}:${linkStat.ino}:${linkStat.mtimeMs}:${linkStat.size}`;
    } catch {
      // Ignore lstat failure if target stat succeeded.
    }
    return {
      path: resolved,
      realPath,
      fingerprint: `${resolved}|${realPath}|${linkPart}|${targetStat.dev}:${targetStat.ino}:${targetStat.mtimeMs}:${targetStat.size}`,
    };
  } catch {
    return { path: resolved, realPath };
  }
}

/** Computes a fast combined filesystem signature across an ordered list of candidate commands. */
export function candidateSignature(commands: readonly string[], env: NodeJS.ProcessEnv = process.env): string {
  return commands.map((cmd) => `${cmd}=${binaryFingerprint(cmd, env).fingerprint ?? "missing"}`).join("\n");
}

/**
 * Whether a background re-check should run the agent's version command. The
 * signature already sees a binary installed, replaced, retargeted or shadowed
 * on PATH, so running the command again on a timer only learns what it saw: it
 * runs then when the signature changed, or when a binary is there and the last
 * run gave no version (a slow or failed first probe).
 */
export function installRecheckDue(signature: string | undefined, previous: string | undefined, installed: boolean): boolean {
  if (signature === undefined) return false;
  if (signature !== previous) return true;
  return !installed && signature.split("\n").some((line) => !line.endsWith("=missing"));
}
