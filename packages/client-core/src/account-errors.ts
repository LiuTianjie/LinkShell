// What the self-hosted iTool Core account service (or itool.tech's proxy) answers
// when a sign-in fails, in the words the app and the desktop show. One table, so the phone and
// the computer never describe the same refusal differently. No I/O, and no imports but the
// dictionary: the CLI compiles this file and `i18n.ts` directly.

import { t, type I18nKey, type Locale } from "./i18n.js";

export type AccountErrorCode =
  | "invalid_credentials"
  | "email_not_confirmed"
  | "missing_credentials"
  | "oauth_expired"
  | "oauth_denied"
  | "identity_conflict"
  | "provider_disabled"
  | "rate_limited"
  | "user_banned"
  | "unavailable"
  | "network"
  | "timeout"
  | "browser_timeout"
  | "cancelled"
  | "unverified"
  | "unknown";

const ACCOUNT_ERROR_KEYS: Record<AccountErrorCode, I18nKey> = {
  // The auth service answers the same for a wrong password and for an account that has none (signed up
  // with GitHub or Google), so the message has to cover both.
  invalid_credentials: "account.error.invalidCredentials",
  email_not_confirmed: "account.error.emailNotConfirmed",
  missing_credentials: "account.error.missingCredentials",
  oauth_expired: "account.error.oauthExpired",
  oauth_denied: "account.error.oauthDenied",
  identity_conflict: "account.error.identityConflict",
  provider_disabled: "account.error.providerDisabled",
  rate_limited: "account.error.rateLimited",
  user_banned: "account.error.userBanned",
  unavailable: "account.error.unavailable",
  network: "account.error.network",
  timeout: "account.error.timeout",
  browser_timeout: "account.error.browserTimeout",
  cancelled: "account.error.cancelled",
  unverified: "account.error.unverified",
  unknown: "account.error.unknown",
};

/** The table in one language; Chinese by default, as the CLI prints it. */
export function accountErrorMessages(locale: Locale = "zh"): Record<AccountErrorCode, string> {
  return Object.fromEntries(Object.entries(ACCOUNT_ERROR_KEYS).map(([code, key]) => [code, t(locale, key)])) as Record<AccountErrorCode, string>;
}

export const ACCOUNT_ERROR_MESSAGES: Record<AccountErrorCode, string> = accountErrorMessages("zh");

export function accountErrorMessage(code: AccountErrorCode, locale: Locale = "zh"): string {
  return t(locale, ACCOUNT_ERROR_KEYS[code]);
}

/** A refusal that a retry elsewhere (another route to iTool Core) would only repeat. */
export function isDefinitiveAccountError(code: AccountErrorCode): boolean {
  return !["unavailable", "network", "timeout", "unknown"].includes(code);
}

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

/**
 * A failed `/auth/v1/token` (or itool.tech's `/api/linkshell/auth`). GoTrue has answered in two
 * shapes over the years: `error_code` + `msg`, and the older OAuth-style `error` +
 * `error_description`, where `invalid_grant` covered every password failure.
 */
export function tokenErrorCode(status: number, body: unknown, grant: "password" | "pkce" | "refresh_token" = "password"): AccountErrorCode {
  const json = record(body);
  const nested = record(json.error);
  const code = text(nested.code) || text(json.error_code) || text(json.code) || text(json.error);
  const detail = `${text(nested.message)} ${text(json.msg)} ${text(json.message)} ${text(json.error_description)}`;
  if (code === "email_not_confirmed" || /email not confirmed/i.test(detail)) return "email_not_confirmed";
  if (code === "invalid_credentials" || /invalid login credentials/i.test(detail)) return "invalid_credentials";
  if (["flow_state_not_found", "flow_state_expired", "bad_code_verifier", "bad_oauth_state", "invalid_oauth_exchange", "invalid_refresh_token", "invalid_session"].includes(code)) return "oauth_expired";
  if (code === "invalid_grant") return grant === "password" ? "invalid_credentials" : "oauth_expired";
  if (code === "user_banned") return "user_banned";
  if (code === "over_request_rate_limit" || code === "rate_limited" || status === 429) return "rate_limited";
  if (code === "provider_disabled" || /provider is not enabled|unsupported provider/i.test(detail)) return "provider_disabled";
  if (code === "temporarily_unavailable" || status >= 500) return "unavailable";
  return "unknown";
}

/** The `error` / `error_code` / `error_description` an OAuth redirect carries back. */
export function oauthErrorCode(params: { error?: string | null; errorCode?: string | null; description?: string | null }): AccountErrorCode {
  const error = params.error ?? "";
  const code = params.errorCode ?? "";
  const detail = `${params.description ?? ""} ${error}`;
  if (/same email|already registered|linking domain|identity_already_exists|email_exists/i.test(`${detail} ${code}`)) return "identity_conflict";
  if (/provider is not enabled|unsupported provider/i.test(detail) || code === "provider_disabled") return "provider_disabled";
  if (error === "access_denied" || code === "access_denied") return "oauth_denied";
  if (/flow state|expired/i.test(detail) || ["flow_state_not_found", "flow_state_expired", "bad_oauth_state", "bad_oauth_callback"].includes(code)) return "oauth_expired";
  if (error === "temporarily_unavailable" || error === "server_error") return "unavailable";
  return "unknown";
}
