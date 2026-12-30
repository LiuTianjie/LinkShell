import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { resolveLoginShellEnv, withoutClaudeSession } from "../shell-env.js";

/** Fast metadata stamp including inode so atomic writes (e.g. CC Switch) within 1ms still change the stamp. */
export function configFileStamp(path: string): string {
  try {
    const info = statSync(path);
    return `${Math.trunc(info.mtimeMs)}:${info.size}:${info.ino}`;
  } catch {
    return "-";
  }
}

export function resolveHome(env: NodeJS.ProcessEnv = process.env): string {
  return env.HOME || env.USERPROFILE || homedir();
}

export function codexHomeDir(env: NodeJS.ProcessEnv = process.env): string {
  return env.CODEX_HOME || join(resolveHome(env), ".codex");
}

/**
 * Extracts `model_catalog_json = "..."` from Codex's `config.toml` when configured,
 * so custom provider model catalogs trigger a reload on change.
 */
export function parseCodexModelCatalogPath(configTomlPath: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  let content: string;
  try {
    const info = statSync(configTomlPath);
    if (info.size > 512 * 1024) return undefined;
    content = readFileSync(configTomlPath, "utf8");
  } catch {
    return undefined;
  }
  const match = /^\s*model_catalog_json\s*=\s*(?:"([^"\r\n]+)"|'([^'\r\n]+)')/m.exec(content);
  const raw = (match?.[1] ?? match?.[2])?.trim();
  if (!raw) return undefined;
  const home = resolveHome(env);
  if (raw === "~" || raw.startsWith("~/")) {
    return join(home, raw.slice(2));
  }
  return isAbsolute(raw) ? raw : resolve(codexHomeDir(env), raw);
}

/** Standard POSIX shell profile files where users export provider base URLs and API keys. */
export function shellProfilePaths(env: NodeJS.ProcessEnv = process.env): string[] {
  if (process.platform === "win32") return [];
  const home = resolveHome(env);
  return [
    join(home, ".zshrc"),
    join(home, ".zshenv"),
    join(home, ".zprofile"),
    join(home, ".bashrc"),
    join(home, ".bash_profile"),
    join(home, ".profile"),
  ];
}

export function shellProfileFingerprint(env: NodeJS.ProcessEnv = process.env): string {
  const paths = shellProfilePaths(env);
  if (paths.length === 0) return "";
  return paths.map(configFileStamp).join("|");
}

/**
 * Fingerprint of Codex's provider, auth, custom model catalog, and shell environment files.
 * Covers CC Switch, manual `~/.codex/config.toml` / `auth.json` edits, project `.codex/config.toml`,
 * and custom `model_catalog_json` files.
 */
export function codexConfigFingerprint(env: NodeJS.ProcessEnv = process.env, cwd?: string): string {
  const codexHome = codexHomeDir(env);
  const configToml = join(codexHome, "config.toml");
  const authJson = join(codexHome, "auth.json");
  const catalogPath = parseCodexModelCatalogPath(configToml, env);
  const parts = [
    configFileStamp(configToml),
    configFileStamp(authJson),
    catalogPath ? `${catalogPath}=${configFileStamp(catalogPath)}` : "-",
    cwd ? configFileStamp(join(cwd, ".codex", "config.toml")) : "-",
    shellProfileFingerprint(env),
  ];
  return parts.join("|");
}

function xdgConfigHome(env: NodeJS.ProcessEnv): string {
  return env.XDG_CONFIG_HOME || join(resolveHome(env), ".config");
}

function xdgDataHome(env: NodeJS.ProcessEnv): string {
  return env.XDG_DATA_HOME || join(resolveHome(env), ".local", "share");
}

/**
 * Known provider/model configuration files per ACP agent (aligned with official CLIs and CC Switch).
 */
export function acpAgentConfigPaths(agentId: string, env: NodeJS.ProcessEnv = process.env, cwd?: string): string[] {
  const home = resolveHome(env);
  const xdgConfig = xdgConfigHome(env);
  const xdgData = xdgDataHome(env);
  const id = agentId.trim().toLowerCase();
  const paths: string[] = [];

  switch (id) {
    case "gemini":
      paths.push(
        join(home, ".gemini", ".env"),
        join(home, ".gemini", "settings.json"),
        join(home, ".gemini", "oauth_creds.json"),
      );
      if (cwd) paths.push(join(cwd, ".gemini", "settings.json"), join(cwd, ".gemini", ".env"));
      break;
    case "opencode":
      paths.push(
        join(xdgConfig, "opencode", "opencode.json"),
        join(xdgConfig, "opencode", "opencode.jsonc"),
        join(xdgData, "opencode", "auth.json"),
        join(home, ".opencode", "config.json"),
      );
      if (cwd) paths.push(join(cwd, "opencode.json"), join(cwd, "opencode.jsonc"));
      break;
    case "kimi":
      paths.push(
        join(home, ".kimi", "config.toml"),
        join(home, ".kimi", "kimi.json"),
        join(xdgConfig, "kimi", "config.toml"),
      );
      break;
    case "qwen":
      paths.push(
        join(home, ".qwen", "settings.json"),
        join(home, ".qwen", ".env"),
      );
      if (cwd) paths.push(join(cwd, ".qwen", "settings.json"), join(cwd, ".qwen", ".env"));
      break;
    case "cline":
      paths.push(
        join(home, ".cline", "data", "globalState.json"),
        join(home, ".cline", "settings.json"),
        join(xdgConfig, "cline", "settings.json"),
      );
      break;
    case "kilo":
      paths.push(
        join(xdgConfig, "kilo", "kilo.json"),
        join(home, ".kilo", "config.json"),
        join(home, ".kilocode", "settings.json"),
      );
      break;
    case "cursor":
      paths.push(
        join(home, ".cursor", "cli-config.json"),
        join(home, ".cursor", "settings.json"),
      );
      break;
    case "deepseek":
      paths.push(
        join(home, ".deepseek", "config.toml"),
        join(home, ".dsh", "config.toml"),
        join(xdgConfig, "dsh", "config.toml"),
      );
      break;
    case "copilot":
      paths.push(
        join(home, ".copilot", "config.json"),
        join(xdgConfig, "github-copilot", "hosts.json"),
      );
      break;
    case "grok":
      paths.push(
        join(home, ".grok", "user-settings.json"),
        join(home, ".grok", "config.json"),
      );
      break;
    default:
      paths.push(
        join(home, `.${id}`, "config.toml"),
        join(home, `.${id}`, "config.json"),
        join(home, `.${id}`, "settings.json"),
        join(home, `.${id}`, ".env"),
        join(xdgConfig, id, "config.json"),
        join(xdgConfig, id, "config.toml"),
        join(xdgConfig, id, "settings.json"),
      );
      break;
  }

  return paths;
}

export function acpConfigFingerprint(agentId: string, env: NodeJS.ProcessEnv = process.env, cwd?: string): string {
  const agentFiles = acpAgentConfigPaths(agentId, env, cwd).map(configFileStamp);
  return [...agentFiles, shellProfileFingerprint(env)].join("|");
}

let shellRefreshStamp = "";
let shellRefreshInFlight: Promise<NodeJS.ProcessEnv | undefined> | undefined;
let cachedShellEnv: NodeJS.ProcessEnv | undefined;

/**
 * Re-reads the user's login shell environment once when shell rc files changed after host startup.
 * Single-flight shared across drivers; returns undefined on Windows or when a synthetic/isolated
 * `HOME` (e.g. unit tests) is used so tests never invoke the user's real shell.
 */
export async function refreshLoginShellEnvOnChange(
  baseEnv: NodeJS.ProcessEnv,
  previousShellStamp: string | undefined,
  log?: (message: string) => void,
): Promise<{ stamp: string; env?: NodeJS.ProcessEnv }> {
  const currentStamp = shellProfileFingerprint(baseEnv);
  if (
    process.platform === "win32" ||
    !previousShellStamp ||
    currentStamp === previousShellStamp
  ) {
    return { stamp: currentStamp };
  }
  // Only run the real login shell when HOME matches the OS user's actual home directory.
  if (baseEnv.HOME && resolve(baseEnv.HOME) !== resolve(homedir())) {
    return { stamp: currentStamp };
  }
  if (shellRefreshStamp === currentStamp && cachedShellEnv) {
    return { stamp: currentStamp, env: cachedShellEnv };
  }
  if (!shellRefreshInFlight) {
    const targetStamp = currentStamp;
    shellRefreshInFlight = resolveLoginShellEnv(3_500, log)
      .then((fresh) => {
        const cleaned = withoutClaudeSession(fresh);
        shellRefreshStamp = targetStamp;
        cachedShellEnv = cleaned;
        return cleaned;
      })
      .catch(() => undefined)
      .finally(() => {
        shellRefreshInFlight = undefined;
      });
  }
  const env = await shellRefreshInFlight;
  return { stamp: currentStamp, ...(env ? { env } : {}) };
}

/** Short deterministic epoch hash for client-side invalidation of remembered models after provider switches. */
export function configEpochHash(fingerprint: string): string {
  return createHash("sha256").update(fingerprint).digest("hex").slice(0, 12);
}

/**
 * Merges a freshly resolved login-shell environment with driver base env:
 * deleted provider variables from shell rc files stay deleted, while LinkShell-injected
 * overrides (`LINKSHELL_*`, explicit `CODEX_HOME` / `CLAUDE_CONFIG_DIR`) are preserved.
 */
export function mergeRefreshedShellEnv(
  baseEnv: NodeJS.ProcessEnv,
  refreshedEnv: NodeJS.ProcessEnv | undefined,
): NodeJS.ProcessEnv {
  if (!refreshedEnv) return baseEnv;
  const merged: NodeJS.ProcessEnv = { ...refreshedEnv };
  for (const [key, value] of Object.entries(baseEnv)) {
    if (value === undefined) continue;
    if (
      key.startsWith("LINKSHELL_") ||
      ((key === "CODEX_HOME" || key === "CLAUDE_CONFIG_DIR") && !(key in merged))
    ) {
      merged[key] = value;
    }
  }
  return merged;
}
