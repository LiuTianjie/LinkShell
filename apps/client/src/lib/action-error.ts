import {
  extractRpcErrorCode,
  formatActionError,
  isFeatureUnsupportedError,
  type FormatActionErrorOptions,
  type Locale,
} from "@linkshell/client-core";
import type { AppErrorCode } from "@linkshell/wire";

export { isFeatureUnsupportedError, type AppErrorCode, type FormatActionErrorOptions };

/** The `data.code` an RPC error carries (`timeout`, `closed`, `offline`, a host's own code). */
export function errorCode(error: unknown): AppErrorCode | (string & {}) | undefined {
  return extractRpcErrorCode(error).appCode;
}

/**
 * A failed action in words the user can act on, delegated to `@linkshell/client-core`.
 * Structured `RpcError.appCode` / JSON-RPC codes take priority over raw transport strings.
 */
export function actionErrorText(
  error: unknown,
  locale: Locale,
  options?: FormatActionErrorOptions,
): string {
  return formatActionError(error, locale, options);
}
