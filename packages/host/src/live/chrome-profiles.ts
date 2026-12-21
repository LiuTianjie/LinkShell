import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export interface ChromeProfileInfo {
  /** Directory name under Chrome's user data dir (e.g. "Default", "Profile 3"). */
  directory: string;
  /** Profile display name configured in Chrome (e.g. "Kiro", "山"). */
  name: string;
  /** Optional Google account display name (e.g. "西天", "灵山"). Never includes email/tokens. */
  gaiaName?: string;
  /** Optional shortcut name if set by Chrome. */
  shortcutName?: string;
  /** Optional given name. */
  gaiaGivenName?: string;
}

const DEFAULT_MAC_CHROME_LOCAL_STATE = () =>
  join(homedir(), "Library", "Application Support", "Google", "Chrome", "Local State");

function cleanProfileField(raw: unknown): string {
  if (typeof raw !== "string") return "";
  const trimmed = raw.replace(/[\r\n\t]+/g, " ").trim();
  // Defensive privacy filter: never surface email addresses or token-like strings.
  if (!trimmed || trimmed.includes("@")) return "";
  return trimmed.slice(0, 64);
}

/**
 * Safely reads local Chrome profile directory keys and non-sensitive display names from
 * Chrome's `Local State` JSON (`profile.info_cache`). Emails, GAIA IDs, and tokens are never read.
 */
export function listChromeProfiles(localStatePath = DEFAULT_MAC_CHROME_LOCAL_STATE()): ChromeProfileInfo[] {
  try {
    if (!existsSync(localStatePath)) return [];
    const parsed = JSON.parse(readFileSync(localStatePath, "utf8")) as {
      profile?: {
        info_cache?: Record<
          string,
          {
            name?: unknown;
            gaia_name?: unknown;
            shortcut_name?: unknown;
            gaia_given_name?: unknown;
          }
        >;
      };
    };
    const cache = parsed?.profile?.info_cache;
    if (!cache || typeof cache !== "object") return [];
    const out: ChromeProfileInfo[] = [];
    for (const [directory, meta] of Object.entries(cache)) {
      if (!directory || !meta || typeof meta !== "object") continue;
      // Reject directory traversal / weird flag characters strictly.
      if (!/^[A-Za-z0-9._ -]{1,64}$/.test(directory) || directory.startsWith("-")) continue;
      const name = cleanProfileField(meta.name) || directory;
      const gaiaName = cleanProfileField(meta.gaia_name) || undefined;
      const shortcutName = cleanProfileField(meta.shortcut_name) || undefined;
      const gaiaGivenName = cleanProfileField(meta.gaia_given_name) || undefined;
      out.push({
        directory,
        name,
        ...(gaiaName && gaiaName !== name ? { gaiaName } : {}),
        ...(shortcutName && shortcutName !== name ? { shortcutName } : {}),
        ...(gaiaGivenName && gaiaGivenName !== name && gaiaGivenName !== gaiaName ? { gaiaGivenName } : {}),
      });
    }
    return out.sort((a, b) => {
      if (a.directory === "Default") return -1;
      if (b.directory === "Default") return 1;
      return a.directory.localeCompare(b.directory, undefined, { numeric: true });
    });
  } catch {
    return [];
  }
}

export function formatChromeProfileLabel(profile: ChromeProfileInfo): string {
  if (profile.gaiaName && profile.gaiaName !== profile.name) {
    return `${profile.name}(${profile.gaiaName})`;
  }
  return profile.name;
}

function normalizeProfileQuery(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/(?:那个|这个|的)?(?:账号|账户|资料|配置|档案|分身|小号|profile|account)+$/gi, "")
    .replace(/[\s"'「」『』《》【】()（）·_-]+/g, "");
}

/**
 * Matches a spoken/requested Chrome profile name (e.g. `"西天"`, `"Kiro"`, `"灵山"`, `"Default"`, `"Profile 3"`)
 * against Chrome's `Local State` profile cache. Returns `undefined` if ambiguous or missing.
 */
export function resolveChromeProfile(
  query: string,
  profiles: readonly ChromeProfileInfo[] = listChromeProfiles(),
): ChromeProfileInfo | undefined {
  const qNorm = normalizeProfileQuery(query);
  if (!qNorm || profiles.length === 0) return undefined;

  let best: ChromeProfileInfo | undefined;
  let bestScore = 0;

  for (const p of profiles) {
    const candidates: Array<{ value: string; weight: number }> = [
      { value: p.gaiaName ?? "", weight: 100 },
      { value: p.name, weight: 98 },
      { value: p.shortcutName ?? "", weight: 95 },
      { value: p.directory, weight: 90 },
      { value: p.gaiaGivenName ?? "", weight: 82 },
    ];
    let score = 0;
    for (const c of candidates) {
      const cNorm = normalizeProfileQuery(c.value);
      if (!cNorm) continue;
      if (cNorm === qNorm) {
        score = Math.max(score, c.weight);
      } else if (cNorm.includes(qNorm) && qNorm.length >= 2) {
        score = Math.max(score, c.weight - 18 + Math.min(10, qNorm.length));
      } else if (qNorm.includes(cNorm) && cNorm.length >= 2) {
        score = Math.max(score, c.weight - 24 + Math.min(10, cNorm.length));
      }
    }
    if (score > bestScore) {
      bestScore = score;
      best = p;
    }
  }
  return bestScore >= 60 ? best : undefined;
}

/**
 * Builds safe argv for `/usr/bin/open` to open or focus a specific Chrome profile window on macOS.
 * Note: `-na "Google Chrome" --args --profile-directory=...` hands off cleanly to the running
 * Chromium singleton when Chrome is already running (opening/focusing that exact profile without
 * sticking on the last-used profile!) and launches straight into that profile when Chrome is closed.
 */
export function buildChromeProfileOpenArgv(profileDirectory: string, url?: string): string[] {
  const argv = ["-na", "Google Chrome", "--args", `--profile-directory=${profileDirectory}`];
  if (url && /^https?:\/\//i.test(url.trim())) {
    argv.push(url.trim());
  }
  return argv;
}
