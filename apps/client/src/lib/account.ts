import accountConfig from "../../config/account.json";
import { CryptoDigestAlgorithm, CryptoEncoding, digestStringAsync, getRandomBytes } from "expo-crypto";
import * as Linking from "expo-linking";
import * as WebBrowser from "expo-web-browser";
import { create } from "zustand";
import { accountErrorMessage, oauthErrorCode, tokenErrorCode } from "@linkshell/client-core";
import { deleteSecret, readSecret, writeSecret } from "./secure";
import { currentLocale, localText } from "./locale-text";

// The iTool account (self-hosted iTool Core auth, shared with iTool and `linkshell login`).
// Signing in lets the phone reach every computer signed in to the same account
// without pairing. The public client key is public by design.

const { url: ACCOUNT_URL, anonKey: ACCOUNT_ANON_KEY } = accountConfig;
const KEY = "linkshell.account.v2";
const AUTH_TIMEOUT_MS = 15_000;

let appBackgrounded = false;
let backgroundRefreshAllowed = false;
/** Called by AppState listeners so background wakes never rotate a single-use refresh token mid-suspension. */
export function setAppBackgrounded(backgrounded: boolean): void {
  appBackgrounded = backgrounded;
}
/**
 * Enabled while Android's Foreground Service keeps the process alive in the background so
 * long-running FGS reconnects (>1h) can refresh an expired JWT safely.
 */
export function setBackgroundTokenRefreshAllowed(allowed: boolean): void {
  backgroundRefreshAllowed = allowed;
}

export const SIGN_UP_URL = "https://itool.tech/zh/register";

/**
 * Resolves the variant-aware OAuth callback URL (`linkshell://auth-callback` in release,
 * `linkshell-dev://auth-callback` in development builds) while stripping any Metro dev hostUri.
 */
export function oauthRedirectUrl(): string {
  try {
    const raw = Linking.createURL("auth-callback");
    if (typeof raw === "string" && raw) {
      const match = /^([a-z][a-z0-9+.-]*):\/\//i.exec(raw);
      if (match?.[1]) {
        const scheme = match[1].toLowerCase();
        if (scheme !== "http" && scheme !== "https" && scheme !== "exp" && scheme !== "exps") {
          return `${scheme}://auth-callback`;
        }
        return raw;
      }
    }
  } catch {
    // Fall back to the production scheme when Expo Linking is unavailable (e.g. Node tests).
  }
  return "linkshell://auth-callback";
}

/** Must be in iTool Core's Redirect URLs allowlist, or the provider sends the browser to itool.tech instead. */
export const OAUTH_REDIRECT = oauthRedirectUrl();

export type OAuthProvider = "github" | "google";

export interface AccountSession {
  accessToken: string;
  refreshToken: string;
  expiresAt: number;
  userId: string;
  email?: string;
}

interface AccountState {
  session?: AccountSession;
  signIn(email: string, password: string): Promise<void>;
  /** Signs in in the system browser; false when the user closed it. */
  signInWith(provider: OAuthProvider): Promise<boolean>;
  signOut(): Promise<void>;
  /** A valid access token, refreshed when close to expiry; undefined when signed out. */
  token(): Promise<string | undefined>;
}

// What the auth service answers for a refresh token that can never work again (reused, revoked, its
// session or user gone); anything else (rate limits, outages) may pass on a retry.
const DEAD_REFRESH_TOKEN = new Set([
  "refresh_token_already_used", "refresh_token_not_found", "session_not_found", "session_expired",
  "user_not_found", "user_banned", "invalid_grant", "invalid_refresh_token", "invalid_session",
]);

class AuthRefused extends Error {
  constructor(message: string, readonly final: boolean) { super(message); }
}

async function auth(path: string, body: unknown): Promise<AccountSession> {
  const grant = path.includes("grant_type=pkce") ? "pkce" : path.includes("grant_type=refresh_token") ? "refresh_token" : "password";
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), AUTH_TIMEOUT_MS);
  let response: Response;
  let json: Record<string, unknown>;
  try {
    try {
      response = await fetch(`${ACCOUNT_URL}/auth/v1/${path}`, {
        method: "POST",
        headers: { "content-type": "application/json", apikey: ACCOUNT_ANON_KEY },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      json = (await response.json().catch(() => ({}))) as Record<string, unknown>;
    } catch {
      // The platform's own words ("Network request failed", "Aborted") say nothing to the person
      // signing in. Not final: a refresh that failed this way keeps its session and tries again.
      throw new AuthRefused(accountErrorMessage(controller.signal.aborted ? "timeout" : "network", currentLocale()), false);
    }
  } finally {
    clearTimeout(timeout);
  }
  if (!response.ok) {
    const nested = json.error && typeof json.error === "object" ? (json.error as Record<string, unknown>) : undefined;
    const message = String(nested?.message ?? json.error_description ?? json.msg ?? json.message ?? localText({ zh: "登录失败", en: "Sign-in failed", ja: "サインインに失敗しました" }));
    const final = [400, 401, 403].includes(response.status) && DEAD_REFRESH_TOKEN.has(String(nested?.code ?? json.error_code ?? json.error ?? json.code));
    // The desktop describes the same refusals with the same table (client-core account-errors).
    const code = tokenErrorCode(response.status, json, grant);
    throw new AuthRefused(code === "unknown" ? message : accountErrorMessage(code, currentLocale()), final);
  }
  const user = json.user as { id?: unknown; email?: string } | undefined;
  if (typeof json.access_token !== "string" || !json.access_token || typeof json.refresh_token !== "string" ||
      !json.refresh_token || typeof user?.id !== "string") throw new AuthRefused(accountErrorMessage("unavailable", currentLocale()), false);
  return {
    accessToken: String(json.access_token),
    refreshToken: String(json.refresh_token),
    expiresAt: Date.now() + Number(json.expires_in ?? 3600) * 1000,
    userId: user.id,
    email: user.email,
  };
}

function base64url(value: string): string {
  return value.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function bytesToBase64url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return base64url(btoa(binary));
}

/** OAuth error text from the redirect, which the auth server may put in the query or the fragment. */
function redirectParams(url: string): URLSearchParams {
  const params = new URLSearchParams(url.split("?")[1]?.split("#")[0] ?? "");
  for (const [key, value] of new URLSearchParams(url.split("#")[1] ?? "")) params.set(key, value);
  return params;
}

function oauthError(params: URLSearchParams, fallback: string): string {
  const code = oauthErrorCode({ error: params.get("error"), errorCode: params.get("error_code"), description: params.get("error_description") });
  return code === "unknown" ? fallback : accountErrorMessage(code, currentLocale());
}

// PKCE: the code that comes back through the URL scheme is useless without the
// verifier that never left the phone, so another app claiming the scheme gets nothing.
async function oauth(provider: OAuthProvider): Promise<AccountSession | undefined> {
  const verifier = bytesToBase64url(getRandomBytes(32));
  const challenge = base64url(await digestStringAsync(CryptoDigestAlgorithm.SHA256, verifier, { encoding: CryptoEncoding.BASE64 }));
  const redirectUrl = oauthRedirectUrl();
  const query = new URLSearchParams({
    provider,
    redirect_to: redirectUrl,
    code_challenge: challenge,
    code_challenge_method: "s256",
    ...(provider === "github" ? { scopes: "read:user user:email" } : {}),
  });
  const result = await WebBrowser.openAuthSessionAsync(`${ACCOUNT_URL}/auth/v1/authorize?${query}`, redirectUrl);
  if (result.type !== "success") return undefined;
  const params = redirectParams(result.url);
  const failure = params.get("error_description") ?? params.get("error");
  if (failure) throw new Error(oauthError(params, failure));
  const code = params.get("code");
  if (!code) throw new Error(localText({ zh: "登录没有完成，请再试一次", en: "Sign-in didn't finish. Try again.", ja: "サインインが完了しませんでした。もう一度お試しください" }));
  return auth("token?grant_type=pkce", { auth_code: code, code_verifier: verifier });
}

let refreshing: Promise<AccountSession | undefined> | undefined;

export const useAccount = create<AccountState>((set, get) => ({
  session: readSecret<AccountSession>(KEY),
  async signIn(email, password) {
    const session = await auth("token?grant_type=password", { email: email.trim(), password });
    writeSecret(KEY, session);
    set({ session });
  },
  async signInWith(provider) {
    const session = await oauth(provider);
    if (!session) return false;
    writeSecret(KEY, session);
    set({ session });
    return true;
  },
  async signOut() {
    await deleteSecret(KEY);
    set({ session: undefined });
  },
  async token() {
    const session = get().session;
    if (!session) return undefined;
    if (session.expiresAt - Date.now() > 120_000) return session.accessToken;
    // Never rotate a single-use refresh token while suspended in the background, EXCEPT when
    // Android's Foreground Service explicitly keeps the process alive across >1h reconnects.
    if (appBackgrounded && !backgroundRefreshAllowed) return session.accessToken;
    refreshing ??= auth("token?grant_type=refresh_token", { refresh_token: session.refreshToken })
      .then((next) => {
        // A refresh that outlived sign-out or another login must not restore its old account.
        const current = get().session;
        if (next.userId !== session.userId || current?.userId !== session.userId || current.refreshToken !== session.refreshToken) return undefined;
        writeSecret(KEY, next);
        set({ session: next });
        return next;
      })
      .catch(async (error: unknown) => {
        // The session ended on the server: show the account signed out, not signed in and unusable.
        if (error instanceof AuthRefused && error.final && get().session?.refreshToken === session.refreshToken) await get().signOut();
        return undefined;
      })
      .finally(() => {
        refreshing = undefined;
      });
    // Renew early without making an otherwise valid gateway handshake wait on
    // the network. Expired / near-expiry tokens still wait for the new grant.
    if (session.expiresAt - Date.now() > 30_000) return session.accessToken;
    return (await refreshing)?.accessToken;
  },
}));
