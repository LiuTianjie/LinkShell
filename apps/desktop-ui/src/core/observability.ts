import { initLumaEye, type LumaEyeClient } from "@nickname4th/luma-eye";

export interface ObservabilityEnv {
  VITE_LUMA_EYE_URL?: string;
  VITE_LUMA_EYE_KEY?: string;
  VITE_LUMA_EYE_PROJECT?: string;
  VITE_GIT_SHA?: string;
  MODE?: string;
}

export interface ObservabilityContext {
  level?: string;
  tags?: Record<string, string>;
  extra?: Record<string, unknown>;
  traceId?: string;
}

export interface InitObservabilityOptions {
  env?: ObservabilityEnv;
  initSdk?: typeof initLumaEye;
  targetWindow?: Pick<Window, "addEventListener" | "removeEventListener"> | null;
}

const SENSITIVE_KEY_PATTERN =
  /^(?:authorization|token|access_?token|refresh_?token|id_?token|grant|secret|password|passwd|api_?key|private_?key|sign_?key|box_?key|push_?to_?start_?token|ticket|desktop|desktop_?capability|prompt|prompts|user_?prompt|content|messages?|cookie|set-cookie|billing_?key|service_?role_?key|turn_?secret)$/i;

const MAX_SCRUB_DEPTH = 8;

let activeClient: LumaEyeClient | null = null;
let detachGlobalListeners: (() => void) | null = null;

/**
 * Scrubs secrets, capability params, tokens, grants, emails, and user home paths from strings
 * before any telemetry event or user-copyable crash summary leaves the app.
 */
export function scrubTelemetryString(input: string): string {
  let out = input;

  // Home directories on macOS, Linux, and Windows.
  out = out.replace(/(?:\/Users|\/home)\/[^/\s"'`:,)}\]]+/g, "~");
  out = out.replace(/[A-Za-z]:\\Users\\[^\\\s"'`:,)}\]]+/g, "~");

  // Authorization headers & Bearer / Basic credentials.
  out = out.replace(/(\bAuthorization\s*:\s*Bearer\s+)[^\s"'`,;}\]]+/gi, "$1[redacted]");
  out = out.replace(/(\bBearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, "$1[redacted]");
  out = out.replace(/(\bBasic\s+)[A-Za-z0-9+/=]{8,}/gi, "$1[redacted]");

  // JSON Web Tokens.
  out = out.replace(/\beyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\b/g, "[redacted-jwt]");

  // Known third-party API / provider tokens.
  out = out.replace(/\bsk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{12,}\b/g, "[redacted-key]");
  out = out.replace(/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g, "[redacted-key]");
  out = out.replace(/\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, "[redacted-key]");
  out = out.replace(/\bAIza[0-9A-Za-z_-]{20,}\b/g, "[redacted-key]");

  // URL query/hash capability & secret parameters (including `#desktop=<cap>` and `?ticket=...`).
  out = out.replace(
    /([#?&](?:desktop|ticket|token|access_token|refresh_token|grant|code|secret|password|key|api_key|pushToStartToken)=)[^&#\s"'<>]+/gi,
    "$1[redacted]",
  );

  // Key-value secret pairs in error messages or JSON snippets.
  out = out.replace(
    /("(?:pushToStartToken|push_to_start_token|grant|token|accessToken|access_token|refreshToken|refresh_token|signKey|boxKey|secretKey|privateKey|desktop|desktopCapability|ticket|password|apiKey|authorization|prompt|prompts)"\s*:\s*)"[^"]*"/gi,
    '$1"[redacted]"',
  );
  out = out.replace(
    /(\b(?:desktop|ticket|grant|token|pushToStartToken|push_to_start_token|accessToken|refreshToken|apiKey|password|secret|prompt)\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;&"'}]+)/gi,
    "$1[redacted]",
  );

  // 64-hex grants, Ed25519/X25519 keys, and push tokens.
  out = out.replace(/(?<![A-Za-z0-9])[a-fA-F0-9]{64,}(?![A-Za-z0-9])/g, "[redacted-hex]");

  // Email local parts (keep domain for coarse diagnostics).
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

/** Recursively scrubs secrets, paths, tokens, grants, and prompt fields from any telemetry payload. */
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

/** Builds a concise, scrubbed crash summary safe for users to copy and paste into bug reports. */
export function formatSanitizedCrashSummary(error: unknown, componentStack?: string): string {
  const scrubbed = toScrubbedError(error);
  const lines: string[] = [
    `LinkShell Crash Summary (${new Date().toISOString()})`,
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
  if (!endpoint || !key || !isValidHttpUrl(endpoint)) return null;
  const project =
    typeof obs.project === "string" && obs.project.trim() ? obs.project.trim() : undefined;
  return { endpoint, key, project };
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
 * Strictly opt-in Luma Eye initialization for Desktop / Web UI.
 * Remains a complete zero-telemetry no-op unless BOTH build-time `VITE_LUMA_EYE_URL` / `VITE_LUMA_EYE_KEY`
 * or runtime `window.__LINKSHELL_CONFIG__.observability` (`endpoint` + `key`) are valid.
 */
export function initObservability(options: InitObservabilityOptions = {}): LumaEyeClient | null {
  if (activeClient) return activeClient;

  const env = options.env ?? readRuntimeEnv();
  let endpoint = env.VITE_LUMA_EYE_URL?.trim();
  let key = env.VITE_LUMA_EYE_KEY?.trim();
  let project = env.VITE_LUMA_EYE_PROJECT?.trim();

  if ((!endpoint || !key || !isValidHttpUrl(endpoint)) && options.env === undefined) {
    const runtimeConfig = readWindowObservabilityConfig();
    if (runtimeConfig) {
      endpoint = runtimeConfig.endpoint;
      key = runtimeConfig.key;
      project = runtimeConfig.project;
    }
  }

  if (!endpoint || !key || !isValidHttpUrl(endpoint)) {
    return null;
  }

  const initSdk = options.initSdk ?? initLumaEye;
  try {
    // Disable DOM replay, console capture, and raw SDK autoErrors so every reported error
    // flows exclusively through `captureClientError` + `scrubTelemetryPayload`.
    const client = initSdk({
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
    });
    activeClient = client;

    const targetWindow =
      options.targetWindow !== undefined
        ? options.targetWindow
        : typeof window !== "undefined"
          ? window
          : null;

    if (targetWindow) {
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
      detachGlobalListeners = () => {
        targetWindow.removeEventListener("error", onError);
        targetWindow.removeEventListener("unhandledrejection", onRejection);
      };
    }

    return client;
  } catch {
    activeClient = null;
    return null;
  }
}

/** Captures a client error after scrubbing secrets/paths/prompts; no-op when observability is disabled. */
export function captureClientError(error: unknown, context?: ObservabilityContext): void {
  if (!activeClient) return;
  try {
    const scrubbedError = toScrubbedError(error);
    const scrubbedContext = context ? scrubTelemetryPayload(context) : undefined;
    activeClient.captureError(scrubbedError, scrubbedContext);
  } catch {
    // Telemetry must never crash or degrade the workspace UI.
  }
}

/** Resets module singleton state and removes global error listeners (for unit tests). */
export function resetObservabilityForTests(): void {
  detachGlobalListeners?.();
  detachGlobalListeners = null;
  try {
    activeClient?.destroy();
  } catch {
    // Ignore teardown errors during test cleanup.
  }
  activeClient = null;
}
