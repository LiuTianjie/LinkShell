import {
  initLumaEyeRN,
  type ErrorUtilsLike,
  type LumaEyeRNClient,
  type LumaEyeRNConfig,
  type LumaStorageAdapter,
} from "@nickname4th/luma-eye/react-native";
import { ErrorReporter, formatCrashSummary, type ErrorReportContext } from "@linkshell/client-core";
import Storage from "expo-sqlite/kv-store";
import { AppState, Platform } from "react-native";

export { scrubTelemetryPayload, scrubTelemetryString } from "@linkshell/client-core";

interface MobileObservabilityEnv {
  EXPO_PUBLIC_LUMA_EYE_URL?: string;
  EXPO_PUBLIC_LUMA_EYE_KEY?: string;
  EXPO_PUBLIC_LUMA_EYE_PROJECT?: string;
  EXPO_PUBLIC_APP_VERSION?: string;
  EXPO_PUBLIC_GIT_SHA?: string;
  NODE_ENV?: string;
}

interface ExpoKVStoreLike {
  getItemSync?: (key: string) => string | null;
  setItemSync?: (key: string, value: string) => void;
  removeItemSync?: (key: string) => unknown;
  getItem?: (key: string) => Promise<string | null>;
  setItem?: (key: string, value: string) => Promise<void>;
  removeItem?: (key: string) => Promise<void>;
}

interface InitMobileObservabilityOptions {
  env?: MobileObservabilityEnv;
  storage?: LumaStorageAdapter;
  kvStore?: ExpoKVStoreLike;
  initSdk?: typeof initLumaEyeRN;
  errorUtils?: ErrorUtilsLike | null;
}

const STORAGE_PREFIX = "luma-eye:";

const reporter = new ErrorReporter<LumaEyeRNClient>();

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

/** Builds a concise, scrubbed crash summary safe to copy from the mobile ErrorBoundary. */
export function formatSanitizedCrashSummary(error: unknown, componentStack?: string): string {
  return formatCrashSummary(
    { title: "LinkShell Mobile Crash Summary", details: [`Platform: ${Platform.OS}`] },
    error,
    componentStack,
  );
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

export function isObservabilityEnabled(): boolean {
  return reporter.enabled;
}

/**
 * Strictly opt-in Luma Eye initialization for React Native / Expo.
 * Remains a complete zero-telemetry no-op unless BOTH `EXPO_PUBLIC_LUMA_EYE_URL` and
 * `EXPO_PUBLIC_LUMA_EYE_KEY` are configured.
 */
export function initObservability(
  options: InitMobileObservabilityOptions = {},
): LumaEyeRNClient | null {
  const env = options.env ?? readProcessEnv();
  return reporter.start({
    endpoint: env.EXPO_PUBLIC_LUMA_EYE_URL?.trim(),
    key: env.EXPO_PUBLIC_LUMA_EYE_KEY?.trim(),
    connect: (endpoint, key) => {
      const initSdk = options.initSdk ?? initLumaEyeRN;
      const config: LumaEyeRNConfig = {
        endpoint,
        key,
        project: env.EXPO_PUBLIC_LUMA_EYE_PROJECT?.trim() || "linkshell-mobile",
        env: env.NODE_ENV === "development" ? "development" : "production",
        release: env.EXPO_PUBLIC_APP_VERSION?.trim() || env.EXPO_PUBLIC_GIT_SHA?.trim() || "dev",
        storage: options.storage ?? createExpoKVStorage(options.kvStore),
        // Keep raw SDK auto-capture disabled so every error flows through `scrubTelemetryPayload`.
        autoErrors: false,
        autoAppState: true,
        autoNetworkBreadcrumbs: false,
        captureConsoleLogs: false,
        appState: AppState,
        platform: Platform,
      };
      return initSdk(config);
    },
    attach: () => {
      const errorUtils =
        options.errorUtils !== undefined
          ? options.errorUtils
          : (globalThis as { ErrorUtils?: ErrorUtilsLike }).ErrorUtils;
      if (
        !errorUtils ||
        typeof errorUtils.getGlobalHandler !== "function" ||
        typeof errorUtils.setGlobalHandler !== "function"
      ) {
        return undefined;
      }
      const previous = errorUtils.getGlobalHandler();
      errorUtils.setGlobalHandler((error: unknown, isFatal?: boolean) => {
        captureClientError(error, {
          level: isFatal ? "fatal" : "error",
          tags: { source: "ErrorUtils", fatal: String(Boolean(isFatal)) },
        });
        previous?.(error, isFatal);
      });
      return () => {
        if (previous) {
          errorUtils.setGlobalHandler?.(previous);
        }
      };
    },
  });
}

/** Captures a scrubbed mobile client error; no-op when observability is disabled. */
export function captureClientError(error: unknown, context?: ErrorReportContext): void {
  reporter.capture(error, context);
}

/** Resets singleton state and restores global error handler (for unit tests). */
export function resetObservabilityForTests(): void {
  reporter.stop();
}
