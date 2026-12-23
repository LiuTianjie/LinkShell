import {
  ErrorReporter,
  formatCrashSummary,
  isTelemetryConfigured,
  type ErrorReportContext,
} from "@linkshell/client-core";
import { initLumaEye, type LumaEyeClient } from "@nickname4th/luma-eye";

export { scrubTelemetryPayload, scrubTelemetryString } from "@linkshell/client-core";

interface ObservabilityEnv {
  VITE_LUMA_EYE_URL?: string;
  VITE_LUMA_EYE_KEY?: string;
  VITE_LUMA_EYE_PROJECT?: string;
  VITE_GIT_SHA?: string;
  MODE?: string;
}

interface InitObservabilityOptions {
  env?: ObservabilityEnv;
  initSdk?: typeof initLumaEye;
  targetWindow?: Pick<Window, "addEventListener" | "removeEventListener"> | null;
}

const reporter = new ErrorReporter<LumaEyeClient>();

/** Builds a concise, scrubbed crash summary safe for users to copy and paste into bug reports. */
export function formatSanitizedCrashSummary(error: unknown, componentStack?: string): string {
  return formatCrashSummary({ title: "LinkShell Crash Summary" }, error, componentStack);
}

interface WindowWithRuntimeObservability {
  __LINKSHELL_CONFIG__?: {
    observability?: {
      endpoint?: unknown;
      key?: unknown;
      project?: unknown;
    };
  };
}

function readRuntimeEnv(): ObservabilityEnv {
  // Vite statically replaces direct `import.meta.env.VITE_*` member expressions in production builds.
  return {
    VITE_LUMA_EYE_URL: import.meta.env.VITE_LUMA_EYE_URL,
    VITE_LUMA_EYE_KEY: import.meta.env.VITE_LUMA_EYE_KEY,
    VITE_LUMA_EYE_PROJECT: import.meta.env.VITE_LUMA_EYE_PROJECT,
    VITE_GIT_SHA: import.meta.env.VITE_GIT_SHA,
    MODE: import.meta.env.MODE,
  };
}

function readWindowObservabilityConfig(): { endpoint: string; key: string; project?: string } | null {
  const obs = (globalThis as { window?: WindowWithRuntimeObservability }).window
    ?.__LINKSHELL_CONFIG__?.observability;
  if (!obs || typeof obs !== "object") return null;
  const endpoint = typeof obs.endpoint === "string" ? obs.endpoint.trim() : "";
  const key = typeof obs.key === "string" ? obs.key.trim() : "";
  if (!isTelemetryConfigured(endpoint, key)) return null;
  const project =
    typeof obs.project === "string" && obs.project.trim() ? obs.project.trim() : undefined;
  return { endpoint, key, project };
}

export function isObservabilityEnabled(): boolean {
  return reporter.enabled;
}

/**
 * Strictly opt-in Luma Eye initialization for Desktop / Web UI.
 * Remains a complete zero-telemetry no-op unless BOTH build-time `VITE_LUMA_EYE_URL` / `VITE_LUMA_EYE_KEY`
 * or runtime `window.__LINKSHELL_CONFIG__.observability` (`endpoint` + `key`) are valid.
 */
export function initObservability(options: InitObservabilityOptions = {}): LumaEyeClient | null {
  const env = options.env ?? readRuntimeEnv();
  let endpoint = env.VITE_LUMA_EYE_URL?.trim();
  let key = env.VITE_LUMA_EYE_KEY?.trim();
  let project = env.VITE_LUMA_EYE_PROJECT?.trim();

  if (!isTelemetryConfigured(endpoint, key) && options.env === undefined) {
    const runtimeConfig = readWindowObservabilityConfig();
    if (runtimeConfig) {
      endpoint = runtimeConfig.endpoint;
      key = runtimeConfig.key;
      project = runtimeConfig.project;
    }
  }

  return reporter.start({
    endpoint,
    key,
    // Disable DOM replay, console capture, and raw SDK autoErrors so every reported error
    // flows exclusively through `captureClientError` + `scrubTelemetryPayload`.
    connect: (endpoint, key) =>
      (options.initSdk ?? initLumaEye)({
        endpoint,
        key,
        project: project || "linkshell-desktop",
        env: env.MODE?.trim() || "production",
        release: env.VITE_GIT_SHA?.trim() || "dev",
        replay: false,
        autoErrors: false,
        autoPageviews: false,
        autoVitals: true,
        captureConsoleLogs: false,
      }),
    attach: () => {
      const targetWindow =
        options.targetWindow !== undefined
          ? options.targetWindow
          : typeof window !== "undefined"
            ? window
            : null;
      if (!targetWindow) return undefined;

      const onError = (event: Event) => {
        const errEvent = event as ErrorEvent;
        captureClientError(errEvent.error ?? new Error(errEvent.message || "Unhandled error"), {
          tags: { source: "window.error" },
          extra: errEvent.filename
            ? { filename: errEvent.filename, lineno: errEvent.lineno, colno: errEvent.colno }
            : undefined,
        });
      };
      const onRejection = (event: Event) => {
        const rejection = event as PromiseRejectionEvent;
        captureClientError(rejection.reason ?? new Error("Unhandled promise rejection"), {
          tags: { source: "window.unhandledrejection" },
        });
      };
      targetWindow.addEventListener("error", onError);
      targetWindow.addEventListener("unhandledrejection", onRejection);
      return () => {
        targetWindow.removeEventListener("error", onError);
        targetWindow.removeEventListener("unhandledrejection", onRejection);
      };
    },
  });
}

/** Captures a client error after scrubbing secrets/paths/prompts; no-op when observability is disabled. */
export function captureClientError(error: unknown, context?: ErrorReportContext): void {
  reporter.capture(error, context);
}

/** Resets module singleton state and removes global error listeners (for unit tests). */
export function resetObservabilityForTests(): void {
  reporter.stop();
}
