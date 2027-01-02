import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, mkdir, readFile, readdir, rm, stat, symlink, writeFile, appendFile } from "node:fs/promises";
import { createServer, request } from "node:http";
import { spawn } from "node:child_process";
import { createServer as createSocketServer, type Socket } from "node:net";
import { createRequire } from "node:module";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";
import { hostPaths, windowsPipe } from "@linkshell/host";
import { once } from "node:events";
import WebSocket, { WebSocketServer } from "ws";
import { ELECTRON_WORKSPACE_ORIGIN, startDesktopWorkspace, type DesktopWorkspace } from "../src/commands/desktop-workspace.js";
import { DesktopClientState } from "../src/commands/desktop-workspace-state.js";
import { getValidToken, loadAuth } from "../src/auth.js";
import { runLogin } from "../src/commands/login.js";
import { loginWithOAuth, loginWithPassword, openInBrowser } from "../src/commands/sign-in.js";
import { LoginError } from "../src/commands/login-error.js";
import { runLogout } from "../src/commands/logout.js";
import { followAccountGateway, refreshGateway, resolveHostMode } from "../src/commands/host.js";

vi.mock("../src/auth.js", () => ({
  drainAccountRefreshOnExit: vi.fn(async () => {}),
  loadAuth: vi.fn(),
  getValidToken: vi.fn(),
  ACCOUNT_URL: "https://api.itool.tech",
  ACCOUNT_ANON_KEY: "itool-core",
}));
vi.mock("../src/commands/login.js", () => ({ runLogin: vi.fn() }));
vi.mock("../src/commands/sign-in.js", () => ({ loginWithPassword: vi.fn(), loginWithOAuth: vi.fn(), openInBrowser: vi.fn() }));
vi.mock("../src/commands/logout.js", () => ({ runLogout: vi.fn() }));
vi.mock("../src/commands/host.js", () => ({ silenceSqliteWarning: vi.fn(), refreshGateway: vi.fn(), followAccountGateway: vi.fn(), resolveHostMode: vi.fn() }));

let directory: string;
let assets: string;
let home: string;
let hostSocket: string;
const cleanups: (() => Promise<unknown>)[] = [];

beforeEach(async () => {
  vi.resetAllMocks();
  vi.mocked(resolveHostMode).mockResolvedValue({ hostMode: "app", serviceInstalled: false, serviceRunning: false });
  directory = await mkdtemp(join(tmpdir(), "linkshell-workspace-"));
  assets = join(directory, "assets");
  home = join(directory, "home");
  hostSocket = process.platform === "win32" ? windowsPipe(home, "workspace-test") : join(directory, "host.sock");
  await mkdir(join(assets, "preview"), { recursive: true });
  await mkdir(join(assets, "assets"), { recursive: true });
  await writeFile(join(assets, "index.html"), "<!doctype html><title>Workspace</title>");
  await writeFile(join(assets, "assets", "app.js"), "window.workspace = true;");
  await writeFile(join(assets, "preview", "bridge.html"), "<!doctype html><title>Preview</title>");
  await writeFile(join(assets, "preview", "worker.js"), "self.preview = true;");
});

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  await rm(directory, { recursive: true, force: true });
  vi.restoreAllMocks();
});

async function workspace() {
  const server = await startDesktopWorkspace({ assets, home, hostSocket });
  cleanups.push(() => server.stop());
  const url = new URL(server.url);
  const token = new URLSearchParams(url.hash.slice(1)).get("desktop")!;
  const origin = url.origin;
  const headers = { authorization: `Bearer ${token}`, origin };
  return { ...server, origin, token, headers, ws: `${origin.replace("http:", "ws:")}/desktop/host?token=${token}` };
}

function http(origin: string, path: string, headers: Record<string, string>) {
  return new Promise<{ status: number; body: string; headers: Record<string, unknown> }>((resolve, reject) => {
    const req = request(`${origin}${path}`, { headers }, (res) => {
      let text = "";
      res.on("data", (chunk) => { text += String(chunk); });
      res.on("end", () => resolve({ status: res.statusCode!, body: text, headers: res.headers }));
    });
    req.on("error", reject); req.end();
  });
}

async function fakeHost(relayId?: string, naming?: { defaultName: string; customName: string; configured: boolean }) {
  const server = createServer();
  const peers = new WebSocketServer({ server });
  const received: { method: string; id?: number | string }[] = [];
  peers.on("connection", (client) => client.on("message", (raw) => {
    const message = JSON.parse(raw.toString());
    received.push(message);
    const result = message.method === "machine.info"
      ? { machineId: "this-mac", hostname: naming?.customName ?? "Studio.local", platform: "darwin", hostVersion: "1.0.0", agents: [], ...(naming ? { naming } : {}) }
      : message.method === "gateway.status"
        ? { status: relayId ? "online" : "off", devices: [], ...(relayId ? { machine: { id: relayId, name: "Studio" } } : {}) }
      : { sessions: [] };
    client.send(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }));
  }));
  await new Promise<void>((resolve) => server.listen(hostSocket, resolve));
  cleanups.push(async () => {
    for (const client of peers.clients) client.terminate();
    await Promise.all([
      new Promise<void>((resolve) => peers.close(() => resolve())),
      new Promise<void>((resolve) => server.close(() => resolve())),
    ]);
  });
  return { peers, received };
}

async function connected(url: string, origin: string): Promise<WebSocket> {
  const socket = new WebSocket(url, { origin });
  cleanups.push(async () => { socket.terminate(); });
  await once(socket, "open");
  return socket;
}

function nextMessage(socket: WebSocket) {
  return once(socket, "message").then(([value]) => JSON.parse(String(value)));
}

async function openSse(
  origin: string,
  path: string,
  headers: Record<string, string>,
): Promise<{ events: Array<{ event: string; data: unknown }>; close: () => Promise<void> }> {
  const controller = new AbortController();
  const events: Array<{ event: string; data: unknown }> = [];
  const res = await fetch(`${origin}${path}`, { headers, signal: controller.signal });
  expect(res.status).toBe(200);
  expect(res.headers.get("content-type")).toContain("text/event-stream");
  const reader = res.body!.getReader();
  const pump = (async () => {
    const decoder = new TextDecoder();
    let buffer = "";
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true }).replace(/\r\n?/g, "\n");
        let idx = buffer.indexOf("\n\n");
        while (idx !== -1) {
          const block = buffer.slice(0, idx);
          buffer = buffer.slice(idx + 2);
          let event = "message";
          const dataLines: string[] = [];
          for (const line of block.split("\n")) {
            if (!line || line.startsWith(":")) continue;
            if (line.startsWith("event:")) event = line.slice(6).trim();
            else if (line.startsWith("data:")) dataLines.push(line.slice(5).trimStart());
          }
          if (dataLines.length > 0) {
            const raw = dataLines.join("\n");
            let data: unknown = raw;
            try { data = JSON.parse(raw); } catch { /* plain text */ }
            events.push({ event, data });
          }
          idx = buffer.indexOf("\n\n");
        }
      }
    } catch { /* aborted on close */ }
  })();
  const close = async () => {
    controller.abort();
    await reader.cancel().catch(() => undefined);
    await pump;
  };
  cleanups.push(close);
  return { events, close };
}

describe("native desktop workspace service", () => {
  it("isolates the preview origin and exposes no capability or account data in static configuration", async () => {
    const server = await workspace();
    const config = await fetch(`${server.origin}/config.js`);
    const text = await config.text();
    expect(text).toContain('"desktop":true');
    expect(text).toContain(`"desktopPlatform":"${process.platform}"`);
    expect(text).toContain('"deployment":"official"');
    expect(text).toContain(server.origin.replace("127.0.0.1", "localhost"));
    expect(text).not.toContain(server.token);
    expect(text).not.toMatch(/accessToken|refreshToken|signSecret/);
    expect((await fetch(`${server.origin}/`)).headers.get("x-frame-options")).toBe("DENY");
    expect((await fetch(`${server.origin}/preview/worker.js`)).status).toBe(404);
    const previewHeaders = { host: new URL(server.origin).host.replace("127.0.0.1", "localhost") };
    expect((await http(server.origin, "/preview/bridge.html", previewHeaders)).status).toBe(200);
    expect((await http(server.origin, "/preview/worker.js", previewHeaders)).status).toBe(200);
    for (const path of ["/", "/config.js", "/desktop/bootstrap", "/desktop/account", "/assets/app.js"]) {
      expect((await http(server.origin, path, { ...previewHeaders, ...server.headers })).status).toBe(404);
    }
  });

  it("requires a capability and exact Host and Origin, without enabling CORS", async () => {
    const server = await workspace();
    expect((await fetch(`${server.origin}/desktop/bootstrap`)).status).toBe(401);
    const badToken = await fetch(`${server.origin}/desktop/bootstrap`, { headers: { ...server.headers, authorization: "Bearer invalid" } });
    expect(badToken.status).toBe(401);
    expect(badToken.headers.has("access-control-allow-origin")).toBe(false);
    expect((await http(server.origin, "/desktop/bootstrap", { ...server.headers, host: "hostile.example" })).status).toBe(403);
    expect((await fetch(`${server.origin}/desktop/bootstrap`, { headers: { ...server.headers, origin: "https://hostile.example" } })).status).toBe(403);
    expect((await fetch(`${server.origin}/desktop/bootstrap`, { headers: { ...server.headers, origin: "null" } })).status).toBe(403);
    expect((await fetch(`${server.origin}/desktop/logout`, { method: "POST", headers: { authorization: server.headers.authorization } })).status).toBe(403);
    expect((await fetch(`${server.origin}/desktop/bootstrap`, { headers: { authorization: server.headers.authorization } })).status).toBe(200);
    expect(runLogout).not.toHaveBeenCalled();
  });

  it("retains an independent private device identity and serialized preferences across launches", async () => {
    const server = await workspace();
    const initial = await (await fetch(`${server.origin}/desktop/bootstrap`, { headers: server.headers })).json();
    expect(initial).toMatchObject({ storage: {}, identity: { signSecret: expect.any(String), boxSecret: expect.any(String) } });
    expect(initial).not.toHaveProperty("localComputer");
    if (process.platform !== "win32") expect((await stat(join(home, "desktop-client.json"))).mode & 0o777).toBe(0o600);
    const save = async (key: string, value: unknown) => fetch(`${server.origin}/desktop/storage`, {
      method: "PUT", headers: { ...server.headers, "content-type": "application/json" }, body: JSON.stringify({ key, value }),
    });
    const saved = await Promise.all(Array.from({ length: 30 }, (_, index) => save(`draft.wss://gateway.example/${index}`, { text: `草稿 ${index}` })));
    expect(saved.every((response) => response.status === 200)).toBe(true);
    await save("draft.wss://gateway.example/0", null);
    await server.stop();
    const next = await workspace();
    const restored = await (await fetch(`${next.origin}/desktop/bootstrap`, { headers: next.headers })).json();
    expect(restored.identity).toEqual(initial.identity);
    expect(Object.keys(restored.storage)).toHaveLength(29);
    expect(restored.storage["draft.wss://gateway.example/29"]).toEqual({ text: "草稿 29" });
    expect(next.token).not.toBe(server.token);
    expect((await readdir(home)).filter((file) => file.endsWith(".tmp"))).toEqual([]);
  });

  it("rejects prototype keys, oversized bodies and malformed state without losing existing pairings", async () => {
    const server = await workspace();
    const put = (payload: unknown) => fetch(`${server.origin}/desktop/storage`, {
      method: "PUT", headers: { ...server.headers, "content-type": "application/json" }, body: JSON.stringify(payload),
    });
    expect((await put({ key: "__proto__", value: { polluted: true } })).status).toBe(400);
    expect((await put({ key: "constructor", value: "bad" })).status).toBe(400);
    expect((await put({ key: "draft", value: "a".repeat(1024 * 1024) })).status).toBe(413);
    expect((await put({ key: "draft" })).status).toBe(400);
    const state = await DesktopClientState.open(home);
    await expect(state.set("huge", "x".repeat(9 * 1024 * 1024))).rejects.toThrow();
    await state.set("small", "kept");
    expect(state.snapshot().storage).toEqual({ small: "kept" });
    await server.stop();
    await writeFile(join(home, "desktop-client.json"), "damaged pairing file");
    await expect(workspace()).rejects.toThrow();
    expect(await readFile(join(home, "desktop-client.json"), "utf8")).toBe("damaged pairing file");
  });

  it.skipIf(process.platform === "win32")("serves only regular bundled files, never a symlink or a filesystem path", async () => {
    await writeFile(join(directory, "private.txt"), "private-host-secret");
    await symlink(join(directory, "private.txt"), join(assets, "private.txt"));
    const server = await workspace();
    for (const path of ["/private.txt", "/..%2fprivate.txt", "/%2e%2e/private.txt"]) {
      const result = await http(server.origin, path, {});
      expect(result.status).toBe(404);
      expect(result.body).not.toContain("private-host-secret");
    }
  });

  it("shares only current access credentials and delegates account actions without starting a host", async () => {
    vi.mocked(loadAuth).mockReturnValue({ userId: "u1", email: "me@example.com", accessToken: "access-current", refreshToken: "refresh-private", expiresAt: 1 });
    vi.mocked(getValidToken).mockResolvedValue("access-current");
    const server = await workspace();
    const account = await (await fetch(`${server.origin}/desktop/account`, { headers: server.headers })).json();
    expect(account).toEqual({ userId: "u1", email: "me@example.com", accessToken: "access-current" });
    expect(JSON.stringify(account)).not.toContain("refresh-private");
    vi.mocked(getValidToken).mockResolvedValue("stale-user-token");
    expect(await (await fetch(`${server.origin}/desktop/account`, { headers: server.headers })).json()).not.toHaveProperty("accessToken");
    vi.mocked(runLogin).mockResolvedValue({ success: true, userId: "u1", email: "me@example.com", accessToken: "access-current", plan: "pro" });
    vi.mocked(followAccountGateway).mockResolvedValue(true);
    vi.mocked(refreshGateway).mockClear();
    expect((await fetch(`${server.origin}/desktop/login`, { method: "POST", headers: server.headers })).status).toBe(200);
    expect(runLogin).toHaveBeenCalledWith({ signal: expect.any(AbortSignal) });
    expect(followAccountGateway).toHaveBeenCalledWith("pro", { startIfStopped: true });
    expect(refreshGateway).not.toHaveBeenCalled();
    vi.mocked(refreshGateway).mockClear();
    expect((await fetch(`${server.origin}/desktop/logout`, { method: "POST", headers: server.headers })).status).toBe(200);
    expect(runLogout).toHaveBeenCalledOnce();
    expect(refreshGateway).not.toHaveBeenCalled();
    expect((await readdir(home)).sort()).toEqual(["desktop-client.json"]);
  });

  it("proxies membership and referral directly to api.itool.tech without exposing cross-origin calls to the WebView", async () => {
    vi.mocked(loadAuth).mockReturnValue({ userId: "u1", email: "me@example.com", accessToken: "access-current", refreshToken: "refresh-private", expiresAt: Date.now() + 3_600_000 });
    vi.mocked(getValidToken).mockResolvedValue("access-current");
    const realFetch = globalThis.fetch;
    const remoteCalls: string[] = [];
    const validUntil = new Date(Date.now() + 86_400_000).toISOString();
    vi.stubGlobal("fetch", async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.startsWith("http://127.0.0.1:")) return realFetch(input, init);
      remoteCalls.push(url);
      if (url === "https://api.itool.tech/rest/v1/rpc/itool_entitlement") {
        return Response.json({ ok: true, product: "linkshell", active: true, tier: "yearly", valid_until: validUntil, server_time: new Date().toISOString() });
      }
      if (url === "https://api.itool.tech/rest/v1/rpc/itool_my_referral") {
        return Response.json({ ok: true, code: "AB2C3D4E", invited: 2, rewarded: 1, earned_days: 30 });
      }
      throw new Error(`unexpected fetch to ${url}`);
    });
    try {
      const server = await workspace();
      const membershipRes = await realFetch(`${server.origin}/desktop/membership?userId=u1`, { headers: server.headers });
      expect(membershipRes.status).toBe(200);
      expect(await membershipRes.json()).toMatchObject({ plan: "pro", tier: "yearly", expiresAt: validUntil });

      const referralRes = await realFetch(`${server.origin}/desktop/referral?userId=u1&locale=en`, { headers: server.headers });
      expect(referralRes.status).toBe(200);
      expect(await referralRes.json()).toMatchObject({ code: "AB2C3D4E", invited: 2, rewarded: 1, earnedDays: 30, shareUrl: "https://www.itool.tech/en/pro?product=linkshell&ref=AB2C3D4E" });

      const mismatchRes = await realFetch(`${server.origin}/desktop/membership?userId=other-user`, { headers: server.headers });
      expect(mismatchRes.status).toBe(409);

      expect(remoteCalls).toEqual([
        "https://api.itool.tech/rest/v1/rpc/itool_entitlement",
        "https://api.itool.tech/rest/v1/rpc/itool_my_referral",
      ]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("signs in with a password from the request body and shows only its own refusals", async () => {
    vi.mocked(loadAuth).mockReturnValue({ userId: "u1", email: "me@example.com", accessToken: "access-current", refreshToken: "refresh-private", expiresAt: 1 });
    vi.mocked(getValidToken).mockResolvedValue("access-current");
    const server = await workspace();
    const post = (value: unknown) => fetch(`${server.origin}/desktop/login`, { method: "POST", headers: { ...server.headers, "content-type": "application/json" }, body: JSON.stringify(value) });
    vi.mocked(loginWithPassword).mockResolvedValue({ success: true, userId: "u1", email: "me@example.com", accessToken: "access-current", plan: "free" });
    const signedIn = await post({ method: "password", email: "me@example.com", password: "pw" });
    expect(signedIn.status).toBe(200);
    expect(await signedIn.json()).toEqual({ userId: "u1", email: "me@example.com", accessToken: "access-current" });
    expect(loginWithPassword).toHaveBeenCalledWith({ email: "me@example.com", password: "pw", signal: expect.any(AbortSignal) });
    expect(runLogin).not.toHaveBeenCalled();

    vi.mocked(loginWithPassword).mockRejectedValue(new LoginError("invalid_credentials"));
    const refused = await post({ method: "password", email: "me@example.com", password: "wrong" });
    expect(refused.status).toBe(409);
    expect((await refused.json()).error).toContain("邮箱或密码不正确");
    vi.mocked(loginWithPassword).mockRejectedValue(new Error("EACCES /Users/me/.linkshell/auth.json"));
    expect(await (await post({ method: "password", email: "me@example.com", password: "pw" })).json()).toEqual({ error: "登录未完成，请重试" });

    expect((await post({ method: "password", email: "me@example.com" })).status).toBe(400);
    expect((await post({ method: "gitlab" })).status).toBe(400);
  });

  it("shares a provider sign-in's link while it waits, and cancels it on request", async () => {
    const server = await workspace();
    let started!: () => void;
    const waiting = new Promise<void>((resolve) => { started = resolve; });
    vi.mocked(loginWithOAuth).mockImplementation(({ signal, open }) => new Promise((_resolve, reject) => {
      void open?.("https://api.itool.tech/auth/v1/authorize?provider=github");
      started();
      signal!.addEventListener("abort", () => reject(new LoginError("cancelled")), { once: true });
    }));
    const pending = fetch(`${server.origin}/desktop/login`, { method: "POST", headers: { ...server.headers, "content-type": "application/json" }, body: JSON.stringify({ method: "github" }) });
    await waiting;
    expect(openInBrowser).toHaveBeenCalledWith("https://api.itool.tech/auth/v1/authorize?provider=github");
    const state = await (await fetch(`${server.origin}/desktop/login`, { headers: server.headers })).json();
    expect(state).toEqual({ pending: { method: "github", url: "https://api.itool.tech/auth/v1/authorize?provider=github" } });
    expect((await fetch(`${server.origin}/desktop/login`, { method: "DELETE", headers: server.headers })).status).toBe(200);
    const cancelled = await pending;
    expect(cancelled.status).toBe(409);
    expect((await cancelled.json()).error).toBe("已取消登录。");
    expect(await (await fetch(`${server.origin}/desktop/login`, { headers: server.headers })).json()).toEqual({ pending: null });
    expect(vi.mocked(loginWithOAuth).mock.calls[0]![0]).toMatchObject({ provider: "github" });
  });

  it("reports a session the server ended as signed out, and has the host leave the account", async () => {
    vi.mocked(loadAuth).mockReturnValueOnce({ userId: "u1", email: "me@example.com", accessToken: "access-dead", refreshToken: "refresh-dead", expiresAt: 1 });
    vi.mocked(loadAuth).mockReturnValue(null);
    vi.mocked(getValidToken).mockResolvedValue(null);
    const server = await workspace();
    expect(await (await fetch(`${server.origin}/desktop/account`, { headers: server.headers })).json()).toEqual({});
    expect(refreshGateway).toHaveBeenCalledOnce();
  });

  it("cancels pending browser login on shutdown and hides internal exception details", async () => {
    const server = await workspace();
    let aborted = false;
    vi.mocked(runLogin).mockImplementation(({ signal } = {}) => new Promise((resolve) => {
      signal!.addEventListener("abort", () => { aborted = true; resolve(null); });
    }));
    const pending = fetch(`${server.origin}/desktop/login`, { method: "POST", headers: server.headers }).catch(() => undefined);
    await vi.waitFor(() => expect(runLogin).toHaveBeenCalledOnce());
    await server.stop();
    await pending;
    expect(aborted).toBe(true);
    const restarted = await workspace();
    vi.mocked(getValidToken).mockRejectedValue(new Error("secret-refresh-token=/sensitive/path"));
    const failed = await fetch(`${restarted.origin}/desktop/account`, { headers: restarted.headers });
    expect(failed.status).toBe(500);
    expect(await failed.text()).not.toMatch(/secret-refresh|sensitive/);
  });

  it("discovers the running local host and proxies client RPC and notifications while refusing shim methods", async () => {
    const host = await fakeHost();
    const server = await workspace();
    const result = await (await fetch(`${server.origin}/desktop/local`, { headers: server.headers })).json();
    expect(result.computer).toMatchObject({ key: "desktop:local", gateway: "desktop:local", machine: { id: "this-mac", name: "Studio", online: true } });
    const client = await connected(server.ws, server.origin);
    let response = nextMessage(client);
    client.send(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "sessions.list", params: {} }));
    expect(await response).toEqual({ jsonrpc: "2.0", id: 1, result: { sessions: [] } });
    response = nextMessage(client);
    for (const peer of host.peers.clients) peer.send(JSON.stringify({ jsonrpc: "2.0", method: "session.notice", params: { sessionId: "s1" } }));
    expect(await response).toMatchObject({ method: "session.notice" });
    response = nextMessage(client);
    client.send(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "desktop.openPath", params: { path: "/repo", app: "cursor" } }));
    expect(await response).toEqual({ jsonrpc: "2.0", id: 2, result: { sessions: [] } });
    for (const method of ["desktop.shutdown", "desktop.attach", "desktop.yielded", "made.up", "__proto__"]) {
      response = nextMessage(client);
      client.send(JSON.stringify({ jsonrpc: "2.0", id: 3, method, params: {} }));
      expect(await response).toMatchObject({ id: 3, error: { code: -32601 } });
      expect(host.received.some((item) => item.method === method)).toBe(false);
    }
    const closed = once(client, "close");
    await server.stop();
    await closed;
    await vi.waitFor(() => expect(host.peers.clients.size).toBe(0));
  });

  it("serves read-only management snapshots on the warm sidecar without sessions or screen probing", async () => {
    const host = await fakeHost("relay-snap-id");
    const server = await startDesktopWorkspace({ assets, home, hostSocket, version: "0.10.99" });
    cleanups.push(() => server.stop());
    const url = new URL(server.url);
    const token = new URLSearchParams(url.hash.slice(1)).get("desktop")!;
    const headers = { authorization: `Bearer ${token}`, origin: url.origin };

    expect((await fetch(`${url.origin}/desktop/snapshot`)).status).toBe(401);
    const previewHeaders = { host: url.host.replace("127.0.0.1", "localhost"), ...headers };
    expect((await http(url.origin, "/desktop/snapshot", previewHeaders)).status).toBe(404);

    const liveRes = await fetch(`${url.origin}/desktop/snapshot`, { headers });
    expect(liveRes.status).toBe(200);
    const live = await liveRes.json();
    expect(live).toMatchObject({
      schema: 1,
      status: "running",
      cliVersion: "0.10.99",
      home,
      account: { state: "signed-out" },
      machine: { machineId: "this-mac", hostVersion: "1.0.0" },
      gateway: { status: "online", machine: { id: "relay-snap-id" } },
    });
    expect(live).not.toHaveProperty("sessions");
    expect(live).not.toHaveProperty("screen");
    expect(host.received.some((item) => item.method === "sessions.list")).toBe(false);
    expect(host.received.some((item) => item.method === "screen.access")).toBe(false);
  });

  it("reports a stopped host cleanly from /desktop/snapshot when no host answers", async () => {
    const server = await workspace();
    const res = await fetch(`${server.origin}/desktop/snapshot`, { headers: server.headers });
    expect(res.status).toBe(200);
    const snap = await res.json();
    expect(snap).toMatchObject({ schema: 1, status: "stopped", home, account: { state: "signed-out" }, access: { password: false } });
    expect((await readdir(home)).sort()).toEqual(["desktop-client.json"]);
  });

  it("discovers the host's separate relay identity without replacing its local machine UUID", async () => {
    await fakeHost("signing-identity-id");
    const server = await workspace();
    const result = await (await fetch(`${server.origin}/desktop/local`, { headers: server.headers })).json();
    expect(result.computer).toMatchObject({
      key: "desktop:local", relayId: "signing-identity-id",
      machine: { id: "this-mac", signKey: "", boxKey: "" },
    });
    expect(result.computer).not.toHaveProperty("signSecret");
  });

  it("preserves an explicit shared name and its authority through local desktop discovery", async () => {
    await fakeHost("signing-identity-id", { defaultName: "Studio", customName: "studio.local", configured: true });
    const server = await workspace();
    const result = await (await fetch(`${server.origin}/desktop/local`, { headers: server.headers })).json();
    expect(result.computer).toMatchObject({
      key: "desktop:local", relayId: "signing-identity-id",
      machine: { id: "this-mac", name: "studio.local", namingConfigured: true },
    });
  });

  it("rejects unauthorized WebSocket upgrades and explains an offline local host", async () => {
    const server = await workspace();
    for (const [url, options] of [
      [server.ws, { origin: "https://hostile.example" }],
      [server.ws, {}],
      [server.ws.replace(server.token, "invalid"), { origin: server.origin }],
      [server.ws, { origin: server.origin, headers: { host: "localhost:9999" } }],
    ] as const) {
      const rejected = await new Promise<number>((resolve, reject) => {
        const client = new WebSocket(url, options);
        client.on("unexpected-response", (_request, response) => { response.resume(); client.terminate(); resolve(response.statusCode!); });
        client.on("error", () => {});
        client.on("open", () => { client.terminate(); reject(new Error("unauthorized upgrade accepted")); });
      });
      expect(rejected).toBe(403);
    }
    const client = await connected(server.ws, server.origin);
    const [code, reason] = await once(client, "close");
    expect(code).toBe(1013);
    expect(String(reason)).toContain("本机服务未运行");
  });

  it("bounds unresponsive local handshakes and aborts discovery sockets when the workspace closes", async () => {
    const hanging = createSocketServer();
    const sockets = new Set<Socket>();
    hanging.on("connection", (socket) => {
      sockets.add(socket);
      socket.on("close", () => sockets.delete(socket));
      socket.resume();
    });
    await new Promise<void>((resolve) => hanging.listen(hostSocket, resolve));
    cleanups.push(async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => hanging.close(() => resolve()));
    });
    const server = await workspace();
    const started = Date.now();
    const bootstrap = await (await fetch(`${server.origin}/desktop/bootstrap`, { headers: server.headers })).json();
    expect(bootstrap).toMatchObject({ identity: { id: expect.any(String) }, storage: {} });
    expect(bootstrap).not.toHaveProperty("localComputer");
    expect(Date.now() - started).toBeLessThan(3_000);
    await vi.waitFor(() => expect(sockets.size).toBe(0));
    const pending = fetch(`${server.origin}/desktop/local`, { headers: server.headers }).catch(() => undefined);
    await vi.waitFor(() => expect(sockets.size).toBe(1));
    await server.stop();
    await pending;
    await vi.waitFor(() => expect(sockets.size).toBe(0));
  });

  it("streams real-time snapshot, local, gateway.changed and pairing.done events over /desktop/events and releases the watcher when idle", async () => {
    let gatewayStatus: "online" | "offline" = "online";
    const serverHttp = createServer();
    const peers = new WebSocketServer({ server: serverHttp });
    peers.on("connection", (client) => client.on("message", (raw) => {
      const msg = JSON.parse(raw.toString());
      const result = msg.method === "machine.info"
        ? { machineId: "mac-sse", hostname: "Studio.local", platform: "darwin", hostVersion: "1.2.3", agents: [] }
        : msg.method === "gateway.status"
          ? { status: gatewayStatus, devices: [], machine: { id: "relay-sse", name: "Studio" } }
          : msg.method === "access.status"
            ? { password: false }
            : {};
      client.send(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }));
    }));
    await new Promise<void>((resolve) => serverHttp.listen(hostSocket, resolve));
    cleanups.push(async () => {
      for (const client of peers.clients) client.terminate();
      await Promise.all([
        new Promise<void>((resolve) => peers.close(() => resolve())),
        new Promise<void>((resolve) => serverHttp.close(() => resolve())),
      ]);
    });

    const server = await workspace();
    // Demand-driven watcher holds zero sockets before any SSE subscriber attaches.
    expect(peers.clients.size).toBe(0);

    const sse = await openSse(server.origin, "/desktop/events", server.headers);
    await vi.waitFor(() => {
      expect(sse.events.some((e) => e.event === "snapshot")).toBe(true);
      expect(sse.events.some((e) => e.event === "local")).toBe(true);
      expect(sse.events.some((e) => e.event === "account")).toBe(true);
    });
    expect(peers.clients.size).toBe(1);

    // Host emits pairing.done -> sidecar forwards immediately over SSE.
    for (const peer of peers.clients) {
      peer.send(JSON.stringify({
        jsonrpc: "2.0",
        method: "pairing.done",
        params: { device: { id: "dev-99", name: "iPhone 17 Pro" } },
      }));
    }
    await vi.waitFor(() => {
      expect(sse.events.some((e) =>
        e.event === "pairing.done" &&
        (e.data as { device?: { id?: string; name?: string } })?.device?.id === "dev-99",
      )).toBe(true);
    });

    // Host emits gateway.changed -> watcher applies pushed payload and broadcasts updated snapshot over SSE.
    gatewayStatus = "offline";
    for (const peer of peers.clients) {
      peer.send(JSON.stringify({
        jsonrpc: "2.0",
        method: "gateway.changed",
        params: { status: "offline", devices: [], machine: { id: "relay-sse", name: "Studio" } },
      }));
    }
    await vi.waitFor(() => {
      expect(sse.events.some((e) =>
        e.event === "snapshot" &&
        (e.data as { gateway?: { status?: string } })?.gateway?.status === "offline",
      )).toBe(true);
    });

    // Closing the last SSE subscriber shuts down the persistent HostControlWatcher socket.
    await sse.close();
    await vi.waitFor(() => expect(peers.clients.size).toBe(0));
  });

  it("streams incremental host.log updates and log rotation resets over /desktop/log/stream", async () => {
    await mkdir(home, { recursive: true });
    const logFile = join(home, "host.log");
    await writeFile(logFile, "2026-11-25T00:00:01.000Z [host] boot\n");

    const server = await workspace();
    const tail = await (await fetch(`${server.origin}/desktop/log`, { headers: server.headers })).json();
    expect(tail).toMatchObject({ path: logFile, text: expect.stringContaining("[host] boot") });

    const sse = await openSse(server.origin, "/desktop/log/stream", server.headers);
    await vi.waitFor(() => {
      expect(sse.events.some((e) =>
        e.event === "init" && (e.data as { text?: string })?.text?.includes("[host] boot"),
      )).toBe(true);
    });

    await appendFile(logFile, "2026-11-25T00:00:02.000Z [gateway] online\n");
    await vi.waitFor(() => {
      expect(sse.events.some((e) =>
        e.event === "append" && (e.data as { chunk?: string })?.chunk?.includes("[gateway] online"),
      )).toBe(true);
    }, { timeout: 5_000 });

    // Truncate file to simulate rotation -> emits `reset`.
    await writeFile(logFile, "2026-11-25T00:00:03.000Z [host] rotated\n");
    await vi.waitFor(() => {
      expect(sse.events.some((e) =>
        e.event === "reset" && (e.data as { text?: string })?.text?.includes("[host] rotated"),
      )).toBe(true);
    }, { timeout: 5_000 });

    await sse.close();
  });

  it("broadcasts OAuth login lifecycle over SSE and guards /desktop/action", async () => {
    vi.mocked(loadAuth).mockReturnValue({ userId: "u-sse", email: "sse@example.com", accessToken: "tok-sse", refreshToken: "ref", expiresAt: Date.now() + 60_000 });
    vi.mocked(getValidToken).mockResolvedValue("tok-sse");
    vi.mocked(loginWithOAuth).mockImplementation(async ({ open }) => {
      await open?.("https://api.itool.tech/auth/v1/authorize?provider=github");
      return { success: true, userId: "u-sse", email: "sse@example.com", accessToken: "tok-sse", plan: "pro" };
    });

    const server = await workspace();
    const sse = await openSse(server.origin, "/desktop/events", server.headers);
    await vi.waitFor(() => expect(sse.events.some((e) => e.event === "snapshot")).toBe(true));

    const loginRes = await fetch(`${server.origin}/desktop/login`, {
      method: "POST",
      headers: { ...server.headers, "content-type": "application/json" },
      body: JSON.stringify({ method: "github" }),
    });
    expect(loginRes.status).toBe(200);
    await vi.waitFor(() => {
      const loginEvents = sse.events.filter((e) => e.event === "login").map((e) => e.data as { state?: string; url?: string });
      expect(loginEvents.some((e) => e.state === "authorize" && e.url?.includes("provider=github"))).toBe(true);
      expect(loginEvents.some((e) => e.state === "done")).toBe(true);
    });

    // /desktop/action requires capability & exact Origin and rejects unknown actions with 409.
    expect((await fetch(`${server.origin}/desktop/action`, { method: "POST" })).status).toBe(401);
    expect((await fetch(`${server.origin}/desktop/action`, {
      method: "POST",
      headers: { authorization: server.headers.authorization, "content-type": "application/json" },
      body: JSON.stringify({ name: "unknown" }),
    })).status).toBe(403);
    const badAction = await fetch(`${server.origin}/desktop/action`, {
      method: "POST",
      headers: { ...server.headers, "content-type": "application/json" },
      body: JSON.stringify({ name: "does-not-exist" }),
    });
    expect(badAction.status).toBe(409);

    await sse.close();
  });

  it("issues single-use WS tickets for linkshell-app://workspace and rejects ticket replay or hostile Origin", async () => {
    await fakeHost("relay-ticket");
    const server = await workspace();

    // Unauthenticated ticket request rejected.
    expect((await fetch(`${server.origin}/desktop/ws-ticket`, { method: "POST" })).status).toBe(401);

    // Custom protocol Origin is allowed when authenticated with sidecar capability.
    const ticketRes = await fetch(`${server.origin}/desktop/ws-ticket`, {
      method: "POST",
      headers: { authorization: server.headers.authorization, origin: ELECTRON_WORKSPACE_ORIGIN },
    });
    expect(ticketRes.status).toBe(200);
    const issued = await ticketRes.json() as { ticket: string; expiresAt: number; wsUrl: string };
    expect(issued.ticket.length).toBeGreaterThanOrEqual(32);
    expect(issued.expiresAt).toBeGreaterThan(Date.now());
    expect(issued.wsUrl).toBe(`${server.origin.replace("http:", "ws:")}/desktop/host?ticket=${issued.ticket}`);

    const rejectedStatus = (wsUrl: string, origin: string) =>
      new Promise<number>((resolve, reject) => {
        const client = new WebSocket(wsUrl, { origin });
        client.on("unexpected-response", (_req, res) => { res.resume(); client.terminate(); resolve(res.statusCode!); });
        client.on("error", () => {});
        client.on("open", () => { client.terminate(); reject(new Error("unauthorized upgrade accepted")); });
      });

    // Hostile Origin cannot use or burn a valid ticket.
    expect(await rejectedStatus(issued.wsUrl, "https://evil.example")).toBe(403);

    // Valid linkshell-app://workspace Origin connects with the still-unconsumed ticket and exchanges JSON-RPC with Host.
    const ws = await connected(issued.wsUrl, ELECTRON_WORKSPACE_ORIGIN);
    ws.send(JSON.stringify({ jsonrpc: "2.0", id: 7, method: "sessions.list", params: {} }));
    expect(await nextMessage(ws)).toMatchObject({ id: 7, result: { sessions: [] } });
    ws.close();

    // Ticket is strictly one-time: replaying it must fail with 403.
    expect(await rejectedStatus(issued.wsUrl, ELECTRON_WORKSPACE_ORIGIN)).toBe(403);
  });

  it("emits monotonic revisions, hostMode metadata, starting state from host-launch.json, and identity.json relayId fallback", async () => {
    vi.mocked(resolveHostMode).mockResolvedValue({ hostMode: "service", serviceInstalled: true, serviceRunning: true });
    const bootingHost = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)", "--", "--_foreground-host"], { stdio: "ignore" });
    cleanups.push(async () => {
      try { bootingHost.kill("SIGKILL"); } catch {}
    });
    const hostPid = bootingHost.pid!;
    await mkdir(join(home, "run"), { recursive: true });
    await writeFile(join(home, "host.pid"), `${hostPid}\n`);
    await writeFile(
      join(home, "identity.json"),
      JSON.stringify({ id: "disk-relay-id-42", secretKey: "SUPER_SECRET_NEVER_EXPOSE" }),
    );
    await writeFile(
      join(home, "run", "host-launch.json"),
      JSON.stringify({ pid: hostPid, startedAt: Date.now() }),
    );

    const server = await workspace();
    const first = await (await fetch(`${server.origin}/desktop/snapshot`, { headers: server.headers })).json() as {
      status: string;
      revision: number;
      hostMode?: string;
      serviceInstalled?: boolean;
      serviceRunning?: boolean;
    };
    expect(first.status).toBe("starting");
    expect(first.revision).toBeGreaterThanOrEqual(1);
    expect(first.hostMode).toBe("service");
    expect(first.serviceInstalled).toBe(true);
    expect(first.serviceRunning).toBe(true);

    // While Host is not yet reachable, /desktop/local returns no computer and a monotonic revision.
    const offlineLocal = await (await fetch(`${server.origin}/desktop/local`, { headers: server.headers })).json() as {
      computer?: unknown;
      revision?: number;
    };
    expect(offlineLocal.computer).toBeUndefined();
    expect(offlineLocal.revision).toBeGreaterThan(first.revision);

    // Stale host-launch.json (>25s) transitions snapshot from starting -> unreachable with higher revision.
    await writeFile(
      join(home, "run", "host-launch.json"),
      JSON.stringify({ pid: hostPid, startedAt: Date.now() - 30_000 }),
    );
    const second = await (await fetch(`${server.origin}/desktop/snapshot`, { headers: server.headers })).json() as {
      status: string;
      revision: number;
    };
    expect(second.status).toBe("unreachable");
    expect(second.revision).toBeGreaterThan(offlineLocal.revision!);

    // When Host comes online without gateway.status.machine.id, disk identity.json fills relayId without leaking secrets.
    await fakeHost(undefined);
    const onlineBody = await (await fetch(`${server.origin}/desktop/local`, { headers: server.headers })).text();
    expect(onlineBody).not.toContain("SUPER_SECRET_NEVER_EXPOSE");
    const onlineLocal = JSON.parse(onlineBody) as {
      revision?: number;
      computer?: { key: string; relayId?: string; machine?: { id: string } };
    };
    expect(onlineLocal.revision).toBeGreaterThan(second.revision);
    expect(onlineLocal.computer?.key).toBe("desktop:local");
    expect(onlineLocal.computer?.machine?.id).toBe("this-mac");
    expect(onlineLocal.computer?.relayId).toBe("disk-relay-id-42");
  });
});

describe("desktop workspace process ownership", () => {
  it("ends the owned CLI after storage flush even when legacy logout is stuck on a Host handshake", async () => {
    await mkdir(join(home, "run"), { recursive: true });
    await writeFile(join(home, "auth.json"), JSON.stringify({ accessToken: "dummy-access", refreshToken: "dummy-refresh", expiresAt: Date.now() + 60_000, userId: "dummy-user" }));
    const hanging = createSocketServer();
    const sockets = new Set<Socket>();
    let received!: () => void;
    const requested = new Promise<void>((resolve) => { received = resolve; });
    hanging.on("connection", (socket) => { sockets.add(socket); socket.resume(); received(); });
    await new Promise<void>((resolve) => hanging.listen(hostPaths(home).hostSocket, resolve));
    cleanups.push(async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => hanging.close(() => resolve()));
    });
    const loader = pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href;
    const entry = fileURLToPath(new URL("../src/index.ts", import.meta.url));
    const child = spawn(process.execPath, ["--import", loader, entry, "desktop-workspace", "--assets", assets], {
      stdio: ["pipe", "pipe", "pipe"], env: { ...process.env, PATH: "/usr/bin:/bin", LINKSHELL_HOME: home },
    });
    const exited = once(child, "exit");
    cleanups.push(async () => { if (child.exitCode === null && child.signalCode === null) { child.kill("SIGKILL"); await exited; } });
    let stdout = "";
    const ready = await new Promise<{ url: string }>((resolve, reject) => {
      child.stdout.on("data", (chunk) => {
        stdout += String(chunk);
        if (stdout.includes("\n")) resolve(JSON.parse(stdout.split("\n")[0]!));
      });
      child.once("exit", () => reject(new Error("sidecar exited before ready")));
    });
    const url = new URL(ready.url);
    const token = new URLSearchParams(url.hash.slice(1)).get("desktop")!;
    const headers = { authorization: `Bearer ${token}`, origin: url.origin };
    expect((await fetch(`${url.origin}/desktop/storage`, {
      method: "PUT", headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify({ key: "draft", value: "kept before logout" }),
    })).status).toBe(200);
    const logoutRequest = fetch(`${url.origin}/desktop/logout`, { method: "POST", headers }).catch(() => undefined);
    await requested;
    child.stdin.end();
    await vi.waitFor(() => expect(child.exitCode).toBe(0), { timeout: 3_500 });
    await exited;
    await logoutRequest;
    expect(JSON.parse(await readFile(join(home, "desktop-client.json"), "utf8")).storage.draft).toBe("kept before logout");
  }, process.platform === "win32" ? 30_000 : 10_000);

  it.each([false, true])("exits with saved desktop state when an in-flight rotation finishes on shutdown: %s", async (rotated) => {
    let received!: () => void;
    const requested = new Promise<void>((resolve) => { received = resolve; });
    let finishRotation: (() => void) | undefined;
    const hanging = createServer((_req, res) => {
      finishRotation = () => res.end(JSON.stringify({ access_token: "new-access", refresh_token: "new-refresh", expires_in: 3600, user: { id: "dummy-user" } }));
      received();
    });
    await new Promise<void>((resolve) => hanging.listen(0, "127.0.0.1", resolve));
    cleanups.push(async () => {
      hanging.closeAllConnections();
      await new Promise<void>((resolve) => hanging.close(() => resolve()));
    });
    const address = hanging.address();
    if (!address || typeof address === "string") throw new Error("missing test listener");
    await mkdir(home, { recursive: true });
    await writeFile(join(home, "auth.json"), JSON.stringify({ accessToken: "dummy-access", refreshToken: "dummy-refresh", expiresAt: 0, userId: "dummy-user" }));
    const loader = pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href;
    const entry = new URL("../src/commands/desktop-workspace.ts", import.meta.url).href;
    const script = `const originalFetch = globalThis.fetch; const stalls = (u) => u.startsWith('https://api.itool.tech/') || u.startsWith('https://www.itool.tech/api/linkshell/token'); globalThis.fetch = (input, init) => originalFetch(stalls(String(input)) ? 'http://127.0.0.1:${address.port}/never' : input, init); const { runDesktopWorkspace } = await import(${JSON.stringify(entry)}); await runDesktopWorkspace(${JSON.stringify(assets)});`;
    const child = spawn(process.execPath, ["--import", loader, "--input-type=module", "--eval", script], {
      stdio: ["pipe", "pipe", "pipe"], env: { ...process.env, PATH: "/usr/bin:/bin", LINKSHELL_HOME: home },
    });
    const exited = once(child, "exit");
    cleanups.push(async () => { if (child.exitCode === null && child.signalCode === null) { child.kill("SIGKILL"); await exited; } });
    let stdout = "";
    const ready = await new Promise<{ url: string }>((resolve, reject) => {
      child.stdout.on("data", (chunk) => {
        stdout += String(chunk);
        if (stdout.includes("\n")) resolve(JSON.parse(stdout.split("\n")[0]!));
      });
      child.once("exit", () => reject(new Error("sidecar exited before ready")));
    });
    const url = new URL(ready.url);
    const token = new URLSearchParams(url.hash.slice(1)).get("desktop")!;
    const headers = { authorization: `Bearer ${token}`, origin: url.origin };
    const bootstrap = await (await fetch(`${url.origin}/desktop/bootstrap`, { headers })).json();
    expect(bootstrap).not.toHaveProperty("localComputer");
    expect((await fetch(`${url.origin}/desktop/storage`, {
      method: "PUT", headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify({ key: "draft", value: "kept on exit" }),
    })).status).toBe(200);
    const accountRequest = fetch(`${url.origin}/desktop/account`, { headers }).catch(() => undefined);
    await requested;
    child.stdin.end();
    if (rotated) setTimeout(() => finishRotation?.(), 100);
    await vi.waitFor(() => expect(child.exitCode).toBe(0), { timeout: 3_500 });
    await exited;
    await accountRequest;
    const state = JSON.parse(await readFile(join(home, "desktop-client.json"), "utf8"));
    expect(state.storage.draft).toBe("kept on exit");
    expect(JSON.parse(await readFile(join(home, "auth.json"), "utf8")).refreshToken).toBe(rotated ? "new-refresh" : "dummy-refresh");
  }, process.platform === "win32" ? 30_000 : 10_000);

  it.each(process.platform === "win32" ? ["stdin EOF"] : ["stdin EOF", "SIGTERM"])("exits and releases its listener after %s", async (ending) => {
    const loader = pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href;
    const entry = fileURLToPath(new URL("../src/index.ts", import.meta.url));
    const child = spawn(process.execPath, ["--import", loader, entry, "desktop-workspace", "--assets", assets], {
      stdio: ["pipe", "pipe", "pipe"], env: { ...process.env, LINKSHELL_HOME: home },
    });
    let stderr = "";
    child.stderr.on("data", (chunk) => { stderr += String(chunk); });
    const exited = once(child, "exit");
    cleanups.push(async () => { if (child.exitCode === null && child.signalCode === null) { child.kill("SIGKILL"); await exited; } });
    let stdout = "";
    const ready = await new Promise<DesktopWorkspace>((resolve, reject) => {
      child.stdout.on("data", (chunk) => {
        stdout += String(chunk);
        if (stdout.includes("\n")) {
          try { resolve(JSON.parse(stdout.split("\n")[0]!)); } catch (error) { reject(error); }
        }
      });
      child.once("exit", () => reject(new Error(`sidecar exited before ready: ${stderr}`)));
    });
    expect((await fetch(new URL(ready.url).origin)).status).toBe(200);
    if (ending === "stdin EOF") child.stdin.end();
    else child.kill("SIGTERM");
    const [code] = await exited;
    expect(code).toBe(0);
    expect(stdout.trim().split("\n")).toHaveLength(1);
    await expect(fetch(new URL(ready.url).origin)).rejects.toThrow();
  }, process.platform === "win32" ? 30_000 : 15_000);
});
