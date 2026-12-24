import { existsSync } from "node:fs";
import { isAbsolute } from "node:path";

export type TaskbarProgressMode = "none" | "normal" | "indeterminate" | "error" | "paused";

export interface ResolvedTaskbarProgress {
  progress: number;
  options?: { mode: TaskbarProgressMode };
}

export interface WindowMetaTarget {
  setTitle(title: string): void;
  setDocumentEdited?(edited: boolean): void;
  setRepresentedFilename?(filename: string): void;
  setProgressBar?(progress: number, options?: { mode: TaskbarProgressMode }): void;
}

const MAX_TITLE_LENGTH = 200;

export function sanitizeWindowTitle(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const cleaned = raw.replace(/[\0\r\n]+/g, " ").replace(/\s+/g, " ").trim().slice(0, MAX_TITLE_LENGTH);
  return cleaned || "LinkShell";
}

export function sanitizeRepresentedPath(
  raw: unknown,
  pathExists: (path: string) => boolean = existsSync,
): string | undefined {
  if (raw === null || raw === "") return "";
  if (typeof raw !== "string") return undefined;
  if (/[\0\r\n]/.test(raw)) return "";
  const cleaned = raw.trim();
  if (!cleaned || !isAbsolute(cleaned)) return "";
  try {
    return pathExists(cleaned) ? cleaned : "";
  } catch {
    return "";
  }
}

export function applyWindowMeta(
  win: WindowMetaTarget,
  platform: NodeJS.Platform,
  message: Record<string, unknown>,
  pathExists: (path: string) => boolean = existsSync,
): void {
  if ("title" in message) {
    const title = sanitizeWindowTitle(message.title);
    if (title !== undefined) {
      try {
        win.setTitle(title);
      } catch {
        // Ignore transient window teardown errors.
      }
    }
  }

  if (platform !== "darwin") return;

  if (typeof message.documentEdited === "boolean" && typeof win.setDocumentEdited === "function") {
    try {
      win.setDocumentEdited(message.documentEdited);
    } catch {
      // Unsupported on non-macOS or destroyed windows.
    }
  }

  if ("representedPath" in message && typeof win.setRepresentedFilename === "function") {
    const nextPath = sanitizeRepresentedPath(message.representedPath, pathExists);
    if (nextPath !== undefined) {
      try {
        win.setRepresentedFilename(nextPath);
      } catch {
        // Guard against missing/inaccessible filesystem entries.
      }
    }
  }
}

/**
 * Resolves cross-platform BrowserWindow.setProgressBar arguments with strict platform guards:
 * - win32: "waiting" -> (1, { mode: "paused" }), "running" -> (2, { mode: "indeterminate" })
 *   (or numeric 0..1 with mode "normal" when explicitly provided), "none" -> (-1).
 * - darwin: ONLY passes numeric 0..1 when explicitly provided for non-"none" states; otherwise (-1).
 *   NEVER passes 2 / indeterminate on macOS.
 */
export function resolveTaskbarProgress(
  platform: NodeJS.Platform,
  state: unknown,
  value?: unknown,
): ResolvedTaskbarProgress | undefined {
  if (state !== "none" && state !== "running" && state !== "waiting") return undefined;
  const validFraction =
    typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1
      ? value
      : undefined;

  if (platform === "win32") {
    if (state === "none") return { progress: -1 };
    if (state === "waiting") return { progress: 1, options: { mode: "paused" } };
    if (validFraction !== undefined) {
      return { progress: validFraction, options: { mode: "normal" } };
    }
    return { progress: 2, options: { mode: "indeterminate" } };
  }

  if (platform === "darwin") {
    if (state === "none") return { progress: -1 };
    return validFraction !== undefined ? { progress: validFraction } : { progress: -1 };
  }

  if (state === "none") return { progress: -1 };
  return validFraction !== undefined ? { progress: validFraction } : { progress: -1 };
}

export function applyTaskbarProgress(
  win: WindowMetaTarget,
  platform: NodeJS.Platform,
  message: Record<string, unknown>,
): void {
  if (typeof win.setProgressBar !== "function") return;
  const resolved = resolveTaskbarProgress(platform, message.state, message.value);
  if (!resolved) return;
  try {
    if (resolved.options) win.setProgressBar(resolved.progress, resolved.options);
    else win.setProgressBar(resolved.progress);
  } catch {
    // Ignore unsupported desktop environments or destroyed windows.
  }
}
