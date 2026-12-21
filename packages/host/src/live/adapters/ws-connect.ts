import { execFile } from "node:child_process";
import https, { type RequestOptions } from "node:https";
import net, { type Socket } from "node:net";
import type { Duplex } from "node:stream";
import tls from "node:tls";
import { promisify } from "node:util";
import WebSocket, { type ClientOptions } from "ws";

const execFileAsync = promisify(execFile);

export interface ProxyConfig {
  protocol: "http" | "https" | "socks5";
  host: string;
  port: number;
  username?: string;
  password?: string;
  noProxy: string[];
}

function splitPatterns(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw
    .split(/[,\s]+/)
    .map((entry) => entry.trim().toLowerCase())
    .filter(Boolean);
}

/** Checks whether `targetHost` matches a NO_PROXY / macOS ExceptionsList entry. */
export function shouldBypassProxy(targetHost: string, patterns: string[]): boolean {
  const host = targetHost.trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (!host) return true;
  if (host === "localhost" || host === "127.0.0.1" || host === "::1") return true;
  for (const raw of patterns) {
    const pattern = raw.trim().toLowerCase();
    if (!pattern) continue;
    if (pattern === "*") return true;
    if (pattern.startsWith("*.")) {
      const suffix = pattern.slice(1);
      if (host.endsWith(suffix) || host === suffix.slice(1)) return true;
    } else if (pattern.startsWith(".")) {
      if (host.endsWith(pattern) || host === pattern.slice(1)) return true;
    } else if (host === pattern || host.endsWith(`.${pattern}`)) {
      return true;
    }
  }
  return false;
}

export function parseProxyUrl(raw: string | undefined, noProxy: string[] = []): ProxyConfig | undefined {
  const trimmed = raw?.trim();
  if (!trimmed) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(trimmed.includes("://") ? trimmed : `http://${trimmed}`);
  } catch {
    return undefined;
  }
  const scheme = parsed.protocol.replace(/:$/, "").toLowerCase();
  const protocol: ProxyConfig["protocol"] | undefined =
    scheme === "http"
      ? "http"
      : scheme === "https"
        ? "https"
        : scheme === "socks" || scheme === "socks5" || scheme === "socks5h"
          ? "socks5"
          : undefined;
  if (!protocol || !parsed.hostname) return undefined;
  const port = parsed.port ? Number(parsed.port) : protocol === "https" ? 443 : protocol === "socks5" ? 1080 : 80;
  if (!Number.isInteger(port) || port <= 0 || port > 65535) return undefined;
  return {
    protocol,
    host: parsed.hostname,
    port,
    ...(parsed.username ? { username: decodeURIComponent(parsed.username) } : {}),
    ...(parsed.password ? { password: decodeURIComponent(parsed.password) } : {}),
    noProxy,
  };
}

/** Parses macOS `scutil --proxy` output into a ProxyConfig (prefers HTTPS, then HTTP, then SOCKS5). */
export function parseScutilProxy(stdout: string): ProxyConfig | undefined {
  const fields = new Map<string, string>();
  const exceptions: string[] = [];
  let inExceptions = false;
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.startsWith("ExceptionsList")) {
      inExceptions = true;
      continue;
    }
    if (inExceptions) {
      if (line === "}") {
        inExceptions = false;
        continue;
      }
      const item = /^\d+\s*:\s*(.+)$/.exec(line)?.[1]?.trim();
      if (item) exceptions.push(item.toLowerCase());
      continue;
    }
    const match = /^([A-Za-z0-9]+)\s*:\s*(.+)$/.exec(line);
    if (match) fields.set(match[1]!, match[2]!.trim());
  }

  const pick = (enableKey: string, hostKey: string, portKey: string, protocol: ProxyConfig["protocol"]): ProxyConfig | undefined => {
    if (fields.get(enableKey) !== "1") return undefined;
    const host = fields.get(hostKey);
    const port = Number(fields.get(portKey));
    if (!host || !Number.isInteger(port) || port <= 0 || port > 65535) return undefined;
    return { protocol, host, port, noProxy: exceptions };
  };

  return (
    pick("HTTPSEnable", "HTTPSProxy", "HTTPSPort", "http") ??
    pick("HTTPEnable", "HTTPProxy", "HTTPPort", "http") ??
    pick("SOCKSEnable", "SOCKSProxy", "SOCKSPort", "socks5")
  );
}

let cachedScutil: { at: number; config: ProxyConfig | undefined } | undefined;

export async function resolveProxyForUrl(
  targetUrl: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<ProxyConfig | undefined> {
  let targetHost: string;
  try {
    targetHost = new URL(targetUrl).hostname;
  } catch {
    return undefined;
  }
  const noProxy = [...splitPatterns(env.NO_PROXY), ...splitPatterns(env.no_proxy)];
  if (shouldBypassProxy(targetHost, noProxy)) return undefined;

  const fromEnv =
    parseProxyUrl(env.HTTPS_PROXY, noProxy) ??
    parseProxyUrl(env.https_proxy, noProxy) ??
    parseProxyUrl(env.ALL_PROXY, noProxy) ??
    parseProxyUrl(env.all_proxy, noProxy) ??
    parseProxyUrl(env.HTTP_PROXY, noProxy) ??
    parseProxyUrl(env.http_proxy, noProxy);
  if (fromEnv) return fromEnv;

  if (process.platform === "darwin" && !process.env.VITEST) {
    const now = Date.now();
    if (!cachedScutil || now - cachedScutil.at > 15_000) {
      try {
        const { stdout } = await execFileAsync("/usr/sbin/scutil", ["--proxy"], { timeout: 1500, encoding: "utf8" });
        cachedScutil = { at: now, config: parseScutilProxy(stdout) };
      } catch {
        cachedScutil = { at: now, config: undefined };
      }
    }
    const sys = cachedScutil.config;
    if (sys && !shouldBypassProxy(targetHost, [...noProxy, ...sys.noProxy])) return sys;
  }
  return undefined;
}

function openHttpConnectTunnel(proxy: ProxyConfig, targetHost: string, targetPort: number, timeoutMs = 10_000): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const raw =
      proxy.protocol === "https"
        ? tls.connect({ host: proxy.host, port: proxy.port, servername: proxy.host })
        : net.connect({ host: proxy.host, port: proxy.port });
    let done = false;
    let buf = "";
    const finish = (err?: Error, sock?: Socket) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      raw.removeListener("data", onData);
      raw.removeListener("error", onError);
      raw.removeListener("close", onClose);
      if (err) {
        raw.destroy();
        reject(err);
      } else {
        resolve(sock!);
      }
    };
    const timer = setTimeout(() => finish(new Error(`proxy CONNECT timed out (${proxy.host}:${proxy.port})`)), timeoutMs);
    timer.unref?.();
    const onError = (err: Error) => finish(err);
    const onClose = () => finish(new Error("proxy connection closed before tunnel opened"));
    const onData = (chunk: Buffer) => {
      buf += chunk.toString("latin1");
      if (buf.length > 16_384) {
        finish(new Error("proxy CONNECT response headers too large"));
        return;
      }
      const end = buf.indexOf("\r\n\r\n");
      if (end === -1) return;
      const statusLine = buf.slice(0, buf.indexOf("\r\n"));
      if (!/^HTTP\/1\.[01]\s+2\d\d\b/i.test(statusLine)) {
        finish(new Error(`proxy CONNECT rejected: ${statusLine.trim()}`));
        return;
      }
      finish(undefined, raw);
    };
    raw.on("error", onError);
    raw.on("close", onClose);
    raw.on("data", onData);
    const connectEvent = proxy.protocol === "https" ? "secureConnect" : "connect";
    raw.once(connectEvent, () => {
      const lines = [`CONNECT ${targetHost}:${targetPort} HTTP/1.1`, `Host: ${targetHost}:${targetPort}`];
      if (proxy.username !== undefined) {
        const token = Buffer.from(`${proxy.username}:${proxy.password ?? ""}`).toString("base64");
        lines.push(`Proxy-Authorization: Basic ${token}`);
      }
      raw.write(`${lines.join("\r\n")}\r\n\r\n`);
    });
  });
}

function openSocks5Tunnel(proxy: ProxyConfig, targetHost: string, targetPort: number, timeoutMs = 10_000): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host: proxy.host, port: proxy.port });
    let step: "greet" | "auth" | "connect" = "greet";
    let pending: Buffer = Buffer.alloc(0);
    let done = false;
    const finish = (err?: Error) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      socket.removeListener("data", onData);
      socket.removeListener("error", onError);
      socket.removeListener("close", onClose);
      if (err) {
        socket.destroy();
        reject(err);
      } else {
        resolve(socket);
      }
    };
    const timer = setTimeout(() => finish(new Error(`SOCKS5 CONNECT timed out (${proxy.host}:${proxy.port})`)), timeoutMs);
    timer.unref?.();
    const onError = (err: Error) => finish(err);
    const onClose = () => finish(new Error("SOCKS5 connection closed early"));
    const sendConnect = () => {
      step = "connect";
      const hostBytes = Buffer.from(targetHost, "utf8");
      const req = Buffer.allocUnsafe(7 + hostBytes.length);
      req[0] = 0x05; req[1] = 0x01; req[2] = 0x00; req[3] = 0x03; req[4] = hostBytes.length;
      hostBytes.copy(req, 5);
      req.writeUInt16BE(targetPort, 5 + hostBytes.length);
      socket.write(req);
    };
    const onData = (chunk: Buffer) => {
      pending = pending.length > 0 ? Buffer.concat([pending, chunk]) : chunk;
      if (step === "greet" && pending.length >= 2) {
        const method = pending[1];
        pending = pending.subarray(2);
        if (method === 0x00) {
          sendConnect();
        } else if (method === 0x02 && proxy.username !== undefined) {
          step = "auth";
          const u = Buffer.from(proxy.username, "utf8");
          const p = Buffer.from(proxy.password ?? "", "utf8");
          const auth = Buffer.allocUnsafe(3 + u.length + p.length);
          auth[0] = 0x01; auth[1] = u.length; u.copy(auth, 2);
          auth[2 + u.length] = p.length; p.copy(auth, 3 + u.length);
          socket.write(auth);
        } else {
          finish(new Error(`SOCKS5 auth method unsupported: ${method}`));
        }
      }
      if (step === "auth" && pending.length >= 2) {
        const status = pending[1];
        pending = pending.subarray(2);
        if (status !== 0x00) return finish(new Error("SOCKS5 authentication failed"));
        sendConnect();
      }
      if (step === "connect" && pending.length >= 4) {
        if (pending[1] !== 0x00) return finish(new Error(`SOCKS5 connect failed: code ${pending[1]}`));
        const atyp = pending[3];
        const needed = atyp === 0x01 ? 10 : atyp === 0x04 ? 22 : 5 + (pending[4] ?? 0) + 2;
        if (pending.length < needed) return;
        finish();
      }
    };
    socket.on("error", onError);
    socket.on("close", onClose);
    socket.on("data", onData);
    socket.once("connect", () => {
      socket.write(proxy.username !== undefined ? Buffer.from([0x05, 0x02, 0x00, 0x02]) : Buffer.from([0x05, 0x01, 0x00]));
    });
  });
}

/**
 * Zero-dependency HTTPS tunnel agent for `ws` (`wss://`).
 * Must subclass `https.Agent` (NOT `http.Agent`) so `ws` uses TLS upgrade semantics cleanly.
 */
export class HttpsConnectAgent extends https.Agent {
  constructor(private readonly proxy: ProxyConfig, keepAlive = false) {
    super({ keepAlive, maxSockets: 4 });
  }

  override createConnection(
    options: RequestOptions,
    callback?: (err: Error | null, stream: Duplex) => void,
  ): Duplex | null | undefined {
    const targetHost = String(options.hostname ?? options.host ?? "").replace(/:\d+$/, "");
    const targetPort = Number(options.port || 443);
    const servername = (options as tls.ConnectionOptions).servername || targetHost;

    const opener =
      this.proxy.protocol === "socks5"
        ? openSocks5Tunnel(this.proxy, targetHost, targetPort)
        : openHttpConnectTunnel(this.proxy, targetHost, targetPort);

    opener
      .then((tunnel) => {
        const tlsSocket = tls.connect({
          socket: tunnel,
          servername,
          ALPNProtocols: ["http/1.1"],
        });
        callback?.(null, tlsSocket);
      })
      .catch((err: unknown) => {
        const error = err instanceof Error ? err : new Error(String(err));
        callback?.(error, new net.Socket());
      });
    return undefined;
  }
}

export async function openProxiedWebSocket(
  url: string,
  options: ClientOptions & { env?: NodeJS.ProcessEnv } = {},
): Promise<WebSocket> {
  const { env, ...wsOptions } = options;
  const parsed = new URL(url);
  let agent = wsOptions.agent;
  if (!agent && parsed.protocol === "wss:") {
    const proxy = await resolveProxyForUrl(url, env);
    if (proxy) agent = new HttpsConnectAgent(proxy);
  }
  return new WebSocket(url, { ...wsOptions, agent, perMessageDeflate: false });
}

export interface ProxiedHttpsOptions {
  method?: "GET" | "POST";
  headers?: Record<string, string>;
  body?: string;
  timeoutMs?: number;
  maxBytes?: number;
  agent?: https.Agent;
  signal?: AbortSignal;
  env?: NodeJS.ProcessEnv;
}

/** Creates a reusable keep-alive HTTPS agent (honoring env / macOS system proxy) for low-latency repeated calls. */
export async function createKeepAliveHttpsAgent(
  urlStr: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<https.Agent> {
  const proxy = await resolveProxyForUrl(urlStr, env);
  return proxy ? new HttpsConnectAgent(proxy, true) : new https.Agent({ keepAlive: true, maxSockets: 4 });
}

/** Performs an HTTPS request honoring env / macOS system proxy via `HttpsConnectAgent`. */
export async function proxiedHttpsRequest(
  urlStr: string,
  options: ProxiedHttpsOptions = {},
): Promise<{ status: number; body: string }> {
  if (options.signal?.aborted) {
    throw new Error("HTTPS request aborted");
  }
  const agent =
    options.agent ??
    (() => {
      return undefined;
    })();
  const resolvedAgent =
    agent ??
    (await (async () => {
      const proxy = await resolveProxyForUrl(urlStr, options.env);
      return proxy ? new HttpsConnectAgent(proxy) : undefined;
    })());
  const maxBytes = options.maxBytes ?? 512 * 1024;
  const timeoutMs = options.timeoutMs ?? 6000;
  return new Promise<{ status: number; body: string }>((resolve, reject) => {
    let settled = false;
    const onAbort = () => {
      req.destroy();
      finish(new Error("HTTPS request aborted"));
    };
    const finish = (err?: Error, res?: { status: number; body: string }) => {
      if (settled) return;
      settled = true;
      options.signal?.removeEventListener("abort", onAbort);
      if (err) reject(err);
      else resolve(res!);
    };
    const req = https.request(
      urlStr,
      {
        method: options.method ?? "GET",
        headers: options.headers,
        agent: resolvedAgent,
        timeout: timeoutMs,
      },
      (res) => {
        const chunks: Buffer[] = [];
        let total = 0;
        res.on("data", (chunk: Buffer) => {
          if (total < maxBytes) {
            const slice = total + chunk.length > maxBytes ? chunk.subarray(0, maxBytes - total) : chunk;
            chunks.push(slice);
            total += slice.length;
          }
        });
        res.on("end", () => {
          finish(undefined, { status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") });
        });
        res.on("error", (err) => finish(err));
      },
    );
    options.signal?.addEventListener("abort", onAbort, { once: true });
    req.on("error", (err) => finish(err));
    req.on("timeout", () => {
      req.destroy();
      finish(new Error(`HTTPS request timed out (${timeoutMs}ms)`));
    });
    if (options.body) req.write(options.body);
    req.end();
  });
}

/**
 * Performs an HTTPS SSE POST (`streamGenerateContent?alt=sse`) honoring keep-alive agent,
 * proxy settings, and `AbortSignal`, delivering each parsed JSON `data:` event as it arrives.
 */
export async function proxiedSsePost(
  urlStr: string,
  options: ProxiedHttpsOptions & { onData: (payload: string) => void },
): Promise<{ status: number; errorBody: string }> {
  if (options.signal?.aborted) {
    throw new Error("HTTPS SSE request aborted");
  }
  const resolvedAgent =
    options.agent ??
    (await (async () => {
      const proxy = await resolveProxyForUrl(urlStr, options.env);
      return proxy ? new HttpsConnectAgent(proxy) : undefined;
    })());
  const timeoutMs = options.timeoutMs ?? 28_000;
  return new Promise<{ status: number; errorBody: string }>((resolve, reject) => {
    let settled = false;
    const onAbort = () => {
      req.destroy();
      finish(new Error("HTTPS SSE request aborted"));
    };
    const finish = (err?: Error, res?: { status: number; errorBody: string }) => {
      if (settled) return;
      settled = true;
      options.signal?.removeEventListener("abort", onAbort);
      if (err) reject(err);
      else resolve(res!);
    };
    const req = https.request(
      urlStr,
      {
        method: "POST",
        headers: options.headers,
        agent: resolvedAgent,
        timeout: timeoutMs,
      },
      (res) => {
        const status = res.statusCode ?? 0;
        let errBuf = "";
        let lineBuf = "";
        res.setEncoding("utf8");
        res.on("data", (chunk: string) => {
          if (status < 200 || status >= 300) {
            if (errBuf.length < 32_768) errBuf += chunk;
            return;
          }
          lineBuf += chunk;
          const lines = lineBuf.split(/\r?\n/);
          lineBuf = lines.pop() ?? "";
          for (const line of lines) {
            if (line.startsWith("data:")) {
              const payload = line.slice(5).trim();
              if (payload && payload !== "[DONE]") options.onData(payload);
            }
          }
        });
        res.on("end", () => {
          if (status >= 200 && status < 300 && lineBuf.startsWith("data:")) {
            const payload = lineBuf.slice(5).trim();
            if (payload && payload !== "[DONE]") options.onData(payload);
          }
          finish(undefined, { status, errorBody: errBuf });
        });
        res.on("error", (err) => finish(err));
      },
    );
    options.signal?.addEventListener("abort", onAbort, { once: true });
    req.on("error", (err) => finish(err));
    req.on("timeout", () => {
      req.destroy();
      finish(new Error(`HTTPS SSE timed out (${timeoutMs}ms)`));
    });
    if (options.body) req.write(options.body);
    req.end();
  });
}
