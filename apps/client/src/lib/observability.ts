import {
  initLumaEyeRN,
  type ErrorUtilsLike,
  type LumaEyeRNClient,
  type LumaEyeRNConfig,
  type LumaStorageAdapter,
} from "@nickname4th/luma-eye/react-native";
import Storage from "expo-sqlite/kv-store";
import { AppState, Platform } from "react-native";

export interface MobileObservabilityEnv {
  EXPO_PUBLIC_LUMA_EYE_URL?: string;
  EXPO_PUBLIC_LUMA_EYE_KEY?: string;
  EXPO_PUBLIC_LUMA_EYE_PROJECT?: string;
  EXPO_PUBLIC_APP_VERSION?: string;
  EXPO_PUBLIC_GIT_SHA?: string;
  NODE_ENV?: string;
}

export interface MobileObservabilityContext {
  level?: string;
  tags?: Record<string, string>;
  extra?: Record<string, unknown>;
  traceId?: string;
}

export interface ExpoKVStoreLike {
  getItemSync?: (key: string) => string | null;
  setItemSync?: (key: string, value: string) => void;
  removeItemSync?: (key: string) => unknown;
  getItem?: (key: string) => Promise<string | null>;
  setItem?: (key: string, value: string) => Promise<void>;
  removeItem?: (key: string) => Promise<void>;
}

export interface InitMobileObservabilityOptions {
  env?: MobileObservabilityEnv;
  storage?: LumaStorageAdapter;
  kvStore?: ExpoKVStoreLike;
  initSdk?: typeof initLumaEyeRN;
  errorUtils?: ErrorUtilsLike | null;
}

const STORAGE_PREFIX = "luma-eye:";
const MAX_SCRUB_DEPTH = 8;

const SENSITIVE_KEY_PATTERN =
  /^(?:authorization|token|access_?token|refresh_?token|id_?token|grant|secret|password|passwd|api_?key|private_?key|sign_?key|box_?key|push_?to_?start_?token|ticket|desktop|desktop_?capability|prompt|prompts|user_?prompt|content|messages?|cookie|set-cookie|billing_?key|service_?role_?key|turn_?secret)$/i;

let activeClient: LumaEyeRNClient | null = null;
let restoreGlobalErrorHandler: (() => void) | null = null;

/**
 * Wraps `expo-sqlite/kv-store` as a `LumaStorageAdapter` without requiring `react-native-mmkv`.
 * Prefers synchronous KV methods when present, falls back to async methods, and isolates SQLite
 * failures behind a safe in-memory fallback so telemetry storage never throws.
 */
export function createExpoKVStorage(store: ExpoKVStoreLike = Storage): LumaStorageAdapter {
  const memoryFallback = new Map<string, string>();
  const prefix = (key: string) => `${STORAGE_PREFIX}${key}`;

  return {
    getItem(key: string): string | null | Promise<string | null> {
      const namespaced = prefix(key);
      if (typeof store.getItemSync === "function") {
        try {
          return store.getItemSync(namespaced);
        } catch {
          return memoryFallback.get(namespaced) ?? null;
        }
      }
      if (typeof store.getItem === "function") {
        return store.getItem(namespaced).catch(() => memoryFallback.get(namespaced) ?? null);
      }
      return memoryFallback.get(namespaced) ?? null;
    },
    setItem(key: string, value: string): void | Promise<void> {
      const namespaced = prefix(key);
      memoryFallback.set(namespaced, value);
      if (typeof store.setItemSync === "function") {
        try {
          store.setItemSync(namespaced, value);
        } catch {
          // Keep in-memory fallback on SQLite write error.
        }
        return;
      }
      if (typeof store.setItem === "function") {
        return store.setItem(namespaced, value).catch(() => {});
      }
    },
    removeItem(key: string): void | Promise<void> {
      const namespaced = prefix(key);
      memoryFallback.delete(namespaced);
      if (typeof store.removeItemSync === "function") {
        try {
          store.removeItemSync(namespaced);
        } catch {
          // Ignore removal failures.
        }
        return;
      }
      if (typeof store.removeItem === "function") {
        return store.removeItem(namespaced).catch(() => {});
      }
    },
  };
}

/**
 * Scrubs tokens, grants, paths, prompts, capability params, API keys, and emails from strings
 * before sending telemetry or building user-copyable crash summaries.
 */
export function scrubTelemetryString(input: string): string {
  let out = input;

  out = out.replace(/(?:\/Users|\/home)\/[^/\s"'`:,)}\]]+/g, "~");
  out = out.replace(/[A-Za-z]:\\Users\\[^\\\s"'`:,)}\]]+/g, "~");

  out = out.replace(/(\bAuthorization\s*:\s*Bearer\s+)[^\s"'`,;}\]]+/gi, "$1[redacted]");
  out = out.replace(/(\bBearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, "$1[redacted]");
  out = out.replace(/(\bBasic\s+)[A-Za-z0-9+/=]{8,}/gi, "$1[redacted]");

  out = out.replace(/\beyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\b/g, "[redacted-jwt]");

  out = out.replace(/\bsk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{12,}\b/g, "[redacted-key]");
  out = out.replace(/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g, "[redacted-key]");
  out = out.replace(/\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, "[redacted-key]");
  out = out.replace(/\bAIza[0-9A-Za-z_-]{20,}\b/g, "[redacted-key]");

  out = out.replace(
    /([#?&](?:desktop|ticket|token|access_token|refresh_token|grant|code|secret|password|key|api_key|pushToStartToken)=)[^&#\s"'<>]+/gi,
    "$1[redacted]",
  );

  out = out.replace(
    /("(?:pushToStartToken|push_to_start_token|grant|token|accessToken|access_token|refreshToken|refresh_token|signKey|boxKey|secretKey|privateKey|desktop|desktopCapability|ticket|password|apiKey|authorization|prompt|prompts)"\s*:\s*)"[^"]*"/gi,
    '$1"[redacted]"',
  );
  out = out.replace(
    /(\b(?:desktop|ticket|grant|token|pushToStartToken|push_to_start_token|accessToken|refreshToken|apiKey|password|secret|prompt)\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;&"'}]+)/gi,
    "$1[redacted]",
  );

  out = out.replace(/(?<![A-Za-z0-9])[a-fA-F0-9]{64,}(?![A-Za-z0-9])/g, "[redacted-hex]");
  out = out.replace(/(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]+@([A-Za-z0-9.-]+\.[A-Za-z]{2,})\b/g, "[redacted]@$1");

  return out;
}

function scrubInner(value: unknown, depth: number, seen: WeakSet<object>): unknown {
  if (typeof value === "string") return scrubTelemetryString(value);
  if (value === null || value === undefined || typeof value !== "object") return value;
  if (depth >= MAX_SCRUB_DEPTH) return "[truncated]";
  if (seen.has(value)) return "[circular]";
  seen.add(value);

  if (value instanceof Error) {
    const scrubbed = new Error(scrubTelemetryString(value.message || "Unexpected error"));
    scrubbed.name = scrubTelemetryString(value.name || "Error");
    if (value.stack) {
      scrubbed.stack = scrubTelemetryString(value.stack);
    }
    return scrubbed;
  }

  if (Array.isArray(value)) {
    return value.map((item) => scrubInner(item, depth + 1, seen));
  }

  const result: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (SENSITIVE_KEY_PATTERN.test(key)) {
      result[key] = "[redacted]";
    } else {
      result[key] = scrubInner(entry, depth + 1, seen);
    }
  }
  return result;
}

/** Recursively scrubs secrets, grants, paths, and prompt payloads before telemetry transmission. */
export function scrubTelemetryPayload<T>(payload: T): T {
  return scrubInner(payload, 0, new WeakSet<object>()) as T;
}

function toScrubbedError(error: unknown): Error {
  if (error instanceof Error) {
    return scrubTelemetryPayload(error);
  }
  const message =
    typeof error === "string"
      ? scrubTelemetryString(error)
      : scrubTelemetryString(String(error ?? "Unknown error"));
  return new Error(message);
}

/** Builds a concise, scrubbed crash summary safe to copy from the mobile ErrorBoundary. */
export function formatSanitizedCrashSummary(error: unknown, componentStack?: string): string {
  const scrubbed = toScrubbedError(error);
  const lines: string[] = [
    `LinkShell Mobile Crash Summary (${new Date().toISOString()})`,
    `Platform: ${Platform.OS}`,
    `Error: ${scrubbed.name}: ${scrubbed.message}`,
  ];
  const stackLines = (scrubbed.stack ?? "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .slice(1, 7);
  if (stackLines.length > 0) {
    lines.push("Stack:");
    for (const frame of stackLines) lines.push(`  ${frame}`);
  }
  if (componentStack?.trim()) {
    const compLines = scrubTelemetryString(componentStack)
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
      .slice(0, 6);
    if (compLines.length > 0) {
      lines.push("Component:");
      for (const frame of compLines) lines.push(`  ${frame}`);
    }
  }
  return lines.join("\n");
}

function readProcessEnv(): MobileObservabilityEnv {
  // Expo's `babel-preset-expo` only statically inlines direct literal `process.env.EXPO_PUBLIC_*`
  // member expressions; never alias `process.env` into a local variable.
  return {
    EXPO_PUBLIC_LUMA_EYE_URL: process.env.EXPO_PUBLIC_LUMA_EYE_URL,
    EXPO_PUBLIC_LUMA_EYE_KEY: process.env.EXPO_PUBLIC_LUMA_EYE_KEY,
    EXPO_PUBLIC_LUMA_EYE_PROJECT: process.env.EXPO_PUBLIC_LUMA_EYE_PROJECT,
    EXPO_PUBLIC_APP_VERSION: process.env.EXPO_PUBLIC_APP_VERSION,
    EXPO_PUBLIC_GIT_SHA: process.env.EXPO_PUBLIC_GIT_SHA,
    NODE_ENV: process.env.NODE_ENV,
  };
}

function isValidHttpUrl(value: string): boolean {
  try {
    const parsed = new URL(value);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

export function isObservabilityEnabled(): boolean {
  return activeClient !== null;
}

/**
 * Strictly opt-in Luma Eye initialization for React Native / Expo.
 * Remains a complete zero-telemetry no-op unless BOTH `EXPO_PUBLIC_LUMA_EYE_URL` and
 * `EXPO_PUBLIC_LUMA_EYE_KEY` are configured.
 */
export function initObservability(
  options: InitMobileObservabilityOptions = {},
): LumaEyeRNClient | null {
  if (activeClient) return activeClient;

  const env = options.env ?? readProcessEnv();
  const endpoint = env.EXPO_PUBLIC_LUMA_EYE_URL?.trim();
  const key = env.EXPO_PUBLIC_LUMA_EYE_KEY?.trim();
  if (!endpoint || !key || !isValidHttpUrl(endpoint)) {
    return null;
  }

  const initSdk = options.initSdk ?? initLumaEyeRN;
  const storage = options.storage ?? createExpoKVStorage(options.kvStore);
  const config: LumaEyeRNConfig = {
    endpoint,
    key,
    project: env.EXPO_PUBLIC_LUMA_EYE_PROJECT?.trim() || "linkshell-mobile",
    env: env.NODE_ENV === "development" ? "development" : "production",
    release: env.EXPO_PUBLIC_APP_VERSION?.trim() || env.EXPO_PUBLIC_GIT_SHA?.trim() || "dev",
    storage,
    // Keep raw SDK auto-capture disabled so every error flows through `scrubTelemetryPayload`.
    autoErrors: false,
    autoAppState: true,
    autoNetworkBreadcrumbs: false,
    captureConsoleLogs: false,
    appState: AppState,
    platform: Platform,
  };

  try {
    const client = initSdk(config);
    activeClient = client;

    const errorUtils =
      options.errorUtils !== undefined
        ? options.errorUtils
        : (globalThis as { ErrorUtils?: ErrorUtilsLike }).ErrorUtils;

    if (
      errorUtils &&
      typeof errorUtils.getGlobalHandler === "function" &&
      typeof errorUtils.setGlobalHandler === "function"
    ) {
      const previous = errorUtils.getGlobalHandler();
      const wrapped = (error: unknown, isFatal?: boolean) => {
        captureClientError(error, {
          level: isFatal ? "fatal" : "error",
          tags: { source: "ErrorUtils", fatal: String(Boolean(isFatal)) },
        });
        previous?.(error, isFatal);
      };
      errorUtils.setGlobalHandler(wrapped);
      restoreGlobalErrorHandler = () => {
        if (previous) {
          errorUtils.setGlobalHandler?.(previous);
        }
      };
    }

    return client;
  } catch {
    activeClient = null;
    return null;
  }
}

/** Captures a scrubbed mobile client error; no-op when observability is disabled. */
export function captureClientError(error: unknown, context?: MobileObservabilityContext): void {
  if (!activeClient) return;
  try {
    const scrubbedError = toScrubbedError(error);
    const scrubbedContext = context ? scrubTelemetryPayload(context) : undefined;
    activeClient.captureError(scrubbedError, scrubbedContext);
  } catch {
    // Telemetry must never crash the mobile app.
  }
}

/** Resets singleton state and restores global error handler (for unit tests). */
export function resetObservabilityForTests(): void {
  restoreGlobalErrorHandler?.();
  restoreGlobalErrorHandler = null;
  try {
    activeClient?.destroy();
  } catch {
    // Ignore teardown errors during test cleanup.
  }
  activeClient = null;
}
