import { afterEach, beforeEach, expect, it, vi } from "vitest";

const secrets = vi.hoisted(() => ({ write: vi.fn(), remove: vi.fn() }));
const linking = vi.hoisted(() => ({ createURL: vi.fn((path: string) => `linkshell://${path}`) }));
vi.mock("expo-crypto", () => ({ CryptoDigestAlgorithm: {}, CryptoEncoding: {}, digestStringAsync: vi.fn(), getRandomBytes: vi.fn() }));
vi.mock("expo-linking", () => ({ createURL: linking.createURL }));
vi.mock("expo-web-browser", () => ({ openAuthSessionAsync: vi.fn() }));
vi.mock("../src/lib/secure", () => ({ readSecret: () => undefined, writeSecret: secrets.write, deleteSecret: secrets.remove }));

import { oauthRedirectUrl, setAppBackgrounded, setBackgroundTokenRefreshAllowed, useAccount, type AccountSession } from "../src/lib/account";

const expired: AccountSession = { userId: "account-a", accessToken: "old-access", refreshToken: "old-refresh", expiresAt: 0 };

beforeEach(() => {
  vi.clearAllMocks();
  linking.createURL.mockImplementation((path: string) => `linkshell://${path}`);
  setAppBackgrounded(false);
  setBackgroundTokenRefreshAllowed(false);
  useAccount.setState({ session: { ...expired } });
});
afterEach(() => {
  setAppBackgrounded(false);
  setBackgroundTokenRefreshAllowed(false);
  vi.unstubAllGlobals();
});

it.each(["sign-out", "account-switch"])("does not resurrect an account when its token refresh finishes after %s", async (action) => {
  let respond!: (response: Response) => void;
  vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>((resolve) => { respond = resolve; })));
  const pending = useAccount.getState().token();
  const other = { ...expired, userId: "account-b", refreshToken: "b-refresh" };
  if (action === "sign-out") await useAccount.getState().signOut();
  else useAccount.setState({ session: other });
  respond(new Response(JSON.stringify({ access_token: "refreshed-a", refresh_token: "next-a", user: { id: "account-a" } })));

  await expect(pending).resolves.toBeUndefined();
  expect(useAccount.getState().session).toEqual(action === "sign-out" ? undefined : other);
  expect(secrets.write).not.toHaveBeenCalled();
});

it("signs out when the server says the session is over", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ code: 400, error_code: "refresh_token_already_used", msg: "Invalid Refresh Token: Already Used" }, { status: 400 })));
  await expect(useAccount.getState().token()).resolves.toBeUndefined();
  expect(useAccount.getState().session).toBeUndefined();
  expect(secrets.remove).toHaveBeenCalledOnce();
});

it("stays signed in when the refresh fails for another reason", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ error_code: "over_request_rate_limit" }, { status: 429 })));
  await expect(useAccount.getState().token()).resolves.toBeUndefined();
  vi.stubGlobal("fetch", vi.fn(async () => Promise.reject(new Error("offline"))));
  await expect(useAccount.getState().token()).resolves.toBeUndefined();
  expect(useAccount.getState().session).toEqual(expired);
  expect(secrets.remove).not.toHaveBeenCalled();
});

it("refreshes directly against api.itool.tech without hopping through www.itool.tech", async () => {
  const fetch = vi.fn(async (url: string, init?: RequestInit) => {
    expect(url).toBe("https://api.itool.tech/auth/v1/token?grant_type=refresh_token");
    expect(init?.headers).toMatchObject({ "content-type": "application/json", apikey: "itool-core" });
    return Response.json({ access_token: "fresh", refresh_token: "rotated", user: { id: expired.userId } });
  });
  vi.stubGlobal("fetch", fetch);
  await expect(useAccount.getState().token()).resolves.toBe("fresh");
  expect(fetch).toHaveBeenCalledOnce();
  expect(useAccount.getState().session?.refreshToken).toBe("rotated");
});

it("keeps the session without retrying after a transient failure", async () => {
  const fetch = vi.fn(async (url: string) => {
    expect(url).toBe("https://api.itool.tech/auth/v1/token?grant_type=refresh_token");
    return Response.json({ code: "temporarily_unavailable" }, { status: 503 });
  });
  vi.stubGlobal("fetch", fetch);
  await expect(useAccount.getState().token()).resolves.toBeUndefined();
  expect(fetch).toHaveBeenCalledOnce();
  expect(useAccount.getState().session).toEqual(expired);
});

it("renews a still-valid token in the background instead of delaying the gateway handshake", async () => {
  useAccount.setState({ session: { ...expired, expiresAt: Date.now() + 90_000 } });
  let respond!: (response: Response) => void;
  vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>((resolve) => { respond = resolve; })));
  await expect(useAccount.getState().token()).resolves.toBe("old-access");
  respond(Response.json({ access_token: "fresh", refresh_token: "rotated", user: { id: expired.userId } }));
  await vi.waitFor(() => expect(useAccount.getState().session?.accessToken).toBe("fresh"));
});

it("signs out on nested itool-core invalid_refresh_token errors", async () => {
  vi.stubGlobal("fetch", vi.fn(async () =>
    Response.json({ error: { code: "invalid_refresh_token", message: "会话已失效，请重新登录" } }, { status: 401 }),
  ));
  await expect(useAccount.getState().token()).resolves.toBeUndefined();
  expect(useAccount.getState().session).toBeUndefined();
  expect(secrets.remove).toHaveBeenCalledOnce();
});

it("does not rotate a refresh token while the app is backgrounded unless an Android foreground service permits it", async () => {
  const fetch = vi.fn(async () =>
    Response.json({ access_token: "fgs-fresh", refresh_token: "fgs-rotated", user: { id: expired.userId } }),
  );
  vi.stubGlobal("fetch", fetch);
  setAppBackgrounded(true);
  await expect(useAccount.getState().token()).resolves.toBe("old-access");
  expect(fetch).not.toHaveBeenCalled();
  expect(useAccount.getState().session).toEqual(expired);

  // Android ActiveSessionForegroundService enables protected background JWT refresh past 1h expiry.
  setBackgroundTokenRefreshAllowed(true);
  await expect(useAccount.getState().token()).resolves.toBe("fgs-fresh");
  expect(fetch).toHaveBeenCalledOnce();
  expect(useAccount.getState().session?.refreshToken).toBe("fgs-rotated");
});

it("builds dynamic variant-aware OAuth redirect URLs and strips Metro dev-client hostUri", () => {
  linking.createURL.mockReturnValueOnce("linkshell://auth-callback");
  expect(oauthRedirectUrl()).toBe("linkshell://auth-callback");

  linking.createURL.mockReturnValueOnce("linkshell-dev://auth-callback");
  expect(oauthRedirectUrl()).toBe("linkshell-dev://auth-callback");

  linking.createURL.mockReturnValueOnce("linkshell-dev://192.168.1.5:8081/--/auth-callback");
  expect(oauthRedirectUrl()).toBe("linkshell-dev://auth-callback");
});
