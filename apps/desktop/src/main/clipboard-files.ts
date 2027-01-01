import { open } from "node:fs/promises";
import { readFileSync, statSync, type Stats } from "node:fs";
import { basename, extname, isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";
import { desktopError } from "./errors.js";
import {
  parseMacNsFilenamesPlist,
  parseWindowsDropFiles,
  parseWindowsFileNameW,
} from "./fusion/clipboard.js";
import type { DesktopClipboardFile } from "./ipc-contract.js";

/** Matches `@linkshell/client-core`'s `MAX_ATTACHMENT_BYTES` (50 MiB). */
export const MAX_LOCAL_CLIPBOARD_FILE_BYTES = 50 * 1024 * 1024;
const MAX_AUTHORIZED_CLIPBOARD_PATHS = 256;

const MIME_BY_EXT: Record<string, string> = {
  // Images
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".svg": "image/svg+xml",
  ".bmp": "image/bmp",
  ".heic": "image/heic",
  ".heif": "image/heif",
  ".avif": "image/avif",
  ".ico": "image/x-icon",
  ".tif": "image/tiff",
  ".tiff": "image/tiff",
  // Audio
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".m4a": "audio/mp4",
  ".aac": "audio/aac",
  ".ogg": "audio/ogg",
  ".flac": "audio/flac",
  ".webm": "audio/webm",
  // Video
  ".mp4": "video/mp4",
  ".mov": "video/quicktime",
  ".mkv": "video/x-matroska",
  // Documents & archives
  ".pdf": "application/pdf",
  ".zip": "application/zip",
  ".gz": "application/gzip",
  ".tgz": "application/gzip",
  ".tar": "application/x-tar",
  ".doc": "application/msword",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".xls": "application/vnd.ms-excel",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".ppt": "application/vnd.ms-powerpoint",
  ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  // Text & code
  ".txt": "text/plain",
  ".log": "text/plain",
  ".env": "text/plain",
  ".md": "text/markdown",
  ".mdx": "text/markdown",
  ".json": "application/json",
  ".jsonc": "application/json",
  ".yaml": "application/yaml",
  ".yml": "application/yaml",
  ".toml": "application/toml",
  ".xml": "application/xml",
  ".html": "text/html",
  ".htm": "text/html",
  ".css": "text/css",
  ".scss": "text/css",
  ".less": "text/css",
  ".csv": "text/csv",
  ".js": "text/javascript",
  ".mjs": "text/javascript",
  ".cjs": "text/javascript",
  ".jsx": "text/javascript",
  ".ts": "text/typescript",
  ".mts": "text/typescript",
  ".cts": "text/typescript",
  ".tsx": "text/typescript",
  ".py": "text/x-python",
  ".rs": "text/x-rust",
  ".go": "text/x-go",
  ".java": "text/x-java",
  ".swift": "text/x-swift",
  ".c": "text/x-c",
  ".h": "text/x-c",
  ".cc": "text/x-c++",
  ".cpp": "text/x-c++",
  ".hpp": "text/x-c++",
  ".sh": "application/x-sh",
  ".zsh": "application/x-sh",
  ".bash": "application/x-sh",
  ".sql": "application/sql",
};

export function inferMimeTypeFromPath(filePath: string): string {
  const ext = extname(filePath).toLowerCase();
  return MIME_BY_EXT[ext] ?? "application/octet-stream";
}

export function parseClipboardFileUrls(raw: string): string[] {
  const resolved: string[] = [];
  const cleaned = raw.replace(/\0/g, "");
  for (const line of cleaned.split(/\r?\n/).map((part) => part.trim())) {
    if (!line || line.startsWith("#") || !line.startsWith("file://")) continue;
    try {
      const converted = fileURLToPath(line);
      if (converted) resolved.push(converted);
    } catch {
      // Ignore malformed or macOS file-reference URLs (`file:///.file/id=...`).
    }
  }
  return resolved;
}

export interface OsClipboardReader {
  platform: NodeJS.Platform;
  readFormat(format: string): Promise<Buffer | undefined>;
  readUriList(): Promise<string | undefined>;
}

/**
 * Extracts copied file/folder paths from the OS pasteboard (macOS Finder, Windows Explorer,
 * Linux file managers). Returns an empty array when the clipboard holds plain text or pixels only.
 */
export async function extractClipboardFilePaths(reader: OsClipboardReader): Promise<string[]> {
  try {
    if (reader.platform === "darwin") {
      const plistBuf = await reader.readFormat("NSFilenamesPboardType");
      if (plistBuf && plistBuf.length > 0) {
        const fromPlist = parseMacNsFilenamesPlist(plistBuf);
        if (fromPlist.length > 0) return fromPlist;
      }
      const urlBuf = await reader.readFormat("public.file-url");
      if (urlBuf && urlBuf.length > 0) {
        const resolved = parseClipboardFileUrls(urlBuf.toString("utf8"));
        if (resolved.length > 0) return resolved;
      }
    } else if (reader.platform === "win32") {
      const hdrop = await reader.readFormat("CF_HDROP");
      if (hdrop && hdrop.length > 0) {
        const fromDrop = parseWindowsDropFiles(hdrop);
        if (fromDrop.length > 0) return fromDrop;
      }
      const fileNameW = await reader.readFormat("FileNameW");
      if (fileNameW && fileNameW.length > 0) {
        const fromWide = parseWindowsFileNameW(fileNameW);
        if (fromWide.length > 0) return fromWide;
      }
    }
    const uriList = await reader.readUriList();
    if (uriList) {
      const resolved = parseClipboardFileUrls(uriList);
      if (resolved.length > 0) return resolved;
    }
  } catch {
    // Clipboard reads can transiently fail while held by another process.
  }
  return [];
}

/**
 * Tracks local paths explicitly returned by `readClipboardFiles` so the untrusted renderer can
 * only request bytes (`readLocalFileBytes`) for files the user actually pasted from the OS clipboard.
 */
export class ClipboardFileRegistry {
  private readonly authorized = new Set<string>();

  inspectPaths(paths: readonly string[]): DesktopClipboardFile[] {
    const seen = new Set<string>();
    const files: DesktopClipboardFile[] = [];
    for (const raw of paths) {
      if (typeof raw !== "string") continue;
      const trimmed = raw.trim();
      if (!trimmed || !isAbsolute(trimmed) || seen.has(trimmed)) continue;
      seen.add(trimmed);
      let info;
      try {
        info = statSync(trimmed);
      } catch {
        continue;
      }
      const isDir = info.isDirectory();
      if (!isDir && !info.isFile()) continue;
      const name = basename(trimmed) || trimmed;
      files.push({
        path: trimmed,
        name,
        size: isDir ? 0 : info.size,
        mimeType: isDir ? "inode/directory" : inferMimeTypeFromPath(trimmed),
        isDir,
      });
      if (!isDir) {
        this.authorize(trimmed);
      }
    }
    return files;
  }

  async readAuthorizedChunk(path: unknown, range: unknown) {
    if (typeof path !== "string" || !this.authorized.has(path)) throw desktopError("untrusted", "来源不受信任");
    if (!range || typeof range !== "object") throw desktopError("unsupported", "不支持的操作");
    const { offset, length, size, revision } = range as Record<string, unknown>;
    if (typeof offset !== "number" || typeof length !== "number" || typeof size !== "number" ||
        !Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(length) || length < 1 ||
        length > 3 * 1024 * 1024 || !Number.isSafeInteger(size) || offset + length > size) {
      throw desktopError("requestTooLarge", "请求内容过长");
    }
    const handle = await open(path, "r").catch(() => { throw desktopError("pathGone", "这个位置已经不在了"); });
    try {
      const info = await handle.stat();
      const revisionOf = (s: Stats) => `${s.dev}:${s.ino}:${s.size}:${s.mtimeMs}:${s.ctimeMs}`;
      const current = revisionOf(info);
      if (!info.isFile() || info.size !== size || (offset !== 0 && revision !== current)) {
        throw desktopError("attachmentChanged", "文件已变更，请重新选择");
      }
      const bytes = Buffer.alloc(length);
      const { bytesRead } = await handle.read(bytes, 0, length, offset);
      if (bytesRead !== length || revisionOf(await handle.stat()) !== current) {
        throw desktopError("attachmentChanged", "文件已变更，请重新选择");
      }
      return { name: basename(path), mimeType: inferMimeTypeFromPath(path), size, revision: current, base64: bytes.toString("base64") };
    } finally {
      await handle.close();
    }
  }

  readAuthorizedBytes(
    rawPath: unknown,
    maxBytes = MAX_LOCAL_CLIPBOARD_FILE_BYTES,
  ): { name: string; mimeType: string; size: number; base64: string } {
    const filePath = typeof rawPath === "string" ? rawPath : "";
    if (!filePath || !this.authorized.has(filePath)) {
      throw desktopError("untrusted", "来源不受信任");
    }
    let info;
    try {
      info = statSync(filePath);
    } catch {
      throw desktopError("pathGone", "这个位置已经不在了");
    }
    if (!info.isFile()) {
      throw desktopError("unsupported", "不支持的操作");
    }
    if (info.size > maxBytes) {
      throw desktopError("requestTooLarge", "请求内容过长");
    }
    const bytes = readFileSync(filePath);
    if (bytes.byteLength > maxBytes) {
      throw desktopError("requestTooLarge", "请求内容过长");
    }
    return {
      name: basename(filePath) || filePath,
      mimeType: inferMimeTypeFromPath(filePath),
      size: bytes.byteLength,
      base64: bytes.toString("base64"),
    };
  }

  private authorize(filePath: string): void {
    // Refresh insertion order for FIFO eviction when the registry reaches its bound.
    this.authorized.delete(filePath);
    this.authorized.add(filePath);
    while (this.authorized.size > MAX_AUTHORIZED_CLIPBOARD_PATHS) {
      const oldest = this.authorized.values().next().value;
      if (oldest === undefined) break;
      this.authorized.delete(oldest);
    }
  }
}
