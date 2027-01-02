export const SCREEN_TAKEN_MESSAGE = "屏幕画面被另一台设备接手了";
export const SCREEN_IDLE_MESSAGE = "长时间没有操作，画面已断开";
export const DEFAULT_NATIVE_SCREEN_AUTO_RETRIES = 2;

export type ScreenFailureCode =
  | "rtc_unsupported_fallback"
  | "decoder_unsupported"
  | "transport_timeout"
  | "transport_disconnected"
  | "negotiation_failed"
  | "config_failed"
  | "taken_over"
  | "idle_timeout"
  | "permission_denied"
  | "host_outdated"
  | "native_unavailable"
  | "unknown";

export interface ScreenFailureReason {
  code: ScreenFailureCode;
  /** True when automatic retry or fallback to the compatible stream player is allowed. */
  recoverable: boolean;
  /** True when retrying native WebRTC cannot succeed (e.g. host sent `rtc.off` -> byte-stream mode) and fallback should happen immediately. */
  fallbackImmediately?: boolean;
  message: string;
}

export type NativeScreenFailureAction = "dormant" | "retry" | "fallback" | "show";

const KNOWN_SCREEN_FAILURE_CODES = new Set<string>([
  "rtc_unsupported_fallback",
  "decoder_unsupported",
  "transport_timeout",
  "transport_disconnected",
  "negotiation_failed",
  "config_failed",
  "taken_over",
  "idle_timeout",
  "permission_denied",
  "host_outdated",
  "native_unavailable",
  "unknown",
]);

export function isScreenFailureCode(value: unknown): value is ScreenFailureCode {
  return typeof value === "string" && KNOWN_SCREEN_FAILURE_CODES.has(value);
}

/**
 * Classifies legacy string-only failures from un-upgraded native Mac helpers or older hosts
 * into structured `ScreenFailureReason` objects without treating `rtc.off` fallback as terminal (S2).
 */
export function normalizeLegacyScreenError(message: string): ScreenFailureReason {
  const trimmed = message.trim();
  if (trimmed === SCREEN_TAKEN_MESSAGE) {
    return { code: "taken_over", recoverable: false, message: trimmed };
  }
  if (trimmed === SCREEN_IDLE_MESSAGE) {
    return { code: "idle_timeout", recoverable: false, message: trimmed };
  }
  // Old Mac DesktopScreenReceiver mapped Host `rtc.off` (e.g. Linux byte-stream host) to this string.
  if (trimmed.includes("暂不支持原生视频直连")) {
    return {
      code: "rtc_unsupported_fallback",
      recoverable: true,
      fallbackImmediately: true,
      message: trimmed,
    };
  }
  if (trimmed.includes("硬件解码") || trimmed.includes("原生屏幕组件不可用")) {
    return {
      code: trimmed.includes("硬件解码") ? "decoder_unsupported" : "native_unavailable",
      recoverable: true,
      fallbackImmediately: true,
      message: trimmed,
    };
  }
  if (/权限/.test(trimmed)) {
    return { code: "permission_denied", recoverable: false, message: trimmed };
  }
  if (/更新 LinkShell/.test(trimmed)) {
    return { code: "host_outdated", recoverable: false, message: trimmed };
  }
  if (/不支持|不可用/.test(trimmed)) {
    return { code: "unknown", recoverable: false, message: trimmed };
  }
  if (/超时/.test(trimmed)) {
    return { code: "transport_timeout", recoverable: true, message: trimmed };
  }
  if (/直连|网络|无法建立|中断|断开/.test(trimmed)) {
    return { code: "transport_disconnected", recoverable: true, message: trimmed };
  }
  return { code: "unknown", recoverable: true, message: trimmed };
}

/** Builds a structured `ScreenFailureReason` from a native IPC error payload or legacy string. */
export function parseNativeScreenFailure(input: {
  error?: string;
  message?: string;
  code?: unknown;
  recoverable?: unknown;
  fallbackImmediately?: unknown;
}): ScreenFailureReason {
  const message = (input.message ?? input.error ?? "").trim() || "原生屏幕连接失败";
  if (isScreenFailureCode(input.code)) {
    const defaultRecoverable =
      input.code !== "taken_over" &&
      input.code !== "idle_timeout" &&
      input.code !== "permission_denied" &&
      input.code !== "host_outdated";
    const defaultFallbackImmediately =
      input.code === "rtc_unsupported_fallback" ||
      input.code === "decoder_unsupported" ||
      input.code === "native_unavailable";
    return {
      code: input.code,
      recoverable:
        typeof input.recoverable === "boolean" ? input.recoverable : defaultRecoverable,
      fallbackImmediately:
        typeof input.fallbackImmediately === "boolean"
          ? input.fallbackImmediately
          : defaultFallbackImmediately,
      message,
    };
  }
  return normalizeLegacyScreenError(message);
}

/**
 * Deterministic failure policy for native screen receivers (S2):
 * - Paused sessions always go dormant instead of throwing visible errors.
 * - Non-recoverable failures (`taken_over`, `idle_timeout`, `permission_denied`, `host_outdated`) show immediately.
 * - `fallbackImmediately` failures (`rtc_unsupported_fallback`, `decoder_unsupported`, `native_unavailable`)
 *   hand off straight to the compatible stream player when available.
 * - Transient transport/negotiation errors retry up to `maxRetries`, then fall back if possible.
 */
export function evaluateNativeScreenFailure(
  failure: ScreenFailureReason,
  state: {
    paused: boolean;
    retries: number;
    canFallBack: boolean;
    maxRetries?: number;
  },
): NativeScreenFailureAction {
  if (state.paused) return "dormant";
  if (!failure.recoverable) return "show";
  if (failure.fallbackImmediately) {
    return state.canFallBack ? "fallback" : "show";
  }
  const maxRetries = state.maxRetries ?? DEFAULT_NATIVE_SCREEN_AUTO_RETRIES;
  if (state.retries < maxRetries) return "retry";
  return state.canFallBack ? "fallback" : "show";
}

/** Remembered per-computer screen transport route used for fast-start reuse on next open. */
export type ScreenRouteHint = "direct" | "relay";

export interface RouteQualitySample {
  relayRttMs?: number;
  directRttMs?: number;
  relayLossRatio?: number;
  directLossRatio?: number;
}

/**
 * Quality gate mirroring Rust `PathTable::tier4_can_promote_to_direct`:
 * only upgrade a live relayed (TURN) screen path to direct when direct is measured,
 * healthy, and at least comparable/better than the active relay (blocking slow proxy
 * exits or lossy direct links from downgrading a fast big-bandwidth TURN relay).
 */
export function shouldUpgradeRelayedPath(sample: RouteQualitySample): boolean {
  const { relayRttMs, directRttMs } = sample;
  if (typeof directRttMs !== "number" || !Number.isFinite(directRttMs) || directRttMs <= 0) {
    return false;
  }
  const directLoss =
    typeof sample.directLossRatio === "number" && Number.isFinite(sample.directLossRatio)
      ? Math.min(1, Math.max(0, sample.directLossRatio))
      : 0;
  const relayLoss =
    typeof sample.relayLossRatio === "number" && Number.isFinite(sample.relayLossRatio)
      ? Math.min(1, Math.max(0, sample.relayLossRatio))
      : 0;
  if (directLoss >= 0.08 && directLoss > relayLoss + 0.03) {
    return false;
  }
  if (typeof relayRttMs === "number" && Number.isFinite(relayRttMs) && relayRttMs > 0) {
    if (relayLoss >= 0.12 && directLoss < 0.05) {
      return directRttMs <= relayRttMs * 1.5 + 30;
    }
    return directRttMs <= relayRttMs * 1.2 + 15;
  }
  return directLoss < 0.08;
}

const MAX_REMEMBERED_ROUTE_HINTS = 64;

export function parseScreenRouteHints(raw: string | null | undefined): Record<string, ScreenRouteHint> {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: Record<string, ScreenRouteHint> = {};
    for (const [key, value] of Object.entries(parsed)) {
      if (key && (value === "direct" || value === "relay")) {
        out[key] = value;
      }
    }
    return out;
  } catch {
    return {};
  }
}

export function recordScreenRouteHint(
  current: Record<string, ScreenRouteHint>,
  computerKey: string,
  hint: ScreenRouteHint,
): Record<string, ScreenRouteHint> {
  if (!computerKey || current[computerKey] === hint) return current;
  const next: Record<string, ScreenRouteHint> = { ...current };
  delete next[computerKey];
  next[computerKey] = hint;
  const keys = Object.keys(next);
  while (keys.length > MAX_REMEMBERED_ROUTE_HINTS) {
    const oldest = keys.shift();
    if (oldest) delete next[oldest];
  }
  return next;
}
