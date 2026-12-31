import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { IncomingMessage, ServerResponse } from "node:http";

export type WebClientMode = "bundled" | "external" | "disabled";

export interface WebObservabilityOptions {
  endpoint: string;
  key: string;
  project: string;
}

export interface WebOptions {
  /** Override bundled assets for development/external mounts, or `false` to disable the web client. */
  directory?: string | false;
  /** Only public account configuration belongs in the browser. */
  account?: { url: string; anonKey: string };
  previewOrigin?: string;
  /** Public write-only Luma Eye config passed to the browser via `/config.js`; omitted when unset. */
  observability?: WebObservabilityOptions;
}

export interface WebRequestHandler {
  (request: IncomingMessage, response: ServerResponse, path: string | undefined): boolean;
  readonly mode: WebClientMode;
}

const types: Record<string, string> = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8", ".svg": "image/svg+xml", ".png": "image/png",
  ".ico": "image/x-icon", ".woff2": "font/woff2", ".woff": "font/woff",
  ".ttf": "font/ttf", ".webp": "image/webp", ".wasm": "application/wasm",
  ".json": "application/json",
};

/**
 * Parses `WEB_CLIENT_DIR` from the environment:
 * - unset / empty -> `undefined` (use bundled web-client assets)
 * - `"off"` or `"false"` -> `false` (disable web client; `/` returns 404)
 * - any path -> resolved directory path (validated for `index.html` by `webHandler`)
 */
export function parseWebClientDir(raw: string | undefined): string | false | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const lower = trimmed.toLowerCase();
  if (lower === "off" || lower === "false") return false;
  return trimmed;
}

function isValidHttpUrl(value: string): boolean {
  try {
    const parsed = new URL(value);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

function sanitizePreviewOrigin(raw: string | undefined): { origin: string; host: string } | undefined {
  const trimmed = raw?.trim();
  if (!trimmed) return undefined;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return undefined;
    return { origin: parsed.origin, host: parsed.host.toLowerCase() };
  } catch {
    return undefined;
  }
}

function sanitizeObservability(
  value: WebObservabilityOptions | undefined,
): WebObservabilityOptions | undefined {
  if (!value) return undefined;
  const endpoint = value.endpoint?.trim();
  const key = value.key?.trim();
  if (!endpoint || !key || !isValidHttpUrl(endpoint)) return undefined;
  return {
    endpoint,
    key,
    project: value.project?.trim() || "linkshell-desktop",
  };
}

/**
 * Reads optional Luma Eye config (`LUMA_EYE_URL`, `LUMA_EYE_KEY`, `LUMA_EYE_PROJECT`) from env.
 * Returns `undefined` unless both URL (valid HTTP/HTTPS) and non-empty public key are configured.
 */
export function parseObservabilityFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): WebObservabilityOptions | undefined {
  const endpoint = env.LUMA_EYE_URL?.trim();
  const key = env.LUMA_EYE_KEY?.trim();
  if (!endpoint || !key || !isValidHttpUrl(endpoint)) return undefined;
  return {
    endpoint,
    key,
    project: env.LUMA_EYE_PROJECT?.trim() || "linkshell-desktop",
  };
}

export function webHandler(options: WebOptions = {}): WebRequestHandler {
  let directory: string | undefined;
  let mode: WebClientMode;

  if (options.directory === false) {
    mode = "disabled";
  } else if (typeof options.directory === "string") {
    const resolvedDir = resolve(options.directory);
    const indexPath = join(resolvedDir, "index.html");
    let hasIndex: boolean;
    try {
      hasIndex = existsSync(indexPath) && statSync(indexPath).isFile();
    } catch {
      hasIndex = false;
    }
    if (!hasIndex) {
      throw new Error(`Invalid WEB_CLIENT_DIR "${resolvedDir}": missing index.html`);
    }
    directory = resolvedDir;
    mode = "external";
  } else {
    directory = ["../web-client", "../../../web-client"]
      .map((path) => fileURLToPath(new URL(path, import.meta.url)))
      .find((path) => existsSync(join(path, "index.html")));
    mode = directory ? "bundled" : "disabled";
  }

  // Assets are immutable for this process; an allowlist also keeps URL paths away from the filesystem.
  const assets = new Map<string, Buffer>();
  function load(path: string, prefix = "") {
    for (const item of readdirSync(path, { withFileTypes: true })) {
      if (item.isDirectory()) load(join(path, item.name), `${prefix}/${item.name}`);
      else if (item.isFile()) assets.set(`${prefix}/${item.name}`, readFileSync(join(path, item.name)));
    }
  }
  if (directory) load(directory);

  const preview = sanitizePreviewOrigin(options.previewOrigin);

  const handler = (request: IncomingMessage, response: ServerResponse, path: string | undefined): boolean => {
    if (!assets.has("/index.html") || !path || !["GET", "HEAD"].includes(request.method ?? "")) return false;
    const requestHost = (request.headers.host ?? "").trim().toLowerCase();
    const isPreviewHost = Boolean(preview && requestHost === preview.host);
    const isPreviewPath = path.startsWith("/preview/");
    // Match desktop-workspace.ts: a dedicated preview origin only ever serves `/preview/*`, never workspace UI or config.
    if (isPreviewHost && !isPreviewPath) return false;

    let body: Buffer | string | undefined;
    if (path === "/config.js") {
      const observability = sanitizeObservability(options.observability);
      const config = {
        deployment: options.account ? "official" : "self-hosted",
        ...(options.account ? { account: { url: options.account.url, anonKey: options.account.anonKey } } : {}),
        ...(preview ? { previewOrigin: preview.origin } : {}),
        ...(observability ? { observability } : {}),
      };
      body = `window.__LINKSHELL_CONFIG__ = ${JSON.stringify(config).replaceAll("<", "\\u003c")};\n`;
    } else {
      const assetPath = path === "/" || path === "/linkshell/callback" ? "/index.html" : path;
      body = assets.get(assetPath);
    }
    if (body === undefined) return false;
    const resolvedPath = path === "/" || path === "/linkshell/callback" ? "/index.html" : path;
    response.writeHead(200, {
      "content-type": types[extname(resolvedPath)] ?? "application/octet-stream",
      "content-length": Buffer.byteLength(body),
      "cache-control": path.startsWith("/assets/") ? "public, max-age=31536000, immutable" : "no-store",
      "x-content-type-options": "nosniff",
      "referrer-policy": "no-referrer",
      // Main workspace routes forbid framing; `/preview/*` must load inside the workspace's cross-origin preview iframe,
      // and the page agents' HTML runs in is framed by the workspace, in a sandbox of its own.
      ...(path === "/widget-frame.html"
        ? { "content-security-policy": "sandbox allow-scripts allow-forms" }
        : !isPreviewPath
          ? {
              "x-frame-options": "DENY",
              "content-security-policy": "frame-ancestors 'none'",
            }
          : {}),
    });
    response.end(request.method === "HEAD" ? undefined : body);
    return true;
  };

  return Object.assign(handler, { mode });
}
