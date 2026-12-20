import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  fetchProMembership,
  fetchReferralSummary,
  ITOOL_ENTITLEMENT_URL,
  ITOOL_MEMBERSHIP_URL,
  ITOOL_REFERRAL_URL,
  ITOOL_YEARLY_UPGRADE_URL,
  itoolMembershipUrl,
  itoolYearlyUpgradeUrl,
  MEMBERSHIP_PRODUCT_TOTAL,
  MONTHLY_PRODUCT_COUNT,
  monthlyUpgradeLabel,
  MembershipError,
  membershipFromEntitlement,
  membershipTierLabel,
  referralFromResponse,
} from "../src/pro-membership.js";

const now = "2026-10-19T10:00:00.000Z";
const validUntil = "2026-11-19T10:00:00.000Z";
const options = {
  accountUrl: "https://api.itool.tech/",
  anonKey: "itool-core",
  accessToken: "user-access-token",
  userId: "user-id",
};
const entitlement = {
  ok: true,
  product: "linkshell",
  required_tier: "monthly",
  active: true,
  valid_until: validUntil,
  tier: "monthly",
  member_until: validUntil,
  yearly_until: null,
  server_time: now,
};
const fetchMock = vi.fn<typeof fetch>();

function respond(body: unknown, status = 200) {
  fetchMock.mockResolvedValueOnce(new Response(JSON.stringify(body), { status }));
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(now));
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  fetchMock.mockReset();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("entitlement mapping", () => {
  it("maps an active monthly or yearly membership to Pro with its tier, expiry, and daysRemaining", () => {
    expect(membershipFromEntitlement(entitlement)).toEqual({
      plan: "pro",
      tier: "monthly",
      expiresAt: validUntil,
      daysRemaining: 31,
    });
    const yearly = {
      ...entitlement,
      tier: "yearly",
      yearly_until: "2027-10-19T10:00:00.000Z",
      valid_until: "2027-10-19T10:00:00.000Z",
    };
    expect(membershipFromEntitlement(yearly)).toEqual({
      plan: "pro",
      tier: "yearly",
      expiresAt: "2027-10-19T10:00:00.000Z",
      daysRemaining: 365,
    });
  });

  it("parses active entitlements including legacy trial fields as active pro access", () => {
    const legacyTrialEnds = "2026-10-26T10:00:00.000Z";
    const legacyTrial = {
      ...entitlement,
      tier: "yearly",
      valid_until: legacyTrialEnds,
      yearly_until: legacyTrialEnds,
      is_trial: true,
      trial_ends_at: legacyTrialEnds,
    };
    expect(membershipFromEntitlement(legacyTrial)).toEqual({
      plan: "pro",
      tier: "yearly",
      expiresAt: legacyTrialEnds,
      daysRemaining: 7,
    });

    const twoDaysLeft = {
      ...legacyTrial,
      valid_until: "2026-10-20T22:00:00.000Z",
      trial_ends_at: "2026-10-20T22:00:00.000Z",
    };
    expect(membershipFromEntitlement(twoDaysLeft).daysRemaining).toBe(2);
  });

  it.each([
    { ...entitlement, active: false, tier: "free", valid_until: null },
    { ...entitlement, active: false, valid_until: "2026-09-01T00:00:00.000Z" },
    { ...entitlement, valid_until: now },
    { ...entitlement, valid_until: "2026-10-01T00:00:00.000Z" },
  ])("does not grant Pro for an inactive or already-ended entitlement: %j", (body) => {
    expect(membershipFromEntitlement(body)).toEqual({ plan: "free" });
  });

  it("uses the server clock, not the device's", () => {
    vi.setSystemTime(new Date("2030-01-01"));
    expect(membershipFromEntitlement(entitlement).plan).toBe("pro");
  });

  it("reads login_required as a sign-in problem and anything unexpected as malformed", () => {
    expect(() => membershipFromEntitlement({ ok: false, code: "login_required" })).toThrow(expect.objectContaining({ kind: "login" }));
    for (const body of [
      null,
      [],
      { ok: false, code: "unknown_product" },
      { ...entitlement, active: "yes" },
      { ...entitlement, product: "other" },
      { ...entitlement, valid_until: "garbage" },
    ]) {
      expect(() => membershipFromEntitlement(body)).toThrow(expect.objectContaining({ kind: "malformed" }));
    }
  });

  it("formats tier labels and locale-aware URLs across zh, en, and ja", () => {
    expect(membershipTierLabel("monthly")).toBe("LinkShell 会员");
    expect(membershipTierLabel("yearly")).toBe("LinkShell 会员");
    expect(membershipTierLabel("monthly", { locale: "en" })).toBe("LinkShell Membership");
    expect(membershipTierLabel("yearly", { locale: "ja" })).toBe("LinkShell メンバーシップ");

    expect(ITOOL_MEMBERSHIP_URL).toBe("https://www.itool.tech/zh/pro?product=linkshell");
    expect(ITOOL_YEARLY_UPGRADE_URL).toBe("https://www.itool.tech/zh/pro?product=bundle&checkout=yearly");
    expect(itoolMembershipUrl("zh")).toBe("https://www.itool.tech/zh/pro?product=linkshell");
    expect(itoolMembershipUrl("en")).toBe("https://www.itool.tech/en/pro?product=linkshell");
    expect(itoolMembershipUrl("ja")).toBe("https://www.itool.tech/en/pro?product=linkshell");
    expect(itoolYearlyUpgradeUrl("en")).toBe("https://www.itool.tech/en/pro?product=bundle&checkout=yearly");
    expect(itoolYearlyUpgradeUrl("ja")).toBe("https://www.itool.tech/en/pro?product=bundle&checkout=yearly");

    expect(monthlyUpgradeLabel()).toBe("LinkShell 已开通 · 查看全产品年包");
    expect(monthlyUpgradeLabel("en")).toBe("LinkShell is active · View annual bundle");
    expect(monthlyUpgradeLabel("ja")).toContain("LinkShell");
    expect([MONTHLY_PRODUCT_COUNT, MEMBERSHIP_PRODUCT_TOTAL]).toEqual([2, 8]);
  });
});

describe("fetchProMembership", () => {
  it("calls the account service RPC directly by default when accountUrl is configured", async () => {
    respond(entitlement);
    await expect(fetchProMembership(options)).resolves.toEqual({
      plan: "pro",
      tier: "monthly",
      expiresAt: validUntil,
      daysRemaining: 31,
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe("https://api.itool.tech/rest/v1/rpc/itool_entitlement");
    expect(init).toMatchObject({
      method: "POST",
      credentials: "omit",
      headers: { apikey: options.anonKey, Authorization: `Bearer ${options.accessToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ p_product: "linkshell" }),
    });
  });

  it("asks itool.tech only when prefer is explicitly set to itool", async () => {
    respond(entitlement);
    await fetchProMembership({ ...options, prefer: "itool" });
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe(ITOOL_ENTITLEMENT_URL);
    expect(url).toBe("https://itool.tech/api/membership/entitlement?product=linkshell");
    expect(init).toMatchObject({ credentials: "omit", headers: { Authorization: `Bearer ${options.accessToken}` } });
    expect(init?.method).toBeUndefined();
  });

  it.each([502, 503])("falls back from itool.tech when prefer is itool and it is unavailable (%i)", async (status) => {
    respond({ ok: false, code: "temporarily_unavailable" }, status);
    respond(entitlement);
    await expect(fetchProMembership({ ...options, prefer: "itool" })).resolves.toMatchObject({ plan: "pro" });
    expect(String(fetchMock.mock.calls[1]![0])).toContain("/rest/v1/rpc/itool_entitlement");
  });

  it("does not hop to itool.tech when the direct account service fails", async () => {
    fetchMock.mockRejectedValueOnce(new Error("offline"));
    await expect(fetchProMembership(options)).rejects.toThrow("网络连接失败");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("falls back when prefer is itool and itool.tech can't be reached, keeping the first error if both fail", async () => {
    fetchMock.mockRejectedValueOnce(new Error("offline"));
    respond(entitlement);
    await expect(fetchProMembership({ ...options, prefer: "itool" })).resolves.toMatchObject({ plan: "pro" });
    fetchMock.mockRejectedValueOnce(new Error("offline"));
    fetchMock.mockRejectedValueOnce(new Error("offline"));
    await expect(fetchProMembership({ ...options, prefer: "itool" })).rejects.toThrow("网络连接失败");
  });

  it("does not retry elsewhere after a refused token or a real answer", async () => {
    respond({ ok: false, code: "login_required" }, 401);
    await expect(fetchProMembership(options)).rejects.toThrow("登录已失效");
    respond({ ...entitlement, active: false, tier: "free", valid_until: null });
    await expect(fetchProMembership(options)).resolves.toEqual({ plan: "free" });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("without account service settings, reports an unavailable service as such", async () => {
    respond({ ok: false, code: "temporarily_unavailable" }, 503);
    const error = await fetchProMembership({ accessToken: "t" }).catch((reason) => reason);
    expect(error).toBeInstanceOf(MembershipError);
    expect(error.kind).toBe("unavailable");
  });

  it("rejects a missing token before sending anything", async () => {
    await expect(fetchProMembership({ ...options, accessToken: " " })).rejects.toThrow("登录已失效");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("bounds a stalled request and aborts it", async () => {
    fetchMock.mockImplementation((_url, init) => new Promise((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
    }));
    const result = expect(fetchProMembership({ accessToken: "t" })).rejects.toThrow("请求超时");
    await vi.advanceTimersByTimeAsync(15_000);
    await result;
    expect(fetchMock.mock.calls[0]![1]?.signal?.aborted).toBe(true);
  });

  it("forwards caller AbortSignal without requiring AbortSignal.any (Hermes/RN safe)", async () => {
    const originalAny = (AbortSignal as { any?: unknown }).any;
    Object.defineProperty(AbortSignal, "any", { value: undefined, configurable: true, writable: true });
    try {
      fetchMock.mockImplementation((_url, init) => new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
      }));
      const caller = new AbortController();
      const pending = fetchProMembership({ ...options, signal: caller.signal });
      caller.abort();
      await expect(pending).rejects.toThrow("网络连接失败");
      expect(fetchMock.mock.calls[0]![1]?.signal?.aborted).toBe(true);
    } finally {
      Object.defineProperty(AbortSignal, "any", { value: originalAny, configurable: true, writable: true });
    }
  });
});

describe("fetchReferralSummary & referralFromResponse", () => {
  const referralBody = {
    ok: true,
    code: "ab2c3d4e",
    invited: 4,
    rewarded: 2,
    earned_days: 44,
  };

  it("calls the account service RPC itool_my_referral directly and builds localized shareUrl", async () => {
    respond(referralBody);
    const summary = await fetchReferralSummary({ ...options, locale: "en" });
    expect(summary).toEqual({
      code: "AB2C3D4E",
      invited: 4,
      rewarded: 2,
      earnedDays: 44,
      shareUrl: "https://www.itool.tech/en/pro?product=linkshell&ref=AB2C3D4E",
    });
    expect(fetchMock.mock.calls[0]![0]).toBe("https://api.itool.tech/rest/v1/rpc/itool_my_referral");
  });

  it("falls back to RPC itool_my_referral when prefer is itool and itool.tech is unreachable", async () => {
    fetchMock.mockRejectedValueOnce(new Error("network down"));
    respond(referralBody);
    const summary = await fetchReferralSummary({ ...options, prefer: "itool" });
    expect(summary.code).toBe("AB2C3D4E");
    expect(summary.earnedDays).toBe(44);
    expect(summary.shareUrl).toBe("https://www.itool.tech/pro?product=linkshell&ref=AB2C3D4E");
    expect(fetchMock.mock.calls[0]![0]).toBe(ITOOL_REFERRAL_URL);
    expect(fetchMock.mock.calls[1]![0]).toBe("https://api.itool.tech/rest/v1/rpc/itool_my_referral");
  });

  it("rejects invalid referral codes or login_required responses", () => {
    expect(() => referralFromResponse({ ok: false, code: "login_required" })).toThrow(expect.objectContaining({ kind: "login" }));
    expect(() => referralFromResponse({ ok: true, code: "INVALID1" })).toThrow(expect.objectContaining({ kind: "malformed" }));
  });
});
