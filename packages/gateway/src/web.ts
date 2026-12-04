import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { IncomingMessage, ServerResponse } from "node:http";

export type WebClientMode = "bundled" | "external" | "disabled";

export interface WebOptions {
  /** Override bundled assets for development/external mounts, or `false` to disable the web client. */
  directory?: string | false;
  /** Only public account configuration belongs in the browser. */
  account?: { url: string; anonKey: string };
  previewOrigin?: string;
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

  const handler = (request: IncomingMessage, response: ServerResponse, path: string | undefined): boolean => {
    if (!assets.has("/index.html") || !path || !["GET", "HEAD"].includes(request.method ?? "")) return false;
    let body: Buffer | string | undefined;
    if (path === "/config.js") {
      const config = {
        deployment: options.account ? "official" : "self-hosted",
        ...(options.account ? { account: { url: options.account.url, anonKey: options.account.anonKey } } : {}),
        ...(options.previewOrigin ? { previewOrigin: options.previewOrigin } : {}),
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
      "x-frame-options": "DENY",
      "content-security-policy": "frame-ancestors 'none'",
      "referrer-policy": "no-referrer",
    });
    response.end(request.method === "HEAD" ? undefined : body);
    return true;
  };

  return Object.assign(handler, { mode });
}
