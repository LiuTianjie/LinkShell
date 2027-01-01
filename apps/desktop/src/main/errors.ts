import type { DesktopErrorParams } from "./ipc-contract.js";

/**
 * Errors the main process words itself. The Chinese `message` stays what it always was, so an
 * older page (or a log) still reads it; the `code` lets the page word it in the reader's
 * language (`apps/desktop-ui/src/core/i18n.tsx`, `desktopMain.<code>`), and the few shown by the
 * shell itself go through `locale.ts` (`error.<code>`). Text from the bundled CLI or the Host
 * carries no code and passes through as it is.
 *
 * Codes are part of the contract with the page: add new ones, never rename one. This list is the
 * only one: the page's test imports it to check that every code is worded in zh, en and ja.
 */
export const DESKTOP_ERROR_CODES = [
  "unsupported",
  "untrusted",
  "failed",
  "timeout",
  "cancelled",
  "responseTooLarge",
  "unsupportedSignIn",
  "credentialsMissing",
  "credentialsTooLong",
  "invalidUsageRange",
  "cliFailed",
  "cliUnavailable",
  "cliMissing",
  "recoverFailed",
  "hostStartFailed",
  "upgradeFailed",
  "upgraded",
  "nativeScreenUnavailable",
  "unknownVirtualDisplayAction",
  "virtualMicUnsupported",
  "unknownVirtualMicAction",
  "virtualMicInstallFailed",
  "virtualMicUninstallFailed",
  "loginItemFailed",
  "notWindowsInstall",
  "notStandalone",
  "commandInInstallFolder",
  "commandExists",
  "unknownSetting",
  "invalidNotificationSetting",
  "shortcutTaken",
  "unknownUpdateChannel",
  "invalidKeepAwake",
  "updateInProgress",
  "pathGone",
  "attachmentChanged",
  "unsupportedOpenWith",
  "appNotFound",
  "xcodeMacOnly",
  "imageFormatUnsupported",
  "imageUnreadable",
  "imageCopyFailed",
  "permissionsNotNeeded",
  "setupNeedsBuiltApp",
  "appBundleMissing",
  "windowsSidUnavailable",
  "screenHelperMissing",
  "elevatedServiceFailed",
  "elevatedServiceCancelled",
  "elevatedServiceUnknown",
  "elevatedServiceNotStarted",
  "virtualDisplayFailed",
  "virtualDisplayCancelled",
  "virtualDisplayUnknown",
  "virtualDisplayNotInstalled",
  "notWindowsStandalone",
  "installerRunning",
  "installerExited",
  "installerNotReady",
  "checkUpdatesFirst",
  "invalidVersion",
  "invalidReleaseInfo",
  "installerChecksumFailed",
  "installerChecksumRetry",
  "installerChecksumUnavailable",
  "installerChecksumInvalid",
  "installerDownloadFailed",
  "installerSizeMismatch",
  "fusionUnsupported",
  "fusionInvalidConnection",
  "fusionMissingBundle",
  "invalidPreviewPort",
  "previewPortReserved",
  "previewPortLocal",
  "previewBindFailed",
  "invalidPreviewOrigin",
  "workspaceInvalidAddress",
  "workspaceStartTimeout",
  "workspaceReplyTooLong",
  "workspaceSpawnFailed",
  "workspaceStartFailed",
  "workspaceExited",
  "unsupportedMethod",
  "requestTooLarge",
  "workspaceRequestTimeout",
  "workspaceConnectionLost",
  "invalidRequestUrl",
  "notFound",
  "workspaceNotReady",
] as const;

export type DesktopErrorCode = (typeof DESKTOP_ERROR_CODES)[number];

export class DesktopError extends Error {
  readonly code: DesktopErrorCode;
  readonly params?: DesktopErrorParams;

  constructor(code: DesktopErrorCode, message: string, params?: DesktopErrorParams, options?: ErrorOptions) {
    super(message, options);
    this.name = "DesktopError";
    this.code = code;
    if (params && Object.keys(params).length > 0) this.params = params;
  }
}

/** `message` is the Chinese text, exactly as it read before codes existed. */
export function desktopError(
  code: DesktopErrorCode,
  message: string,
  params?: DesktopErrorParams,
  options?: ErrorOptions,
): DesktopError {
  return new DesktopError(code, message, params, options);
}

export function isDesktopErrorCode(value: unknown): value is DesktopErrorCode {
  return typeof value === "string" && (DESKTOP_ERROR_CODES as readonly string[]).includes(value);
}

export function desktopErrorCode(failure: unknown): DesktopErrorCode | undefined {
  return failure instanceof DesktopError ? failure.code : undefined;
}

export interface DesktopFailureReply {
  ok: false;
  error: string;
  code?: DesktopErrorCode;
  params?: DesktopErrorParams;
}

/**
 * What `linkshell:invoke` answers for a failure. A plain object of strings and numbers: Electron
 * copies it through IPC and the context bridge intact, where a rejected `Error` would lose every
 * property but its message.
 */
export function failureReply(failure: unknown): DesktopFailureReply {
  const error = failure instanceof Error ? failure.message : String(failure);
  if (!(failure instanceof DesktopError)) return { ok: false, error };
  return { ok: false, error, code: failure.code, ...(failure.params ? { params: { ...failure.params } } : {}) };
}

/** The `{ error, code }` body of a JSON response the workspace protocol answers itself. */
export function failureBody(code: DesktopErrorCode, message: string): { error: string; code: DesktopErrorCode } {
  return { error: message, code };
}
