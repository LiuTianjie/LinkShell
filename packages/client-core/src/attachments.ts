import type { AgentCapabilities, ContentBlock, MethodParams, MethodResult } from "@linkshell/wire";
import type { Locale } from "./i18n.js";
import { userMessageText } from "./user-message.js";

/**
 * Maximum single attachment size (20 MiB) to stay safely below the Host's 32 MiB and
 * Gateway's 48 MiB encrypted/base64 frame ceilings.
 */
export const MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024;
/** Maximum inline payload size (5 MiB) for image/audio/text blocks embedded directly in prompts. */
export const MAX_INLINE_BYTES = 5 * 1024 * 1024;
/** Chunk size in raw bytes (3 MiB -> exact 4 MiB base64 without mid-stream padding). */
export const UPLOAD_CHUNK_RAW_BYTES = 3 * 1024 * 1024;
const UPLOAD_CHUNK_BASE64_CHARS = (UPLOAD_CHUNK_RAW_BYTES / 3) * 4;
/** Relay round trips for a 20 MiB file need more than the default 30 s RPC timeout. */
export const UPLOAD_TIMEOUT_MS = 180_000;

const NATIVE_IMAGE = /^image\/(png|jpe?g|webp|gif)$/i;
const TEXT_TYPE =
  /^text\/|^application\/(json|xml|javascript|x-sh|x-yaml|yaml|toml|x-httpd-php|sql)\b|\+(json|xml)$/i;

export type AttachmentRoute = "image" | "audio" | "resource" | "upload" | "resource_link";

export interface ComposerAttachmentInput {
  id: string;
  name: string;
  mimeType: string;
  size: number;
  /** True when the bytes are valid NUL-free UTF-8 text eligible for inline `resource` blocks. */
  isText?: boolean;
  /** Already uploaded host path (skips `fs.upload` on retries or restored queued links). */
  uploadedPath?: string;
  readBase64(): Promise<string>;
  readText?(): Promise<string>;
}

export interface PastedTextSegment {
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
 */
export function isUtf8TextBytes(bytes: Uint8Array, maxBytes = MAX_INLINE_BYTES): boolean {
  if (bytes.byteLength > maxBytes) return false;
  for (let i = 0; i < bytes.byteLength; i += 1) {
    if (bytes[i] === 0) return false;
  }
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    return true;
  } catch {
    return false;
  }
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

export function attachmentsNeedUpload(
  attachments: readonly Pick<ComposerAttachmentInput, "mimeType" | "size" | "isText" | "uploadedPath">[],
  capabilities?: AgentCapabilities,
): boolean {
  return attachments.some((item) => routeAttachment(item, capabilities) === "upload");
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
  const { dir, name, callUpload, timeoutMs = UPLOAD_TIMEOUT_MS } = options;
  const clean = options.base64.replace(/\s+/g, "");
  if (clean.length <= UPLOAD_CHUNK_BASE64_CHARS) {
    return callUpload({ dir, name, data: clean }, timeoutMs);
  }
  let appendPath: string | undefined;
  let offset = 0;
  let lastResult: MethodResult<"fs.upload"> | undefined;
  for (let start = 0; start < clean.length; start += UPLOAD_CHUNK_BASE64_CHARS) {
    const slice = clean.slice(start, start + UPLOAD_CHUNK_BASE64_CHARS);
    lastResult = await callUpload(
      appendPath === undefined
        ? { dir, name, data: slice }
        : { dir, name, data: slice, appendPath, offset },
      timeoutMs,
    );
    appendPath = lastResult.path;
    offset = lastResult.size;
  }
  return lastResult!;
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
  for (const item of attachments) {
    const route = routeAttachment(item, capabilities);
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
        const base64 = await item.readBase64();
        const uploaded = await uploadAttachmentBase64({
          dir: uploadDir,
          name: item.name,
          base64,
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
