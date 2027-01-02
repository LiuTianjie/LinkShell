import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";

// The module reads LINKSHELL_HOME once, as it loads.
const home = mkdtempSync(join(tmpdir(), "lsh-auth-"));
process.env.LINKSHELL_HOME = home;
const auth = await import("../src/auth.js");
afterAll(() => rmSync(home, { recursive: true, force: true }));
afterEach(() => vi.unstubAllGlobals());

const file = join(home, "auth.json");
const tokens = (expiresAt: number) => ({ accessToken: "access-1", refreshToken: "refresh-1", expiresAt, userId: "u1", email: "me@example.com" });

describe("the account on this computer", () => {
  it("is kept in a file only its owner can read", () => {
    auth.saveAuth(tokens(Date.now() + 3_600_000));
    // Windows inherits NTFS ACLs instead of enforcing POSIX mode bits.
    if (process.platform !== "win32") expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(auth.loadAuth()).toMatchObject({ userId: "u1", email: "me@example.com" });
    expect(auth.isLoggedIn()).toBe(true);
  });

  it("is gone after logging out, and the file stays private", () => {
    auth.saveAuth(tokens(Date.now() + 3_600_000));
    auth.clearAuth();
    expect(auth.loadAuth()).toBeNull();
    expect(auth.isLoggedIn()).toBe(false);
    expect(readFileSync(file, "utf8")).not.toContain("access-1");
    if (process.platform !== "win32") expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  it("hands out a token that is still good without asking anyone", async () => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    auth.saveAuth(tokens(Date.now() + 3_600_000));
    expect(await auth.getValidToken()).toBe("access-1");
    expect(fetch).not.toHaveBeenCalled();
  });

  it("refreshes a token about to expire, and keeps the new one", async () => {
    const fetch = vi.fn(async () =>
      Response.json({ access_token: "access-2", refresh_token: "refresh-2", expires_in: 3600, user: { id: "u1", email: "me@example.com" } }),
    );
    vi.stubGlobal("fetch", fetch);
    auth.saveAuth(tokens(Date.now() + 30_000));
    expect(await auth.getValidToken()).toBe("access-2");
    expect(JSON.parse(String(fetch.mock.calls[0]?.[1]?.body))).toEqual({ refresh_token: "refresh-1" });
    expect(auth.loadAuth()).toMatchObject({ accessToken: "access-2", refreshToken: "refresh-2" });
  });

  it("has no token when the refresh is refused or the network is down", async () => {
    auth.saveAuth(tokens(Date.now() - 1));
    vi.stubGlobal("fetch", vi.fn(async () => new Response("no", { status: 400 })));
    expect(await auth.getValidToken()).toBeNull();
    vi.stubGlobal("fetch", vi.fn(async () => Promise.reject(new Error("offline"))));
    expect(await auth.getValidToken()).toBeNull();
    // The old tokens stay: the next attempt may succeed.
    expect(auth.loadAuth()).toMatchObject({ refreshToken: "refresh-1" });
  });

  it("signs out when the server says the session is over, instead of staying half signed in", async () => {
    for (const body of [
      { code: 400, error_code: "refresh_token_already_used" },
      { error: "invalid_grant" },
      { error: { code: "invalid_refresh_token", message: "会话已失效，请重新登录" } },
    ]) {
      auth.saveAuth(tokens(Date.now() - 1));
      vi.stubGlobal("fetch", vi.fn(async () => Response.json(body, { status: 401 })));
      expect(await auth.getValidToken()).toBeNull();
      expect(auth.loadAuth()).toBeNull();
    }
  });

  it("waits on auth.lock and reuses tokens rotated by another process without calling fetch", async () => {
    auth.saveAuth(tokens(Date.now() + 30_000));
    const lockFile = join(home, "auth.lock");
    writeFileSync(lockFile, "99999:0\n");
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);

    const pending = auth.getValidToken();
    setTimeout(() => {
      auth.saveAuth({ ...tokens(Date.now() + 3_600_000), accessToken: "access-locked-winner", refreshToken: "refresh-locked-winner" });
      try { unlinkSync(lockFile); } catch {}
    }, 80);

    expect(await pending).toBe("access-locked-winner");
    expect(fetch).not.toHaveBeenCalled();
  });

  it("does not spend the rotating token when another process still owns the lock at timeout", async () => {
    vi.useFakeTimers();
    const lock = join(home, "auth.lock");
    try {
      auth.saveAuth(tokens(Date.now() - 1));
      writeFileSync(lock, `${process.pid}:${Date.now()}\n`);
      const fetch = vi.fn();
      vi.stubGlobal("fetch", fetch);
      const pending = auth.getValidToken();
      await vi.advanceTimersByTimeAsync(16_100);
      expect(await pending).toBeNull();
      expect(fetch).not.toHaveBeenCalled();
      expect(auth.loadAuth()?.refreshToken).toBe("refresh-1");
    } finally { vi.useRealTimers(); rmSync(lock, { force: true }); }
  });

  it("clears a stale auth.lock left by a crashed process", async () => {
    auth.saveAuth(tokens(Date.now() - 1));
    const lockFile = join(home, "auth.lock");
    writeFileSync(lockFile, "99999:0\n");
    const past = new Date(Date.now() - 30_000);
    utimesSync(lockFile, past, past);
    const fetch = vi.fn(async () =>
      Response.json({ access_token: "access-after-stale", refresh_token: "refresh-after-stale", expires_in: 3600, user: { id: "u1" } }),
    );
    vi.stubGlobal("fetch", fetch);

    expect(await auth.getValidToken()).toBe("access-after-stale");
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("stays signed in when a refusal is not about the token", async () => {
    auth.saveAuth(tokens(Date.now() - 1));
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ error_code: "over_request_rate_limit" }, { status: 429 })));
    expect(await auth.getValidToken()).toBeNull();
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ error_code: "validation_failed" }, { status: 400 })));
    expect(await auth.getValidToken()).toBeNull();
    expect(auth.loadAuth()).toMatchObject({ refreshToken: "refresh-1" });
  });

  it("keeps the session another process rotated even when its own token was refused for good", async () => {
    auth.saveAuth(tokens(Date.now() + 30_000));
    vi.stubGlobal("fetch", vi.fn(async () => {
      auth.saveAuth({ ...tokens(Date.now() + 3_600_000), accessToken: "access-elsewhere", refreshToken: "refresh-elsewhere" });
      return Response.json({ error_code: "refresh_token_already_used" }, { status: 400 });
    }));
    expect(await auth.getValidToken()).toBe("access-elsewhere");
    expect(auth.loadAuth()).toMatchObject({ refreshToken: "refresh-elsewhere" });
  });

  it("keeps tokens the server already rotated even if the caller gave up waiting", async () => {
    auth.saveAuth(tokens(Date.now() - 1));
    const caller = new AbortController();
    vi.stubGlobal("fetch", vi.fn(async () => {
      caller.abort();
      return Response.json({ access_token: "access-2", refresh_token: "refresh-2", expires_in: 3600, user: { id: "u1" } });
    }));
    expect(await auth.getValidToken({ signal: caller.signal })).toBeNull();
    expect(auth.loadAuth()).toMatchObject({ accessToken: "access-2", refreshToken: "refresh-2" });
  });

  it("takes the tokens another process refreshed meanwhile instead of giving up", async () => {
    auth.saveAuth(tokens(Date.now() + 30_000));
    // The desktop app refreshed first: the old refresh token is spent, and refused.
    vi.stubGlobal("fetch", vi.fn(async () => {
      auth.saveAuth({ ...tokens(Date.now() + 3_600_000), accessToken: "access-elsewhere", refreshToken: "refresh-elsewhere" });
      return new Response("already used", { status: 400 });
    }));
    expect(await auth.getValidToken()).toBe("access-elsewhere");
  });

  it("has no token when nobody is logged in", async () => {
    auth.clearAuth();
    expect(await auth.getValidToken()).toBeNull();
  });

  it("does not restore an account that signed out during token refresh", async () => {
    auth.saveAuth(tokens(Date.now() - 1));
    vi.stubGlobal("fetch", vi.fn(async () => {
      auth.clearAuth();
      return Response.json({ access_token: "access-2", refresh_token: "refresh-2", expires_in: 3600, user: { id: "u1" } });
    }));
    expect(await auth.getValidToken()).toBeNull();
    expect(auth.loadAuth()).toBeNull();
  });
});

describe("direct refresh against api.itool.tech", () => {
  it("refreshes directly against api.itool.tech without touching www.itool.tech", async () => {
    const fetch = vi.fn(async (url: string, init?: RequestInit) => {
      expect(url).toBe("https://api.itool.tech/auth/v1/token?grant_type=refresh_token");
      expect(init?.headers).toMatchObject({ "Content-Type": "application/json", apikey: "itool-core" });
      return Response.json({ access_token: "access-2", refresh_token: "refresh-2", expires_in: 3600, user: { id: "u1", email: "me@example.com" } });
    });
    vi.stubGlobal("fetch", fetch);
    auth.saveAuth(tokens(Date.now() + 30_000));
    expect(await auth.getValidToken()).toBe("access-2");
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(auth.loadAuth()).toMatchObject({ accessToken: "access-2", refreshToken: "refresh-2" });
  });

  it("keeps the session when api.itool.tech returns a malformed 200 payload", async () => {
    auth.saveAuth(tokens(Date.now() - 1));
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ access_token: "only-access" })));
    expect(await auth.getValidToken()).toBeNull();
    expect(auth.loadAuth()).not.toBeNull();
  });

  it("does not abort the in-flight refresh fetch when a per-request caller signal aborts", async () => {
    auth.saveAuth(tokens(Date.now() - 1));
    const caller = new AbortController();
    let seenSignalAborted: boolean | undefined;
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init?: RequestInit) => {
      caller.abort();
      seenSignalAborted = init?.signal?.aborted;
      return Response.json({ access_token: "access-after-abort", refresh_token: "refresh-after-abort", expires_in: 3600, user: { id: "u1" } });
    }));
    expect(await auth.getValidToken({ signal: caller.signal })).toBeNull();
    expect(seenSignalAborted).toBe(false);
    expect(auth.loadAuth()).toMatchObject({ accessToken: "access-after-abort", refreshToken: "refresh-after-abort" });
  });

  it("does not steal a 120s-old auth.lock while its owner PID is still alive (macOS sleep/wake safety, P0-4)", async () => {
    vi.useFakeTimers();
    const lock = join(home, "auth.lock");
    try {
      auth.saveAuth(tokens(Date.now() - 1));
      writeFileSync(lock, `${process.pid}:alive-token:${Date.now()}\n`);
      const past = new Date(Date.now() - 120_000);
      utimesSync(lock, past, past);
      const fetch = vi.fn();
      vi.stubGlobal("fetch", fetch);
      const pending = auth.getValidToken();
      await vi.advanceTimersByTimeAsync(16_100);
      expect(await pending).toBeNull();
      expect(fetch).not.toHaveBeenCalled();
      expect(auth.loadAuth()?.refreshToken).toBe("refresh-1");
    } finally {
      vi.useRealTimers();
      rmSync(lock, { force: true });
    }
  });

  it("clears pending-account-leave.json whenever saveAuth writes a fresh login (P0-5)", () => {
    const marker = join(home, "pending-account-leave.json");
    writeFileSync(marker, JSON.stringify({ requestedAt: Date.now() }));
    auth.saveAuth(tokens(Date.now() + 3_600_000));
    expect(existsSync(marker)).toBe(false);
  });

  it("waits briefly on refresh_token_already_used and itool-core invalid_refresh_token to pick up a sibling save", async () => {
    for (const payload of [
      { body: { error_code: "refresh_token_already_used" }, status: 400 },
      { body: { error: { code: "invalid_refresh_token", message: "会话已失效，请重新登录" } }, status: 401 },
    ]) {
      auth.saveAuth(tokens(Date.now() - 1));
      vi.stubGlobal("fetch", vi.fn(async () => {
        setTimeout(() => {
          auth.saveAuth({ ...tokens(Date.now() + 3_600_000), accessToken: "access-sibling", refreshToken: "refresh-sibling" });
        }, 40);
        return Response.json(payload.body, { status: payload.status });
      }));
      expect(await auth.getValidToken()).toBe("access-sibling");
      expect(auth.loadAuth()).toMatchObject({ refreshToken: "refresh-sibling" });
    }
  });

  it("computes a finite expiresAt even when expires_in is omitted in a 200 refresh response", async () => {
    auth.saveAuth(tokens(Date.now() - 1));
    vi.stubGlobal("fetch", vi.fn(async () =>
      Response.json({ access_token: "access-no-exp", refresh_token: "refresh-no-exp", user: { id: "u1" } }),
    ));
    expect(await auth.getValidToken()).toBe("access-no-exp");
    const saved = auth.loadAuth();
    expect(saved?.expiresAt).toBeGreaterThan(Date.now() + 3_000_000);
  });
});
