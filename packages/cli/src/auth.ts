import { randomBytes } from "node:crypto";
import { chmodSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { homedir } from "node:os";
import { isPidAlive } from "./utils/pid.js";

const AUTH_DIR = process.env.LINKSHELL_HOME || join(homedir(), ".linkshell");
const AUTH_FILE = join(AUTH_DIR, "auth.json");
const LOCK_FILE = join(AUTH_DIR, "auth.lock");
const REFRESH_MARGIN_MS = 120_000;
const EXCHANGE_TIMEOUT_MS = 15_000;
const LOCK_STALE_MS = 20_000;
/** Only steal a lock held by a *live* PID after it has clearly wedged past the HTTP timeout. */
const LOCK_LIVE_STALE_MS = 60_000;
const LOCK_WAIT_MS = 16_000;
const LOCK_POLL_MS = 50;
const DEAD_RECHECK_DELAY_MS = 250;

export interface AuthTokens {
  accessToken: string;
  refreshToken: string;
  expiresAt: number; // unix ms
  userId: string;
  email?: string;
}

function decodeJwtExpMs(token: string): number {
  try {
    const part = token.split(".")[1];
    if (!part) return 0;
    const normalized = part.replace(/-/g, "+").replace(/_/g, "/");
    const padded = normalized + "=".repeat((4 - (normalized.length % 4)) % 4);
    const parsed = JSON.parse(Buffer.from(padded, "base64").toString("utf8")) as { exp?: unknown };
    return typeof parsed.exp === "number" && Number.isFinite(parsed.exp) && parsed.exp > 0 ? parsed.exp * 1000 : 0;
  } catch {
    return 0;
  }
}

function computeExpiresAt(accessToken: string, expiresIn: unknown): number {
  if (typeof expiresIn === "number" && Number.isFinite(expiresIn) && expiresIn > 0) {
    return Date.now() + expiresIn * 1000;
  }
  const fromJwt = decodeJwtExpMs(accessToken);
  if (fromJwt > Date.now()) return fromJwt;
  return Date.now() + 3_600_000;
}

function ensureAuthDir(): void {
  mkdirSync(AUTH_DIR, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") {
    try { chmodSync(AUTH_DIR, 0o700); } catch {}
  }
}

function writeAuthFileAtomic(content: string): void {
  ensureAuthDir();
  const tmp = join(AUTH_DIR, `auth.json.${process.pid}.${randomBytes(4).toString("hex")}.tmp`);
  try {
    writeFileSync(tmp, content, { encoding: "utf8", mode: 0o600 });
    if (process.platform !== "win32") {
      try { chmodSync(tmp, 0o600); } catch {}
    }
    renameSync(tmp, AUTH_FILE);
  } catch (error) {
    try { unlinkSync(tmp); } catch {}
    throw error;
  }
}

export function loadAuth(home = AUTH_DIR): AuthTokens | null {
  try {
    const data = JSON.parse(readFileSync(join(home, "auth.json"), "utf8")) as AuthTokens;
    if (!data.accessToken || !data.refreshToken) return null;
    if (typeof data.expiresAt !== "number" || !Number.isFinite(data.expiresAt)) {
      data.expiresAt = decodeJwtExpMs(data.accessToken);
    }
    return data;
  } catch {
    return null;
  }
}

export function saveAuth(tokens: AuthTokens): void {
  writeAuthFileAtomic(JSON.stringify(tokens, null, 2) + "\n");
}

export function clearAuth(): void {
  try {
    if (existsSync(AUTH_FILE)) {
      writeAuthFileAtomic("{}");
    }
  } catch {}
}

export function isLoggedIn(): boolean {
  const auth = loadAuth();
  return auth !== null && auth.accessToken.length > 0;
}

const ACCOUNT_URL = "https://api.itool.tech";
const ACCOUNT_ANON_KEY = "itool-core";

export { ACCOUNT_URL, ACCOUNT_ANON_KEY };

let inflightRefresh: Promise<AuthTokens | null> | null = null;
let shutdownAbort: AbortController | null = null;

/**
 * Save a rotation already in flight on orderly process exit, without holding a stalled exit open.
 * Only aborts the underlying HTTP socket *after* `timeoutMs` expires so an active refresh finishes
 * writing its new refresh token to `auth.json` whenever the server responds within the grace window.
 */
export async function drainAccountRefreshOnExit(timeoutMs = 1_000): Promise<void> {
  const pending = inflightRefresh;
  if (!pending) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;
  try {
    await Promise.race([
      pending.catch(() => null),
      new Promise<void>((done) => {
        timer = setTimeout(() => {
          timedOut = true;
          done();
        }, timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
    if (timedOut) {
      shutdownAbort?.abort();
    }
  }
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolvePromise) => {
    if (signal?.aborted) { resolvePromise(); return; }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolvePromise();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolvePromise();
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function readLockOwnerPid(): number | null {
  try {
    const raw = readFileSync(LOCK_FILE, "utf8").trim();
    const first = raw.split(":", 1)[0] ?? "";
    const pid = Number.parseInt(first, 10);
    return Number.isSafeInteger(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
}

/**
 * Serializes refresh across the host daemon, desktop sidecar, and CLI processes sharing
 * `~/.linkshell/auth.json` so two processes never send the same rotating refresh token at once.
 *
 * Checks owner PID liveness before breaking a stale lock (preventing macOS sleep/wake lock theft
 * that triggers server-side refresh-token family revocation) and verifies ownership before unlink.
 */
async function acquireRefreshLock(signal?: AbortSignal): Promise<(() => void) | "aborted" | null> {
  const deadline = Date.now() + LOCK_WAIT_MS;
  while (true) {
    if (signal?.aborted) return "aborted";
    const lockToken = `${process.pid}:${randomBytes(6).toString("hex")}:${Date.now()}\n`;
    try {
      ensureAuthDir();
      const fd = openSync(LOCK_FILE, "wx", 0o600);
      try { writeFileSync(fd, lockToken, "utf8"); } catch {}
      try { closeSync(fd); } catch {}
      return () => {
        try {
          if (readFileSync(LOCK_FILE, "utf8") === lockToken) {
            unlinkSync(LOCK_FILE);
          }
        } catch {}
      };
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      if (code !== "EEXIST") return null;
      try {
        const ageMs = Date.now() - statSync(LOCK_FILE).mtimeMs;
        if (ageMs > LOCK_STALE_MS) {
          const ownerPid = readLockOwnerPid();
          const ownerAlive = ownerPid !== null && isPidAlive(ownerPid);
          // Never steal a lock held by a live process on brief sleep/wake spikes; wait until clearly wedged.
          if (!ownerAlive || ageMs > LOCK_LIVE_STALE_MS) {
            unlinkSync(LOCK_FILE);
            continue;
          }
        }
      } catch {
        continue;
      }
      if (Date.now() >= deadline) return null;
      await sleep(LOCK_POLL_MS, signal);
    }
  }
}

/**
 * Refresh the access token using the refresh token.
 * Returns updated tokens or null if refresh failed.
 */
export async function refreshAccessToken(options: { signal?: AbortSignal } = {}): Promise<AuthTokens | null> {
  if (options.signal?.aborted) return null;
  if (inflightRefresh) {
    const shared = await inflightRefresh;
    return options.signal?.aborted ? null : shared;
  }
  const run = (async () => {
    const initial = loadAuth();
    if (!initial?.refreshToken) return null;
    if (initial.expiresAt - Date.now() >= REFRESH_MARGIN_MS) return initial;

    const lock = await acquireRefreshLock(options.signal);
    // Contention is retryable. Never spend a rotating token without owning its lock.
    if (!lock || lock === "aborted") return rotatedElsewhere(initial);
    const activeAbort = new AbortController();
    shutdownAbort = activeAbort;
    try {
      // Re-read after acquiring the cross-process lock: another process may have rotated it.
      const auth = loadAuth();
      if (!auth?.refreshToken) return null;
      if (auth.expiresAt - Date.now() >= REFRESH_MARGIN_MS) return auth;

      if (options.signal?.aborted) return null;
      // Once the rotating refresh token is sent on the wire, NEVER abort it on a per-request
      // caller signal — only process shutdown timeout (`shutdownAbort`) or HTTP timeout may abort.
      const outcome = await exchangeRefreshToken(auth.refreshToken, activeAbort.signal);
      if (outcome.kind === "dead") return await signedOutElsewhere(auth, outcome);
      if (outcome.kind === "retryable") return rotatedElsewhere(auth);
      const body = outcome.body;
      const tokens: AuthTokens = {
        accessToken: body.access_token,
        refreshToken: body.refresh_token,
        expiresAt: computeExpiresAt(body.access_token, body.expires_in),
        userId: body.user.id,
        email: body.user.email ?? auth.email,
      };
      // A login or logout may finish while the refresh is in flight.
      const current = loadAuth();
      if (tokens.userId !== auth.userId || current?.userId !== auth.userId) return null;
      if (current.refreshToken !== auth.refreshToken) return rotatedElsewhere(auth);
      // Saved even when the caller gave up: the old refresh token is spent now, and presenting it
      // again later would make the auth service revoke the whole session.
      saveAuth(tokens);
      return tokens;
    } finally {
      if (shutdownAbort === activeAbort) shutdownAbort = null;
      lock();
    }
  })().finally(() => {
    if (inflightRefresh === run) inflightRefresh = null;
  });
  inflightRefresh = run;
  const result = await run;
  return options.signal?.aborted ? null : result;
}

/**
 * The desktop app, the host and the workspace each refresh the same account; whichever loses
 * the race finds the winner's tokens on disk rather than giving up on a signed-in account.
 */
function rotatedElsewhere(previous: AuthTokens): AuthTokens | null {
  const current = loadAuth();
  return current && current.userId === previous.userId && current.refreshToken !== previous.refreshToken &&
    current.expiresAt > Date.now() ? current : null;
}

// What the auth service answers for a refresh token that can never work again (reused, revoked, its
// session or user gone); anything else (rate limits, outages, proxies) may pass on a retry.
const DEAD_REFRESH_TOKEN = new Set([
  "refresh_token_already_used", "refresh_token_not_found", "session_not_found", "session_expired",
  "user_not_found", "user_banned", "invalid_grant", "invalid_refresh_token", "invalid_session",
]);

async function refusedCode(res: Response): Promise<string | undefined> {
  if (![400, 401, 403].includes(res.status)) return undefined;
  try {
    const body = (await res.json()) as { error_code?: unknown; error?: unknown; code?: unknown };
    const nested = body.error && typeof body.error === "object" ? (body.error as { code?: unknown }).code : undefined;
    const code = String(nested ?? body.error_code ?? body.code ?? body.error ?? "");
    return DEAD_REFRESH_TOKEN.has(code) ? code : undefined;
  } catch {
    return undefined;
  }
}

interface TokenResponse {
  access_token: string;
  refresh_token: string;
  expires_in?: number;
  user: { id: string; email?: string };
}

type ExchangeOutcome =
  | { kind: "ok"; body: TokenResponse }
  | { kind: "dead"; status: number; code: string } // the refresh token can never work again → sign out
  | { kind: "retryable" }; // outage, network, rate limit → keep the tokens and try again later

function exchangeSignal(signal?: AbortSignal): AbortSignal {
  return signal ? AbortSignal.any([signal, AbortSignal.timeout(EXCHANGE_TIMEOUT_MS)]) : AbortSignal.timeout(EXCHANGE_TIMEOUT_MS);
}

async function exchangeRefreshToken(refreshToken: string, signal?: AbortSignal): Promise<ExchangeOutcome> {
  try {
    const res = await fetch(`${ACCOUNT_URL}/auth/v1/token?grant_type=refresh_token`, {
      method: "POST",
      headers: { "Content-Type": "application/json", apikey: ACCOUNT_ANON_KEY },
      body: JSON.stringify({ refresh_token: refreshToken }),
      signal: exchangeSignal(signal),
    });
    if (res.ok) {
      const body = (await res.json()) as Partial<TokenResponse>;
      if (typeof body.access_token !== "string" || !body.access_token || typeof body.refresh_token !== "string" ||
          !body.refresh_token || typeof body.user?.id !== "string") return { kind: "retryable" };
      return { kind: "ok", body: body as TokenResponse };
    }
    const dead = await refusedCode(res);
    return dead ? { kind: "dead", status: res.status, code: dead } : { kind: "retryable" };
  } catch {
    return { kind: "retryable" };
  }
}

/**
 * The account was signed out on the server. Keeping its dead tokens would leave every client
 * showing a signed-in account that nothing can use, so this computer signs out too.
 */
async function signedOutElsewhere(previous: AuthTokens, reason: { status: number; code: string }): Promise<AuthTokens | null> {
  const rotated = rotatedElsewhere(previous);
  if (rotated) return rotated;
  // Allow a brief settle window in case a sibling process (e.g. an older binary during upgrade)
  // is finishing its atomic rename to auth.json right now (GoTrue returns `refresh_token_already_used`,
  // while itool-core returns `invalid_refresh_token` / `invalid_grant`).
  await sleep(DEAD_RECHECK_DELAY_MS);
  const settled = rotatedElsewhere(previous);
  if (settled) return settled;
  if (loadAuth()?.refreshToken === previous.refreshToken) {
    process.stderr.write(`[auth] server refused refresh token (${reason.status} ${reason.code}); clearing local session\n`);
    clearAuth();
  }
  return null;
}

/**
 * Get a valid access token, refreshing if needed.
 */
export async function getValidToken(options: { signal?: AbortSignal; expectedHome?: string } = {}): Promise<string | null> {
  if (options.expectedHome !== undefined && resolve(options.expectedHome) !== resolve(AUTH_DIR)) return null;
  if (options.signal?.aborted) return null;
  const auth = loadAuth();
  if (!auth) return null;

  // If token expires in less than 120s, refresh
  if (auth.expiresAt - Date.now() < REFRESH_MARGIN_MS) {
    const refreshed = await refreshAccessToken(options);
    return refreshed?.accessToken ?? null;
  }

  return auth.accessToken;
}

/**
 * The access token on hand right now, without ever blocking on the network. Returns whatever is
 * saved (even if expired), and kicks off a background refresh when it is close to expiring. The
 * gateway keeps a peer's account binding when an expired token is presented, so a stale token here
 * still connects — the point is that a slow or unreachable account service can't stall the handshake.
 */
export function getCachedToken(): string | null {
  const auth = loadAuth();
  if (!auth) return null;
  if (auth.expiresAt - Date.now() < REFRESH_MARGIN_MS) void refreshAccessToken().catch(() => {});
  return auth.accessToken;
}
