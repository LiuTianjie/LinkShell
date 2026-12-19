import type { GatewayOptions } from "./relay.js";

// The official gateway is part of the iTool membership: any active member (monthly or yearly)
// has LinkShell. The gateway asks iTool Core's `itool_entitlement_for(uid, 'linkshell')` with the
// server billing key, on its own behalf, not with the user's token.

// Locale-neutral www URL: itool.tech routes /pro to /zh/pro or /en/pro from the browser's locale.
export const MEMBERSHIP_URL = "https://www.itool.tech/pro?from=linkshell";

export type GatewayLocale = "zh" | "en" | "ja";
export type AdmissionDenialCode = "login_required" | "membership_required" | "temporarily_unavailable";

export const LOGIN_REQUIRED_CODE: AdmissionDenialCode = "login_required";
export const MEMBERSHIP_REQUIRED_CODE: AdmissionDenialCode = "membership_required";

export function membershipUrl(locale?: GatewayLocale): string {
  if (locale === "zh") return "https://www.itool.tech/zh/pro?from=linkshell";
  if (locale === "en" || locale === "ja") return "https://www.itool.tech/en/pro?from=linkshell";
  return MEMBERSHIP_URL;
}

export function admissionDenialMessage(code: AdmissionDenialCode, locale?: GatewayLocale): string {
  const url = membershipUrl(locale);
  switch (code) {
    case "login_required":
      if (locale === "zh") return "官方网关需要登录账号：在电脑上运行 linkshell login";
      if (locale === "en") return "Official gateway requires sign-in: run linkshell login";
      if (locale === "ja") return "公式ゲートウェイの利用にはログインが必要です：PC で linkshell login を実行してください";
      return "官方网关需要登录账号：在电脑上运行 linkshell login · Official gateway requires sign-in: run linkshell login";
    case "membership_required":
      if (locale === "zh") return `官方网关需要 iTool 会员：${url}`;
      if (locale === "en") return `Official gateway requires an iTool membership: ${url}`;
      if (locale === "ja") return `公式ゲートウェイには iTool メンバーシップが必要です：${url}`;
      return `官方网关需要 iTool 会员：${url} · Official gateway requires an iTool membership: ${url}`;
    case "temporarily_unavailable":
      if (locale === "zh") return "暂时无法验证 iTool 会员，请稍后重试";
      if (locale === "en") return "Unable to verify iTool membership right now; please try again shortly";
      if (locale === "ja") return "現在 iTool メンバーシップを確認できません。しばらくしてから再度お試しください";
      return "暂时无法验证 iTool 会员，请稍后重试 · Unable to verify iTool membership right now; please try again shortly";
  }
}

export interface SubscriptionCheck {
  /** "unknown": the lookup itself failed, which says nothing about the account. */
  status: "active" | "inactive" | "unknown";
  reason?: string;
}

export type CheckSubscription = (userId: string) => Promise<SubscriptionCheck>;

/** The RPC's jsonb answer, as the gateway reads it. */
export function subscriptionFromEntitlement(value: unknown): SubscriptionCheck {
  const body = value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
  if (!body) return { status: "unknown", reason: "entitlement_malformed" };
  if (body.ok !== true) return { status: "unknown", reason: `entitlement_${typeof body.code === "string" ? body.code : "refused"}` };
  if (typeof body.active !== "boolean") return { status: "unknown", reason: "entitlement_malformed" };
  return { status: body.active ? "active" : "inactive" };
}

export function accountSubscriptions(account: { url: string; anonKey: string; billingKey: string }): CheckSubscription {
  return async (userId) => {
    if (!account.url || !account.anonKey) return { status: "unknown", reason: "missing_account_config" };
    if (!account.billingKey) return { status: "unknown", reason: "missing_billing_key" };
    try {
      const response = await fetch(`${account.url.replace(/\/$/, "")}/rest/v1/rpc/itool_entitlement_for`, {
        method: "POST",
        headers: { Authorization: `Bearer ${account.billingKey}`, apikey: account.anonKey, "Content-Type": "application/json" },
        body: JSON.stringify({ p_user: userId, p_product: "linkshell" }),
        signal: AbortSignal.timeout(5_000),
      });
      if (!response.ok) return { status: "unknown", reason: `entitlement_lookup_http_${response.status}` };
      return subscriptionFromEntitlement(await response.json());
    } catch {
      return { status: "unknown", reason: "entitlement_lookup_failed" };
    }
  };
}

/**
 * The official gateway's rule for who may connect: a computer needs an active
 * iTool membership. Devices only reach computers they're paired with or share an
 * account with, so they need nothing more.
 */
export function requirePro(
  check: CheckSubscription,
  warn: (message: string) => void,
  options: { enforceGrace?: boolean; cacheMs?: number; inactiveCacheMs?: number; graceMs?: number; now?: () => number; locale?: GatewayLocale } = {},
): NonNullable<GatewayOptions["admit"]> {
  const now = options.now ?? Date.now;
  const cacheMs = options.cacheMs ?? 60_000;
  // Re-check inactive accounts sooner so a fresh purchase or manual grant takes effect within seconds.
  const inactiveCacheMs = Math.min(cacheMs, options.inactiveCacheMs ?? 10_000);
  const graceMs = options.graceMs ?? 60 * 60_000;
  const startedAt = now();
  let pruneAt = startedAt + (options.enforceGrace ? graceMs : Math.max(cacheMs, 60_000));
  const accounts = new Map<string, {
    checkedAt: number;
    result?: SubscriptionCheck;
    lastKnown?: "active" | "inactive";
    graceFrom?: number;
    pending?: Promise<SubscriptionCheck>;
  }>();
  const ttlFor = (result?: SubscriptionCheck) => (result?.status === "inactive" ? inactiveCacheMs : cacheMs);
  return async ({ role, userId }) => {
    if (role !== "machine") return undefined;
    if (!userId) return admissionDenialMessage(LOGIN_REQUIRED_CODE, options.locale);
    if (now() >= pruneAt) {
      if (options.enforceGrace) {
        for (const [id, entry] of accounts) {
          if (!entry.pending && now() - entry.checkedAt >= graceMs && (entry.graceFrom === undefined || now() - entry.graceFrom >= graceMs)) accounts.delete(id);
        }
        pruneAt = now() + Math.max(1, Math.min(graceMs, 60_000));
      } else {
        for (const [id, entry] of accounts) {
          if (!entry.pending && now() - entry.checkedAt >= ttlFor(entry.result)) accounts.delete(id);
        }
        pruneAt = now() + Math.max(cacheMs, 60_000);
      }
    }
    let account = accounts.get(userId);
    if (!account) {
      account = { checkedAt: -Infinity };
      accounts.set(userId, account);
    }
    if (!account.result || now() - account.checkedAt >= ttlFor(account.result)) {
      const entry = account;
      // A computer's connection, periodic check and TURN request can arrive together.
      entry.pending ??= check(userId).catch((): SubscriptionCheck => ({ status: "unknown", reason: "entitlement_lookup_failed" }))
        .then((result) => {
          entry.checkedAt = now();
          entry.result = result;
          if (result.status !== "unknown") {
            entry.lastKnown = result.status;
            entry.graceFrom = result.status === "active" ? entry.checkedAt : undefined;
          } else if (options.enforceGrace) {
            // A fresh gateway also tolerates a brief outage. Repeated failures must not
            // restart this window, or reconnecting would grant membership forever.
            // Bootstrap grace belongs to this gateway start, not each new cache entry.
            // This also makes pruning idle accounts safe: an unknown result cannot
            // regain grace after a known-expired account's entry has been evicted.
            entry.graceFrom ??= startedAt;
            warn(`subscription check unavailable (${result.reason}); ${entry.lastKnown !== "inactive" && now() - entry.graceFrom < graceMs ? "admitting" : "refusing"} ${userId}`);
          } else {
            warn(`subscription check unavailable (${result.reason}); admitting ${userId}`);
          }
          return result;
        }).finally(() => { entry.pending = undefined; });
      await entry.pending;
    }
    // Roll out revalidation explicitly; a code upgrade alone must preserve the
    // existing admission behavior during an iTool Core/network incident.
    if (!options.enforceGrace) {
      if (account.result?.status === "inactive") return admissionDenialMessage(MEMBERSHIP_REQUIRED_CODE, options.locale);
      return undefined;
    }
    if (account.result?.status === "active") return undefined;
    if (account.result?.status === "inactive" || account.lastKnown === "inactive") {
      return admissionDenialMessage(MEMBERSHIP_REQUIRED_CODE, options.locale);
    }
    if (account.graceFrom !== undefined && now() - account.graceFrom < graceMs) return undefined;
    return admissionDenialMessage("temporarily_unavailable", options.locale);
  };
}
