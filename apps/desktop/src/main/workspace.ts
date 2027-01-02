import type { ChildProcess } from "node:child_process";
import { lstatSync, realpathSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { extname, join, sep } from "node:path";
import { DesktopError, desktopError, failureBody } from "./errors.js";
import { WORKSPACE_APP_ORIGIN, WORKSPACE_HOST, WORKSPACE_SCHEME, WorkspacePolicy } from "./policy.js";
import type { Runtime } from "./runtime.js";
import type { DesktopWsTicket } from "./ipc-contract.js";

const STATIC_MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".json": "application/json; charset=utf-8",
  ".wasm": "application/wasm",
};

const MAX_PROXY_REQUEST_BYTES = 2 * 1024 * 1024;
const FORWARDED_RESPONSE_HEADERS = [
  "content-type",
  "cache-control",
  "x-content-type-options",
  "x-accel-buffering",
  "referrer-policy",
  "x-frame-options",
] as const;

interface SidecarEndpoint {
  hostname: string;
  port: number;
  origin: string;
  previewOrigin: string;
  token: string;
}

/** Signals that the warm sidecar isn't available or lacks the requested route (allowing CLI fallback). */
export class SidecarUnavailableError extends Error {
  constructor(message = "sidecar unavailable") {
    super(message);
    this.name = "SidecarUnavailableError";
  }
}

function jsonResponse(status: number, body: Record<string, unknown>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      "referrer-policy": "no-referrer",
      "x-frame-options": "DENY",
    },
  });
}

function safeAssetSegments(pathname: string): string[] | undefined {
  const normalized = pathname === "/" ? "/index.html" : pathname;
  if (!normalized.startsWith("/") || normalized.includes("\0") || normalized.includes("\\")) return undefined;
  const rawSegments = normalized.slice(1).split("/");
  const segments: string[] = [];
  for (const part of rawSegments) {
    if (!part) return undefined;
    let decoded: string;
    try {
      decoded = decodeURIComponent(part);
    } catch {
      return undefined;
    }
    if (!decoded || decoded === "." || decoded === ".." || decoded.includes("/") || decoded.includes("\\") || decoded.includes("\0")) {
      return undefined;
    }
    segments.push(decoded);
  }
  return segments;
}

function resolveStaticAsset(assetsDir: string, pathname: string): { filePath: string; ext: string } | undefined {
  const segments = safeAssetSegments(pathname);
  if (!segments) return undefined;
  let root: string;
  try {
    root = realpathSync(assetsDir);
  } catch {
    return undefined;
  }
  const candidate = join(root, ...segments);
  try {
    // Reject symlinks and directories; serve only regular bundled files inside `assetsDir`.
    const stat = lstatSync(candidate);
    if (!stat.isFile()) return undefined;
    const real = realpathSync(candidate);
    const prefix = root.endsWith(sep) ? root : `${root}${sep}`;
    if (!real.startsWith(prefix)) return undefined;
    return { filePath: real, ext: extname(real).toLowerCase() };
  } catch {
    return undefined;
  }
}

async function proxyToSidecar(request: Request, url: URL, endpoint: SidecarEndpoint): Promise<Response> {
  const method = request.method.toUpperCase();
  if (!["GET", "HEAD", "POST", "PUT", "DELETE"].includes(method)) {
    return jsonResponse(405, failureBody("unsupportedMethod", "不支持此请求方法"));
  }
  if (request.signal?.aborted) {
    return new Response(null, { status: 499 });
  }

  let bodyBuffer: Buffer | undefined;
  if (method !== "GET" && method !== "HEAD") {
    const raw = Buffer.from(await request.arrayBuffer());
    if (raw.byteLength > MAX_PROXY_REQUEST_BYTES) {
      return jsonResponse(413, failureBody("requestTooLarge", "请求内容过长"));
    }
    if (raw.byteLength > 0) bodyBuffer = raw;
  }

  const isStreamingPath = url.pathname === "/desktop/events" || url.pathname === "/desktop/log/stream";
  const headers: Record<string, string> = {
    host: `${endpoint.hostname}:${endpoint.port}`,
    authorization: `Bearer ${endpoint.token}`,
    origin: WORKSPACE_APP_ORIGIN,
  };
  const accept = request.headers.get("accept");
  if (accept) headers.accept = accept;
  const contentType = request.headers.get("content-type");
  if (contentType) headers["content-type"] = contentType;
  if (bodyBuffer) headers["content-length"] = String(bodyBuffer.byteLength);

  return new Promise<Response>((resolve) => {
    let settled = false;
    const finish = (response: Response) => {
      if (settled) return;
      settled = true;
      resolve(response);
    };

    const upstreamReq = httpRequest(
      {
        hostname: endpoint.hostname,
        port: endpoint.port,
        path: `${url.pathname}${url.search}`,
        method,
        headers,
      },
      (upstreamRes) => {
        const responseHeaders = new Headers();
        for (const name of FORWARDED_RESPONSE_HEADERS) {
          const value = upstreamRes.headers[name];
          if (typeof value === "string") responseHeaders.set(name, value);
          else if (Array.isArray(value) && value.length > 0) responseHeaders.set(name, value.join(", "));
        }
        const status = upstreamRes.statusCode ?? 502;
        const isSse = (upstreamRes.headers["content-type"] ?? "").includes("text/event-stream");
        if (!isSse && typeof upstreamRes.headers["content-length"] === "string") {
          responseHeaders.set("content-length", upstreamRes.headers["content-length"]);
        }

        if (method === "HEAD" || status === 204 || status === 304) {
          cleanupAbort();
          upstreamRes.resume();
          finish(new Response(null, { status, headers: responseHeaders }));
          return;
        }

        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            let closed = false;
            const close = () => {
              if (closed) return;
              closed = true;
              cleanupAbort();
              try { controller.close(); } catch { /* Already closed. */ }
            };
            const fail = (err: unknown) => {
              if (closed) return;
              closed = true;
              cleanupAbort();
              try { controller.error(err); } catch { /* Already closed. */ }
            };
            upstreamRes.on("data", (chunk: Buffer | string) => {
              if (closed) return;
              const bytes = Buffer.isBuffer(chunk) ? new Uint8Array(chunk) : new TextEncoder().encode(chunk);
              try {
                controller.enqueue(bytes);
              } catch {
                closed = true;
                cleanupAbort();
                upstreamReq.destroy();
              }
            });
            upstreamRes.on("end", close);
            upstreamRes.on("close", close);
            upstreamRes.on("error", fail);
          },
          cancel() {
            cleanupAbort();
            upstreamReq.destroy();
          },
        });
        finish(new Response(stream, { status, headers: responseHeaders }));
      },
    );

    const onAbort = () => {
      upstreamReq.destroy();
      finish(new Response(null, { status: 499 }));
    };
    const cleanupAbort = () => {
      request.signal?.removeEventListener("abort", onAbort);
    };

    request.signal?.addEventListener("abort", onAbort, { once: true });
    if (request.signal?.aborted) {
      onAbort();
      return;
    }

    upstreamReq.setTimeout(isStreamingPath ? 0 : 6 * 60_000, () => {
      upstreamReq.destroy();
      cleanupAbort();
      finish(jsonResponse(504, failureBody("workspaceRequestTimeout", "桌面工作台请求超时，请重试")));
    });

    upstreamReq.on("error", () => {
      cleanupAbort();
      finish(request.signal?.aborted ? new Response(null, { status: 499 }) : jsonResponse(502, failureBody("workspaceConnectionLost", "桌面工作台连接已中断，请重试")));
    });
    upstreamReq.on("close", () => {
      if (settled) return;
      cleanupAbort();
    });

    if (bodyBuffer) upstreamReq.write(bodyBuffer);
    upstreamReq.end();
  });
}

/**
 * Main-process handler for `linkshell-app://workspace`:
 * - Serves static workspace assets directly from `assetsDir` (no symlinks, no `/preview/*`).
 * - Serves `/config.js` with isolated `previewOrigin: "http://localhost:<sidecarPort>"`.
 * - Reverse-proxies `/desktop/*` (including streaming SSE) to the local sidecar while injecting
 *   `Authorization: Bearer <cap>` in the main process and wiring `request.signal` abort -> `upstreamReq.destroy()`.
 */
export function createWorkspaceProtocolHandler(options: {
  assetsDir: string;
  getEndpoint: () => SidecarEndpoint | undefined;
  platform?: NodeJS.Platform;
}): (request: Request) => Promise<Response> {
  const platform = options.platform ?? process.platform;
  return async (request: Request): Promise<Response> => {
    let url: URL;
    try {
      url = new URL(request.url);
    } catch {
      return jsonResponse(400, failureBody("invalidRequestUrl", "无效的请求地址"));
    }
    if (url.protocol !== `${WORKSPACE_SCHEME}:` || url.hostname !== WORKSPACE_HOST || url.username || url.password) {
      return jsonResponse(404, failureBody("notFound", "未找到资源"));
    }
    const pathname = url.pathname || "/";
    // Preview Service Workers must stay isolated on `http://localhost:<sidecarPort>`.
    if (pathname === "/preview" || pathname.startsWith("/preview/")) {
      return jsonResponse(404, failureBody("notFound", "未找到资源"));
    }

    if (pathname.startsWith("/desktop/")) {
      const endpoint = options.getEndpoint();
      if (!endpoint) return jsonResponse(503, failureBody("workspaceNotReady", "桌面工作台尚未就绪，请重试"));
      return proxyToSidecar(request, url, endpoint);
    }

    const method = request.method.toUpperCase();
    if (method !== "GET" && method !== "HEAD") {
      return jsonResponse(405, failureBody("unsupportedMethod", "不支持此请求方法"));
    }

    if (pathname === "/config.js") {
      const endpoint = options.getEndpoint();
      const config = {
        desktop: true,
        desktopPlatform: platform,
        deployment: "official",
        ...(endpoint?.previewOrigin ? { previewOrigin: endpoint.previewOrigin } : {}),
      };
      const payload = Buffer.from(`window.__LINKSHELL_CONFIG__ = ${JSON.stringify(config)};\n`, "utf8");
      return new Response(method === "HEAD" ? null : payload, {
        status: 200,
        headers: {
          "content-type": "text/javascript; charset=utf-8",
          "content-length": String(payload.byteLength),
          "cache-control": "no-store",
          "x-content-type-options": "nosniff",
          "referrer-policy": "no-referrer",
          "x-frame-options": "DENY",
          "content-security-policy": "frame-ancestors 'none'",
        },
      });
    }

    const resolved = resolveStaticAsset(options.assetsDir, pathname);
    if (!resolved) {
      return jsonResponse(404, failureBody("notFound", "未找到资源"));
    }
    const content = await readFile(resolved.filePath);
    return new Response(method === "HEAD" ? null : content, {
      status: 200,
      headers: {
        "content-type": STATIC_MIME[resolved.ext] ?? "application/octet-stream",
        "content-length": String(content.byteLength),
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
        "referrer-policy": "no-referrer",
        // The page agents' HTML runs in is framed by the workspace, in a sandbox of its own.
        ...(pathname === "/widget-frame.html"
          ? { "content-security-policy": "sandbox allow-scripts allow-forms" }
          : { "x-frame-options": "DENY", "content-security-policy": "frame-ancestors 'none'" }),
      },
    });
  };
}

/**
 * The capability-protected local server (`linkshell desktop-workspace`) that keeps the client
 * identity and drafts, serves isolated preview frames on `http://localhost:<port>`, proxies the
 * local Host, and acts as the single warm control plane for in-process management & auth calls.
 */
export class WorkspaceServer {
  private child?: ChildProcess;
  private generation = 0;
  private sidecarUrl?: URL;
  private listener?: { onReady: (url: URL) => void; onFail: (failure: Error) => void };
  /** What the sidecar answered before anyone listened. */
  private early?: { url: URL } | { failure: Error };
  private readonly protocolHandler: (request: Request) => Promise<Response>;
  /** Page entry URL loaded by BrowserWindow & FusionHub (`linkshell-app://workspace/` by default). */
  url?: URL;
  policy?: WorkspacePolicy;

  constructor(private readonly runtime: Runtime) {
    this.protocolHandler = createWorkspaceProtocolHandler({
      assetsDir: this.runtime.workspaceAssets,
      getEndpoint: () => this.endpoint(),
    });
  }

  handleProtocolRequest(request: Request): Promise<Response> {
    return this.protocolHandler(request);
  }

  /** True once the sidecar has answered and until it stops. */
  get ready(): boolean { return this.sidecarUrl !== undefined; }

  /**
   * Spawns the sidecar before anything asks for it: the app starts it first, because it takes longer to start than
   * the window. What it answers waits for `start`.
   */
  prestart(): void {
    if (!this.child && !this.early) this.spawn();
  }

  /** `onFail` also hears of a sidecar that exits later. */
  start(onReady: (url: URL) => void, onFail: (failure: Error) => void): void {
    this.listener = { onReady, onFail };
    const early = this.early;
    this.early = undefined;
    if (early) this.report(early);
    else if (!this.child) this.spawn();
  }

  private report(outcome: { url: URL } | { failure: Error }): void {
    const listener = this.listener;
    if (!listener) { this.early = outcome; return; }
    if ("url" in outcome) listener.onReady(outcome.url);
    else listener.onFail(outcome.failure);
  }

  private spawn(): void {
    const generation = ++this.generation;
    const child = this.runtime.spawnCLI(["desktop-workspace", "--assets", this.runtime.workspaceAssets]);
    this.child = child;
    let stdout = "";
    let stderr = "";
    const deadline = setTimeout(() => fail(desktopError("workspaceStartTimeout", "工作台启动超时。请确认配套 CLI 可用后重试。")), 30_000);
    const hide = (text: string) => text.replace(/desktop=[A-Za-z0-9_-]+/g, "desktop=[已隐藏]");
    const fail = (failure: Error) => {
      if (generation !== this.generation) return;
      clearTimeout(deadline);
      void this.stop();
      if (!(failure instanceof DesktopError)) return this.report({ failure: new Error(hide(failure.message)) });
      const params = failure.params?.detail === undefined ? failure.params : { ...failure.params, detail: hide(String(failure.params.detail)) };
      this.report({ failure: desktopError(failure.code, hide(failure.message), params) });
    };
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      if (generation !== this.generation || this.sidecarUrl) return;
      stdout += chunk;
      if (stdout.length > 65_536) return fail(desktopError("workspaceReplyTooLong", "工作台启动响应过长，请更新配套 CLI 后重试。"));
      const end = stdout.indexOf("\n");
      if (end < 0) return;
      try {
        const sidecarUrl = WorkspacePolicy.readyURL(stdout.slice(0, end));
        clearTimeout(deadline);
        const policy = WorkspacePolicy.forSidecar(sidecarUrl, this.runtime.originMode);
        this.sidecarUrl = sidecarUrl;
        this.policy = policy;
        this.url = policy.origin;
        this.report({ url: this.url });
      } catch (error) { fail(error instanceof Error ? error : new Error(String(error))); }
    });
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk: string) => { stderr = (stderr + chunk).slice(-8192); });
    child.on("error", (error) => fail(desktopError("workspaceSpawnFailed", `无法启动工作台：${error.message}`, { detail: error.message })));
    child.on("exit", () => {
      const detail = stderr.trim();
      fail(detail
        ? desktopError("workspaceStartFailed", `工作台启动失败：${detail}`, { detail })
        : desktopError("workspaceExited", "工作台服务已退出，请重新连接。"));
    });
  }

  endpoint(): SidecarEndpoint | undefined {
    const url = this.sidecarUrl;
    if (!url || !this.child || this.child.exitCode !== null) return undefined;
    const token = new URLSearchParams(url.hash.slice(1)).get("desktop");
    if (!token) return undefined;
    const port = Number(url.port);
    return {
      hostname: url.hostname,
      port,
      origin: url.origin,
      previewOrigin: `http://localhost:${port}`,
      token,
    };
  }

  /** Loopback HTTP request immune to HTTP_PROXY env vars. Throws `SidecarUnavailableError` on 404/offline. */
  request<T = Record<string, unknown>>(
    method: "GET" | "POST" | "DELETE",
    path: string,
    body?: unknown,
    timeoutMs = 30_000,
  ): Promise<T> {
    const target = this.endpoint();
    if (!target) return Promise.reject(new SidecarUnavailableError());
    const payload = body !== undefined ? JSON.stringify(body) : undefined;
    const headers: Record<string, string> = {
      authorization: `Bearer ${target.token}`,
      origin: target.origin,
      ...(payload !== undefined ? { "content-type": "application/json", "content-length": String(Buffer.byteLength(payload)) } : {}),
    };
    return new Promise<T>((resolve, reject) => {
      let settled = false;
      const done = (error?: Error, value?: T) => {
        if (settled) return;
        settled = true;
        if (error) reject(error);
        else resolve(value as T);
      };
      const req = httpRequest(
        { hostname: target.hostname, port: target.port, path, method, headers, timeout: timeoutMs },
        (res) => {
          let text = "";
          res.setEncoding("utf8");
          res.on("data", (chunk: string) => {
            text += chunk;
            if (text.length > 4_000_000) { req.destroy(); done(desktopError("responseTooLarge", "响应内容过长")); }
          });
          res.on("end", () => {
            if (res.statusCode === 404) return done(new SidecarUnavailableError("route not supported"));
            let parsed: unknown;
            try { parsed = text ? JSON.parse(text) : {}; }
            catch { return done(new SidecarUnavailableError("invalid sidecar json")); }
            if ((res.statusCode ?? 500) >= 200 && (res.statusCode ?? 500) < 300) {
              return done(undefined, parsed as T);
            }
            // The sidecar (the CLI) words its own errors; only a reply without one is ours.
            done(parsed && typeof parsed === "object" && typeof (parsed as { error?: unknown }).error === "string"
              ? new Error((parsed as { error: string }).error)
              : desktopError("failed", "操作失败，请重试"));
          });
        },
      );
      req.on("timeout", () => { req.destroy(); done(desktopError("timeout", "操作超时，请重试")); });
      req.on("error", () => done(new SidecarUnavailableError("sidecar connection error")));
      if (payload !== undefined) req.write(payload);
      req.end();
    });
  }

  wsTicket(): Promise<DesktopWsTicket> {
    return this.request<DesktopWsTicket>("POST", "/desktop/ws-ticket", undefined, 5_000);
  }

  async snapshot(options?: { fresh?: boolean }): Promise<Record<string, unknown> | undefined> {
    const path = options?.fresh ? "/desktop/snapshot?fresh=1" : "/desktop/snapshot";
    try { return await this.request<Record<string, unknown>>("GET", path, undefined, 10_000); }
    catch { return undefined; }
  }

  action(name: string, input?: unknown, timeoutMs = 60_000): Promise<Record<string, unknown>> {
    return this.request<Record<string, unknown>>("POST", "/desktop/action", { name, ...(input !== undefined ? { input } : {}) }, timeoutMs);
  }

  login(body: Record<string, unknown>, timeoutMs = 350_000): Promise<Record<string, unknown>> {
    return this.request<Record<string, unknown>>("POST", "/desktop/login", body, timeoutMs);
  }

  cancelLogin(): Promise<Record<string, unknown>> {
    return this.request<Record<string, unknown>>("DELETE", "/desktop/login", undefined, 5_000);
  }

  logout(): Promise<Record<string, unknown>> {
    return this.request<Record<string, unknown>>("POST", "/desktop/logout", {}, 25_000);
  }

  log(): Promise<{ text: string; path: string }> {
    return this.request<{ text: string; path: string }>("GET", "/desktop/log", undefined, 10_000);
  }

  /**
   * Leaves stopping the host to the sidecar and lets go of it, so the app can exit at once: the sidecar reads the
   * action from its stdin, finishes it after the app is gone, and exits. False when there is no sidecar to ask.
   */
  handOffQuit(action: "quit-host" | "quit-all"): boolean {
    const child = this.child;
    if (!child || child.exitCode !== null || child.signalCode !== null || !child.stdin?.writable) return false;
    this.generation++;
    this.child = undefined;
    this.early = undefined;
    this.sidecarUrl = undefined;
    this.url = undefined;
    this.policy = undefined;
    child.removeAllListeners("exit");
    try {
      child.stdin.end(`${action}\n`);
    } catch {
      return false;
    }
    for (const stream of [child.stdout, child.stderr] as Array<(NodeJS.ReadableStream & { unref?: () => void }) | null>) stream?.unref?.();
    child.unref();
    return true;
  }

  stop(): Promise<void> {
    this.generation++;
    this.early = undefined;
    const child = this.child;
    this.child = undefined;
    this.sidecarUrl = undefined;
    this.url = undefined;
    this.policy = undefined;
    if (!child || child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
    child.removeAllListeners("exit");
    return new Promise((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(termTimer);
        clearTimeout(giveUpTimer);
        resolve();
      };
      child.once("exit", done);
      // EOF gives the sidecar time to flush drafts and close its proxies. A wedged owned child must not outlive the app.
      // "keep": this is a restart of the sidecar (or an update relaunch), not the app quitting; the host stays.
      try { child.stdin?.end("keep\n"); } catch { /* Already closed. */ }
      const termTimer = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) {
          try { child.kill("SIGTERM"); } catch { /* Already gone. */ }
        }
      }, 2500);
      const giveUpTimer = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) {
          try { child.kill("SIGKILL"); } catch { /* Already gone. */ }
        }
        done();
      }, 4000);
    });
  }
}
