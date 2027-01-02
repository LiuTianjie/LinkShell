import type { SocketLike } from "@linkshell/client-core";
import type {
  DesktopAppearance,
  DesktopClipboardFile,
  DesktopErrorParams,
  DesktopInvokeMethod,
  DesktopInvokeParams,
  DesktopInvokeReply,
  DesktopInvokeResult,
  DesktopLocalWsEvent,
  DesktopMenuBarAttentionSummary,
  DesktopMessage,
  DesktopRelayedMethod,
  DesktopTaskbarProgressState,
  DesktopWindowMeta,
  DesktopWsTicket,
  LanHostEntry,
  NativeContextMenuItem,
} from "./ipc-contract";

// The contract with the main process is declared once, in `ipc-contract.d.ts`; these are the
// names the rest of the page already imports from here.
export type {
  DesktopAbout,
  DesktopAppearance,
  DesktopClipboardFile,
  DesktopErrorParams,
  DesktopInvokeMethod,
  DesktopMenuBarAttentionItem,
  DesktopMenuBarAttentionSummary,
  DesktopMessage,
  DesktopTaskbarProgressState,
  DesktopWindowMeta,
  FusionIconEntry,
  FusionStartReply,
  LanHostEntry,
  MacVirtualMicStatus,
  NativeContextMenuItem,
  WindowsElevatedServiceStatus,
  WindowsVirtualDisplayStatus,
} from "./ipc-contract";

type RawPlatform = "darwin" | "win32" | "linux";
export type DesktopPlatform = "macos" | "windows" | "linux";

interface DesktopFlushResult {
  saved: boolean;
  pending: number;
}

type DesktopFlushHandler = () =>
  | Promise<DesktopFlushResult>
  | DesktopFlushResult;

/** Codes this bridge words itself; the rest come from `apps/desktop/src/main/errors.ts`. */
export const DESKTOP_BRIDGE_ERROR_CODES = [
  "timeout",
  "failed",
  "desktopRequired",
  "workspaceDisconnected",
  "invalidDesktopRequest",
  "desktopUnavailable",
] as const;

type DesktopErrorTranslator = (code: string, params?: DesktopErrorParams) => string | undefined;
let errorTranslator: DesktopErrorTranslator | undefined;

/**
 * `core/i18n` words coded errors; it imports this module, so it hands the wording in rather
 * than this module importing it.
 */
export function setDesktopErrorTranslator(next: DesktopErrorTranslator | undefined): void {
  errorTranslator = next;
}

/**
 * An error the desktop shell (the main process, or this bridge) worded. `message` is already in
 * the reader's language when the code is known; `fallback` is the Chinese text it arrived with,
 * kept for unknown codes and for a main process too old to send one.
 */
export class DesktopError extends Error {
  readonly code?: string;
  readonly params?: DesktopErrorParams;
  readonly fallback: string;

  constructor(fallback: string, code?: string, params?: DesktopErrorParams) {
    super((code ? errorTranslator?.(code, params) : undefined) ?? fallback);
    this.name = "DesktopError";
    this.fallback = fallback;
    if (code) this.code = code;
    if (params) this.params = params;
  }
}

/** The stable code of an error from the desktop shell, when it has one. */
export function desktopErrorCode(error: unknown): string | undefined {
  return error instanceof DesktopError ? error.code : undefined;
}

function cleanErrorParams(raw: unknown): DesktopErrorParams | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const out: DesktopErrorParams = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof value === "string" || typeof value === "number") out[key] = value;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/** A failure the main process answered with (`{ error, code?, params? }`), as a `DesktopError`. */
function desktopErrorFromReply(reply: { error?: unknown; code?: unknown; params?: unknown } | undefined): DesktopError {
  const fallback = typeof reply?.error === "string" && reply.error ? reply.error : "操作失败，请重试";
  const code = typeof reply?.code === "string" && reply.code ? reply.code : undefined;
  return new DesktopError(fallback, code ?? (reply?.error ? undefined : "failed"), cleanErrorParams(reply?.params));
}

interface ElectronPreloadBridge {
  readonly shell: "electron";
  readonly platform: string;
  readonly nativeViewer?: "metal" | "dxgi";
  readonly displayFps?: number;
  getDisplayFps?(): number | undefined;
  appearance?(): string | undefined;
  visible?(): boolean;
  opaqueWindow?(): boolean;
  invoke?<T = unknown>(method: string, params?: Record<string, unknown>): Promise<T>;
  /** Newer preloads: the reply itself, so a failure keeps its `code` across the context bridge. */
  invokeReply?<T = unknown>(method: string, params?: Record<string, unknown>): Promise<DesktopInvokeReply<T>>;
  postMessage(message: DesktopMessage): void;
  setFlush?(fn: (() => Promise<DesktopFlushResult>) | null): void;
  setSystemShortcutCapture?(enabled: boolean): Promise<boolean>;
  startLanDiscovery?(): Promise<LanHostEntry[]>;
  stopLanDiscovery?(): Promise<void>;
  getLanHosts?(): Promise<LanHostEntry[]>;
  getHostWsTicket?(): Promise<DesktopWsTicket>;
  localHostWsOpen?(id: string): void;
  localHostWsSend?(id: string, data: string): void;
  localHostWsClose?(id: string, code?: number, reason?: string): void;
  onLocalHostWsEvent?(listener: (event: DesktopLocalWsEvent) => void): () => void;
  getPathForFile?(file: File): string;
}

interface LinkShellAccountConfig {
  url: string;
  anonKey: string;
}

interface LinkShellObservabilityConfig {
  endpoint: string;
  key: string;
  project?: string;
}

interface LinkShellRuntimeConfig {
  desktop?: boolean;
  desktopPlatform?: string;
  deployment?: "official" | "self-hosted" | string;
  gatewayUrl?: string;
  account?: LinkShellAccountConfig;
  previewOrigin?: string;
  observability?: LinkShellObservabilityConfig;
}

declare global {
  interface Window {
    linkshellDesktop?: ElectronPreloadBridge;
    __LINKSHELL_CONFIG__?: LinkShellRuntimeConfig;
    __LINKSHELL_DESKTOP_APPEARANCE__?: string;
    __LINKSHELL_DESKTOP_VISIBLE__?: boolean;
    __LINKSHELL_DESKTOP_FLUSH__?: () => Promise<DesktopFlushResult>;
    webkit?: {
      messageHandlers?: {
        linkshellDesktop?: { postMessage(value: unknown): void };
      };
    };
  }
}

export const DESKTOP_LOCAL = "desktop:local";
const CAPABILITY_STORAGE_KEY = "linkshell.desktop.capability";

export const DESKTOP_APPEARANCE_EVENT = "linkshell-desktop-appearance";
export const DESKTOP_VISIBILITY_EVENT = "linkshell-desktop-visibility";
export const DESKTOP_SURFACE_EVENT = "linkshell-desktop-surface";
export const DESKTOP_WINDOW_EVENT = "linkshell-desktop-window";
export const DESKTOP_FOCUS_EVENT = "linkshell-desktop-focus";
export const DESKTOP_FULLSCREEN_EVENT = "linkshell-desktop-fullscreen";
export const DESKTOP_COMMAND_EVENT = "linkshell-desktop-command";
export const DESKTOP_REPLY_EVENT = "linkshell-desktop-reply";
export const DESKTOP_LOGIN_EVENT = "linkshell-desktop-login";
export const DESKTOP_UPDATE_EVENT = "linkshell-desktop-update";
export const DESKTOP_NATIVE_SCREEN_EVENT = "linkshell-native-screen";
export const DESKTOP_FUSION_TUNNEL_EVENT = "linkshell-fusion-tunnel";
export const DESKTOP_HOST_EVENT = "linkshell-desktop-host";
export const DESKTOP_RESUME_EVENT = "linkshell-desktop-resume";
export const DESKTOP_LAN_HOSTS_EVENT = "linkshell-desktop-lan-hosts";
export const DESKTOP_SHORTCUT_CAPTURE_EVENT = "linkshell-desktop-shortcut-capture";
export const DESKTOP_DISPLAY_EVENT = "linkshell-desktop-display";

/** Returns the native zero-copy viewer engine advertised by Electron preload ("metal" | "dxgi"), if available. */
export function getNativeViewerEngine(): "metal" | "dxgi" | undefined {
  if (typeof window === "undefined") return undefined;
  const v = window.linkshellDesktop?.nativeViewer;
  return v === "metal" || v === "dxgi" ? v : undefined;
}

/** Returns the current display refresh rate (Hz) advertised by Electron preload, if available. */
export function getDesktopDisplayFps(): number | undefined {
  if (typeof window === "undefined") return undefined;
  const bridge = getPreloadBridge();
  const raw =
    typeof bridge?.getDisplayFps === "function"
      ? bridge.getDisplayFps()
      : bridge?.displayFps;
  return typeof raw === "number" && Number.isFinite(raw) && raw > 0 ? Math.round(raw) : undefined;
}

function getPreloadBridge(): ElectronPreloadBridge | undefined {
  return typeof window !== "undefined" ? window.linkshellDesktop : undefined;
}

function detectRawPlatform(): RawPlatform {
  if (typeof window !== "undefined") {
    const reported =
      window.linkshellDesktop?.platform ??
      window.__LINKSHELL_CONFIG__?.desktopPlatform;
    if (reported === "win32" || reported === "windows") return "win32";
    if (reported === "darwin" || reported === "macos") return "darwin";
    if (reported === "linux") return "linux";
  }
  if (typeof navigator !== "undefined") {
    const ua = navigator.userAgent.toLowerCase();
    if (ua.includes("win")) return "win32";
    if (ua.includes("mac")) return "darwin";
  }
  const nodePlatform = (globalThis as { process?: { platform?: string } }).process?.platform;
  if (nodePlatform === "win32") return "win32";
  if (nodePlatform === "darwin") return "darwin";
  return "linux";
}

export const rawPlatform: RawPlatform = detectRawPlatform();

export const desktopPlatform: DesktopPlatform =
  rawPlatform === "win32"
    ? "windows"
    : rawPlatform === "darwin"
      ? "macos"
      : "linux";

export const isDesktop: boolean =
  typeof window !== "undefined" &&
  (window.__LINKSHELL_CONFIG__?.desktop === true ||
    window.linkshellDesktop?.shell === "electron");

export const isElectronDesktop: boolean =
  typeof window !== "undefined" &&
  window.linkshellDesktop?.shell === "electron";

export function normalizeDesktopPlatform(
  value: string | undefined | null,
): DesktopPlatform | undefined {
  if (value === "win32" || value === "windows") return "windows";
  if (value === "darwin" || value === "macos") return "macos";
  if (value === "linux") return "linux";
  return undefined;
}

export function isElectronRuntime(): boolean {
  if (isElectronDesktop) return true;
  if (typeof window === "undefined") return false;
  return (
    window.linkshellDesktop?.shell === "electron" ||
    window.__LINKSHELL_CONFIG__?.desktop === true
  );
}

/** True when loaded via the stable privileged Electron scheme `linkshell-app://workspace`. */
export function isCustomDesktopOrigin(): boolean {
  return typeof location !== "undefined" && location.protocol === "linkshell-app:";
}

/**
 * True when the page can call `/desktop/*` HTTP/SSE sidecar routes directly:
 * - On `linkshell-app://workspace` (Electron main injects `Authorization: Bearer <cap>`), OR
 * - On legacy loopback fallback (`http://127.0.0.1:<port>/#desktop=<cap>`).
 */
export function hasSidecarTransport(): boolean {
  return isCustomDesktopOrigin() || Boolean(getDesktopCapability());
}

/**
 * Returns `true` when backed by an Electron preload bridge, custom `linkshell-app://workspace` origin,
 * or a local desktop sidecar (`#desktop=<capability>`), and `false` when running as the standalone
 * browser workspace served by `@linkshell/gateway`.
 */
export function hasDesktopSidecar(): boolean {
  return isElectronRuntime() || hasSidecarTransport();
}

export function gatewayDeployment(): "official" | "self-hosted" {
  if (
    typeof window !== "undefined" &&
    window.__LINKSHELL_CONFIG__?.deployment === "self-hosted"
  ) {
    return "self-hosted";
  }
  return "official";
}

export function initialBrowserGateway(
  officialFallback = "wss://gateway.itool.tech",
): string {
  if (gatewayDeployment() === "self-hosted" && typeof window !== "undefined") {
    const configured = window.__LINKSHELL_CONFIG__?.gatewayUrl;
    if (typeof configured === "string" && configured.trim().length > 0) {
      return configured.trim();
    }
    if (
      typeof location !== "undefined" &&
      (location.protocol === "http:" || location.protocol === "https:") &&
      location.origin &&
      location.origin !== "null"
    ) {
      return location.origin.replace(/^http/i, "ws");
    }
  }
  return officialFallback;
}

/**
 * Resolves the active desktop platform dynamically, honoring explicit preload/config mocks
 * as well as runtime `data-platform` attributes on `:root` / `.desktop-root`.
 */
export function getActiveDesktopPlatform(): DesktopPlatform {
  const rootAttr =
    typeof document !== "undefined"
      ? normalizeDesktopPlatform(
          document.documentElement?.dataset?.platform ??
            document.querySelector<HTMLElement>(".desktop-root")?.dataset?.platform,
        )
      : undefined;
  const bridgePlat =
    typeof window !== "undefined"
      ? normalizeDesktopPlatform(
          window.linkshellDesktop?.platform ??
            window.__LINKSHELL_CONFIG__?.desktopPlatform,
        )
      : undefined;
  if (rootAttr && rootAttr !== desktopPlatform) {
    return rootAttr;
  }
  if (bridgePlat && bridgePlat !== desktopPlatform) {
    return bridgePlat;
  }
  return rootAttr ?? bridgePlat ?? desktopPlatform;
}

const platformListeners = new Set<() => void>();
let platformObserver: MutationObserver | null = null;

export function notifyDesktopPlatformChanged(): void {
  for (const fn of platformListeners) {
    fn();
  }
}

export function subscribeDesktopPlatform(listener: () => void): () => void {
  platformListeners.add(listener);
  if (
    !platformObserver &&
    typeof MutationObserver !== "undefined" &&
    typeof document !== "undefined" &&
    document.documentElement
  ) {
    platformObserver = new MutationObserver(() => {
      for (const fn of platformListeners) {
        fn();
      }
    });
    platformObserver.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-platform"],
    });
  }
  return () => {
    platformListeners.delete(listener);
    if (platformListeners.size === 0 && platformObserver) {
      platformObserver.disconnect();
      platformObserver = null;
    }
  };
}

export function getShellAppearance(): DesktopAppearance | undefined {
  if (typeof window === "undefined") return undefined;
  const raw =
    getPreloadBridge()?.appearance?.() ??
    window.__LINKSHELL_DESKTOP_APPEARANCE__;
  if (raw === "light" || raw === "dark" || raw === "system") return raw;
  return undefined;
}

export function getShellVisible(): boolean {
  if (typeof window === "undefined") return true;
  const bridge = getPreloadBridge();
  if (bridge?.visible) return bridge.visible();
  return window.__LINKSHELL_DESKTOP_VISIBLE__ !== false;
}

export function getShellOpaqueWindow(): boolean {
  if (typeof window === "undefined") return false;
  return getPreloadBridge()?.opaqueWindow?.() === true;
}

export function postDesktopMessage(message: DesktopMessage): boolean {
  if (typeof window === "undefined") return false;
  const bridge = getPreloadBridge();
  if (bridge) {
    bridge.postMessage(message);
    return true;
  }
  const webkitHandler = window.webkit?.messageHandlers?.linkshellDesktop;
  if (webkitHandler) {
    webkitHandler.postMessage(message);
    return true;
  }
  return false;
}

interface PendingReply {
  resolve(value: unknown): void;
  reject(error: Error): void;
  timer: ReturnType<typeof setTimeout>;
}

const pendingReplies = new Map<string, PendingReply>();
let replyListenerAttached = false;

function ensureReplyListener(): void {
  if (replyListenerAttached || typeof window === "undefined") return;
  replyListenerAttached = true;
  window.addEventListener(DESKTOP_REPLY_EVENT, (event: Event) => {
    const detail = ((event as CustomEvent).detail ?? {}) as {
      id?: string;
      result?: unknown;
      error?: string;
      code?: string;
      params?: DesktopErrorParams;
    };
    if (!detail.id) return;
    const entry = pendingReplies.get(detail.id);
    if (!entry) return;
    pendingReplies.delete(detail.id);
    clearTimeout(entry.timer);
    if (detail.error) {
      entry.reject(desktopErrorFromReply(detail));
    } else {
      entry.resolve(detail.result);
    }
  });
}

export function desktopInvoke<M extends DesktopInvokeMethod>(
  method: M,
  params?: DesktopInvokeParams<M>,
  timeoutMs?: number,
): Promise<DesktopInvokeResult<M>>;
/**
 * For an answer the main process relays unread (the contract types it `unknown`): the caller
 * names the shape it expects. No other method takes a type argument, so nobody can contradict
 * an answer the contract does describe.
 */
export function desktopInvoke<T>(
  method: DesktopRelayedMethod,
  params?: DesktopInvokeParams<DesktopRelayedMethod>,
  timeoutMs?: number,
): Promise<T>;
export function desktopInvoke<T>(
  method: DesktopInvokeMethod,
  input: object = {},
  timeoutMs?: number,
): Promise<T> {
  const params = input as Record<string, unknown>;
  const bridge = getPreloadBridge();
  if (!bridge) {
    return Promise.reject(new DesktopError("本机管理需要 LinkShell 桌面版", "desktopRequired"));
  }
  const effectiveTimeout =
    timeoutMs ?? (method === "login" ? 400_000 : 130_000);
  if (typeof bridge.invoke === "function") {
    return new Promise<T>((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        reject(new DesktopError("操作超时，请重试", "timeout"));
      }, effectiveTimeout);
      const call: Promise<T> = typeof bridge.invokeReply === "function"
        ? bridge.invokeReply<T>(method, params).then((reply) => {
            if (reply?.ok) return reply.result;
            throw desktopErrorFromReply(reply);
          })
        : bridge.invoke!<T>(method, params);
      call
        .then(
          (value) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            resolve(value);
          },
          (error: unknown) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            reject(error instanceof Error ? error : new Error(String(error)));
          },
        );
    });
  }
  ensureReplyListener();
  const id = crypto.randomUUID();
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      pendingReplies.delete(id);
      reject(new DesktopError("操作超时，请重试", "timeout"));
    }, effectiveTimeout);
    pendingReplies.set(id, {
      resolve: resolve as (value: unknown) => void,
      reject,
      timer,
    });
    bridge.postMessage({ action: "invoke", id, method, params });
  });
}

let cachedCapability: string | undefined;

function readSessionStorageSafe(key: string): string | undefined {
  try {
    return typeof sessionStorage !== "undefined"
      ? (sessionStorage.getItem(key) ?? undefined)
      : undefined;
  } catch {
    return undefined;
  }
}

function writeSessionStorageSafe(key: string, value: string): void {
  try {
    if (typeof sessionStorage !== "undefined") {
      sessionStorage.setItem(key, value);
    }
  } catch {
    // Ignore restricted test environments without Web Storage.
  }
}

/**
 * Extracts `#desktop=<capability>` from the initial URL hash (persisting to `sessionStorage`
 * and stripping `#desktop` from `location.hash` while preserving route parameters like `#view=manage`),
 * or returns the previously captured capability token.
 */
export function getDesktopCapability(): string | undefined {
  if (typeof location !== "undefined" && typeof location.hash === "string" && location.hash.length > 1) {
    const params = new URLSearchParams(location.hash.slice(1));
    const fromHash = params.get("desktop");
    if (fromHash) {
      cachedCapability = fromHash;
      writeSessionStorageSafe(CAPABILITY_STORAGE_KEY, fromHash);
      params.delete("desktop");
      try {
        if (typeof history !== "undefined" && typeof history.replaceState === "function") {
          const rest = params.toString();
          history.replaceState(
            null,
            "",
            `${location.pathname ?? "/"}${location.search ?? ""}${rest ? `#${rest}` : ""}`,
          );
        }
      } catch {
        // Ignore non-browser mock locations without history.replaceState.
      }
      return cachedCapability;
    }
  }
  if (cachedCapability) return cachedCapability;
  const stored = readSessionStorageSafe(CAPABILITY_STORAGE_KEY);
  if (stored) {
    cachedCapability = stored;
    return stored;
  }
  return undefined;
}

interface DesktopFetchInit extends RequestInit {
  timeoutMs?: number;
}

export async function desktopFetch<T = unknown>(
  path: string,
  init: DesktopFetchInit = {},
): Promise<T> {
  const customOrigin = isCustomDesktopOrigin();
  const token = customOrigin ? undefined : getDesktopCapability();
  if (!customOrigin && !token) {
    throw new DesktopError("桌面工作台尚未连接，请重新打开窗口", "workspaceDisconnected");
  }
  if (!/^\/desktop\/[a-z-]+(?:\?[a-zA-Z0-9_=&%.-]+)?$/.test(path)) {
    throw new DesktopError("无效的桌面请求", "invalidDesktopRequest");
  }
  const { timeoutMs = 15_000, ...requestInit } = init;
  const headers = new Headers(requestInit.headers);
  if (token) {
    headers.set("Authorization", `Bearer ${token}`);
  }
  if (requestInit.body && !headers.has("Content-Type")) {
    headers.set("Content-Type", "application/json");
  }
  const response = await fetch(path, {
    ...requestInit,
    headers,
    credentials: "omit",
    cache: "no-store",
    redirect: "error",
    signal: requestInit.signal ?? AbortSignal.timeout(timeoutMs),
  });
  const data = (await response.json()) as T & { error?: string; code?: string };
  if (!response.ok) {
    // `code` is set only by the main process's own answers; the sidecar's errors are worded already.
    throw data.error
      ? new DesktopError(data.error, typeof data.code === "string" ? data.code : undefined)
      : new DesktopError("桌面服务暂时不可用，请重试", "desktopUnavailable");
  }
  return data;
}

export interface DesktopEventStreamHandle {
  close(): void;
}

export interface DesktopEventStreamHandlers {
  onOpen?: () => void;
  onEvent: (event: string, data: unknown) => void;
  onClose?: (error?: Error) => void;
}

/**
 * Opens an authenticated Server-Sent Events stream against the local desktop sidecar using
 * `fetch` + `Authorization: Bearer <capability>` so the capability token never enters URLs.
 */
export function openDesktopEventStream(
  path: string,
  handlers: DesktopEventStreamHandlers,
): DesktopEventStreamHandle {
  const customOrigin = isCustomDesktopOrigin();
  const token = customOrigin ? undefined : getDesktopCapability();
  if (!customOrigin && !token) {
    queueMicrotask(() => {
      handlers.onClose?.(new Error("桌面工作台尚未连接，请重新打开窗口"));
    });
    return { close() {} };
  }
  if (!/^\/desktop\/[a-z-]+(?:\/[a-z-]+)*(?:\?[a-zA-Z0-9_=&%.-]+)?$/.test(path)) {
    queueMicrotask(() => {
      handlers.onClose?.(new Error("无效的桌面事件流请求"));
    });
    return { close() {} };
  }

  const controller = new AbortController();
  let closed = false;

  const dispatchBlock = (rawBlock: string) => {
    if (closed || !rawBlock) return;
    let eventName = "message";
    const dataLines: string[] = [];
    for (const line of rawBlock.split("\n")) {
      if (!line || line.startsWith(":")) continue;
      const colon = line.indexOf(":");
      const field = colon === -1 ? line : line.slice(0, colon);
      const rawValue = colon === -1 ? "" : line.slice(colon + 1);
      const value = rawValue.startsWith(" ") ? rawValue.slice(1) : rawValue;
      if (field === "event") {
        eventName = value || "message";
      } else if (field === "data") {
        dataLines.push(value);
      }
    }
    if (dataLines.length === 0) return;
    const rawData = dataLines.join("\n");
    let parsed: unknown = rawData;
    try {
      parsed = JSON.parse(rawData);
    } catch {
      // Keep plain string payload when the event data is not JSON.
    }
    handlers.onEvent(eventName, parsed);
  };

  void (async () => {
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    try {
      const headers: Record<string, string> = {
        Accept: "text/event-stream",
      };
      if (token) {
        headers.Authorization = `Bearer ${token}`;
      }
      const response = await fetch(path, {
        method: "GET",
        headers,
        credentials: "omit",
        cache: "no-store",
        redirect: "error",
        signal: controller.signal,
      });
      if (!response.ok || !response.body) {
        throw new Error(`桌面事件流不可用 (${response.status})`);
      }
      if (closed) {
        void response.body.cancel().catch(() => undefined);
        return;
      }
      handlers.onOpen?.();

      reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";

      while (!closed) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) {
          buffer += decoder.decode(value, { stream: true }).replace(/\r\n?/g, "\n");
          let splitAt = buffer.indexOf("\n\n");
          while (splitAt !== -1 && !closed) {
            const block = buffer.slice(0, splitAt);
            buffer = buffer.slice(splitAt + 2);
            dispatchBlock(block);
            splitAt = buffer.indexOf("\n\n");
          }
        }
      }

      if (!closed) {
        const tail = (buffer + decoder.decode()).replace(/\r\n?/g, "\n").trim();
        if (tail) dispatchBlock(tail);
        handlers.onClose?.();
      }
    } catch (error) {
      if (!closed) {
        handlers.onClose?.(error instanceof Error ? error : new Error(String(error)));
      }
    } finally {
      if (reader) {
        void reader.cancel().catch(() => undefined);
      }
    }
  })();

  return {
    close() {
      if (closed) return;
      closed = true;
      controller.abort();
    },
  };
}

function desktopHostWsUrl(): string | undefined {
  if (isCustomDesktopOrigin()) return undefined;
  const token = getDesktopCapability();
  if (!token || typeof location === "undefined" || !location.origin) {
    return undefined;
  }
  const url = new URL("/desktop/host", location.origin);
  url.protocol = location.protocol === "https:" ? "wss:" : "ws:";
  url.searchParams.set("token", token);
  return url.toString();
}

/**
 * Requests a short-lived single-use WS ticket (`ws://127.0.0.1:<port>/desktop/host?ticket=...`)
 * via main-proxied `POST /desktop/ws-ticket` (or Electron preload IPC) so the long-lived capability
 * token never enters the renderer.
 */
async function requestDesktopHostWsUrl(): Promise<string> {
  if (isCustomDesktopOrigin()) {
    try {
      const issued = await desktopFetch<DesktopWsTicket>("/desktop/ws-ticket", {
        method: "POST",
        timeoutMs: 5_000,
      });
      if (typeof issued?.wsUrl === "string" && issued.wsUrl.startsWith("ws://127.0.0.1:")) {
        return issued.wsUrl;
      }
    } catch (error) {
      const preloadTicket = getPreloadBridge()?.getHostWsTicket;
      if (preloadTicket) {
        const issued = await preloadTicket();
        if (typeof issued?.wsUrl === "string" && issued.wsUrl.startsWith("ws://127.0.0.1:")) {
          return issued.wsUrl;
        }
      }
      throw error;
    }
  }
  const preloadTicket = getPreloadBridge()?.getHostWsTicket;
  if (preloadTicket) {
    try {
      const issued = await preloadTicket();
      if (typeof issued?.wsUrl === "string" && issued.wsUrl.startsWith("ws://127.0.0.1:")) {
        return issued.wsUrl;
      }
    } catch {
      // Fall back to loopback token URL when running against an older sidecar or fallback mode.
    }
  }
  const fallback = desktopHostWsUrl();
  if (fallback) return fallback;
  throw new Error("桌面连接已失效，请重新打开窗口");
}

class TicketedDesktopHostSocket implements SocketLike {
  private inner?: WebSocket;
  private closed = false;
  private pending: string[] = [];
  onopen: ((event: unknown) => void) | null = null;
  onclose: ((event: unknown) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;

  constructor(requestUrl: () => Promise<string>) {
    void requestUrl().then(
      (wsUrl) => {
        if (this.closed) return;
        try {
          const ws = new WebSocket(wsUrl);
          this.inner = ws;
          ws.onopen = (ev) => {
            if (this.closed) {
              ws.close();
              return;
            }
            for (const frame of this.pending.splice(0)) {
              try {
                ws.send(frame);
              } catch {
                break;
              }
            }
            this.onopen?.(ev);
          };
          ws.onmessage = (ev) => {
            if (!this.closed) this.onmessage?.(ev);
          };
          ws.onerror = (ev) => {
            if (!this.closed) this.onerror?.(ev);
          };
          ws.onclose = (ev) => {
            this.closed = true;
            this.pending = [];
            this.onclose?.(ev);
          };
        } catch (error) {
          this.fail(error);
        }
      },
      (error: unknown) => this.fail(error),
    );
  }

  get readyState(): number {
    if (this.inner) return this.inner.readyState;
    return this.closed ? 3 : 0;
  }

  get bufferedAmount(): number {
    return this.inner?.bufferedAmount ?? 0;
  }

  send(data: string): void {
    if (this.closed) return;
    if (this.inner && this.inner.readyState === 1) {
      this.inner.send(data);
      return;
    }
    this.pending.push(data);
  }

  close(code?: number, reason?: string): void {
    if (this.closed) return;
    this.closed = true;
    this.pending = [];
    if (this.inner) {
      try {
        if (code !== undefined) this.inner.close(code, reason);
        else this.inner.close();
      } catch {
        // Ignore teardown errors on an already closing socket.
      }
      return;
    }
    queueMicrotask(() => {
      this.onclose?.({ code: code ?? 1000, reason: reason ?? "" });
    });
  }

  terminate(): void {
    this.close(1000);
  }

  private fail(error: unknown): void {
    if (this.closed) return;
    this.closed = true;
    this.pending = [];
    this.onerror?.(error);
    this.onclose?.({
      code: 1006,
      reason: error instanceof Error ? error.message : String(error),
    });
  }
}

let localWsSeq = 0;

/**
 * Local Host WebSocket proxied over Electron main-process IPC (`LocalHostWsBridge`) so OS HTTP/PAC
 * proxies (Clash, Surge, corporate PAC scripts) can never hijack or stall `desktop:local`.
 */
class IpcDesktopHostSocket implements SocketLike {
  private readonly id: string;
  private state: 0 | 1 | 3 = 0;
  private pending: string[] = [];
  private unsubscribe?: () => void;
  onopen: ((event: unknown) => void) | null = null;
  onclose: ((event: unknown) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;

  constructor(private readonly bridge: ElectronPreloadBridge) {
    this.id = `local-ws-${++localWsSeq}-${Math.random().toString(36).slice(2, 8)}`;
    this.unsubscribe = bridge.onLocalHostWsEvent?.((event) => {
      if (event.id !== this.id || this.state === 3) return;
      if (event.type === "open") {
        this.state = 1;
        for (const frame of this.pending.splice(0)) {
          bridge.localHostWsSend?.(this.id, frame);
        }
        this.onopen?.({});
        return;
      }
      if (event.type === "message") {
        this.onmessage?.({ data: event.data });
        return;
      }
      if (event.type === "error") {
        this.onerror?.(new Error(event.message || "本地连接异常"));
        return;
      }
      if (event.type === "close") {
        this.dispose();
        this.onclose?.({ code: event.code, reason: event.reason });
      }
    });
    bridge.localHostWsOpen?.(this.id);
  }

  get readyState(): number {
    return this.state;
  }

  get bufferedAmount(): number {
    return 0;
  }

  send(data: string): void {
    if (this.state === 3) return;
    if (this.state === 1) {
      this.bridge.localHostWsSend?.(this.id, data);
      return;
    }
    this.pending.push(data);
  }

  close(code?: number, reason?: string): void {
    if (this.state === 3) return;
    this.dispose();
    this.bridge.localHostWsClose?.(this.id, code, reason);
    queueMicrotask(() => {
      this.onclose?.({ code: code ?? 1000, reason: reason ?? "" });
    });
  }

  terminate(): void {
    this.close(1000);
  }

  private dispose(): void {
    this.state = 3;
    this.pending = [];
    this.unsubscribe?.();
    this.unsubscribe = undefined;
  }
}

export function openDesktopHostSocket(): SocketLike {
  const preload = getPreloadBridge();
  if (
    preload &&
    typeof preload.localHostWsOpen === "function" &&
    typeof preload.localHostWsSend === "function" &&
    typeof preload.localHostWsClose === "function" &&
    typeof preload.onLocalHostWsEvent === "function"
  ) {
    return new IpcDesktopHostSocket(preload);
  }
  if (!isCustomDesktopOrigin()) {
    const syncUrl = desktopHostWsUrl();
    if (syncUrl) {
      return new WebSocket(syncUrl) as unknown as SocketLike;
    }
  }
  if (!isCustomDesktopOrigin() && !preload?.getHostWsTicket) {
    throw new Error("桌面连接已失效，请重新打开窗口");
  }
  return new TicketedDesktopHostSocket(() => requestDesktopHostWsUrl());
}

function isLoopbackIpHostname(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return lower === "127.0.0.1" || lower === "::1" || lower === "[::1]";
}

export function previewOriginUrl(): string | undefined {
  if (typeof window !== "undefined") {
    const configured = window.__LINKSHELL_CONFIG__?.previewOrigin;
    if (typeof configured === "string" && configured.length > 0) {
      return configured;
    }
  }
  // Only synthesize `localhost:<port>` when the current page itself is served on loopback IP
  // (`127.0.0.1` / `::1`); a remote LAN or gateway host must configure `WEB_PREVIEW_ORIGIN`.
  if (
    typeof location !== "undefined" &&
    location.port &&
    isLoopbackIpHostname(location.hostname)
  ) {
    const proto = location.protocol === "https:" ? "https:" : "http:";
    return `${proto}//localhost:${location.port}`;
  }
  return undefined;
}

export function openExternalUrl(value: string): void {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return;
  }
  if (
    (parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
    parsed.username ||
    parsed.password
  ) {
    return;
  }
  if (!postDesktopMessage({ action: "external", url: parsed.href })) {
    if (typeof window !== "undefined" && typeof window.open === "function") {
      window.open(parsed.href, "_blank", "noopener,noreferrer");
    }
  }
}

export async function showNativeContextMenu(
  items: NativeContextMenuItem[],
  at?: { x: number; y: number },
): Promise<string | null> {
  if (!getPreloadBridge()) return null;
  const result = await desktopInvoke(
    "contextMenu",
    { items, at },
    3_600_000,
  );
  return result?.id ?? null;
}

const flushHandlers = new Set<DesktopFlushHandler>();
let flushWired = false;

async function runFlushHandlers(): Promise<DesktopFlushResult> {
  if (flushHandlers.size === 0) {
    return { saved: true, pending: 0 };
  }
  let saved = true;
  let pending = 0;
  for (const handler of [...flushHandlers]) {
    try {
      const res = await handler();
      if (!res.saved) saved = false;
      pending += Math.max(0, res.pending);
    } catch {
      saved = false;
      pending += 1;
    }
  }
  return { saved: saved && pending === 0, pending };
}

function wireFlushBarrier(): void {
  if (typeof window === "undefined") return;
  if (!flushWired) {
    flushWired = true;
    window.__LINKSHELL_DESKTOP_FLUSH__ = runFlushHandlers;
  }
  getPreloadBridge()?.setFlush?.(runFlushHandlers);
}

export function registerDesktopFlush(
  fn: DesktopFlushHandler | null,
): () => void {
  if (fn === null) {
    flushHandlers.clear();
    wireFlushBarrier();
    return () => {};
  }
  flushHandlers.add(fn);
  wireFlushBarrier();
  return () => {
    flushHandlers.delete(fn);
  };
}

export function reportDesktopRendererReady(): void {
  postDesktopMessage({ action: "renderer-ready" });
}

function applyDocumentTheme(value: DesktopAppearance | undefined): void {
  if (typeof document === "undefined") return;
  const root = document.documentElement;
  if (value === "light" || value === "dark") {
    root.dataset.theme = value;
  } else {
    delete root.dataset.theme;
  }
}

export function setAppearanceBridge(value: DesktopAppearance): void {
  applyDocumentTheme(value);
  postDesktopMessage({ action: "appearance", value });
}

export function setDesktopScreenFullScreen(
  enabled: boolean,
  options?: { immersive?: boolean },
): boolean {
  return postDesktopMessage({
    action: "screenFullScreen",
    enabled,
    ...(options?.immersive ? { immersive: true } : {}),
  });
}

export function setDesktopScreenKeys(captured: boolean): void {
  postDesktopMessage({ action: "screenKeys", captured });
}

export function setDesktopWindowMeta(meta: DesktopWindowMeta): void {
  const payload: Extract<DesktopMessage, { action: "setWindowMeta" }> = {
    action: "setWindowMeta",
    ...(meta.title !== undefined ? { title: meta.title } : {}),
    ...(meta.representedPath !== undefined ? { representedPath: meta.representedPath } : {}),
    ...(meta.documentEdited !== undefined ? { documentEdited: meta.documentEdited } : {}),
  };
  postDesktopMessage(payload);
}

export function setDesktopTaskbarProgress(
  state: DesktopTaskbarProgressState,
  value?: number,
): void {
  postDesktopMessage({
    action: "setTaskbarProgress",
    state,
    ...(value !== undefined ? { value } : {}),
  });
}

export function updateDesktopMenuBarAttention(
  summary: DesktopMenuBarAttentionSummary,
): void {
  postDesktopMessage({
    action: "setMenuBarAttention",
    waitingCount: summary.waitingCount,
    runningCount: summary.runningCount,
    items: summary.items,
  });
}

export function revealOnDesktop(path: string): Promise<unknown> {
  return desktopInvoke("reveal", { path }, 15_000);
}

/** Resolves the native filesystem path for a dropped/pasted/picked `File` in Electron (`webUtils.getPathForFile`). */
export function getPathForDroppedFile(file: File): string {
  const bridge = getPreloadBridge();
  if (!bridge || typeof bridge.getPathForFile !== "function") return "";
  try {
    const resolved = bridge.getPathForFile(file);
    return typeof resolved === "string" ? resolved.trim() : "";
  } catch {
    return "";
  }
}

/** Reads file/folder entries currently placed on the OS clipboard (Finder / Explorer copy) in Electron. */
export async function readDesktopClipboardFiles(): Promise<DesktopClipboardFile[]> {
  if (!getPreloadBridge()) return [];
  try {
    const res = await desktopInvoke("readClipboardFiles", {}, 5_000);
    return Array.isArray(res?.files) ? res.files : [];
  } catch {
    return [];
  }
}

/** Reads bytes of a clipboard file authorized by `readDesktopClipboardFiles` (for uploading to remote hosts or image preview). */
export function readDesktopClipboardFileBytes(
  path: string,
  range?: DesktopInvokeParams<"readLocalFileBytes">["range"],
): Promise<DesktopInvokeResult<"readLocalFileBytes">> {
  return desktopInvoke("readLocalFileBytes", { path, range }, 30_000);
}

export async function setSystemShortcutCapture(enabled: boolean): Promise<boolean> {
  const bridge = getPreloadBridge();
  if (!bridge) return false;
  if (typeof bridge.setSystemShortcutCapture === "function") {
    return bridge.setSystemShortcutCapture(enabled).then(Boolean, () => false);
  }
  return desktopInvoke("setSystemShortcutCapture", { enabled }, 3_000)
    .then(Boolean)
    .catch(() => false);
}

export async function startLanDiscovery(): Promise<LanHostEntry[]> {
  const bridge = getPreloadBridge();
  if (!bridge) return [];
  if (typeof bridge.startLanDiscovery === "function") {
    return bridge.startLanDiscovery().catch(() => []);
  }
  return desktopInvoke("startLanDiscovery", {}, 5_000).catch(() => []);
}

/** Triggers an mDNS refresh without incrementing the main-process refcount lease. */
export async function refreshLanDiscovery(): Promise<LanHostEntry[]> {
  const bridge = getPreloadBridge();
  if (!bridge) return [];
  if (typeof bridge.invoke === "function") {
    return desktopInvoke("startLanDiscovery", { refreshOnly: true }, 5_000).catch(
      () => [],
    );
  }
  if (typeof bridge.getLanHosts === "function") {
    return bridge.getLanHosts().catch(() => []);
  }
  return [];
}

export async function stopLanDiscovery(): Promise<void> {
  const bridge = getPreloadBridge();
  if (!bridge) return;
  if (typeof bridge.stopLanDiscovery === "function") {
    await bridge.stopLanDiscovery().catch(() => undefined);
    return;
  }
  await desktopInvoke("stopLanDiscovery", {}, 3_000).catch(() => undefined);
}

export async function getLanHosts(): Promise<LanHostEntry[]> {
  const bridge = getPreloadBridge();
  if (!bridge) return [];
  if (typeof bridge.getLanHosts === "function") {
    return bridge.getLanHosts().catch(() => []);
  }
  return desktopInvoke("getLanHosts", {}, 3_000).catch(() => []);
}

export function onLanHosts(listener: (hosts: LanHostEntry[]) => void): () => void {
  if (typeof window === "undefined") return () => {};
  const handler = (event: Event) => {
    const detail = (event as CustomEvent<unknown>).detail;
    if (Array.isArray(detail)) {
      listener(detail as LanHostEntry[]);
    }
  };
  window.addEventListener(DESKTOP_LAN_HOSTS_EVENT, handler);
  return () => {
    window.removeEventListener(DESKTOP_LAN_HOSTS_EVENT, handler);
  };
}
