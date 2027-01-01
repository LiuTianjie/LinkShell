import type { AgentCapabilities, ContentBlock, MethodParams, MethodResult } from "@linkshell/wire";
import type { Locale } from "./i18n.js";
import { userMessageText } from "./user-message.js";

/** Chunking keeps RPC frames small. Bound the full attachment held in client memory. */
export const MAX_ATTACHMENT_BYTES = 50 * 1024 * 1024;
/** Maximum inline payload size (5 MiB) for image/audio/text blocks embedded directly in prompts. */
export const MAX_INLINE_BYTES = 5 * 1024 * 1024;
/** Chunk size in raw bytes (3 MiB -> exact 4 MiB base64 without mid-stream padding). */
export const UPLOAD_CHUNK_RAW_BYTES = 3 * 1024 * 1024;
const UPLOAD_CHUNK_BASE64_CHARS = (UPLOAD_CHUNK_RAW_BYTES / 3) * 4;
/** Relay round trips for large files need more than the default 30 s RPC timeout. */
export const UPLOAD_TIMEOUT_MS = 180_000;

const NATIVE_IMAGE = /^image\/(png|jpe?g|webp|gif)$/i;
const TEXT_TYPE =
  /^text\/|^application\/(json|xml|javascript|x-sh|x-yaml|yaml|toml|x-httpd-php|sql)\b|\+(json|xml)$/i;

type AttachmentRoute = "image" | "audio" | "resource" | "upload" | "resource_link";

export interface ComposerAttachmentInput {
  id: string;
  name: string;
  mimeType: string;
  size: number;
  /** True when the bytes are valid NUL-free UTF-8 text eligible for inline `resource` blocks. */
  isText?: boolean;
  /** Already uploaded host path (skips `fs.upload` on retries or restored queued links). */
  uploadedPath?: string;
  /** A file-backed draft can yield one encoded chunk per acknowledged write. */
  readChunks?(): Iterable<string> | AsyncIterable<string>;
  readBase64(): Promise<string>;
  readText?(): Promise<string>;
}

interface PastedTextSegment {
  id: string;
  text: string;
}

export type UploadCall = (
  params: MethodParams<"fs.upload">,
  timeoutMs?: number,
) => Promise<MethodResult<"fs.upload">>;

export type RestoredAttachment =
  | { kind: "image"; name: string; mimeType: string; data: string }
  | { kind: "audio"; name: string; mimeType: string; data: string }
  | { kind: "resource"; uri: string; name: string; mimeType: string; text?: string; blob?: string }
  | { kind: "resource_link"; uri: string; name: string; mimeType?: string };

/**
 * Decides whether raw file bytes are UTF-8 text rather than binary.
 * Platform registries often omit MIME types (e.g. `.md`/`.py`) or misclassify `.ts` as video.
 * Implemented as a pure-JS RFC 3629 UTF-8 byte validator so it works identically on React Native
 * Hermes where `new TextDecoder("utf-8", { fatal: true })` may be unavailable or throw `RangeError`.
 */
export function isUtf8TextBytes(bytes: Uint8Array, maxBytes = MAX_INLINE_BYTES): boolean {
  const len = bytes.byteLength;
  if (len > maxBytes) return false;
  let i = 0;
  while (i < len) {
    const b0 = bytes[i]!;
    if (b0 <= 0x7f) {
      if (b0 === 0) return false;
      i += 1;
    } else if (b0 >= 0xc2 && b0 <= 0xdf) {
      if (i + 1 >= len) return false;
      const b1 = bytes[i + 1]!;
      if (b1 < 0x80 || b1 > 0xbf) return false;
      i += 2;
    } else if (b0 === 0xe0) {
      if (i + 2 >= len) return false;
      const b1 = bytes[i + 1]!;
      const b2 = bytes[i + 2]!;
      if (b1 < 0xa0 || b1 > 0xbf || b2 < 0x80 || b2 > 0xbf) return false;
      i += 3;
    } else if ((b0 >= 0xe1 && b0 <= 0xec) || (b0 >= 0xee && b0 <= 0xef)) {
      if (i + 2 >= len) return false;
      const b1 = bytes[i + 1]!;
      const b2 = bytes[i + 2]!;
      if (b1 < 0x80 || b1 > 0xbf || b2 < 0x80 || b2 > 0xbf) return false;
      i += 3;
    } else if (b0 === 0xed) {
      if (i + 2 >= len) return false;
      const b1 = bytes[i + 1]!;
      const b2 = bytes[i + 2]!;
      // Reject UTF-16 surrogates U+D800–U+DFFF (0xED 0xA0..0xBF).
      if (b1 < 0x80 || b1 > 0x9f || b2 < 0x80 || b2 > 0xbf) return false;
      i += 3;
    } else if (b0 === 0xf0) {
      if (i + 3 >= len) return false;
      const b1 = bytes[i + 1]!;
      const b2 = bytes[i + 2]!;
      const b3 = bytes[i + 3]!;
      if (b1 < 0x90 || b1 > 0xbf || b2 < 0x80 || b2 > 0xbf || b3 < 0x80 || b3 > 0xbf) return false;
      i += 4;
    } else if (b0 >= 0xf1 && b0 <= 0xf3) {
      if (i + 3 >= len) return false;
      const b1 = bytes[i + 1]!;
      const b2 = bytes[i + 2]!;
      const b3 = bytes[i + 3]!;
      if (b1 < 0x80 || b1 > 0xbf || b2 < 0x80 || b2 > 0xbf || b3 < 0x80 || b3 > 0xbf) return false;
      i += 4;
    } else if (b0 === 0xf4) {
      if (i + 3 >= len) return false;
      const b1 = bytes[i + 1]!;
      const b2 = bytes[i + 2]!;
      const b3 = bytes[i + 3]!;
      // Reject code points above U+10FFFF (0xF4 0x90..0xBF).
      if (b1 < 0x80 || b1 > 0x8f || b2 < 0x80 || b2 > 0xbf || b3 < 0x80 || b3 > 0xbf) return false;
      i += 4;
    } else {
      return false;
    }
  }
  return true;
}

export function validateAttachmentSize(
  file: { name: string; size: number },
  locale: Locale = "zh",
  maxBytes = MAX_ATTACHMENT_BYTES,
): void {
  if (file.size <= maxBytes) return;
  const limitMb = Math.round(maxBytes / (1024 * 1024));
  if (locale === "en") {
    throw new Error(`File "${file.name}" exceeds the ${limitMb} MB size limit`);
  }
  if (locale === "ja") {
    throw new Error(`ファイル「${file.name}」は ${limitMb} MB の上限を超えています`);
  }
  throw new Error(`文件「${file.name}」超过 ${limitMb} MB 大小上限`);
}

/**
 * Canonical cross-surface attachment routing rule:
 * - Already uploaded -> `resource_link`
 * - Native vision image (<= 5 MiB) when agent supports images -> inline `image`
 * - Audio (<= 5 MiB) when agent supports audio -> inline `audio`
 * - UTF-8 text (<= 5 MiB) when agent supports embeddedContext -> inline `resource` (text only)
 * - Everything else (PDFs, binaries, oversized files, unsupported vision/audio) -> `fs.upload` -> `resource_link`
 *   so adapters like Claude Code never silently drop embedded binary blobs.
 */
export function routeAttachment(
  item: Pick<ComposerAttachmentInput, "mimeType" | "size" | "isText" | "uploadedPath">,
  capabilities?: AgentCapabilities,
): AttachmentRoute {
  if (item.uploadedPath) return "resource_link";
  if (NATIVE_IMAGE.test(item.mimeType) && capabilities?.images && item.size <= MAX_INLINE_BYTES) {
    return "image";
  }
  if (/^audio\//i.test(item.mimeType) && capabilities?.audio && item.size <= MAX_INLINE_BYTES) {
    return "audio";
  }
  if (capabilities?.embeddedContext && item.isText && item.size <= MAX_INLINE_BYTES) {
    return "resource";
  }
  return "upload";
}

type AttachmentMetadata = Pick<ComposerAttachmentInput, "mimeType" | "size" | "isText" | "uploadedPath">;

// Several individually inlineable photos can exceed the combined message limit.
// Use the same plan before choosing a worktree and when sending the actual message.
function attachmentRoutes(attachments: readonly AttachmentMetadata[], capabilities?: AgentCapabilities) {
  let remaining = MAX_INLINE_BYTES;
  return attachments.map((item): AttachmentRoute => {
    const route = routeAttachment(item, capabilities);
    if (route === "upload" || route === "resource_link") return route;
    if (item.size > remaining) return "upload";
    remaining -= item.size;
    return route;
  });
}

export function attachmentsNeedUpload(attachments: readonly AttachmentMetadata[], capabilities?: AgentCapabilities): boolean {
  return attachmentRoutes(attachments, capabilities).includes("upload");
}

/**
 * Uploads base64 file content via `fs.upload`, chunking automatically when larger than 3 MiB raw
 * so relay/host frame caps are respected on both Mobile and Desktop.
 */
export async function uploadAttachmentBase64(options: {
  dir: string;
  name: string;
  base64: string;
  callUpload: UploadCall;
  timeoutMs?: number;
}): Promise<MethodResult<"fs.upload">> {
  const clean = options.base64.replace(/\s+/g, "");
  function* chunks() {
    for (let start = 0; start < clean.length; start += UPLOAD_CHUNK_BASE64_CHARS) {
      yield clean.slice(start, start + UPLOAD_CHUNK_BASE64_CHARS);
    }
  }
  return uploadAttachmentChunks({ ...options, chunks: chunks() });
}

export async function uploadAttachmentChunks({
  dir, name, callUpload, chunks, timeoutMs = UPLOAD_TIMEOUT_MS,
}: {
  dir: string;
  name: string;
  callUpload: UploadCall;
  chunks: Iterable<string> | AsyncIterable<string>;
  timeoutMs?: number;
}): Promise<MethodResult<"fs.upload">> {
  let result: MethodResult<"fs.upload"> | undefined;
  for await (const data of chunks) {
    result = await callUpload({
      dir, name, data,
      ...(result ? { appendPath: result.path, offset: result.size } : {}),
    }, timeoutMs);
  }
  return result ?? callUpload({ dir, name, data: "" }, timeoutMs);
}

function missingUploadDirMessage(name: string, locale: Locale): string {
  if (locale === "en") return `Cannot upload "${name}": missing session directory`;
  if (locale === "ja") return `「${name}」をアップロードできません：セッションディレクトリが不明です`;
  return `无法上传「${name}」：缺少会话目录`;
}

/**
 * Builds canonical `ContentBlock[]` for `sessions.prompt` and `sessions.create`.
 * Caches uploaded host paths by attachment `id` in `uploadCache` so retries never duplicate files on disk.
 */
export async function buildPromptContentBlocks(options: {
  text: string;
  pastedBlocks?: readonly PastedTextSegment[];
  attachments: readonly ComposerAttachmentInput[];
  capabilities?: AgentCapabilities;
  uploadDir?: string;
  uploadCache?: Map<string, string>;
  callUpload?: UploadCall;
  locale?: Locale;
  textOrder?: "text-first" | "attachments-first";
}): Promise<ContentBlock[]> {
  const {
    text,
    pastedBlocks = [],
    attachments,
    capabilities,
    uploadDir,
    uploadCache,
    callUpload,
    locale = "zh",
    textOrder = "text-first",
  } = options;

  const textBlocks: ContentBlock[] = [];
  const trimmed = text.trim();
  if (trimmed) textBlocks.push({ type: "text", text: trimmed });
  for (const pasted of pastedBlocks) {
    if (pasted.text.trim()) textBlocks.push({ type: "text", text: pasted.text });
  }

  const attachmentBlocks: ContentBlock[] = [];
  const routes = attachmentRoutes(attachments, capabilities);
  for (const [index, item] of attachments.entries()) {
    const route = routes[index]!;
    if (route === "resource_link") {
      attachmentBlocks.push({
        type: "resource_link",
        uri: item.uploadedPath!,
        name: item.name,
        ...(item.mimeType ? { mimeType: item.mimeType } : {}),
      });
      continue;
    }
    if (route === "upload") {
      let path = uploadCache?.get(item.id);
      if (!path) {
        if (!callUpload || !uploadDir) {
          throw new Error(missingUploadDirMessage(item.name, locale));
        }
        const options = { dir: uploadDir, name: item.name, callUpload };
        const uploaded = item.readChunks
          ? await uploadAttachmentChunks({ ...options, chunks: item.readChunks() })
          : await uploadAttachmentBase64({ ...options, base64: await item.readBase64() });
        path = uploaded.path;
        uploadCache?.set(item.id, path);
      }
      attachmentBlocks.push({
        type: "resource_link",
        uri: path,
        name: item.name,
        ...(item.mimeType ? { mimeType: item.mimeType } : {}),
      });
      continue;
    }
    if (route === "image" || route === "audio") {
      attachmentBlocks.push({
        type: route,
        mimeType: item.mimeType,
        data: await item.readBase64(),
      });
      continue;
    }
    const inlineText = item.readText ? await item.readText() : undefined;
    if (inlineText !== undefined) {
      attachmentBlocks.push({
        type: "resource",
        resource: {
          uri: `attachment:${encodeURIComponent(item.name)}`,
          mimeType: TEXT_TYPE.test(item.mimeType) ? item.mimeType : "text/plain",
          text: inlineText,
        },
      });
    } else {
      // Fallback when caller marked isText without providing readText: upload instead of dropping.
      let path = uploadCache?.get(item.id);
      if (!path) {
        if (!callUpload || !uploadDir) {
          throw new Error(missingUploadDirMessage(item.name, locale));
        }
        const uploaded = await uploadAttachmentBase64({
          dir: uploadDir,
          name: item.name,
          base64: await item.readBase64(),
          callUpload,
        });
        path = uploaded.path;
        uploadCache?.set(item.id, path);
      }
      attachmentBlocks.push({
        type: "resource_link",
        uri: path,
        name: item.name,
        ...(item.mimeType ? { mimeType: item.mimeType } : {}),
      });
    }
  }

  return textOrder === "attachments-first"
    ? [...attachmentBlocks, ...textBlocks]
    : [...textBlocks, ...attachmentBlocks];
}

function decodeAttachmentName(uri: string): string {
  const stripped = uri.replace(/^attachment:/, "");
  try {
    return decodeURIComponent(stripped);
  } catch {
    return stripped;
  }
}

function basenameFromUri(uri: string): string {
  const cleaned = uri.replace(/[\\/]+$/, "");
  const parts = cleaned.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] ?? uri;
}

/**
 * Restores composer text and ALL non-text attachment block types (`image`, `audio`, `resource`, `resource_link`)
 * when taking a queued message back into the composer for editing.
 */
export function restoreDraftFromBlocks(blocks: readonly ContentBlock[]): {
  text: string;
  attachments: RestoredAttachment[];
} {
  const text = userMessageText([...blocks]);
  const attachments: RestoredAttachment[] = [];
  let imageIndex = 0;
  let audioIndex = 0;
  for (const block of blocks) {
    if (block.type === "image" && block.data) {
      imageIndex += 1;
      const mimeType = block.mimeType || "image/png";
      const ext = mimeType.split("/")[1]?.replace("jpeg", "jpg") ?? "png";
      attachments.push({
        kind: "image",
        name: `image-${imageIndex}.${ext}`,
        mimeType,
        data: block.data,
      });
    } else if (block.type === "audio" && block.data) {
      audioIndex += 1;
      const mimeType = block.mimeType || "audio/mpeg";
      const ext = mimeType.split("/")[1] ?? "bin";
      attachments.push({
        kind: "audio",
        name: `audio-${audioIndex}.${ext}`,
        mimeType,
        data: block.data,
      });
    } else if (block.type === "resource") {
      attachments.push({
        kind: "resource",
        uri: block.resource.uri,
        name: decodeAttachmentName(block.resource.uri),
        mimeType: block.resource.mimeType ?? "application/octet-stream",
        ...(block.resource.text !== undefined ? { text: block.resource.text } : {}),
        ...(block.resource.blob !== undefined ? { blob: block.resource.blob } : {}),
      });
    } else if (block.type === "resource_link") {
      attachments.push({
        kind: "resource_link",
        uri: block.uri,
        name: block.name || basenameFromUri(block.uri),
        ...(block.mimeType ? { mimeType: block.mimeType } : {}),
      });
    }
  }
  return { text, attachments };
}
