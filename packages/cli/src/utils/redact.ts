import { homedir } from "node:os";
import { basename } from "node:path";

export interface RedactOptions {
  homeDir?: string;
}

const MAX_REDACT_DEPTH = 12;

/**
 * Exact sensitive filenames and patterns that MUST NEVER be included in a support bundle.
 * Checked both during collection and as a hard gate inside the archive writer.
 */
export const EXCLUDED_SUPPORT_FILES = [
  "auth.json",
  "identity.json",
  "paired-devices.json",
  "desktop-client.json",
  "state.db",
  "state.db-wal",
  "state.db-shm",
  "state-meta.backup.json",
  "terminals.db",
  "terminals.db-wal",
  "terminals.db-shm",
  "relay.db",
  "relay.db-wal",
  "relay.db-shm",
  "live-activities*.json",
  ".env",
] as const;

const EXCLUDED_EXACT_NAMES = new Set<string>([
  "auth.json",
  "identity.json",
  "paired-devices.json",
  "desktop-client.json",
  "state.db",
  "state.db-wal",
  "state.db-shm",
  "state-meta.backup.json",
  "terminals.db",
  "terminals.db-wal",
  "terminals.db-shm",
  "relay.db",
  "relay.db-wal",
  "relay.db-shm",
  ".env",
]);

const SENSITIVE_KEY_PATTERN =
  /^(?:authorization|token|access_?token|refresh_?token|id_?token|grant|secret|password|passwd|api_?key|private_?key|sign_?key|box_?key|push_?to_?start_?token|ticket|desktop|desktop_?capability|cookie|set-cookie|billing_?key|service_?role_?key|turn_?secret|anon_?key|session_?token|client_?secret)$/i;

/** Returns true if a file path or basename matches any hard-excluded secret/database file. */
export function isExcludedSupportFile(filePath: string): boolean {
  const normalized = filePath.replace(/\\/g, "/");
  const base = basename(normalized).toLowerCase();
  if (!base) return false;
  if (EXCLUDED_EXACT_NAMES.has(base)) return true;
  if (/^\.env(?:\..+)?$/i.test(base)) return true;
  if (/(?:-terminals\.db(?:-wal|-shm)?|-meta\.backup\.json)$/i.test(base)) return true;
  // Never bundle raw live-activities storage files (only our synthetic `live-activities-meta.json` is allowed).
  if (/^live-activities(?:-[a-z0-9-]+)?\.json$/i.test(base) && base !== "live-activities-meta.json") {
    return true;
  }
  if (/\.(?:pem|key|p12|pfx)$/i.test(base)) return true;
  return false;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Scrubs Bearer tokens, JWTs, 64-hex grants/keys, pushToStartToken, `desktop=<cap>`,
 * `ticket=...`, provider API keys (`sk-*`, `ghp_*`, `AIza*`), email local parts,
 * and home directory paths from arbitrary text.
 */
export function redactText(text: string, options: RedactOptions = {}): string {
  if (!text) return text;
  let out = text;

  // Replace caller/system home directory paths first (handles custom home directories cleanly).
  const candidateHomes = new Set<string>();
  const resolvedHome = options.homeDir ?? homedir();
  if (resolvedHome && resolvedHome.length > 1) {
    const trimmed = resolvedHome.replace(/[\\/]+$/, "");
    if (trimmed.length > 1) {
      candidateHomes.add(trimmed);
      candidateHomes.add(trimmed.replace(/\\/g, "/"));
      candidateHomes.add(trimmed.replace(/\//g, "\\"));
    }
  }
  for (const home of candidateHomes) {
    out = out.replace(new RegExp(escapeRegExp(home), "g"), "~");
  }

  // Generic macOS, Linux, and Windows user home prefixes.
  out = out.replace(/(?:\/Users|\/home)\/[A-Za-z0-9._-]+(?=\/|$|[\s"'`:,)}\]])/g, "~");
  out = out.replace(/[A-Za-z]:\\Users\\[^\\\s"'`:,)}\]]+/g, "~");

  // Authorization headers, Bearer tokens, and Basic credentials.
  out = out.replace(/(\bAuthorization\s*:\s*(?:Bearer|Basic)\s+)[^\s"'`,;}\]]+/gi, "$1[REDACTED]");
  out = out.replace(/(\bBearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, "$1[REDACTED]");
  out = out.replace(/(\bBasic\s+)[A-Za-z0-9+/=]{8,}/gi, "$1[REDACTED]");

  // JSON Web Tokens (three base64url segments starting with `eyJ`).
  out = out.replace(/\beyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\b/g, "[REDACTED_JWT]");

  // Known provider API keys & personal access tokens.
  out = out.replace(/\bsk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{12,}\b/g, "[REDACTED_API_KEY]");
  out = out.replace(/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g, "[REDACTED_TOKEN]");
  out = out.replace(/\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, "[REDACTED_TOKEN]");
  out = out.replace(/\bAIza[0-9A-Za-z_-]{20,}\b/g, "[REDACTED_API_KEY]");
  out = out.replace(/\b(?:xoxb|xoxp|xoxa|xoxr)-[A-Za-z0-9-]{10,}\b/g, "[REDACTED_TOKEN]");
  out = out.replace(/\b(?:pk|sk)_(?:live|test)_[A-Za-z0-9]{16,}\b/g, "[REDACTED_API_KEY]");

  // URL hash / query secret parameters (`#desktop=<cap>`, `?ticket=...`, etc.).
  out = out.replace(
    /([#?&](?:desktop|ticket|token|access_token|refresh_token|grant|code|secret|password|key|api_key|pushToStartToken|push_to_start_token)=)[^&#\s"'<>]+/gi,
    "$1[REDACTED]",
  );

  // JSON-encoded secret fields.
  out = out.replace(
    /("(?:pushToStartToken|push_to_start_token|grant|token|accessToken|access_token|refreshToken|refresh_token|signKey|boxKey|secretKey|privateKey|desktop|desktopCapability|ticket|password|apiKey|serviceRoleKey|billingKey|turnSecret|authorization)"\s*:\s*)"[^"]*"/gi,
    '$1"[REDACTED]"',
  );

  // Key=value or key: value secret assignments in log lines and argv.
  out = out.replace(
    /(\b(?:pushToStartToken|push_to_start_token|desktop|ticket|grant|token|accessToken|access_token|refreshToken|refresh_token|apiKey|api_key|password|secret|turnSecret|billingKey|serviceRoleKey)\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;&"'}]+)/gi,
    "$1[REDACTED]",
  );
  out = out.replace(/(--(?:token|secret|password|grant|api-key)\s+)(?:"[^"]*"|'[^']*'|[^\s"']+)/gi, "$1[REDACTED]");

  // 64+ character hex tokens, grants, Ed25519/X25519 keys, and APNs tokens.
  out = out.replace(/(?<![A-Za-z0-9])[a-fA-F0-9]{64,}(?![A-Za-z0-9])/g, "[REDACTED_HEX]");

  // Email local parts (keep domain for coarse diagnostics).
  out = out.replace(/(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]+@([A-Za-z0-9.-]+\.[A-Za-z]{2,})\b/g, "[REDACTED]@$1");

  return out;
}

function redactInner(value: unknown, options: RedactOptions, depth: number, seen: WeakSet<object>): unknown {
  if (typeof value === "string") return redactText(value, options);
  if (value === null || value === undefined || typeof value !== "object") return value;
  if (depth >= MAX_REDACT_DEPTH) return "[TRUNCATED]";
  if (seen.has(value)) return "[CIRCULAR]";
  seen.add(value);

  if (value instanceof Error) {
    return {
      name: redactText(value.name || "Error", options),
      message: redactText(value.message || "", options),
      ...(value.stack ? { stack: redactText(value.stack, options) } : {}),
    };
  }

  if (Array.isArray(value)) {
    return value.map((item) => redactInner(item, options, depth + 1, seen));
  }

  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (SENSITIVE_KEY_PATTERN.test(key)) {
      out[key] = "[REDACTED]";
    } else {
      out[key] = redactInner(entry, options, depth + 1, seen);
    }
  }
  return out;
}

/** Recursively redacts strings and sensitive keys across any JSON-serializable structure. */
export function redactValue<T>(value: T, options: RedactOptions = {}): T {
  return redactInner(value, options, 0, new WeakSet<object>()) as T;
}
