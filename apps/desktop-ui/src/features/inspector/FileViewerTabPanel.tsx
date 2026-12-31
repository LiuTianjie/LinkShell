import {
  isValidElement,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type JSX,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { remarkSafeBreaks } from "../../core/remark-safe-breaks";
import {
  FileChangedWhileReadingError,
  appendFileChunk,
  downloadAborted,
  downloadFile,
  downloadName,
  extractNonLineHashFragment,
  extractRpcErrorCode,
  formatActionError,
  hasHostFeature,
  isFeatureUnsupportedError,
  isHtmlPath,
  isMermaidLanguage,
  isMermaidPath,
  normalizeMarkdownForDisplay,
  normalizeMathDelimiters,
  readFileAtLine,
  slugifyMarkdownHeading,
  staticHtmlPreview,
  type DownloadProgress,
  type KnownFileRevision,
} from "@linkshell/client-core";
import { fromBase64, toBase64, type AgentInfo, type MethodResult } from "@linkshell/wire";
import {
  DESKTOP_LOCAL,
  desktopInvoke,
  isElectronRuntime,
  openExternalUrl,
  revealOnDesktop,
} from "../../bridge/desktop-bridge";
import {
  DESKTOP_SHORTCUTS,
  GO_TO_LINE_EVENT,
  QUOTE_SELECTION_EVENT,
  matchesShortcut,
  requestComposerFocus,
} from "../../bridge/shortcuts";
import { registerOverlayOpen } from "../../bridge/top-layer-registry";
import { draftKeyFor } from "../../core/composer-draft";
import type { Connection } from "../../core/connections";
import { useCodeFontPreferences } from "../../core/code-font";
import { engine } from "../../core/engine";
import { STORAGE_KEYS, readLocal } from "../../core/storage";
import {
  HighlightedCodeBlock,
  grammarForPath,
  useHighlight,
} from "../../core/markdown-shiki";
import { useMathPlugins } from "../../core/markdown-math";

const FILE_PREVIEW_REMARK_PLUGINS = [remarkGfm, remarkSafeBreaks];
import {
  Badge,
  Button,
  CopyButton,
  EmptyState,
  IconButton,
  Menu,
  MenuItem,
  MenuSeparator,
  isImeComposing,
  showToast,
  useDialogs,
} from "../../primitives";
import { composerQuotes } from "../session/composer-quotes";
import { toRepoRelativePath } from "./ChangesPanel";
import { splitDiffDisplayPath } from "../../core/line-diff";
import { FileExtBadge } from "./file-ext-badge";
import {
  useConnectionTargetPlatform,
  useInspectorI18n,
} from "./i18n-inspector";
import {
  INSPECTOR_FILES_CHANGED_EVENT,
  INSPECTOR_FILE_SAVED_EVENT,
  closeInspectorTab,
  closeOpenTabsForDeletedPath,
  findDirtyFileTabsForPath,
  getFileDraft,
  openFileTabInInspector,
  openFolderInInspectorFiles,
  retargetOpenTabsAfterRename,
  retargetResolvedFileTab,
  setFileDraft,
} from "./inspector-tabs-store";
import {
  formatFileTargetTooltip,
  parentOfPath,
  resolveFileHrefTarget,
} from "../session/session-helpers";
import {
  buildOutOfRepoFallbackCandidates,
  resolveEffectiveFilePath,
} from "./session-file-resolver";
import { DesktopIcon } from "@/icons";
import { MarkdownImage, MarkdownTable } from "../session/MarkdownView";
import { MermaidBlock } from "../session/MermaidBlock";
import {
  CopyImageButton,
  ImageLightboxDialog,
  downloadImageFile,
  type LightboxImage,
} from "../session/ImageLightboxDialog";

const MAX_QUOTE_CHARS = 6_000;
const QUOTE_FLOAT_GAP_PX = 8;
const QUOTE_FLOAT_EDGE_PX = 8;

interface FileBreadcrumbSegment {
  label: string;
  fullPath: string;
}

export interface FileBreadcrumbLayout {
  /** First segment index rendered directly (`segments.length` hides all explicit directory segments). */
  firstVisibleIndex: number;
  /** Whether a clickable `…/` segment represents collapsed leading folders `0..firstVisibleIndex - 1`. */
  showEllipsis: boolean;
}

const MIN_TRUNCATED_BREADCRUMB_SEG_PX = 44;
const BREADCRUMB_SEG_PADDING_X_PX = 6;
const BREADCRUMB_SEP_PADDING_X_PX = 2;
const BREADCRUMB_BASE_GAP_PX = 3;
const BREADCRUMB_MEASURE_SAFETY_PX = 2;

let breadcrumbMeasureCanvas: HTMLCanvasElement | null = null;

function measureBreadcrumbTextWidth(text: string, font: string): number | null {
  if (typeof document === "undefined") return null;
  try {
    if (!breadcrumbMeasureCanvas || breadcrumbMeasureCanvas.ownerDocument !== document) {
      breadcrumbMeasureCanvas = document.createElement("canvas");
    }
    const ctx = breadcrumbMeasureCanvas.getContext("2d");
    if (!ctx) return null;
    ctx.font = font;
    return ctx.measureText(text).width;
  } catch {
    return null;
  }
}

/**
 * Chooses which trailing ancestor breadcrumb segments fit cleanly alongside the basename
 * without squeezing folders into lone `/` separators or starving a long filename.
 */
export function computeFileBreadcrumbLayout(
  segmentWidths: readonly number[],
  basenameWidth: number,
  availableWidth: number,
  ellipsisWidth: number,
): FileBreadcrumbLayout {
  const count = segmentWidths.length;
  if (count === 0) {
    return { firstVisibleIndex: 0, showEllipsis: false };
  }
  if (!Number.isFinite(availableWidth)) {
    return { firstVisibleIndex: 0, showEllipsis: false };
  }
  if (availableWidth <= 0) {
    return { firstVisibleIndex: count, showEllipsis: false };
  }

  const totalDirs = segmentWidths.reduce((sum, w) => sum + w, 0);
  if (totalDirs + basenameWidth <= availableWidth) {
    return { firstVisibleIndex: 0, showEllipsis: false };
  }

  const dirBudget = availableWidth - basenameWidth;
  if (dirBudget < ellipsisWidth) {
    // Filename alone fills (or nearly fills) the bar: hide parent folders so filename gets full width.
    return { firstVisibleIndex: count, showEllipsis: false };
  }

  // Collapse leading folders 0..k-1 into `…/` while keeping trailing folders k..count-1 intact.
  let trailingSum = 0;
  let bestStart = count;
  for (let i = count - 1; i >= 1; i -= 1) {
    trailingSum += segmentWidths[i]!;
    if (ellipsisWidth + trailingSum <= dirBudget) {
      bestStart = i;
    } else {
      break;
    }
  }
  if (bestStart < count) {
    return { firstVisibleIndex: bestStart, showEllipsis: true };
  }

  // Even the single immediate parent exceeds full width: allow it to truncate only while legible.
  const lastWidth = segmentWidths[count - 1]!;
  const minReadableLast = Math.min(lastWidth, MIN_TRUNCATED_BREADCRUMB_SEG_PX);
  if (count === 1) {
    if (dirBudget >= minReadableLast) {
      return { firstVisibleIndex: 0, showEllipsis: false };
    }
    return { firstVisibleIndex: 1, showEllipsis: true };
  }

  if (dirBudget >= ellipsisWidth + minReadableLast) {
    return { firstVisibleIndex: count - 1, showEllipsis: true };
  }
  return { firstVisibleIndex: count, showEllipsis: true };
}

/** Splits a file's parent directory display path into clickable ancestor folder segments. */
export function buildFileBreadcrumbSegments(
  activePath: string,
  displayParentDir: string,
): FileBreadcrumbSegment[] {
  const cleanDir = displayParentDir.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
  if (!cleanDir) return [];
  const labels = cleanDir.split("/").filter(Boolean);
  if (labels.length === 0) return [];

  const isWin = /^[A-Za-z]:[\\/]/.test(activePath) || activePath.startsWith("\\\\");
  const sep = isWin && activePath.includes("\\") ? "\\" : "/";
  const cleanedActive = activePath.replace(/[\\/]+$/, "");
  const lastSepIdx = Math.max(
    cleanedActive.lastIndexOf("/"),
    cleanedActive.lastIndexOf("\\"),
  );
  if (lastSepIdx < 0) return [];

  let cursor =
    lastSepIdx === 0
      ? cleanedActive.slice(0, 1)
      : cleanedActive.slice(0, lastSepIdx);
  const segments: FileBreadcrumbSegment[] = new Array(labels.length);

  for (let i = labels.length - 1; i >= 0; i -= 1) {
    const label = labels[i]!;
    const fullPath =
      isWin && /^[A-Za-z]:$/.test(cursor) ? `${cursor}${sep}` : cursor || sep;
    segments[i] = { label, fullPath };
    const prevSep = Math.max(cursor.lastIndexOf("/"), cursor.lastIndexOf("\\"));
    if (prevSep > 0) {
      cursor = cursor.slice(0, prevSep);
    } else if (prevSep === 0) {
      cursor = cursor.slice(0, 1);
    } else {
      cursor = "";
    }
  }
  return segments;
}

/** Formats a code quote source badge (`@rel/path.ts:L12` or `@rel/path.ts:L12-L18`). */
export function formatCodeQuoteSource(
  relativePath: string,
  startLine?: number,
  endLine?: number,
): string {
  const cleanPath = relativePath.replace(/\\/g, "/");
  if (!startLine || startLine < 1) return `@${cleanPath}`;
  if (endLine && endLine > startLine) {
    return `@${cleanPath}:L${startLine}-L${endLine}`;
  }
  return `@${cleanPath}:L${startLine}`;
}

/** Applies 2-space Tab indent or Shift+Tab outdent to a textarea selection cleanly. */
export function applyEditorIndent(
  value: string,
  start: number,
  end: number,
  outdent: boolean,
): { value: string; selectionStart: number; selectionEnd: number } {
  const indentUnit = "  ";
  if (!outdent && (start === end || !value.slice(start, end).includes("\n"))) {
    const nextValue = `${value.slice(0, start)}${indentUnit}${value.slice(end)}`;
    return {
      value: nextValue,
      selectionStart: start + indentUnit.length,
      selectionEnd: start + indentUnit.length,
    };
  }

  const lineStart = value.lastIndexOf("\n", Math.max(0, start - 1)) + 1;
  const effectiveEnd =
    end > start && value.charCodeAt(end - 1) === 10 ? end - 1 : end;
  const nextNewline = value.indexOf("\n", effectiveEnd);
  const blockEnd = nextNewline === -1 ? value.length : nextNewline;
  const block = value.slice(lineStart, blockEnd);
  const lines = block.split("\n");

  if (!outdent) {
    const indented = lines.map((line) => `${indentUnit}${line}`).join("\n");
    const nextValue = `${value.slice(0, lineStart)}${indented}${value.slice(blockEnd)}`;
    return {
      value: nextValue,
      selectionStart: start + indentUnit.length,
      selectionEnd: end + indentUnit.length * lines.length,
    };
  }

  let firstLineRemoved = 0;
  let totalRemoved = 0;
  const outdentedLines = lines.map((line, idx) => {
    let remove = 0;
    if (line.startsWith(indentUnit)) remove = indentUnit.length;
    else if (line.startsWith("\t") || line.startsWith(" ")) remove = 1;
    if (idx === 0) firstLineRemoved = remove;
    totalRemoved += remove;
    return remove > 0 ? line.slice(remove) : line;
  });

  if (totalRemoved === 0) {
    return { value, selectionStart: start, selectionEnd: end };
  }

  const nextValue = `${value.slice(0, lineStart)}${outdentedLines.join("\n")}${value.slice(blockEnd)}`;
  const nextStart = Math.max(lineStart, start - firstLineRemoved);
  const nextEnd = Math.max(nextStart, end - totalRemoved);
  return {
    value: nextValue,
    selectionStart: nextStart,
    selectionEnd: nextEnd,
  };
}

function focusSessionComposer(): void {
  requestComposerFocus();
  const focusTextarea = (): boolean => {
    const area = document.querySelector<HTMLTextAreaElement>(
      ".ls-composer-box textarea",
    );
    if (!area) return false;
    area.focus();
    const end = area.value.length;
    try {
      area.setSelectionRange(end, end);
    } catch {
      // Ignore selection errors in detached test elements.
    }
    area.scrollTop = area.scrollHeight;
    return document.activeElement === area;
  };
  if (focusTextarea()) return;
  if (typeof requestAnimationFrame === "function") {
    requestAnimationFrame(() => {
      const area = document.querySelector<HTMLTextAreaElement>(
        ".ls-composer-box textarea",
      );
      if (!area) return;
      const activeEl = document.activeElement;
      if (activeEl && activeEl !== document.body && activeEl !== area) return;
      focusTextarea();
    });
  }
}

interface SourceCodeSelectionHit {
  text: string;
  startLine: number;
  endLine: number;
  range: Range;
}

interface FloatingCodeQuotePlacement {
  text: string;
  startLine: number;
  endLine: number;
  x: number;
  y: number;
  below: boolean;
}

function lineNumberForDomNode(node: Node, root: HTMLElement): number | undefined {
  const el = node instanceof Element ? node : node.parentElement;
  if (!el || !root.contains(el)) return undefined;
  const row = el.closest<HTMLElement>("[data-line-number]");
  if (!row || !root.contains(row)) return undefined;
  const parsed = Number(row.dataset.lineNumber);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : undefined;
}

function selectedSourceCode(
  selection: Selection | null,
  pre: HTMLElement,
): SourceCodeSelectionHit | undefined {
  if (!selection || selection.isCollapsed || selection.rangeCount === 0) {
    return undefined;
  }
  const range = selection.getRangeAt(0);
  const ancestor = range.commonAncestorContainer;
  const el = ancestor instanceof Element ? ancestor : ancestor.parentElement;
  if (!el || !pre.contains(el)) return undefined;
  if (el.closest("input, textarea, [contenteditable=''], [contenteditable='true']")) {
    return undefined;
  }
  const rawText = selection.toString().replace(/\r\n?/g, "\n").trim();
  if (!rawText) return undefined;

  let startLine = lineNumberForDomNode(range.startContainer, pre);
  let endLine = lineNumberForDomNode(range.endContainer, pre);
  if (
    startLine !== undefined &&
    endLine !== undefined &&
    endLine > startLine &&
    range.endOffset === 0
  ) {
    endLine -= 1;
  }
  if (startLine === undefined || endLine === undefined) {
    const rows = Array.from(pre.querySelectorAll<HTMLElement>("[data-line-number]"));
    for (const row of rows) {
      if (typeof range.intersectsNode === "function" && range.intersectsNode(row)) {
        const num = Number(row.dataset.lineNumber);
        if (Number.isInteger(num) && num > 0) {
          if (startLine === undefined || num < startLine) startLine = num;
          if (endLine === undefined || num > endLine) endLine = num;
        }
      }
    }
  }
  const lo = Math.min(startLine ?? 1, endLine ?? startLine ?? 1);
  const hi = Math.max(startLine ?? 1, endLine ?? startLine ?? 1);
  const text =
    rawText.length > MAX_QUOTE_CHARS
      ? `${rawText.slice(0, MAX_QUOTE_CHARS - 1)}…`
      : rawText;
  return { text, startLine: lo, endLine: hi, range };
}

function safeMarkdownUrlTransform(url: string): string {
  const trimmed = url.trim();
  if (!trimmed) return "";
  if (/^(?:javascript|vbscript|file-upload):/i.test(trimmed)) return "";
  if (/^data:/i.test(trimmed) && !/^data:image\//i.test(trimmed)) return "";
  return trimmed;
}

function basenameOfFilePath(rawPath: string): string {
  const cleaned = rawPath.replace(/[\\/]+$/, "");
  if (!cleaned) return rawPath;
  const parts = cleaned.split(/[\\/]/);
  return parts[parts.length - 1] || cleaned;
}

function joinSiblingFilePath(existingPath: string, nextName: string): string {
  const cleaned = existingPath.replace(/[\\/]+$/, "");
  const idx = Math.max(cleaned.lastIndexOf("/"), cleaned.lastIndexOf("\\"));
  const sep = idx >= 0 ? cleaned[idx]! : cleaned.includes("\\") ? "\\" : "/";
  const parent = idx > 0 ? cleaned.slice(0, idx) : idx === 0 ? cleaned.slice(0, 1) : "";
  if (!parent) return nextName;
  if (parent === "/" || parent === "\\") return `${parent}${nextName}`;
  return `${parent}${sep}${nextName}`;
}

function isValidFileEntryName(name: string): boolean {
  const trimmed = name.trim();
  if (!trimmed || trimmed === "." || trimmed === "..") return false;
  return !/[\\/\0]/.test(trimmed);
}

function joinDirAndRelative(dir: string, rel: string): string {
  const sep = dir.includes("\\") ? "\\" : "/";
  const base = dir.replace(/[\\/]+$/, "");
  const stripped = rel.replace(/^(?:\.[\\/]|[\\/])+/, "");
  const cleanRel = sep === "\\" ? stripped.replace(/\//g, "\\") : stripped;
  return `${base}${sep}${cleanRel}`;
}

/**
 * What `desktop.openPath` accepts, plus Xcode, which only the desktop app's own opener knows
 * (Mac only). The in-app terminal is handled separately.
 */
export type ExternalOpenTarget =
  | "vscode"
  | "cursor"
  | "zed"
  | "xcode"
  | "reveal"
  | "terminal";

interface ParsedFileSpec {
  path: string;
  startLine?: number;
  endLine?: number;
}

export function parseFileSpec(spec: string): ParsedFileSpec {
  let clean = spec.trim();
  const hashIdx = clean.lastIndexOf("#L");
  if (hashIdx > 0) {
    const basePath = clean.slice(0, hashIdx);
    const anchor = clean.slice(hashIdx + 2);
    const match = /^(\d+)(?:C\d+)?(?:-L?(\d+)(?:C\d+)?)?$/i.exec(anchor);
    if (match) {
      const start = Number(match[1]);
      const end = match[2] ? Number(match[2]) : start;
      const normalized = /^\/+[A-Za-z]:[\\/]/.test(basePath) ? basePath.replace(/^\/+/, "") : basePath;
      return {
        path: normalized,
        startLine: Math.min(start, end),
        endLine: Math.max(start, end),
      };
    }
  }
  // Strip non-line URL fragments (e.g. `attack-effects-v82.html#weapons-001`) while keeping `#` in dirs.
  const nonLineHash = /^(.*?)#[^/\\]*$/.exec(clean);
  if (nonLineHash && nonLineHash[1]) {
    clean = nonLineHash[1];
  }
  const colonMatch = /^(.*?):(\d+)(?::\d+)?(?:-L?(\d+)(?::\d+)?)?$/i.exec(clean);
  if (colonMatch && colonMatch[1] && !/^[A-Za-z]$/.test(colonMatch[1])) {
    const start = Number(colonMatch[2]);
    const end = colonMatch[3] ? Number(colonMatch[3]) : start;
    const basePath = /^\/+[A-Za-z]:[\\/]/.test(colonMatch[1]) ? colonMatch[1].replace(/^\/+/, "") : colonMatch[1];
    return {
      path: basePath,
      startLine: Math.min(start, end),
      endLine: Math.max(start, end),
    };
  }
  const normalized = /^\/+[A-Za-z]:[\\/]/.test(clean) ? clean.replace(/^\/+/, "") : clean;
  return { path: normalized };
}

export function formatByteSize(bytes: number | undefined): string {
  if (bytes === undefined || bytes < 0) return "";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function isMarkdownPath(path: string): boolean {
  return /\.(md|mdx|markdown)$/i.test(path);
}

function isSvgPath(path: string): boolean {
  return /\.svg$/i.test(path);
}

function isPreviewTogglePath(path: string): boolean {
  return isMarkdownPath(path) || isHtmlPath(path) || isSvgPath(path) || isMermaidPath(path);
}

function decodeBase64Utf8(data: string | undefined): string | undefined {
  if (!data) return undefined;
  try {
    return new TextDecoder("utf-8", { fatal: false }).decode(fromBase64(data));
  } catch {
    return undefined;
  }
}

function scoreSuffixPathMatch(
  candidatePath: string,
  targetPath: string,
  cwd?: string,
): number {
  const normCand = candidatePath.replace(/\\/g, "/").replace(/^\/+/, "").toLowerCase();
  let normTarget = targetPath.replace(/\\/g, "/").toLowerCase();
  if (cwd) {
    const normCwd = cwd.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
    if (normCwd && normTarget.startsWith(`${normCwd}/`)) {
      normTarget = normTarget.slice(normCwd.length + 1);
    }
  }
  const candParts = normCand.split("/").filter(Boolean);
  const targetParts = normTarget.split("/").filter(Boolean);
  let matched = 0;
  while (
    matched < candParts.length &&
    matched < targetParts.length &&
    candParts[candParts.length - 1 - matched] ===
      targetParts[targetParts.length - 1 - matched]
  ) {
    matched += 1;
  }
  return matched * 100 - candParts.length;
}

function charOffsetForLine(text: string, lineNumber: number): number {
  if (lineNumber <= 1 || !text) return 0;
  let currentLine = 1;
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10) {
      currentLine += 1;
      if (currentLine >= lineNumber) return i + 1;
    }
  }
  return text.length;
}

function extractNodePlainText(node: ReactNode): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(extractNodePlainText).join("");
  if (isValidElement<{ children?: ReactNode }>(node)) {
    return extractNodePlainText(node.props.children);
  }
  return "";
}

/**
 * Editors, the file manager and the system terminal open on the computer the host runs on;
 * for a remote computer that is not the screen in front of the user, so only the local
 * computer offers them.
 */
export function canOpenOnThisComputer(connection?: Connection): boolean {
  if (!connection) return true;
  const { key, machine } = connection.computer;
  if (key === DESKTOP_LOCAL) return true;
  // This machine reached through its gateway alias is still this machine.
  const local = engine.state.getState().localComputer;
  return Boolean(
    local && (local.key === key || (local.relayId && local.relayId === machine.id)),
  );
}

export async function openPathInExternalApp(params: {
  targetPath: string;
  app: ExternalOpenTarget;
  line?: number;
  column?: number;
  connection?: Connection;
  onOpenTerminalAt?: (dir: string) => void;
}): Promise<void> {
  const { targetPath, app, line, column, connection, onOpenTerminalAt } = params;
  if (app === "terminal" && onOpenTerminalAt) {
    onOpenTerminalAt(targetPath);
    return;
  }
  if (!canOpenOnThisComputer(connection)) return;
  if (app === "reveal" && isElectronRuntime()) {
    const ok = await revealOnDesktop(targetPath);
    if (ok) return;
  }
  const linePayload =
    line && line > 0 && (app === "vscode" || app === "cursor" || app === "zed")
      ? { line, ...(column && column > 0 ? { column } : {}) }
      : {};
  if (app === "xcode") {
    await desktopInvoke("openPath", { path: targetPath, app });
    return;
  }
  if (!connection) return;
  if (connection.computer.key === DESKTOP_LOCAL) {
    await connection.link.call("desktop.openPath", {
      path: targetPath,
      app,
      ...linePayload,
    });
    return;
  }
  // Host RPC restricts desktop.* to the local loopback/socket link, so when viewing this
  // computer through its gateway alias, dispatch desktop.openPath through the local link.
  const existingLocal = engine.connectionForKey(DESKTOP_LOCAL);
  if (existingLocal) {
    await existingLocal.link.call("desktop.openPath", {
      path: targetPath,
      app,
      ...linePayload,
    });
    return;
  }
  const localComputer = engine.state.getState().localComputer;
  if (localComputer) {
    const retained = engine.retainComputer(localComputer, { metadataOnly: true });
    try {
      await retained.connection.link.call("desktop.openPath", {
        path: targetPath,
        app,
        ...linePayload,
      });
    } finally {
      retained.release();
    }
    return;
  }
  await desktopInvoke("openPath", { path: targetPath, app, ...linePayload });
}

type FileReadResult = MethodResult<"fs.read">;

export async function triggerRemoteFileDownload(
  connection: Connection,
  targetPath: string,
  options?: {
    signal?: AbortSignal;
    onProgress?: (progress: DownloadProgress) => void;
  },
): Promise<void> {
  const chunks: Uint8Array[] = [];
  await downloadFile(
    connection.link,
    targetPath,
    (bytes) => {
      chunks.push(bytes);
    },
    options,
  );
  if (options?.signal?.aborted) throw downloadAborted();
  // Chain chunks directly into Blob without allocating a duplicate full-file Uint8Array copy.
  const blob = new Blob(chunks as BlobPart[]);
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = downloadName(targetPath);
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

interface LoadedFileState {
  requestedPath: string;
  path: string;
  size: number;
  modifiedAt?: number;
  kind: "text" | "image" | "binary";
  hasTextSource: boolean;
  text: string;
  data?: string;
  mimeType?: string;
  truncated: boolean;
  nextOffset?: number;
}

function toLoadedFile(res: FileReadResult, requestedPath: string): LoadedFileState {
  const svgSource =
    res.kind === "image" &&
    (res.mimeType === "image/svg+xml" || isSvgPath(res.path))
      ? decodeBase64Utf8(res.data)
      : undefined;
  return {
    requestedPath,
    path: res.path,
    size: res.size,
    modifiedAt: res.modifiedAt,
    kind: res.kind,
    hasTextSource: res.kind === "text" || svgSource !== undefined,
    text: res.text ?? svgSource ?? "",
    data: res.data,
    mimeType: res.mimeType,
    truncated: res.truncated,
    nextOffset: res.nextOffset,
  };
}

function toCachedFileReadResult(file: LoadedFileState): FileReadResult {
  return {
    path: file.path,
    size: file.size,
    modifiedAt: file.modifiedAt ?? 0,
    kind: file.kind,
    ...(file.kind === "text" ? { text: file.text } : {}),
    ...(file.data !== undefined ? { data: file.data } : {}),
    ...(file.mimeType !== undefined ? { mimeType: file.mimeType } : {}),
    truncated: file.truncated,
    ...(file.nextOffset !== undefined ? { nextOffset: file.nextOffset } : {}),
  };
}

const READ_CHUNK_BYTES = 512_000;
const MAX_AUTO_LINE_CHASE_BYTES = 4 * 1024 * 1024;
const VIRTUALIZE_LINE_THRESHOLD = 400;
const SOURCE_OVERSCAN_LINES = 30;
const SCROLL_QUANTUM_LINES = 10;
const MAX_RENDERED_LINE_CHARS = 4_000;
const MAX_FIND_MATCHES = 5_000;
const DEFAULT_VIEWPORT_HEIGHT_PX = 600;

interface FileFindMatch {
  line: number;
  col: number;
  length: number;
}

function useConnectionMachine(connection?: Connection) {
  return useSyncExternalStore(
    (onStoreChange) =>
      connection ? connection.store.subscribe(onStoreChange) : () => {},
    () => connection?.store.getState().machine,
    () => undefined,
  );
}

function isPotentialDirectoryReadError(err: unknown): boolean {
  if (extractRpcErrorCode(err).appCode === "invalid_params") return true;
  const message =
    err instanceof Error ? err.message : typeof err === "string" ? err : "";
  return /\bEISDIR\b|这不是文件|not a file|is a directory/i.test(message);
}

function isFileNotFoundError(err: unknown): boolean {
  if (extractRpcErrorCode(err).appCode === "not_found") return true;
  const message =
    err instanceof Error ? err.message : typeof err === "string" ? err : "";
  return /\bENOENT\b|找不到文件|not found|no such file/i.test(message);
}

interface FileViewerTabPanelProps {
  computerKey?: string;
  sessionId?: string;
  /** Inspector tab owning this view; its unsaved draft is kept under this id. */
  tabId?: string;
  /** False while hidden behind another inspector tab (`content-visibility: hidden`). */
  active?: boolean;
  connection?: Connection;
  online: boolean;
  cwd?: string;
  agents?: AgentInfo[];
  filePath: string;
  lineSpec?: string;
  /** Changes when the file is asked for again: re-read it unless there is an unsaved edit. */
  reloadNonce?: number;
  onOpenFolder?: (folderPath: string) => void;
  onOpenTerminalAt?: (dir: string) => void;
  onBack?: () => void;
}

export function FileViewerTabPanel({
  computerKey,
  sessionId,
  tabId,
  active = true,
  connection,
  online,
  cwd,
  agents = [],
  filePath,
  lineSpec,
  reloadNonce,
  onOpenFolder,
  onOpenTerminalAt,
  onBack,
}: FileViewerTabPanelProps): JSX.Element {
  const targetPlatform = useConnectionTargetPlatform(connection);
  const { locale, t, ti, revealLabel, resolvedPlatform } = useInspectorI18n(targetPlatform);
  const { lineHeightPx: sourceLineHeightPx, fontFamily: codeFontFamily } =
    useCodeFontPreferences();
  const machine = useConnectionMachine(connection);
  const canManageFiles = hasHostFeature(machine, "fileManage");
  const canSearchProjectFiles = hasHostFeature(machine, "projectFiles");
  const dialogs = useDialogs();
  const draftOwner = computerKey ?? "default";
  const draftTabId = tabId ?? `file:${filePath}`;
  const openLocally = canOpenOnThisComputer(connection);

  const parsedAnchor = useMemo(
    () => parseFileSpec(lineSpec ?? filePath),
    [filePath, lineSpec],
  );
  const effectivePath = useMemo(
    () => resolveEffectiveFilePath(parsedAnchor.path || filePath, cwd),
    [cwd, filePath, parsedAnchor.path],
  );

  const [highlightRange, setHighlightRange] = useState<{
    start: number;
    end: number;
  } | null>(() =>
    parsedAnchor.startLine
      ? {
          start: parsedAnchor.startLine,
          end: parsedAnchor.endLine ?? parsedAnchor.startLine,
        }
      : null,
  );
  const [anchorJumpSeq, setAnchorJumpSeq] = useState(() =>
    parsedAnchor.startLine ? 1 : 0,
  );

  const [loadedFile, setLoadedFile] = useState<LoadedFileState | null>(null);
  const loadedFileRef = useRef<LoadedFileState | null>(null);
  loadedFileRef.current = loadedFile;
  const [fileLoading, setFileLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [fileError, setFileError] = useState<string | null>(null);
  const [alternatePath, setAlternatePath] = useState<string | null>(null);
  const [reloadTick, setReloadTick] = useState(0);
  const [saveUnsupported, setSaveUnsupported] = useState(false);

  const [lightboxState, setLightboxState] = useState<{
    image: LightboxImage;
    gallery: LightboxImage[];
  } | null>(null);
  const openLightbox = useCallback((src: string, alt: string, collectFromMarkdown = false) => {
    const gallery: LightboxImage[] = [];
    if (collectFromMarkdown && markdownBodyRef.current) {
      const seen = new Set<string>();
      for (const img of Array.from(
        markdownBodyRef.current.querySelectorAll<HTMLImageElement>("img.ls-md-image[src]"),
      )) {
        const itemSrc = img.getAttribute("src") ?? img.src;
        if (!itemSrc || seen.has(itemSrc)) continue;
        seen.add(itemSrc);
        gallery.push({ src: itemSrc, alt: img.alt || "" });
      }
    }
    if (!gallery.some((item) => item.src === src)) {
      gallery.unshift({ src, alt });
    }
    setLightboxState({ image: { src, alt }, gallery });
  }, []);
  const [markdownMode, setMarkdownMode] = useState<"preview" | "source">(() =>
    parsedAnchor.startLine
      ? "source"
      : isPreviewTogglePath(effectivePath)
        ? "preview"
        : "source",
  );
  const html = useMemo(() => loadedFile?.kind === "text" && isHtmlPath(loadedFile.path) && markdownMode === "preview" ? staticHtmlPreview(loadedFile.text) : undefined, [loadedFile, markdownMode]);
  const previewMarkdown = useMemo(
    () =>
      loadedFile?.kind === "text" && isMarkdownPath(loadedFile.path) && markdownMode === "preview"
        ? normalizeMathDelimiters(normalizeMarkdownForDisplay(loadedFile.text))
        : undefined,
    [loadedFile, markdownMode],
  );
  const previewMathPlugins = useMathPlugins(Boolean(previewMarkdown?.includes("$$")));
  const [editing, setEditing] = useState(false);
  const [draftText, setDraftText] = useState("");
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false);
  const [savedNotice, setSavedNotice] = useState(false);

  const [findOpen, setFindOpen] = useState(false);
  const [findQuery, setFindQuery] = useState("");
  const [activeFindIdx, setActiveFindIdx] = useState(0);
  const findInputRef = useRef<HTMLInputElement | null>(null);

  const [expandedLongLines, setExpandedLongLines] = useState<Set<number>>(
    () => new Set(),
  );
  const [jumpFlashActive, setJumpFlashActive] = useState(false);
  const jumpFlashTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(
    undefined,
  );
  const [downloadPercent, setDownloadPercent] = useState<number | null>(null);
  const downloadAbortRef = useRef<AbortController | null>(null);
  const quoteOverlayId = `ls-code-quote-${useId().replace(/[^a-zA-Z0-9_-]/g, "")}`;
  const [quoteFloat, setQuoteFloat] = useState<FloatingCodeQuotePlacement | null>(
    null,
  );
  const quoteRangeRef = useRef<Range | null>(null);
  const quoteMetaRef = useRef<{
    text: string;
    startLine: number;
    endLine: number;
  } | null>(null);
  const quoteToolbarRef = useRef<HTMLDivElement | null>(null);
  const [quoteToolbarWidth, setQuoteToolbarWidth] = useState(0);

  const panelRef = useRef<HTMLDivElement | null>(null);
  const sourcePreRef = useRef<HTMLPreElement | null>(null);
  const markdownBodyRef = useRef<HTMLDivElement | null>(null);
  const editorTextareaRef = useRef<HTMLTextAreaElement | null>(null);
  const pendingEditorTargetRef = useRef<{
    line: number;
    scrollTop: number;
  } | null>(null);
  const initialEditorScrollTopRef = useRef(0);
  const activeRef = useRef(active);
  activeRef.current = active;
  const onOpenFolderRef = useRef(onOpenFolder);
  onOpenFolderRef.current = onOpenFolder;
  const readSeqRef = useRef(0);
  const scrollRafRef = useRef(0);
  const liveScrollTopRef = useRef(0);
  const lastCommittedScrollTopRef = useRef(0);
  const [sourceScrollTop, setSourceScrollTop] = useState(0);
  const [sourceViewportHeight, setSourceViewportHeight] = useState(
    DEFAULT_VIEWPORT_HEIGHT_PX,
  );

  const isDirty = Boolean(
    editing && loadedFile?.hasTextSource && draftText !== loadedFile.text,
  );

  // The draft lives in the tab store: closing the tab asks, and a session switch that unmounts
  // this view finds it again on return.
  useEffect(() => {
    if (!loadedFile || !loadedFile.hasTextSource) return;
    setFileDraft(
      draftOwner,
      sessionId,
      draftTabId,
      editing
        ? {
            text: draftText,
            baseText: loadedFile.text,
            baseModifiedAt: loadedFile.modifiedAt,
          }
        : undefined,
    );
  }, [draftOwner, draftTabId, draftText, editing, loadedFile, sessionId]);

  const triggerJumpFlash = useCallback(() => {
    setJumpFlashActive(false);
    if (jumpFlashTimerRef.current) clearTimeout(jumpFlashTimerRef.current);
    // Queue on next microtask so repeated jumps re-trigger the CSS keyframe cleanly.
    queueMicrotask(() => {
      setJumpFlashActive(true);
      jumpFlashTimerRef.current = setTimeout(() => {
        setJumpFlashActive(false);
      }, 700);
    });
  }, []);

  // Sync incoming `#L` anchor updates (including re-clicking the same `#L` citation, which bumps
  // `reloadNonce`) without discarding an already loaded file.
  const lastAnchorSyncRef = useRef({
    path: effectivePath,
    spec: lineSpec,
    nonce: reloadNonce,
  });
  useEffect(() => {
    const prev = lastAnchorSyncRef.current;
    const pathChanged = prev.path !== effectivePath;
    const specChanged = prev.spec !== lineSpec;
    const nonceChanged = prev.nonce !== reloadNonce;
    lastAnchorSyncRef.current = {
      path: effectivePath,
      spec: lineSpec,
      nonce: reloadNonce,
    };
    if (!pathChanged && !specChanged && !nonceChanged) return;

    if (parsedAnchor.startLine) {
      setHighlightRange({
        start: parsedAnchor.startLine,
        end: parsedAnchor.endLine ?? parsedAnchor.startLine,
      });
      setAnchorJumpSeq((n) => n + 1);
      triggerJumpFlash();
      if (isPreviewTogglePath(effectivePath)) {
        setMarkdownMode("source");
      }
    } else if (pathChanged || specChanged) {
      setHighlightRange(null);
    }
  }, [
    effectivePath,
    lineSpec,
    parsedAnchor.endLine,
    parsedAnchor.startLine,
    reloadNonce,
    triggerJumpFlash,
  ]);

  // An unsaved edit wins over "show me the file again"; the reload button can still discard it.
  // Skip bumping reloadTick when effectivePath changed in the same render (e.g. tab rename),
  // since the path change already triggers a single fs.read.
  const lastNonceRef = useRef(reloadNonce);
  const lastPathRef = useRef(effectivePath);
  useEffect(() => {
    const pathChanged = lastPathRef.current !== effectivePath;
    lastPathRef.current = effectivePath;
    if (lastNonceRef.current === reloadNonce) return;
    lastNonceRef.current = reloadNonce;
    if (pathChanged) return;
    if (!getFileDraft(draftOwner, sessionId, draftTabId)) {
      setReloadTick((n) => n + 1);
    }
  }, [draftOwner, draftTabId, effectivePath, reloadNonce, sessionId]);

  const readAt = useCallback(
    (path: string, offset?: number, knownRevision?: KnownFileRevision) => {
      if (!connection) return Promise.reject(new Error("offline"));
      return connection.link.call("fs.read", {
        path,
        offset: offset ?? 0,
        maxBytes: READ_CHUNK_BYTES,
        ...(knownRevision ? { knownRevision } : {}),
      });
    },
    [connection],
  );

  // Load file contents when host connection or target path becomes ready.
  useEffect(() => {
    if (!connection || !online || !effectivePath) return;
    const seq = ++readSeqRef.current;
    const draft = getFileDraft(draftOwner, sessionId, draftTabId);
    const currentLoaded = loadedFileRef.current;
    const switchingPath =
      currentLoaded !== null &&
      currentLoaded.requestedPath !== effectivePath &&
      currentLoaded.path !== effectivePath;
    if (switchingPath) {
      setLoadedFile(null);
      setSourceScrollTop(0);
      liveScrollTopRef.current = 0;
      lastCommittedScrollTopRef.current = 0;
      setExpandedLongLines(new Set());
    }
    // Leaving edit mode would clear the stored draft; with one, stay put until the read lands.
    if (!draft) setEditing(false);
    setSavedNotice(false);
    setAlternatePath(null);
    if (!currentLoaded || switchingPath) {
      setMarkdownMode(
        parsedAnchor.startLine || draft
          ? "source"
          : isPreviewTogglePath(effectivePath)
            ? "preview"
            : "source",
      );
    } else if (parsedAnchor.startLine || draft) {
      setMarkdownMode("source");
    }
    setFileLoading(true);
    setFileError(null);

    const cachedForRevalidate =
      !switchingPath && currentLoaded && !draft
        ? toCachedFileReadResult(currentLoaded)
        : undefined;
    const readTargetPath =
      !switchingPath && currentLoaded ? currentLoaded.path : effectivePath;

    const openResolvedDirectory = async (dirPath: string): Promise<boolean> => {
      const showHidden = readLocal<boolean>(
        STORAGE_KEYS.hiddenFilesShown,
        false,
      );
      const listing = await connection.link
        .call("fs.list", {
          path: dirPath,
          files: true,
          hidden: showHidden,
        })
        .catch(() => null);
      if (seq !== readSeqRef.current) return true;
      if (!listing) return false;
      const targetDir = listing.path || dirPath;
      setLoadedFile(null);
      setFileLoading(false);
      if (onOpenFolderRef.current) {
        onOpenFolderRef.current(targetDir);
      } else {
        openFolderInInspectorFiles(draftOwner, sessionId, targetDir, {
          replaceTabId: draftTabId,
          initialListing: {
            path: targetDir,
            parent: listing.parent,
            entries: Array.isArray(listing.entries) ? listing.entries : [],
            truncated: Boolean(listing.truncated),
            hidden: showHidden,
          },
        });
      }
      return true;
    };

    const applyLoadedResult = (res: FileReadResult, requestedPathForState = effectivePath) => {
      const next = toLoadedFile(res, requestedPathForState);
      if (draft && next.hasTextSource) {
        // Compare and save against what the draft was written over, so a change on disk
        // since then still surfaces as a conflict.
        next.text = draft.baseText;
        next.modifiedAt = draft.baseModifiedAt ?? next.modifiedAt;
      }
      setLoadedFile((prev) =>
        prev &&
        prev.requestedPath === next.requestedPath &&
        prev.path === next.path &&
        prev.size === next.size &&
        prev.modifiedAt === next.modifiedAt &&
        prev.text === next.text &&
        prev.data === next.data &&
        prev.truncated === next.truncated &&
        prev.nextOffset === next.nextOffset
          ? prev
          : next,
      );
      setFileLoading(false);
      if (draft && next.hasTextSource) {
        setDraftText(draft.text);
        setEditing(true);
      } else {
        setDraftText(next.text);
      }
    };

    void readFileAtLine(
      (offset, knownRevision) => readAt(readTargetPath, offset, knownRevision),
      parsedAnchor.endLine ?? parsedAnchor.startLine,
      {
        cached: cachedForRevalidate,
        maxBytes: MAX_AUTO_LINE_CHASE_BYTES,
      },
    )
      .then((res) => {
        if (seq !== readSeqRef.current) return;
        applyLoadedResult(res);
      })
      .catch(async (err: unknown) => {
        if (seq !== readSeqRef.current) return;
        // An agent links to a folder as readily as to a file: show the folder contents instead of an error.
        if (isPotentialDirectoryReadError(err)) {
          if (await openResolvedDirectory(readTargetPath)) return;
        }
        // When a bare filename or sibling-repo path was resolved against session `cwd` and not found,
        // seamlessly resolve out-of-repo files mentioned in the session or under sibling directories.
        if (isFileNotFoundError(err)) {
          const sessionItems = sessionId
            ? connection.store.getState().views[sessionId]?.items
            : undefined;
          const fallbackCandidates = buildOutOfRepoFallbackCandidates(
            readTargetPath,
            cwd,
            sessionItems,
          );
          for (const candidatePath of fallbackCandidates) {
            if (seq !== readSeqRef.current) return;
            try {
              const fallbackRes = await readFileAtLine(
                (offset, knownRevision) =>
                  readAt(candidatePath, offset, knownRevision),
                parsedAnchor.endLine ?? parsedAnchor.startLine,
                { maxBytes: MAX_AUTO_LINE_CHASE_BYTES },
              );
              if (seq !== readSeqRef.current) return;
              applyLoadedResult(fallbackRes, fallbackRes.path || candidatePath);
              if (tabId) {
                retargetResolvedFileTab(
                  draftOwner,
                  sessionId,
                  tabId,
                  fallbackRes.path || candidatePath,
                );
              }
              return;
            } catch (candidateErr: unknown) {
              if (seq !== readSeqRef.current) return;
              if (isPotentialDirectoryReadError(candidateErr)) {
                if (await openResolvedDirectory(candidatePath)) return;
              }
            }
          }
        }
        setLoadedFile(null);
        setFileLoading(false);
        setFileError(
          err instanceof FileChangedWhileReadingError
            ? ti("fileChangedWhileReading")
            : formatActionError(err, locale),
        );
        // A path from an agent can be stale; offer (never silently open) the closest suffix match.
        const baseName = basenameOfFilePath(effectivePath);
        if (
          extractRpcErrorCode(err).appCode !== "not_found" ||
          !cwd ||
          !baseName ||
          !canSearchProjectFiles
        ) {
          return;
        }
        try {
          const searchRes = await connection.link.call("fs.projectFiles", {
            cwd,
            query: baseName,
            limit: 40,
          });
          if (seq !== readSeqRef.current) return;
          const sameBase = (searchRes?.files ?? []).filter(
            (item) => !item.isDir && basenameOfFilePath(item.path) === baseName,
          );
          if (sameBase.length === 0) return;
          sameBase.sort(
            (a, b) =>
              scoreSuffixPathMatch(b.relativePath || b.path, effectivePath, cwd) -
              scoreSuffixPathMatch(a.relativePath || a.path, effectivePath, cwd),
          );
          const best = sameBase[0]!;
          const candidate =
            best.path.startsWith("/") || /^[A-Za-z]:[\\/]/.test(best.path)
              ? best.path
              : joinDirAndRelative(cwd, best.path);
          if (candidate !== effectivePath) setAlternatePath(candidate);
        } catch {
          // The original error is what the user needs to see.
        }
      });
    return () => {
      readSeqRef.current += 1;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- Reload only when connection, online, target path or an explicit reload changes.
  }, [connection, online, effectivePath, cwd, reloadTick]);

  const discardDraftAndReload = useCallback(() => {
    setFileDraft(draftOwner, sessionId, draftTabId, undefined);
    setEditing(false);
    setReloadTick((n) => n + 1);
  }, [draftOwner, draftTabId, sessionId]);

  const handleLoadMore = useCallback(async () => {
    if (!loadedFile || loadedFile.nextOffset === undefined || loadingMore) return;
    const seq = readSeqRef.current;
    const expectedOffset = loadedFile.nextOffset;
    setLoadingMore(true);
    try {
      const chunk = await readAt(loadedFile.path, expectedOffset);
      if (seq !== readSeqRef.current) return;
      const merged = appendFileChunk(
        {
          path: loadedFile.path,
          size: loadedFile.size,
          modifiedAt: loadedFile.modifiedAt ?? 0,
          kind: loadedFile.kind,
          text: loadedFile.text,
          truncated: loadedFile.truncated,
          nextOffset: expectedOffset,
        },
        chunk,
        expectedOffset,
      );
      const next = toLoadedFile(merged, loadedFile.requestedPath);
      setLoadedFile(next);
      setDraftText(next.text);
    } catch (err) {
      if (err instanceof FileChangedWhileReadingError) {
        const reload = await dialogs.confirm(ti("fileChangedWhileReading"), {
          confirmLabel: ti("reloadFile"),
          cancelLabel: ti("cancel"),
          destructive: false,
        });
        if (reload) discardDraftAndReload();
      } else {
        await dialogs.alert(formatActionError(err, locale));
      }
    } finally {
      setLoadingMore(false);
    }
  }, [dialogs, discardDraftAndReload, loadedFile, loadingMore, locale, readAt, ti]);

  const handleReload = useCallback(async () => {
    if (isDirty) {
      const ok = await dialogs.confirm(
        ti("reloadDirtyBody", { name: basenameOfFilePath(effectivePath) }),
        {
          title: ti("discardDraftTitle"),
          confirmLabel: ti("discardDraftConfirm"),
          cancelLabel: ti("cancel"),
          destructive: true,
        },
      );
      if (!ok) return;
    }
    discardDraftAndReload();
  }, [dialogs, discardDraftAndReload, effectivePath, isDirty, ti]);

  const confirmDiscardIfDirty = useCallback(async (): Promise<boolean> => {
    if (!isDirty) return true;
    return dialogs.confirm(t("desktop.inspector.unsavedConfirm"), {
      title: t("desktop.inspector.files"),
      confirmLabel: ti("exitEdit"),
      cancelLabel: ti("cancel"),
      destructive: true,
    });
  }, [dialogs, isDirty, t, ti]);

  /** Older hosts have no `fs.write`; an ACP agent with an editor can still save for them. */
  const saveThroughAgentEditor = useCallback(
    async (path: string, text: string): Promise<boolean> => {
      if (!connection) return false;
      const candidates = agents.filter((a) => a.installed && a.capabilities?.acp);
      for (const agent of candidates) {
        let editorId: string | undefined;
        try {
          const opened = await connection.link.call("agents.editor", {
            agent: agent.id,
            operation: "open",
            cwd: cwd || "/",
            path,
          });
          editorId = opened.editorId;
          if (!editorId) continue;
          await connection.link.call("agents.editor", {
            agent: agent.id,
            operation: "save",
            editorId,
            text,
          });
          return true;
        } catch {
          // This agent can't edit (no editor support, or the path is outside its folders).
        } finally {
          if (editorId) {
            await connection.link
              .call("agents.editor", { agent: agent.id, operation: "close", editorId })
              .catch(() => undefined);
          }
        }
      }
      return false;
    },
    [agents, connection, cwd],
  );

  const finishSave = useCallback(
    (text: string, result?: { modifiedAt: number; size: number }) => {
      if (
        editorTextareaRef.current &&
        editorTextareaRef.current.scrollTop !== initialEditorScrollTopRef.current
      ) {
        const nextTop = editorTextareaRef.current.scrollTop;
        liveScrollTopRef.current = nextTop;
        lastCommittedScrollTopRef.current = nextTop;
        setSourceScrollTop(nextTop);
      }
      setLoadedFile((prev) => {
        if (!prev) return null;
        const encodedBytes = new TextEncoder().encode(text);
        return {
          ...prev,
          text,
          ...(prev.kind === "image" && isSvgPath(prev.path)
            ? { data: toBase64(encodedBytes) }
            : {}),
          size: result?.size ?? encodedBytes.byteLength,
          modifiedAt: result?.modifiedAt ?? prev.modifiedAt,
        };
      });
      setFileDraft(draftOwner, sessionId, draftTabId, undefined);
      setEditing(false);
      setSavedNotice(true);
      window.dispatchEvent(new CustomEvent(INSPECTOR_FILE_SAVED_EVENT));
      setTimeout(() => setSavedNotice(false), 1400);
    },
    [draftOwner, draftTabId, sessionId],
  );

  const handleSaveFile = useCallback(
    async (overwrite = false) => {
      // A ref, not state: the overwrite retry runs from inside the first attempt's handler.
      if (!connection || !loadedFile || !loadedFile.hasTextSource || savingRef.current) {
        return;
      }
      const text = draftText;
      savingRef.current = true;
      setSaving(true);
      try {
        const result = await connection.link.call("fs.write", {
          path: loadedFile.path,
          text,
          ...(overwrite || loadedFile.modifiedAt === undefined
            ? {}
            : { expectedModifiedAt: loadedFile.modifiedAt }),
        });
        finishSave(text, result);
      } catch (err) {
        if (extractRpcErrorCode(err).appCode === "conflict") {
          const choice = await dialogs.choose(
            ti("saveConflictBody", { path: toRepoRelativePath(loadedFile.path, cwd) }),
            [
              { value: "reload", label: ti("saveConflictReload") },
              { value: "overwrite", label: ti("saveConflictOverwrite"), destructive: true },
            ],
            { title: ti("saveConflictTitle"), cancelLabel: ti("cancel") },
          );
          savingRef.current = false;
          setSaving(false);
          if (choice === "overwrite") {
            await handleSaveFileRef.current?.(true);
          } else if (choice === "reload") {
            discardDraftAndReload();
          }
          return;
        }
        if (isFeatureUnsupportedError(err)) {
          if (await saveThroughAgentEditor(loadedFile.path, text)) {
            finishSave(text);
          } else {
            setSaveUnsupported(true);
            await dialogs.alert(ti("saveOldHost"));
          }
          return;
        }
        await dialogs.alert(formatActionError(err, locale));
      } finally {
        savingRef.current = false;
        setSaving(false);
      }
    },
    [
      connection,
      cwd,
      dialogs,
      discardDraftAndReload,
      draftText,
      finishSave,
      loadedFile,
      locale,
      saveThroughAgentEditor,
      ti,
    ],
  );
  const handleSaveFileRef = useRef(handleSaveFile);
  handleSaveFileRef.current = handleSaveFile;

  const handleEditorKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLTextAreaElement>) => {
      if (isImeComposing(event)) return;
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "s") {
        event.preventDefault();
        void handleSaveFile();
        return;
      }
      if (
        event.key === "Tab" &&
        !event.metaKey &&
        !event.ctrlKey &&
        !event.altKey
      ) {
        event.preventDefault();
        const textarea = event.currentTarget;
        const start = textarea.selectionStart ?? 0;
        const end = textarea.selectionEnd ?? start;
        const next = applyEditorIndent(draftText, start, end, event.shiftKey);
        if (next.value !== draftText) {
          setDraftText(next.value);
        }
        queueMicrotask(() => {
          const el = editorTextareaRef.current;
          if (!el) return;
          try {
            el.setSelectionRange(next.selectionStart, next.selectionEnd);
          } catch {
            // Ignore selection errors in detached elements.
          }
        });
        return;
      }
      if (
        event.key === "Escape" &&
        !event.metaKey &&
        !event.ctrlKey &&
        !event.altKey &&
        !event.shiftKey &&
        !isDirty
      ) {
        event.preventDefault();
        event.stopPropagation();
        if (
          editorTextareaRef.current &&
          editorTextareaRef.current.scrollTop !==
            initialEditorScrollTopRef.current
        ) {
          const nextTop = editorTextareaRef.current.scrollTop;
          liveScrollTopRef.current = nextTop;
          lastCommittedScrollTopRef.current = nextTop;
          setSourceScrollTop(nextTop);
        }
        setEditing(false);
      }
    },
    [draftText, handleSaveFile, isDirty],
  );

  const handleOpenExternal = useCallback(
    async (targetPath: string, app: ExternalOpenTarget) => {
      try {
        await openPathInExternalApp({
          targetPath,
          app,
          line: highlightRange?.start,
          connection,
          onOpenTerminalAt,
        });
      } catch (err) {
        await dialogs.alert(formatActionError(err, locale));
      }
    },
    [connection, dialogs, highlightRange?.start, locale, onOpenTerminalAt],
  );

  const handleDownload = useCallback(
    async (targetPath: string) => {
      if (!connection) return;
      downloadAbortRef.current?.abort();
      const controller = new AbortController();
      downloadAbortRef.current = controller;
      setDownloadPercent(0);
      try {
        await triggerRemoteFileDownload(connection, targetPath, {
          signal: controller.signal,
          onProgress: ({ received, total }) => {
            if (total > 0) {
              setDownloadPercent(Math.min(100, Math.round((received / total) * 100)));
            }
          },
        });
      } catch (err) {
        if ((err as { name?: string })?.name !== "AbortError") {
          await dialogs.alert(formatActionError(err, locale));
        }
      } finally {
        if (downloadAbortRef.current === controller) {
          downloadAbortRef.current = null;
          setDownloadPercent(null);
        }
      }
    },
    [connection, dialogs, locale],
  );

  const handlePromptJumpToLine = useCallback(async () => {
    const answer = await dialogs.prompt(ti("jumpToLinePrompt"), {
      title: ti("jumpToLineAction"),
      placeholder: highlightRange ? `${highlightRange.start}` : "1",
      submitLabel: ti("jumpToLineAction"),
      cancelLabel: ti("cancel"),
    });
    if (!answer) return;
    const cleaned = answer.trim().replace(/^#?L?/i, "");
    const match = /^(\d+)(?:-L?(\d+))?$/.exec(cleaned);
    if (!match) return;
    const start = Number(match[1]);
    const end = match[2] ? Number(match[2]) : start;
    const lo = Math.min(start, end);
    const hi = Math.max(start, end);
    if (editing && editorTextareaRef.current) {
      const textarea = editorTextareaRef.current;
      const offset = charOffsetForLine(textarea.value, lo);
      textarea.focus();
      try {
        textarea.setSelectionRange(offset, offset);
      } catch {
        // Ignore selection errors in detached test elements.
      }
      textarea.scrollTop = Math.max(0, (lo - 1) * sourceLineHeightPx);
      return;
    }
    if (isPreviewTogglePath(effectivePath)) {
      setMarkdownMode("source");
    }
    setHighlightRange({
      start: lo,
      end: hi,
    });
    setAnchorJumpSeq((n) => n + 1);
    triggerJumpFlash();
  }, [dialogs, editing, effectivePath, highlightRange, sourceLineHeightPx, ti, triggerJumpFlash]);

  const showBlockingLoading =
    fileLoading && (!loadedFile || loadedFile.requestedPath !== effectivePath);
  const showImagePreview = Boolean(
    loadedFile?.kind === "image" &&
      loadedFile.data &&
      (!loadedFile.hasTextSource || (!editing && markdownMode === "preview")),
  );
  const isSourceViewVisible = Boolean(
    !showBlockingLoading &&
      !fileError &&
      loadedFile &&
      loadedFile.hasTextSource &&
      !editing &&
      !showImagePreview &&
      html === undefined &&
      !(isMarkdownPath(loadedFile.path) && markdownMode === "preview") &&
      !(isMermaidPath(loadedFile.path) && markdownMode === "preview"),
  );

  const activePath = loadedFile?.path ?? effectivePath;
  const displayRelPath = useMemo(
    () => toRepoRelativePath(activePath, cwd),
    [activePath, cwd],
  );
  const { basename: displayBasename, parentDir: displayParentDir } = useMemo(
    () => splitDiffDisplayPath(displayRelPath),
    [displayRelPath],
  );
  const breadcrumbSegments = useMemo(
    () => buildFileBreadcrumbSegments(activePath, displayParentDir),
    [activePath, displayParentDir],
  );
  const headerLeftRef = useRef<HTMLDivElement | null>(null);
  const breadcrumbsRef = useRef<HTMLElement | null>(null);
  const [breadcrumbLayout, setBreadcrumbLayout] = useState<FileBreadcrumbLayout>({
    firstVisibleIndex: 0,
    showEllipsis: false,
  });

  useLayoutEffect(() => {
    if (breadcrumbSegments.length === 0) {
      setBreadcrumbLayout((prev) =>
        prev.firstVisibleIndex === 0 && !prev.showEllipsis
          ? prev
          : { firstVisibleIndex: 0, showEllipsis: false },
      );
      return undefined;
    }
    const leftEl = headerLeftRef.current;
    const navEl = breadcrumbsRef.current;
    if (!leftEl || !navEl || typeof window === "undefined") return undefined;

    const recompute = () => {
      const leftWidth = leftEl.clientWidth;
      if (leftWidth <= 0) {
        setBreadcrumbLayout((prev) =>
          prev.firstVisibleIndex === 0 && !prev.showEllipsis
            ? prev
            : { firstVisibleIndex: 0, showEllipsis: false },
        );
        return;
      }

      const leftStyle = window.getComputedStyle(leftEl);
      const navStyle = window.getComputedStyle(navEl);
      const gap = Number.parseFloat(leftStyle.columnGap || leftStyle.gap) || 0;
      let fixedWidth = 0;
      let childCount = 0;
      for (const child of Array.from(leftEl.children)) {
        if (!(child instanceof HTMLElement)) continue;
        childCount += 1;
        if (child === navEl) continue;
        fixedWidth += child.getBoundingClientRect().width;
      }
      const totalGaps = Math.max(0, childCount - 1) * gap;
      const availableNavWidth = Math.max(0, leftWidth - fixedWidth - totalGaps);

      const fontSize = navStyle.fontSize || "12px";
      const fontFamily = navStyle.fontFamily || "monospace";
      const dirFont = `400 ${fontSize} ${fontFamily}`;
      const baseFont = `600 ${fontSize} ${fontFamily}`;

      const sepGlyphWidth = measureBreadcrumbTextWidth("/", dirFont);
      const baseGlyphWidth = measureBreadcrumbTextWidth(displayBasename, baseFont);
      const ellipsisGlyphWidth = measureBreadcrumbTextWidth("…", dirFont);
      if (
        sepGlyphWidth === null ||
        baseGlyphWidth === null ||
        ellipsisGlyphWidth === null
      ) {
        return;
      }

      const sepWidth = Math.ceil(sepGlyphWidth) + BREADCRUMB_SEP_PADDING_X_PX;
      const segWidths: number[] = [];
      for (const seg of breadcrumbSegments) {
        const w = measureBreadcrumbTextWidth(seg.label, dirFont);
        if (w === null) return;
        segWidths.push(
          Math.ceil(w) +
            BREADCRUMB_SEG_PADDING_X_PX +
            sepWidth +
            BREADCRUMB_MEASURE_SAFETY_PX,
        );
      }
      const ellipsisWidth =
        Math.ceil(ellipsisGlyphWidth) +
        BREADCRUMB_SEG_PADDING_X_PX +
        sepWidth +
        BREADCRUMB_MEASURE_SAFETY_PX;
      const basenameWidth =
        Math.ceil(baseGlyphWidth) +
        BREADCRUMB_BASE_GAP_PX +
        BREADCRUMB_MEASURE_SAFETY_PX;

      const next = computeFileBreadcrumbLayout(
        segWidths,
        basenameWidth,
        availableNavWidth,
        ellipsisWidth,
      );
      setBreadcrumbLayout((prev) =>
        prev.firstVisibleIndex === next.firstVisibleIndex &&
        prev.showEllipsis === next.showEllipsis
          ? prev
          : next,
      );
    };

    recompute();

    let observer: ResizeObserver | undefined;
    if (typeof ResizeObserver !== "undefined") {
      observer = new ResizeObserver(recompute);
      observer.observe(leftEl);
    }

    let cancelled = false;
    const fontSet = typeof document !== "undefined" ? document.fonts : undefined;
    const onFontsDone = () => {
      if (!cancelled) recompute();
    };
    void fontSet?.ready?.then(onFontsDone);
    fontSet?.addEventListener?.("loadingdone", onFontsDone);

    return () => {
      cancelled = true;
      observer?.disconnect();
      fontSet?.removeEventListener?.("loadingdone", onFontsDone);
    };
  }, [
    active,
    breadcrumbSegments,
    codeFontFamily,
    displayBasename,
    downloadPercent,
    highlightRange,
    isDirty,
    loadedFile?.size,
    locale,
    onBack,
    savedNotice,
  ]);

  const clampedFirstBreadcrumbIdx = Math.min(
    breadcrumbLayout.firstVisibleIndex,
    breadcrumbSegments.length,
  );
  const collapsedBreadcrumbSegments =
    breadcrumbLayout.showEllipsis && clampedFirstBreadcrumbIdx > 0
      ? breadcrumbSegments.slice(0, clampedFirstBreadcrumbIdx)
      : [];
  const collapsedBreadcrumbTarget =
    collapsedBreadcrumbSegments[collapsedBreadcrumbSegments.length - 1];
  const collapsedBreadcrumbLabel = collapsedBreadcrumbSegments
    .map((segment) => segment.label)
    .join("/");
  const visibleBreadcrumbSegments = breadcrumbSegments.slice(
    clampedFirstBreadcrumbIdx,
  );

  const handleCopyActivePath = useCallback(() => {
    void navigator.clipboard?.writeText(activePath).catch(() => undefined);
    showToast({ message: ti("copiedPathToast"), tone: "ok" });
  }, [activePath, ti]);

  const sourceLanguage = useMemo(
    () => (loadedFile ? grammarForPath(loadedFile.path) : undefined),
    [loadedFile],
  );
  const sourceLines = useMemo(
    () => (loadedFile?.hasTextSource ? loadedFile.text.split("\n") : []),
    [loadedFile],
  );

  const findMatches = useMemo<FileFindMatch[]>(() => {
    const needle = findQuery.trim().toLowerCase();
    if (!findOpen || !needle || sourceLines.length === 0) return [];
    const hits: FileFindMatch[] = [];
    for (let idx = 0; idx < sourceLines.length; idx += 1) {
      const lower = sourceLines[idx]!.toLowerCase();
      let from = 0;
      while (from <= lower.length - needle.length) {
        const col = lower.indexOf(needle, from);
        if (col === -1) break;
        hits.push({ line: idx + 1, col, length: needle.length });
        if (hits.length >= MAX_FIND_MATCHES) return hits;
        from = col + Math.max(1, needle.length);
      }
    }
    return hits;
  }, [findOpen, findQuery, sourceLines]);

  const matchesByLine = useMemo(() => {
    const map = new Map<number, Array<{ col: number; length: number; active: boolean }>>();
    if (findMatches.length === 0) return map;
    const clampedActive = ((activeFindIdx % findMatches.length) + findMatches.length) % findMatches.length;
    for (let i = 0; i < findMatches.length; i += 1) {
      const m = findMatches[i]!;
      const list = map.get(m.line);
      const item = { col: m.col, length: m.length, active: i === clampedActive };
      if (list) list.push(item);
      else map.set(m.line, [item]);
    }
    return map;
  }, [activeFindIdx, findMatches]);

  const isVirtualized = sourceLines.length > VIRTUALIZE_LINE_THRESHOLD;
  const clampedScrollTop = useMemo(() => {
    if (!isVirtualized) return 0;
    const viewport = Math.max(sourceViewportHeight, DEFAULT_VIEWPORT_HEIGHT_PX);
    const maxScrollTop = Math.max(
      0,
      sourceLines.length * sourceLineHeightPx - viewport,
    );
    return Math.min(Math.max(0, sourceScrollTop), maxScrollTop);
  }, [isVirtualized, sourceLineHeightPx, sourceLines.length, sourceScrollTop, sourceViewportHeight]);
  const visibleWindow = useMemo(() => {
    if (!isVirtualized) {
      return { startIdx: 0, endIdx: sourceLines.length };
    }
    const viewport = Math.max(sourceViewportHeight, DEFAULT_VIEWPORT_HEIGHT_PX);
    const startIdx = Math.max(
      0,
      Math.floor(clampedScrollTop / sourceLineHeightPx) - SOURCE_OVERSCAN_LINES,
    );
    const endIdx = Math.min(
      sourceLines.length,
      Math.ceil((clampedScrollTop + viewport) / sourceLineHeightPx) +
        SOURCE_OVERSCAN_LINES,
    );
    return { startIdx, endIdx };
  }, [clampedScrollTop, isVirtualized, sourceLineHeightPx, sourceLines.length, sourceViewportHeight]);

  // Read through a ref: with the height as a dependency, resizing the window or the dock gave
  // this callback a new identity and the find effect below snapped back to the active match.
  const sourceViewportHeightRef = useRef(sourceViewportHeight);
  sourceViewportHeightRef.current = sourceViewportHeight;
  const scrollSourceToLine = useCallback(
    (lineNumber: number) => {
      const el = sourcePreRef.current;
      if (!el) return;
      if (isVirtualized) {
        const viewport =
          el.clientHeight > 0
            ? el.clientHeight
            : sourceViewportHeightRef.current || DEFAULT_VIEWPORT_HEIGHT_PX;
        const clampedLine = Math.min(
          Math.max(1, lineNumber),
          Math.max(1, sourceLines.length),
        );
        const maxScrollTop = Math.max(
          0,
          sourceLines.length * sourceLineHeightPx - viewport,
        );
        const targetTop = Math.min(
          maxScrollTop,
          Math.max(0, (clampedLine - 1) * sourceLineHeightPx - viewport / 2),
        );
        el.scrollTop = targetTop;
        liveScrollTopRef.current = targetTop;
        lastCommittedScrollTopRef.current = targetTop;
        setSourceScrollTop(targetTop);
      } else {
        const row = el.querySelector<HTMLElement>(
          `[data-line-number="${lineNumber}"]`,
        );
        if (row && typeof row.scrollIntoView === "function") {
          row.scrollIntoView({ block: "center" });
        }
      }
    },
    [isVirtualized, sourceLineHeightPx, sourceLines.length],
  );

  // Position `<textarea>` cursor and scrollTop at the active `#L` or viewed line on entering Edit.
  useLayoutEffect(() => {
    if (!editing) return;
    const textarea = editorTextareaRef.current;
    const target = pendingEditorTargetRef.current;
    if (!textarea) return;
    pendingEditorTargetRef.current = null;
    textarea.focus();
    if (!target) return;
    const offset = charOffsetForLine(textarea.value, target.line);
    try {
      textarea.setSelectionRange(offset, offset);
    } catch {
      // Ignore selection errors in detached test elements.
    }
    textarea.scrollTop = target.scrollTop;
    initialEditorScrollTopRef.current = textarea.scrollTop;
  }, [editing]);

  // Measure the source viewport for windowed line rendering when showing large files.
  useEffect(() => {
    const el = sourcePreRef.current;
    if (!el || !isVirtualized || !isSourceViewVisible || !active) return;
    const syncHeight = () => {
      if (el.clientHeight > 0) {
        setSourceViewportHeight(el.clientHeight);
      }
    };
    syncHeight();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(syncHeight);
    observer.observe(el);
    return () => observer.disconnect();
  }, [active, isSourceViewVisible, isVirtualized, loadedFile?.path]);

  useEffect(() => {
    if (!isSourceViewVisible || !active) {
      if (scrollRafRef.current && typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(scrollRafRef.current);
        scrollRafRef.current = 0;
      }
    }
  }, [active, isSourceViewVisible]);

  useEffect(
    () => () => {
      if (scrollRafRef.current && typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(scrollRafRef.current);
      }
      if (jumpFlashTimerRef.current) clearTimeout(jumpFlashTimerRef.current);
      downloadAbortRef.current?.abort();
    },
    [],
  );

  const appliedJumpRef = useRef<{
    seq: number;
    path: string;
    reachedTarget: boolean;
  } | null>(null);
  const wasSourceReadyRef = useRef(false);

  // Keep DOM `<pre>.scrollTop` and virtualized `sourceScrollTop` aligned across initial `#L`
  // opens, same-file `#L` jumps, and `<pre>` remounts (edit cancel, preview->source, tab reveal).
  useLayoutEffect(() => {
    const ready = isSourceViewVisible && active;
    const justBecameReady = ready && !wasSourceReadyRef.current;
    wasSourceReadyRef.current = ready;

    const el = sourcePreRef.current;
    if (!ready || !el) return;

    const prevJump = appliedJumpRef.current;
    const needsAnchorJump =
      Boolean(highlightRange) &&
      anchorJumpSeq > 0 &&
      (!prevJump ||
        prevJump.seq !== anchorJumpSeq ||
        prevJump.path !== activePath ||
        (!prevJump.reachedTarget &&
          sourceLines.length >= (highlightRange?.start ?? 0)));

    if (needsAnchorJump && highlightRange) {
      appliedJumpRef.current = {
        seq: anchorJumpSeq,
        path: activePath,
        reachedTarget: sourceLines.length >= highlightRange.start,
      };
      scrollSourceToLine(highlightRange.start);
      return;
    }

    if (justBecameReady && isVirtualized) {
      const maxScrollTop = Math.max(
        0,
        sourceLines.length * sourceLineHeightPx -
          Math.max(sourceViewportHeight, DEFAULT_VIEWPORT_HEIGHT_PX),
      );
      const restoreTop = Math.min(
        Math.max(0, liveScrollTopRef.current || clampedScrollTop),
        maxScrollTop,
      );
      if (Math.abs(el.scrollTop - restoreTop) > 1) {
        el.scrollTop = restoreTop;
      }
      if (restoreTop !== sourceScrollTop) {
        lastCommittedScrollTopRef.current = restoreTop;
        setSourceScrollTop(restoreTop);
      }
    }
  }, [
    active,
    activePath,
    anchorJumpSeq,
    clampedScrollTop,
    highlightRange,
    isSourceViewVisible,
    isVirtualized,
    scrollSourceToLine,
    sourceLineHeightPx,
    sourceLines.length,
    sourceScrollTop,
    sourceViewportHeight,
  ]);

  // Scroll to active in-file find match when query or match cursor moves.
  useLayoutEffect(() => {
    if (!findOpen || findMatches.length === 0 || !isSourceViewVisible) return;
    const idx = ((activeFindIdx % findMatches.length) + findMatches.length) % findMatches.length;
    const target = findMatches[idx];
    if (target) {
      scrollSourceToLine(target.line);
    }
  }, [activeFindIdx, findMatches, findOpen, isSourceViewVisible, scrollSourceToLine]);

  const openInFileFind = useCallback(() => {
    if (!loadedFile?.hasTextSource || editing) return;
    if (isPreviewTogglePath(loadedFile.path) && markdownMode === "preview") {
      setMarkdownMode("source");
    }
    setFindOpen(true);
    queueMicrotask(() => {
      findInputRef.current?.focus();
      findInputRef.current?.select();
    });
  }, [editing, loadedFile, markdownMode]);

  const stepFindMatch = useCallback(
    (delta: 1 | -1) => {
      if (findMatches.length === 0) return;
      setActiveFindIdx(
        (prev) => ((prev + delta) % findMatches.length + findMatches.length) % findMatches.length,
      );
    },
    [findMatches.length],
  );

  const hideQuoteFloat = useCallback(() => {
    quoteRangeRef.current = null;
    quoteMetaRef.current = null;
    setQuoteFloat(null);
  }, []);

  const pushCodeQuoteToComposer = useCallback(
    (text: string, startLine?: number, endLine?: number): boolean => {
      const trimmed = text.replace(/\r\n?/g, "\n").trim();
      if (!trimmed) return false;
      const source = formatCodeQuoteSource(displayRelPath, startLine, endLine);
      composerQuotes
        .getState()
        .add(draftKeyFor(draftOwner, sessionId), trimmed, source);
      window.getSelection()?.removeAllRanges();
      hideQuoteFloat();
      focusSessionComposer();
      showToast({ message: ti("quotedToChatToast"), tone: "ok" });
      return true;
    },
    [displayRelPath, draftOwner, hideQuoteFloat, sessionId, ti],
  );

  const quoteActiveSelectionOrHighlight = useCallback(
    (allowHighlightFallback: boolean): boolean => {
      if (!active || !isSourceViewVisible || !loadedFile?.hasTextSource) {
        return false;
      }
      const pre = sourcePreRef.current;
      if (pre) {
        const hit = selectedSourceCode(window.getSelection(), pre);
        if (hit) {
          return pushCodeQuoteToComposer(hit.text, hit.startLine, hit.endLine);
        }
      }
      if (allowHighlightFallback && highlightRange && sourceLines.length > 0) {
        const start = Math.max(1, Math.min(highlightRange.start, sourceLines.length));
        const end = Math.max(start, Math.min(highlightRange.end, sourceLines.length));
        const snippet = sourceLines.slice(start - 1, end).join("\n");
        return pushCodeQuoteToComposer(snippet, start, end);
      }
      return false;
    },
    [
      active,
      highlightRange,
      isSourceViewVisible,
      loadedFile?.hasTextSource,
      pushCodeQuoteToComposer,
      sourceLines,
    ],
  );

  const placeQuoteFloat = useCallback(
    (text: string, startLine: number, endLine: number, range: Range) => {
      const scroller = sourcePreRef.current;
      if (!scroller) return;
      const bounds = scroller.getBoundingClientRect();
      if (bounds.width === 0 && bounds.height === 0) {
        setQuoteFloat({
          text,
          startLine,
          endLine,
          x: 160,
          y: 120,
          below: false,
        });
        return;
      }
      const rects = [...range.getClientRects()].filter(
        (rect) => rect.width > 0 && rect.height > 0,
      );
      const first = rects[0] ?? range.getBoundingClientRect();
      const last = rects[rects.length - 1] ?? first;
      if (last.bottom < bounds.top || first.top > bounds.bottom) {
        setQuoteFloat(null);
        return;
      }
      const all = range.getBoundingClientRect();
      const below = first.top - 40 < bounds.top;
      setQuoteFloat({
        text,
        startLine,
        endLine,
        x: all.left + all.width / 2,
        y: below
          ? Math.min(last.bottom, bounds.bottom - 40) + QUOTE_FLOAT_GAP_PX
          : Math.max(first.top, bounds.top) - QUOTE_FLOAT_GAP_PX,
        below,
      });
    },
    [],
  );

  const readSourceSelection = useCallback(() => {
    const pre = sourcePreRef.current;
    if (!pre || !active || !isSourceViewVisible) {
      hideQuoteFloat();
      return;
    }
    const hit = selectedSourceCode(window.getSelection(), pre);
    if (!hit) {
      hideQuoteFloat();
      return;
    }
    quoteRangeRef.current = hit.range;
    quoteMetaRef.current = {
      text: hit.text,
      startLine: hit.startLine,
      endLine: hit.endLine,
    };
    placeQuoteFloat(hit.text, hit.startLine, hit.endLine, hit.range);
  }, [active, hideQuoteFloat, isSourceViewVisible, placeQuoteFloat]);

  useEffect(() => {
    if (!active || !isSourceViewVisible) {
      hideQuoteFloat();
      return undefined;
    }
    const pre = sourcePreRef.current;
    if (!pre) return undefined;
    let frame = 0;
    const onPointerUp = () => setTimeout(readSourceSelection, 0);
    const onKeyUp = (event: KeyboardEvent) => {
      if (event.shiftKey) readSourceSelection();
    };
    const onScroll = () => {
      if (typeof cancelAnimationFrame === "function") cancelAnimationFrame(frame);
      if (typeof requestAnimationFrame === "function") {
        frame = requestAnimationFrame(() => {
          const range = quoteRangeRef.current;
          const meta = quoteMetaRef.current;
          if (range && meta) {
            placeQuoteFloat(meta.text, meta.startLine, meta.endLine, range);
          }
        });
      }
    };
    const onSelectionChange = () => {
      const currentPre = sourcePreRef.current;
      if (!currentPre) return;
      const hit = selectedSourceCode(window.getSelection(), currentPre);
      if (hit) {
        quoteRangeRef.current = hit.range;
        quoteMetaRef.current = {
          text: hit.text,
          startLine: hit.startLine,
          endLine: hit.endLine,
        };
        placeQuoteFloat(hit.text, hit.startLine, hit.endLine, hit.range);
      } else if (quoteRangeRef.current) {
        hideQuoteFloat();
      }
    };
    pre.addEventListener("pointerup", onPointerUp);
    pre.addEventListener("keyup", onKeyUp);
    pre.addEventListener("scroll", onScroll, { passive: true });
    document.addEventListener("selectionchange", onSelectionChange);
    return () => {
      if (typeof cancelAnimationFrame === "function") cancelAnimationFrame(frame);
      pre.removeEventListener("pointerup", onPointerUp);
      pre.removeEventListener("keyup", onKeyUp);
      pre.removeEventListener("scroll", onScroll);
      document.removeEventListener("selectionchange", onSelectionChange);
    };
  }, [
    active,
    hideQuoteFloat,
    isSourceViewVisible,
    placeQuoteFloat,
    readSourceSelection,
  ]);

  useEffect(() => {
    if (!quoteFloat) return undefined;
    const unregister = registerOverlayOpen(quoteOverlayId);
    const onResize = () => hideQuoteFloat();
    window.addEventListener("resize", onResize);
    return () => {
      unregister();
      window.removeEventListener("resize", onResize);
    };
  }, [hideQuoteFloat, quoteFloat, quoteOverlayId]);

  useLayoutEffect(() => {
    if (quoteFloat && quoteToolbarRef.current) {
      setQuoteToolbarWidth(quoteToolbarRef.current.offsetWidth);
    }
  }, [quoteFloat]);

  // Listen for shell-dispatched ⌘G (Go to Line) & ⌘L (Quote Selection) events when active.
  useEffect(() => {
    if (!active || typeof window === "undefined") return undefined;
    const onGoToLine = () => {
      if (loadedFile?.hasTextSource) {
        void handlePromptJumpToLine();
      }
    };
    const onQuoteSelection = (event: Event) => {
      const panelFocused = Boolean(
        panelRef.current &&
          document.activeElement &&
          panelRef.current.contains(document.activeElement),
      );
      if (quoteActiveSelectionOrHighlight(panelFocused)) {
        event.preventDefault();
      }
    };
    window.addEventListener(GO_TO_LINE_EVENT, onGoToLine);
    window.addEventListener(QUOTE_SELECTION_EVENT, onQuoteSelection);
    return () => {
      window.removeEventListener(GO_TO_LINE_EVENT, onGoToLine);
      window.removeEventListener(QUOTE_SELECTION_EVENT, onQuoteSelection);
    };
  }, [
    active,
    editing,
    handlePromptJumpToLine,
    loadedFile?.hasTextSource,
    quoteActiveSelectionOrHighlight,
  ]);

  const handlePanelKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLDivElement>) => {
      if (isImeComposing(event)) return;
      if (matchesShortcut(event.nativeEvent, DESKTOP_SHORTCUTS.findInSession)) {
        if (loadedFile?.hasTextSource && !editing) {
          event.preventDefault();
          event.stopPropagation();
          openInFileFind();
        }
        return;
      }
      if (matchesShortcut(event.nativeEvent, DESKTOP_SHORTCUTS.goToLine)) {
        if (loadedFile?.hasTextSource) {
          event.preventDefault();
          event.stopPropagation();
          void handlePromptJumpToLine();
        }
        return;
      }
      if (matchesShortcut(event.nativeEvent, DESKTOP_SHORTCUTS.quoteSelection)) {
        if (quoteActiveSelectionOrHighlight(true)) {
          event.preventDefault();
          event.stopPropagation();
        }
        return;
      }
      if (event.key === "Escape") {
        if (quoteFloat) {
          event.preventDefault();
          event.stopPropagation();
          hideQuoteFloat();
          return;
        }
        if (findOpen) {
          event.preventDefault();
          event.stopPropagation();
          setFindOpen(false);
          sourcePreRef.current?.focus();
        }
      }
    },
    [
      editing,
      findOpen,
      handlePromptJumpToLine,
      hideQuoteFloat,
      loadedFile?.hasTextSource,
      openInFileFind,
      quoteActiveSelectionOrHighlight,
      quoteFloat,
    ],
  );

  const handleSourceScroll = useCallback(() => {
    if (!isVirtualized || !activeRef.current) return;
    const el = sourcePreRef.current;
    if (!el) return;
    liveScrollTopRef.current = el.scrollTop;
    const commitIfCrossedQuantum = (currentTop: number, scroller: HTMLElement) => {
      const quantumPx = SCROLL_QUANTUM_LINES * sourceLineHeightPx;
      const maxTop = Math.max(0, scroller.scrollHeight - scroller.clientHeight - 2);
      if (
        currentTop <= 0 ||
        currentTop >= maxTop ||
        Math.abs(currentTop - lastCommittedScrollTopRef.current) >= quantumPx
      ) {
        lastCommittedScrollTopRef.current = currentTop;
        setSourceScrollTop(currentTop);
      }
    };
    if (typeof requestAnimationFrame === "function") {
      if (scrollRafRef.current) return;
      scrollRafRef.current = requestAnimationFrame(() => {
        scrollRafRef.current = 0;
        if (!activeRef.current) return;
        const current = sourcePreRef.current;
        if (current) {
          liveScrollTopRef.current = current.scrollTop;
          commitIfCrossedQuantum(current.scrollTop, current);
        }
      });
    } else {
      commitIfCrossedQuantum(el.scrollTop, el);
    }
  }, [isVirtualized, sourceLineHeightPx]);
  const shouldHighlightSource = Boolean(
    loadedFile?.hasTextSource &&
      !editing &&
      (markdownMode === "source" || !isPreviewTogglePath(loadedFile.path)),
  );
  const highlightedTokens = useHighlight(
    loadedFile?.hasTextSource ? loadedFile.text : "",
    sourceLanguage,
    shouldHighlightSource,
  );

  const parentDirOfFile = useMemo(() => {
    const stripped = activePath.replace(/[\\/][^\\/]+$/, "");
    return stripped || cwd || activePath;
  }, [activePath, cwd]);

  const handleRenameFile = useCallback(async () => {
    if (!connection || !online || !activePath || !canManageFiles) return;
    const currentName = basenameOfFilePath(activePath);
    const nextName = await dialogs.prompt(ti("renamePrompt"), {
      title: ti("rename"),
      initial: currentName,
      submitLabel: ti("rename"),
      cancelLabel: ti("cancel"),
    });
    if (nextName === null) return;
    const trimmed = nextName.trim();
    if (!trimmed || trimmed === currentName) return;
    if (!isValidFileEntryName(trimmed)) {
      await dialogs.alert(ti("invalidRenameName"));
      return;
    }
    const owner = computerKey ?? connection.computer.key ?? "default";
    const hasUnsaved = isDirty || findDirtyFileTabsForPath(owner, activePath).length > 0;
    if (hasUnsaved) {
      const discard = await dialogs.confirm(
        ti("dirtyRenameConfirm", { name: currentName }),
        {
          title: ti("rename"),
          confirmLabel: ti("rename"),
          cancelLabel: ti("cancel"),
          destructive: true,
        },
      );
      if (!discard) return;
    }
    const nextPath = joinSiblingFilePath(activePath, trimmed);
    try {
      const res = await connection.link.call("fs.rename", {
        from: activePath,
        to: nextPath,
      });
      const actualTo = res?.path || nextPath;
      setFileDraft(draftOwner, sessionId, draftTabId, undefined);
      setEditing(false);
      retargetOpenTabsAfterRename(owner, activePath, actualTo);
      setLoadedFile((prev) =>
        prev ? { ...prev, path: actualTo, requestedPath: actualTo } : prev,
      );
      window.dispatchEvent(new CustomEvent(INSPECTOR_FILES_CHANGED_EVENT));
    } catch (err) {
      await dialogs.alert(formatActionError(err, locale));
    }
  }, [activePath, canManageFiles, computerKey, connection, dialogs, draftOwner, draftTabId, isDirty, locale, online, sessionId, ti]);

  const handleDeleteFile = useCallback(async () => {
    if (!connection || !online || !activePath || !canManageFiles) return;
    const currentName = basenameOfFilePath(activePath);
    const owner = computerKey ?? connection.computer.key ?? "default";
    const hasUnsaved = isDirty || findDirtyFileTabsForPath(owner, activePath).length > 0;
    const confirmed = await dialogs.confirm(
      hasUnsaved
        ? ti("dirtyDeleteConfirm", { name: currentName })
        : ti("deleteFileConfirm", { name: currentName }),
      {
        title: ti("deleteFileTitle"),
        confirmLabel: ti("delete"),
        cancelLabel: ti("cancel"),
        destructive: true,
      },
    );
    if (!confirmed) return;
    try {
      await connection.link.call("fs.delete", { path: activePath });
      setFileDraft(draftOwner, sessionId, draftTabId, undefined);
      setEditing(false);
      closeOpenTabsForDeletedPath(owner, activePath);
      closeInspectorTab(draftOwner, sessionId, draftTabId);
      window.dispatchEvent(new CustomEvent(INSPECTOR_FILES_CHANGED_EVENT));
      onBack?.();
    } catch (err) {
      await dialogs.alert(formatActionError(err, locale));
    }
  }, [activePath, canManageFiles, computerKey, connection, dialogs, draftOwner, draftTabId, isDirty, locale, onBack, online, sessionId, ti]);

  const loadMoreBanner =
    loadedFile?.kind === "text" && loadedFile.nextOffset !== undefined ? (
      <div className="inspector-banner">
        <span>{ti("truncatedNote")}</span>
        <Button
          size="xs"
          variant="secondary"
          loading={loadingMore}
          disabled={!online}
          onClick={() => {
            void handleLoadMore();
          }}
        >
          {ti("loadMoreFile")}
        </Button>
      </div>
    ) : null;

  const navigateBreadcrumbFolder = useCallback(
    (folderPath: string) => {
      if (onOpenFolder) {
        onOpenFolder(folderPath);
      } else {
        openFolderInInspectorFiles(draftOwner, sessionId, folderPath);
      }
    },
    [draftOwner, onOpenFolder, sessionId],
  );

  return (
    <div
      ref={panelRef}
      className="ls-file-tab-panel inspector-panel-fill"
      data-testid={`file-tab-panel:${activePath}`}
      onKeyDown={handlePanelKeyDown}
    >
      <div className="ls-file-tab-header inspector-subbar">
        <div ref={headerLeftRef} className="ls-file-tab-header__left">
          {onBack ? (
            <IconButton
              icon="arrow-left"
              size="icon-sm"
              label={ti("backToFilesList")}
              onClick={() => {
                void (async () => {
                  if (await confirmDiscardIfDirty()) {
                    setFileDraft(draftOwner, sessionId, draftTabId, undefined);
                    onBack();
                  }
                })();
              }}
            />
          ) : null}
          <FileExtBadge path={activePath} />
          <nav
            ref={breadcrumbsRef}
            aria-label={ti("fileBreadcrumbsLabel")}
            className="ls-file-tab-header__path ls-file-breadcrumbs"
            title={activePath}
          >
            {collapsedBreadcrumbTarget ? (
              <span className="ls-file-breadcrumb-item ls-file-breadcrumb-item--ellipsis">
                <button
                  type="button"
                  className="ls-file-breadcrumb-seg ls-file-tab-header__dir"
                  aria-label={ti("openFolderInFiles", {
                    name: collapsedBreadcrumbLabel,
                  })}
                  title={ti("openFolderInFiles", {
                    name: collapsedBreadcrumbLabel,
                  })}
                  onClick={() =>
                    navigateBreadcrumbFolder(collapsedBreadcrumbTarget.fullPath)
                  }
                >
                  …
                </button>
                <span className="ls-file-breadcrumb-sep" aria-hidden="true">
                  /
                </span>
              </span>
            ) : null}
            {visibleBreadcrumbSegments.map((segment) => (
              <span
                key={segment.fullPath}
                className="ls-file-breadcrumb-item"
              >
                <button
                  type="button"
                  className="ls-file-breadcrumb-seg ls-file-tab-header__dir"
                  title={ti("openFolderInFiles", { name: segment.label })}
                  onClick={() => navigateBreadcrumbFolder(segment.fullPath)}
                >
                  {segment.label}
                </button>
                <span className="ls-file-breadcrumb-sep" aria-hidden="true">
                  /
                </span>
              </span>
            ))}
            <span className="ls-file-tab-header__base">{displayBasename}</span>
          </nav>
          <IconButton
            icon="copy"
            size="icon-sm"
            className="ls-file-tab-header__copy-path"
            label={t("desktop.menu.copyPath")}
            onClick={handleCopyActivePath}
          />
          {highlightRange ? (
            <button
              type="button"
              className="ls-file-tab-header__line"
              title={ti("jumpToLineAction")}
              onClick={() => {
                void handlePromptJumpToLine();
              }}
            >
              {highlightRange.end > highlightRange.start
                ? `:L${highlightRange.start}-${highlightRange.end}`
                : `:L${highlightRange.start}`}
            </button>
          ) : null}
          {loadedFile ? (
            <span className="ls-file-tab-header__size" data-tabular="">
              {formatByteSize(loadedFile.size)}
            </span>
          ) : null}
          {downloadPercent !== null ? (
            <Badge variant="tag" tone="waiting">
              {ti("downloadingProgress", { percent: downloadPercent })}
            </Badge>
          ) : isDirty ? (
            <Badge variant="tag" tone="waiting">
              {ti("unsavedBadge")}
            </Badge>
          ) : savedNotice ? (
            <Badge variant="tag" tone="ok">
              {ti("savedToast")}
            </Badge>
          ) : null}
        </div>

        <div className="ls-file-tab-header__actions">
          {loadedFile?.hasTextSource &&
          isPreviewTogglePath(loadedFile.path) &&
          !editing ? (
            <div
              className="inspector-segmented"
              role="group"
              aria-label={t("desktop.inspector.preview")}
            >
              <button
                type="button"
                className="inspector-segmented-btn"
                aria-pressed={markdownMode === "preview"}
                title={t("desktop.inspector.preview")}
                onClick={() => setMarkdownMode("preview")}
              >
                <span className="inspector-segmented-btn__icon" aria-hidden="true">
                  <DesktopIcon name="eye" size="xs" />
                </span>
                <span className="inspector-segmented-btn__label">
                  {t("desktop.inspector.preview")}
                </span>
              </button>
              <button
                type="button"
                className="inspector-segmented-btn"
                aria-pressed={markdownMode === "source"}
                title={t("desktop.inspector.source")}
                onClick={() => setMarkdownMode("source")}
              >
                <span className="inspector-segmented-btn__icon" aria-hidden="true">
                  <DesktopIcon name="code" size="xs" />
                </span>
                <span className="inspector-segmented-btn__label">
                  {t("desktop.inspector.source")}
                </span>
              </button>
            </div>
          ) : null}

          {loadedFile?.hasTextSource ? (
            editing ? (
              <>
                <Button
                  size="xs"
                  variant="primary"
                  shortcut="Mod+S"
                  tooltip={t("desktop.inspector.saveFile")}
                  loading={saving}
                  disabled={!isDirty}
                  onClick={() => {
                    void handleSaveFile();
                  }}
                >
                  {t("desktop.inspector.saveFile")}
                </Button>
                <Button
                  size="xs"
                  variant="ghost"
                  onClick={() => {
                    void (async () => {
                      if (await confirmDiscardIfDirty()) {
                        if (
                          editorTextareaRef.current &&
                          editorTextareaRef.current.scrollTop !==
                            initialEditorScrollTopRef.current
                        ) {
                          const nextTop = editorTextareaRef.current.scrollTop;
                          liveScrollTopRef.current = nextTop;
                          lastCommittedScrollTopRef.current = nextTop;
                          setSourceScrollTop(nextTop);
                        }
                        setDraftText(loadedFile.text);
                        setEditing(false);
                      }
                    })();
                  }}
                >
                  {ti("cancel")}
                </Button>
              </>
            ) : (
              <>
                <IconButton
                  icon="search"
                  size="icon-sm"
                  label={ti("findInFile")}
                  aria-pressed={findOpen}
                  onClick={() => {
                    if (findOpen) {
                      setFindOpen(false);
                    } else {
                      openInFileFind();
                    }
                  }}
                />
                {saveUnsupported ? null : (
                  <Button
                    size="xs"
                    variant="secondary"
                    leadingIcon="edit"
                    tooltip={ti("editFile")}
                    disabled={loadedFile.truncated}
                    disabledReason={
                      loadedFile.truncated ? ti("truncatedNote") : undefined
                    }
                    onClick={() => {
                      const currentScroll =
                        sourcePreRef.current?.scrollTop ?? liveScrollTopRef.current;
                      const topVisibleLine = Math.max(
                        1,
                        Math.floor(currentScroll / sourceLineHeightPx) + 1,
                      );
                      const bottomVisibleLine =
                        topVisibleLine +
                        Math.ceil(
                          Math.max(sourceViewportHeight, DEFAULT_VIEWPORT_HEIGHT_PX) /
                            sourceLineHeightPx,
                        );
                      const highlightVisible =
                        highlightRange !== null &&
                        highlightRange.start >= topVisibleLine &&
                        highlightRange.start <= bottomVisibleLine;
                      const targetLine = highlightVisible
                        ? highlightRange.start
                        : topVisibleLine;
                      pendingEditorTargetRef.current = {
                        line: targetLine,
                        scrollTop: currentScroll,
                      };
                      setFindOpen(false);
                      setDraftText(loadedFile.text);
                      setEditing(true);
                    }}
                  >
                    {ti("editFile")}
                  </Button>
                )}
                <CopyButton
                  value={() => loadedFile.text}
                  size="sm"
                  label={t("desktop.menu.copy")}
                />
              </>
            )
          ) : null}

          {downloadPercent !== null ? (
            <IconButton
              icon="close"
              size="icon-sm"
              label={ti("cancelDownload")}
              onClick={() => downloadAbortRef.current?.abort()}
            />
          ) : null}

          <IconButton
            icon="refresh"
            size="icon-sm"
            label={ti("reloadFile")}
            loading={fileLoading}
            disabled={!online}
            onClick={() => {
              void handleReload();
            }}
          />

          <Menu
            label={t("desktop.inspector.openIn")}
            trigger={
              <Button
                size="xs"
                variant="secondary"
                leadingIcon="external-link"
                trailingIcon="chevron-down"
                tooltip={t("desktop.inspector.openIn")}
              >
                {ti("openShort")}
              </Button>
            }
          >
            {loadedFile?.hasTextSource && !editing ? (
              <MenuItem
                icon="corner-down-left"
                onSelect={() => {
                  void handlePromptJumpToLine();
                }}
              >
                {ti("jumpToLineAction")}
              </MenuItem>
            ) : null}
            <MenuItem
              icon="download"
              disabled={!online}
              onSelect={() => {
                void handleDownload(activePath);
              }}
            >
              {t("desktop.inspector.download")}
            </MenuItem>
            <MenuItem
              icon="copy"
              onSelect={handleCopyActivePath}
            >
              {t("desktop.menu.copyPath")}
            </MenuItem>
            {openLocally ? (
              <>
                <MenuSeparator />
                <MenuItem
                  icon="code"
                  onSelect={() => {
                    void handleOpenExternal(activePath, "vscode");
                  }}
                >
                  {ti("openInVscode")}
                </MenuItem>
                <MenuItem
                  icon="code"
                  onSelect={() => {
                    void handleOpenExternal(activePath, "cursor");
                  }}
                >
                  {ti("openInCursor")}
                </MenuItem>
                <MenuItem
                  icon="code"
                  onSelect={() => {
                    void handleOpenExternal(activePath, "zed");
                  }}
                >
                  {ti("openInZed")}
                </MenuItem>
                {resolvedPlatform === "macos" && isElectronRuntime() ? (
                  <MenuItem
                    icon="code"
                    onSelect={() => {
                      void handleOpenExternal(activePath, "xcode");
                    }}
                  >
                    {ti("openInXcode")}
                  </MenuItem>
                ) : null}
                <MenuItem
                  icon="folder-open"
                  onSelect={() => {
                    void handleOpenExternal(activePath, "reveal");
                  }}
                >
                  {revealLabel}
                </MenuItem>
              </>
            ) : null}
            <MenuSeparator />
            <MenuItem
              icon="terminal"
              onSelect={() => {
                void handleOpenExternal(parentDirOfFile, "terminal");
              }}
            >
              {ti("openInTerminal")}
            </MenuItem>
            <MenuSeparator />
            <MenuItem
              icon="edit"
              disabled={!online || !connection || !canManageFiles}
              onSelect={() => {
                void handleRenameFile();
              }}
            >
              {ti("rename")}
            </MenuItem>
            <MenuItem
              icon="trash"
              destructive
              disabled={!online || !connection || !canManageFiles}
              onSelect={() => {
                void handleDeleteFile();
              }}
            >
              {ti("delete")}
            </MenuItem>
          </Menu>
        </div>
      </div>

      {findOpen && isSourceViewVisible ? (
        <div className="ls-file-find-bar" role="search">
          <input
            ref={findInputRef}
            type="search"
            className="ls-file-find-input"
            aria-label={ti("findInFile")}
            placeholder={ti("findInFilePlaceholder")}
            value={findQuery}
            onChange={(e) => {
              setFindQuery(e.target.value);
              setActiveFindIdx(0);
            }}
            onKeyDown={(e) => {
              if (isImeComposing(e)) return;
              if (e.key === "Enter") {
                e.preventDefault();
                stepFindMatch(e.shiftKey ? -1 : 1);
              } else if (e.key === "Escape") {
                e.preventDefault();
                e.stopPropagation();
                setFindOpen(false);
                sourcePreRef.current?.focus();
              }
            }}
          />
          <span className="ls-file-find-count" data-tabular="">
            {!findQuery.trim()
              ? ""
              : findMatches.length === 0
                ? ti("noMatches")
                : `${(((activeFindIdx % findMatches.length) + findMatches.length) % findMatches.length) + 1}/${findMatches.length}`}
          </span>
          <IconButton
            icon="chevron-up"
            size="icon-sm"
            label={ti("previousMatch")}
            disabled={findMatches.length === 0}
            onClick={() => stepFindMatch(-1)}
          />
          <IconButton
            icon="chevron-down"
            size="icon-sm"
            label={ti("nextMatch")}
            disabled={findMatches.length === 0}
            onClick={() => stepFindMatch(1)}
          />
          <IconButton
            icon="close"
            size="icon-sm"
            label={ti("cancel")}
            onClick={() => {
              setFindOpen(false);
              sourcePreRef.current?.focus();
            }}
          />
        </div>
      ) : null}

      <div className="ls-file-tab-body inspector-panel-fill">
        {showBlockingLoading ? (
          <EmptyState compact icon="spinner" title={ti("loading")} />
        ) : fileError ? (
          <EmptyState
            compact
            icon="alert-circle"
            title={displayRelPath}
            description={fileError}
            actions={
              <div className="ls-empty-state__button-row">
                {online ? (
                  <Button
                    size="sm"
                    variant="secondary"
                    leadingIcon="refresh"
                    onClick={() => discardDraftAndReload()}
                  >
                    {ti("reloadFile")}
                  </Button>
                ) : null}
                {alternatePath && computerKey ? (
                  <Button
                    size="sm"
                    variant="secondary"
                    leadingIcon="file-code"
                    onClick={() =>
                      openFileTabInInspector(computerKey, sessionId, alternatePath, {
                        openPanel: true,
                      })
                    }
                  >
                    {ti("openOtherFile", {
                      path: toRepoRelativePath(alternatePath, cwd),
                    })}
                  </Button>
                ) : null}
              </div>
            }
          />
        ) : !loadedFile ? (
          <EmptyState
            compact
            icon="file-code"
            title={ti("noFileSelectedTitle")}
            description={ti("noFileSelectedDesc")}
          />
        ) : showImagePreview && loadedFile.data ? (
          <div className="inspector-panel-scroll">
            {(() => {
              const imageSrc = `data:${loadedFile.mimeType ?? "image/png"};base64,${loadedFile.data}`;
              return (
                <div className="inspector-file-image-wrap">
                  <img
                    src={imageSrc}
                    alt={loadedFile.path}
                    className="inspector-file-image"
                    data-zoomable="true"
                    onClick={() => openLightbox(imageSrc, loadedFile.path)}
                  />
                  <span className="ls-image-hover-actions">
                    <button
                      type="button"
                      className="ls-copy-btn"
                      data-size="sm"
                      data-icon-only="true"
                      aria-label={t("desktop.inspector.preview")}
                      title={t("desktop.inspector.preview")}
                      onClick={(event) => {
                        event.stopPropagation();
                        openLightbox(imageSrc, loadedFile.path);
                      }}
                    >
                      <span className="ls-copy-btn__icon" aria-hidden="true">
                        <DesktopIcon name="zoom-in" size="sm" />
                      </span>
                    </button>
                    <CopyImageButton src={imageSrc} />
                    <button
                      type="button"
                      className="ls-copy-btn"
                      data-size="sm"
                      data-icon-only="true"
                      aria-label={t("desktop.inspector.download")}
                      title={t("desktop.inspector.download")}
                      onClick={(event) => {
                        event.stopPropagation();
                        void downloadImageFile(imageSrc, loadedFile.path);
                      }}
                    >
                      <span className="ls-copy-btn__icon" aria-hidden="true">
                        <DesktopIcon name="download" size="sm" />
                      </span>
                    </button>
                  </span>
                </div>
              );
            })()}
          </div>
        ) : loadedFile.kind === "binary" ? (
          <EmptyState
            icon="file"
            title={ti("binaryFileTitle")}
            description={
              downloadPercent !== null
                ? ti("downloadingProgress", { percent: downloadPercent })
                : formatByteSize(loadedFile.size)
            }
            actions={
              downloadPercent !== null ? (
                <Button
                  size="sm"
                  variant="secondary"
                  leadingIcon="close"
                  onClick={() => downloadAbortRef.current?.abort()}
                >
                  {ti("cancelDownload")}
                </Button>
              ) : (
                <Button
                  size="sm"
                  variant="primary"
                  leadingIcon="download"
                  onClick={() => {
                    void handleDownload(loadedFile.path);
                  }}
                >
                  {t("desktop.inspector.download")}
                </Button>
              )
            }
          />
        ) : editing ? (
          <textarea
            ref={editorTextareaRef}
            // Edit means "let me type": the caret is positioned at the active line as soon as the editor shows.
            autoFocus
            aria-label={loadedFile.path}
            className="inspector-editor-textarea"
            spellCheck={false}
            value={draftText}
            onChange={(e) => setDraftText(e.target.value)}
            onKeyDown={handleEditorKeyDown}
          />
        ) : html !== undefined ? (
          <><iframe sandbox="" title={t("desktop.inspector.preview")} referrerPolicy="no-referrer" srcDoc={html} className="ls-file-html-preview" />{loadMoreBanner}</>
        ) : isMermaidPath(loadedFile.path) && markdownMode === "preview" ? (
          <div className="inspector-markdown-body ls-markdown">
            {loadMoreBanner}
            <MermaidBlock
              code={loadedFile.text ?? ""}
              onOpenImage={(src, alt) => openLightbox(src, alt, true)}
            />
          </div>
        ) : isMarkdownPath(loadedFile.path) && markdownMode === "preview" ? (
          <div ref={markdownBodyRef} className="inspector-markdown-body ls-markdown">
            {loadMoreBanner}
            <ReactMarkdown
              remarkPlugins={previewMathPlugins ? previewMathPlugins.remarkPlugins : FILE_PREVIEW_REMARK_PLUGINS}
              rehypePlugins={previewMathPlugins ? previewMathPlugins.rehypePlugins : undefined}
              skipHtml
              urlTransform={safeMarkdownUrlTransform}
              components={{
                h1({ children }) {
                  return <h1 id={slugifyMarkdownHeading(extractNodePlainText(children))}>{children}</h1>;
                },
                h2({ children }) {
                  return <h2 id={slugifyMarkdownHeading(extractNodePlainText(children))}>{children}</h2>;
                },
                h3({ children }) {
                  return <h3 id={slugifyMarkdownHeading(extractNodePlainText(children))}>{children}</h3>;
                },
                h4({ children }) {
                  return <h4 id={slugifyMarkdownHeading(extractNodePlainText(children))}>{children}</h4>;
                },
                h5({ children }) {
                  return <h5 id={slugifyMarkdownHeading(extractNodePlainText(children))}>{children}</h5>;
                },
                h6({ children }) {
                  return <h6 id={slugifyMarkdownHeading(extractNodePlainText(children))}>{children}</h6>;
                },
                a(anchorProps) {
                  const safeHref = anchorProps.href ?? "";
                  const baseDir = parentOfPath(loadedFile.path) || cwd;
                  const fileTarget = resolveFileHrefTarget(safeHref, baseDir);
                  const headingFragment = extractNonLineHashFragment(safeHref);
                  const isSameDocHeading =
                    Boolean(headingFragment) &&
                    (safeHref.trim().startsWith("#") ||
                      (fileTarget !== null &&
                        !fileTarget.line &&
                        fileTarget.path === loadedFile.path));
                  return (
                    <a
                      href={safeHref}
                      title={
                        fileTarget && !isSameDocHeading
                          ? formatFileTargetTooltip(fileTarget, cwd)
                          : undefined
                      }
                      className={
                        fileTarget || isSameDocHeading || /^#L\d+/i.test(safeHref.trim())
                          ? "ls-md-file-link"
                          : undefined
                      }
                      onClick={(event) => {
                        event.preventDefault();
                        const localLineMatch = /^#L(\d+)(?:C\d+)?(?:-L?(\d+)(?:C\d+)?)?$/i.exec(
                          safeHref.trim(),
                        );
                        if (localLineMatch) {
                          const start = Number(localLineMatch[1]);
                          const end = localLineMatch[2] ? Number(localLineMatch[2]) : start;
                          setMarkdownMode("source");
                          setHighlightRange({
                            start: Math.min(start, end),
                            end: Math.max(start, end),
                          });
                          setAnchorJumpSeq((n) => n + 1);
                          triggerJumpFlash();
                          return;
                        }
                        if (isSameDocHeading && headingFragment) {
                          const slug = slugifyMarkdownHeading(headingFragment);
                          const container = markdownBodyRef.current;
                          const headings = container
                            ? Array.from(
                                container.querySelectorAll<HTMLElement>(
                                  "h1, h2, h3, h4, h5, h6",
                                ),
                              )
                            : [];
                          const hit =
                            headings.find(
                              (h) =>
                                h.id === headingFragment ||
                                h.id === slug ||
                                slugifyMarkdownHeading(h.textContent ?? "") === slug,
                            ) ?? null;
                          hit?.scrollIntoView({ block: "start" });
                          return;
                        }
                        if (fileTarget && computerKey) {
                          const spec =
                            fileTarget.line && fileTarget.line > 0
                              ? fileTarget.endLine &&
                                fileTarget.endLine > fileTarget.line
                                ? `${fileTarget.path}#L${fileTarget.line}-L${fileTarget.endLine}`
                                : `${fileTarget.path}#L${fileTarget.line}`
                              : fileTarget.path;
                          openFileTabInInspector(
                            computerKey,
                            sessionId,
                            spec,
                            { openPanel: true },
                          );
                          return;
                        }
                        if (/^(?:https?:|mailto:|tel:)/i.test(safeHref)) {
                          openExternalUrl(safeHref);
                        }
                      }}
                    >
                      {anchorProps.children}
                    </a>
                  );
                },
                table({ children }) {
                  return <MarkdownTable>{children}</MarkdownTable>;
                },
                img(imgProps) {
                  return (
                    <MarkdownImage
                      src={imgProps.src}
                      alt={imgProps.alt}
                      computerKey={computerKey}
                      connection={connection}
                      sessionId={sessionId}
                      cwd={parentOfPath(loadedFile.path) || cwd}
                      onOpenImage={(src, alt) => openLightbox(src, alt, true)}
                    />
                  );
                },
                pre({ children }) {
                  return <>{children}</>;
                },
                code(codeProps) {
                  const { className, children } = codeProps;
                  const langMatch = /language-([\w+-]+)/.exec(className ?? "");
                  const rawCode = String(children ?? "").replace(/\n$/, "");
                  if (langMatch || rawCode.includes("\n")) {
                    if (isMermaidLanguage(langMatch?.[1])) {
                      return (
                        <MermaidBlock
                          code={rawCode}
                          onOpenImage={(src, alt) => openLightbox(src, alt, true)}
                        />
                      );
                    }
                    return (
                      <HighlightedCodeBlock
                        code={rawCode}
                        language={langMatch?.[1]}
                      />
                    );
                  }
                  return <code className={className}>{children}</code>;
                },
              }}
            >
              {previewMarkdown ?? ""}
            </ReactMarkdown>
          </div>
        ) : (
          <>
            {loadMoreBanner}
            <pre
              ref={sourcePreRef}
              tabIndex={0}
              className="inspector-source-scroll"
              data-virtualized={isVirtualized ? "true" : undefined}
              onScroll={handleSourceScroll}
            >
              {isVirtualized && visibleWindow.startIdx > 0 ? (
                <div
                  aria-hidden="true"
                  style={{ height: visibleWindow.startIdx * sourceLineHeightPx }}
                />
              ) : null}
              {sourceLines
                .slice(visibleWindow.startIdx, visibleWindow.endIdx)
                .map((lineText, offset) => {
                  const idx = visibleWindow.startIdx + offset;
                  const lineNum = idx + 1;
                  const isHighlighted =
                    highlightRange !== null &&
                    lineNum >= highlightRange.start &&
                    lineNum <= highlightRange.end;
                  const lineTokens = highlightedTokens?.[idx];
                  const lineFindHits = matchesByLine.get(lineNum);
                  const isLongLine =
                    lineText.length > MAX_RENDERED_LINE_CHARS &&
                    !expandedLongLines.has(lineNum) &&
                    !lineFindHits;
                  const displayedText = isLongLine
                    ? lineText.slice(0, MAX_RENDERED_LINE_CHARS)
                    : lineText;
                  return (
                    <div
                      key={lineNum}
                      data-line-number={lineNum}
                      data-highlighted={isHighlighted ? "true" : undefined}
                      data-jump-flash={
                        isHighlighted && jumpFlashActive ? "true" : undefined
                      }
                      className="inspector-source-line"
                    >
                      <button
                        type="button"
                        className="inspector-source-ln"
                        onClick={(event) => {
                          if (event.shiftKey && highlightRange) {
                            setHighlightRange({
                              start: Math.min(highlightRange.start, lineNum),
                              end: Math.max(highlightRange.start, lineNum),
                            });
                          } else {
                            setHighlightRange({ start: lineNum, end: lineNum });
                          }
                        }}
                      >
                        {lineNum}
                      </button>
                      <span className="inspector-source-code">
                        {lineFindHits && lineFindHits.length > 0
                          ? (() => {
                              const parts: ReactNode[] = [];
                              let cursor = 0;
                              for (let hIdx = 0; hIdx < lineFindHits.length; hIdx += 1) {
                                const hit = lineFindHits[hIdx]!;
                                if (hit.col > cursor) {
                                  parts.push(lineText.slice(cursor, hit.col));
                                }
                                parts.push(
                                  <mark
                                    key={hIdx}
                                    className="ls-search-mark"
                                    data-active-match={hit.active ? "true" : undefined}
                                  >
                                    {lineText.slice(hit.col, hit.col + hit.length)}
                                  </mark>,
                                );
                                cursor = hit.col + hit.length;
                              }
                              if (cursor < lineText.length) {
                                parts.push(lineText.slice(cursor));
                              }
                              return parts;
                            })()
                          : !isLongLine && lineTokens && lineTokens.length > 0
                            ? lineTokens.map((tok, tIdx) =>
                                tok.color ? (
                                  <span
                                    key={tIdx}
                                    data-syntax-token=""
                                    style={{ color: tok.color }}
                                  >
                                    {tok.content}
                                  </span>
                                ) : (
                                  tok.content
                                ),
                              )
                            : displayedText || " "}
                        {isLongLine ? (
                          <button
                            type="button"
                            className="inspector-long-line-expand"
                            onClick={() =>
                              setExpandedLongLines((prev) => {
                                const next = new Set(prev);
                                next.add(lineNum);
                                return next;
                              })
                            }
                          >
                            …{" "}
                            {ti("expandLongLine", {
                              rest: formatByteSize(
                                lineText.length - MAX_RENDERED_LINE_CHARS,
                              ),
                            })}
                          </button>
                        ) : null}
                      </span>
                    </div>
                  );
                })}
              {isVirtualized && visibleWindow.endIdx < sourceLines.length ? (
                <div
                  aria-hidden="true"
                  style={{
                    height:
                      (sourceLines.length - visibleWindow.endIdx) *
                      sourceLineHeightPx,
                  }}
                />
              ) : null}
            </pre>
          </>
        )}
      </div>
      {quoteFloat && typeof document !== "undefined"
        ? createPortal(
            <div
              ref={quoteToolbarRef}
              className="ls-code-quote-float"
              role="toolbar"
              aria-label={ti("quoteToChat")}
              data-native-overlay="true"
              data-below={quoteFloat.below ? "true" : undefined}
              data-testid="code-quote-float"
              style={{
                left: Math.min(
                  Math.max(
                    quoteFloat.x,
                    quoteToolbarWidth / 2 + QUOTE_FLOAT_EDGE_PX,
                  ),
                  Math.max(
                    quoteToolbarWidth / 2 + QUOTE_FLOAT_EDGE_PX,
                    (document.documentElement.clientWidth || 1024) -
                      quoteToolbarWidth / 2 -
                      QUOTE_FLOAT_EDGE_PX,
                  ),
                ),
                top: quoteFloat.y,
              }}
              onPointerDown={(event) => event.preventDefault()}
            >
              <button
                type="button"
                className="ls-code-quote-float__btn"
                onClick={() =>
                  pushCodeQuoteToComposer(
                    quoteFloat.text,
                    quoteFloat.startLine,
                    quoteFloat.endLine,
                  )
                }
              >
                <DesktopIcon name="quote" size="xs" />
                <span>{ti("quoteToChat")}</span>
              </button>
            </div>,
            document.body,
          )
        : null}
      <ImageLightboxDialog
        image={lightboxState?.image ?? null}
        gallery={lightboxState?.gallery}
        onSelectImage={(next) =>
          setLightboxState((prev) =>
            prev ? { ...prev, image: next } : { image: next, gallery: [next] },
          )
        }
        onClose={() => setLightboxState(null)}
      />
    </div>
  );
}
