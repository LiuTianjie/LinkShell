import { Buffer } from "buffer";
import * as Clipboard from "expo-clipboard";
import { randomUUID } from "expo-crypto";
import { Directory, File, Paths } from "expo-file-system";
import { Asset, requestPermissionsAsync } from "expo-media-library";
import * as Sharing from "expo-sharing";
import { imageMimeType, sniffImageType } from "./image-type";
import { localText } from "./locale-text";

const MAX_REMOTE_IMAGE_BYTES = 25 * 1024 * 1024;

interface ImagePayload {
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
async function resolveImagePayload(
  uri: string,
  fallbackMimeType?: string,
): Promise<ImagePayload> {
  const trimmed = uri.trim();
  if (!trimmed) throw new Error(localText({ zh: "图片尚未加载完成", en: "The image hasn't finished loading", ja: "画像の読み込みが完了していません" }));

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
    if (!base64) throw new Error(localText({ zh: "无法读取本地图片", en: "Couldn't read the local image", ja: "ローカル画像を読み込めません" }));
    return { base64, mimeType: imageMimeType(base64, fallbackMimeType) };
  }

  if (/^https?:\/\//i.test(trimmed)) {
    const response = await fetch(trimmed);
    if (!response.ok) throw new Error(localText({ zh: `下载图片失败（HTTP ${response.status}）`, en: `Image download failed (HTTP ${response.status})`, ja: `画像のダウンロードに失敗しました（HTTP ${response.status}）` }));
    const contentLength = Number(response.headers.get("content-length") ?? 0);
    if (Number.isFinite(contentLength) && contentLength > MAX_REMOTE_IMAGE_BYTES) {
      throw new Error(localText({ zh: "图片超过 25 MB，无法直接复制", en: "The image is over 25 MB and can't be copied", ja: "画像が 25 MB を超えているためコピーできません" }));
    }
    const buffer = await response.arrayBuffer();
    if (buffer.byteLength === 0) throw new Error(localText({ zh: "图片内容为空", en: "The image is empty", ja: "画像が空です" }));
    if (buffer.byteLength > MAX_REMOTE_IMAGE_BYTES) {
      throw new Error(localText({ zh: "图片超过 25 MB，无法直接复制", en: "The image is over 25 MB and can't be copied", ja: "画像が 25 MB を超えているためコピーできません" }));
    }
    const base64 = Buffer.from(buffer).toString("base64");
    const headerMime = response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
    const mimeType = sniffImageType(base64) ?? headerMime ?? fallbackMimeType ?? "image/png";
    return { base64, mimeType };
  }

  throw new Error(localText({ zh: "当前图片来源暂不支持复制", en: "Images from this source can't be copied yet", ja: "この画像ソースはまだコピーに対応していません" }));
}

/** Copies a loaded session image URI onto the iOS / Android system clipboard. */
export async function copyImageUriToClipboard(uri: string, mimeType?: string): Promise<void> {
  const payload = await resolveImagePayload(uri, mimeType);
  if (payload.mimeType === "image/svg+xml") {
    throw new Error(localText({ zh: "暂不支持直接复制 SVG 图片，请保存或分享", en: "SVG images can't be copied yet. Save or share it instead.", ja: "SVG 画像はまだコピーできません。保存または共有してください" }));
  }
  await Clipboard.setImageAsync(payload.base64);
}

/** Reads an image from the iOS / Android system clipboard and saves it into cache for attachment upload. */
export async function readImageFromClipboard(): Promise<{ uri: string; name: string; mimeType: string } | null> {
  const hasImage = await Clipboard.hasImageAsync().catch(() => false);
  if (!hasImage) return null;
  const clip = await Clipboard.getImageAsync({ format: "png" });
  if (!clip?.data) return null;
  const parsed = parseDataImageUri(clip.data);
  const rawBase64 = parsed ? parsed.base64 : clip.data.replace(/\s+/g, "");
  if (!rawBase64) return null;
  const mimeType = parsed?.mimeType ?? imageMimeType(rawBase64, "image/png");
  const ext = imageExtensionForMime(mimeType);
  const directory = new Directory(Paths.cache, "linkshell-paste");
  if (!directory.exists) directory.create();
  const name = `pasted-image-${randomUUID().slice(0, 8)}.${ext}`;
  const file = new File(directory, name);
  file.create();
  file.write(new Uint8Array(Buffer.from(rawBase64, "base64")));
  return { uri: file.uri, name, mimeType };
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
    throw new Error(localText({ zh: "未获得保存到相册的权限，请在系统设置中允许。", en: "No permission to save to Photos. Allow it in Settings.", ja: "写真への保存が許可されていません。設定で許可してください。" }));
  }
  await withTempImageFile(uri, mimeType, async (file) => {
    await Asset.create(file.uri).catch(() => {
      throw new Error(localText({ zh: "无法保存到相册，此图片格式可能不受系统相册支持。", en: "Couldn't save to Photos. Photos may not support this image format.", ja: "写真に保存できませんでした。この画像形式は写真アプリで未対応の可能性があります。" }));
    });
  });
}

/** Opens the native share sheet for a loaded session image URI. */
export async function shareImageUri(uri: string, mimeType?: string): Promise<void> {
  if (!(await Sharing.isAvailableAsync())) {
    throw new Error(localText({ zh: "这台设备暂不支持系统分享菜单。", en: "This device doesn't support the share sheet.", ja: "この端末は共有メニューに対応していません。" }));
  }
  await withTempImageFile(uri, mimeType, async (file, resolvedMimeType) => {
    await Sharing.shareAsync(file.uri, {
      mimeType: resolvedMimeType,
      dialogTitle: localText({ zh: "分享图片", en: "Share Image", ja: "画像を共有" }),
    });
  });
}
