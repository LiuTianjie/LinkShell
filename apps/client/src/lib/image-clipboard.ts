import { Buffer } from "buffer";
import * as Clipboard from "expo-clipboard";
import { randomUUID } from "expo-crypto";
import { Directory, File, Paths } from "expo-file-system";
import { Asset, requestPermissionsAsync } from "expo-media-library";
import * as Sharing from "expo-sharing";
import { imageMimeType, sniffImageType } from "./image-type";

const MAX_REMOTE_IMAGE_BYTES = 25 * 1024 * 1024;

export interface ImagePayload {
  base64: string;
  mimeType: string;
}

/** Extracts MIME type and raw base64 bytes (without data: prefix) from a data: URI. */
export function parseDataImageUri(uri: string): ImagePayload | null {
  if (!uri.startsWith("data:")) return null;
  const comma = uri.indexOf(",");
  if (comma === -1) return null;
  const header = uri.slice(5, comma);
  const rawMime = header.split(";")[0]?.trim().toLowerCase() || "image/png";
  const payload = uri.slice(comma + 1);
  if (/;base64/i.test(header)) {
    const base64 = payload.replace(/\s+/g, "");
    if (!base64) return null;
    const mimeType = rawMime === "image/*" ? (sniffImageType(base64) ?? "image/png") : rawMime;
    return { base64, mimeType };
  }
  const decoded = decodeURIComponent(payload);
  return {
    base64: Buffer.from(decoded, "utf8").toString("base64"),
    mimeType: rawMime,
  };
}

export function imageExtensionForMime(mimeType: string): string {
  const lower = mimeType.toLowerCase();
  if (lower.includes("png")) return "png";
  if (lower.includes("jpeg") || lower.includes("jpg")) return "jpg";
  if (lower.includes("webp")) return "webp";
  if (lower.includes("gif")) return "gif";
  if (lower.includes("heic") || lower.includes("heif")) return "heic";
  if (lower.includes("svg")) return "svg";
  if (lower.includes("bmp")) return "bmp";
  return "png";
}

/** Resolves a displayable image URI (`data:`, `file://`, or `http(s)://`) to raw base64 + MIME type. */
export async function resolveImagePayload(
  uri: string,
  fallbackMimeType?: string,
): Promise<ImagePayload> {
  const trimmed = uri.trim();
  if (!trimmed) throw new Error("图片尚未加载完成");

  const parsedData = parseDataImageUri(trimmed);
  if (parsedData) {
    const mimeType =
      parsedData.mimeType === "image/*" || parsedData.mimeType === "application/octet-stream"
        ? imageMimeType(parsedData.base64, fallbackMimeType)
        : parsedData.mimeType;
    return { base64: parsedData.base64, mimeType };
  }

  if (trimmed.startsWith("file://")) {
    const base64 = (await new File(trimmed).base64()).replace(/\s+/g, "");
    if (!base64) throw new Error("无法读取本地图片");
    return { base64, mimeType: imageMimeType(base64, fallbackMimeType) };
  }

  if (/^https?:\/\//i.test(trimmed)) {
    const response = await fetch(trimmed);
    if (!response.ok) throw new Error(`下载图片失败（HTTP ${response.status}）`);
    const contentLength = Number(response.headers.get("content-length") ?? 0);
    if (Number.isFinite(contentLength) && contentLength > MAX_REMOTE_IMAGE_BYTES) {
      throw new Error("图片超过 25 MB，无法直接复制");
    }
    const buffer = await response.arrayBuffer();
    if (buffer.byteLength === 0) throw new Error("图片内容为空");
    if (buffer.byteLength > MAX_REMOTE_IMAGE_BYTES) {
      throw new Error("图片超过 25 MB，无法直接复制");
    }
    const base64 = Buffer.from(buffer).toString("base64");
    const headerMime = response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
    const mimeType = sniffImageType(base64) ?? headerMime ?? fallbackMimeType ?? "image/png";
    return { base64, mimeType };
  }

  throw new Error("当前图片来源暂不支持复制");
}

/** Copies a loaded session image URI onto the iOS / Android system clipboard. */
export async function copyImageUriToClipboard(uri: string, mimeType?: string): Promise<void> {
  const payload = await resolveImagePayload(uri, mimeType);
  if (payload.mimeType === "image/svg+xml") {
    throw new Error("暂不支持直接复制 SVG 图片，请保存或分享");
  }
  await Clipboard.setImageAsync(payload.base64);
}

async function withTempImageFile<T>(
  uri: string,
  mimeType: string | undefined,
  run: (file: File, resolvedMimeType: string) => Promise<T>,
): Promise<T> {
  const payload = await resolveImagePayload(uri, mimeType);
  const ext = imageExtensionForMime(payload.mimeType);
  const directory = new Directory(Paths.cache, `linkshell-image-${randomUUID()}`);
  directory.create();
  try {
    const file = new File(directory, `image.${ext}`);
    file.create();
    file.write(new Uint8Array(Buffer.from(payload.base64, "base64")));
    return await run(file, payload.mimeType);
  } finally {
    try {
      if (directory.exists) directory.delete();
    } catch {
      /* The OS can reclaim temporary cache files later. */
    }
  }
}

/** Saves a loaded session image URI into the system photo library. */
export async function saveImageUriToPhotos(uri: string, mimeType?: string): Promise<void> {
  const permission = await requestPermissionsAsync(true, []);
  if (!permission.granted) {
    throw new Error("未获得保存到相册的权限，请在系统设置中允许。");
  }
  await withTempImageFile(uri, mimeType, async (file) => {
    await Asset.create(file.uri).catch(() => {
      throw new Error("无法保存到相册，此图片格式可能不受系统相册支持。");
    });
  });
}

/** Opens the native share sheet for a loaded session image URI. */
export async function shareImageUri(uri: string, mimeType?: string): Promise<void> {
  if (!(await Sharing.isAvailableAsync())) {
    throw new Error("这台设备暂不支持系统分享菜单。");
  }
  await withTempImageFile(uri, mimeType, async (file, resolvedMimeType) => {
    await Sharing.shareAsync(file.uri, {
      mimeType: resolvedMimeType,
      dialogTitle: "分享图片",
    });
  });
}
