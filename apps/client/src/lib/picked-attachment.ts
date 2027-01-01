import { isImageResource, isUtf8TextBytes, MAX_INLINE_BYTES } from "@linkshell/client-core";
import { Buffer } from "buffer";
import { randomUUID } from "expo-crypto";
import { File, FileMode, Paths } from "expo-file-system";
import type { DraftAttachment } from "./composer-drafts";
import { sniffImageType } from "./image-type";
import { localText } from "./locale-text";
import { fileChunks } from "./upload";

export const MAX_IMAGES = 9;

export function isDraftImage(item: DraftAttachment): boolean {
  return item.kind === "image" || isImageResource(item.name ?? item.uri, item.mimeType);
}

// Both pickers return local copies. Keep just the URI until the user sends the message.
export async function pickedAttachment(
  uri: string, name: string, claimedType?: string | null, kind?: "image" | "audio",
): Promise<DraftAttachment> {
  const file = new File(uri);
  if (!file.exists) throw new Error(localText({ zh: "无法读取文件", en: "Cannot read file", ja: "ファイルを読み込めません" }));
  const size = file.size;
  let mimeType = claimedType || file.type || "application/octet-stream";
  if (size) {
    const handle = file.open(FileMode.ReadOnly);
    try {
      const head = handle.readBytes(Math.min(size, 12));
      mimeType = sniffImageType(Buffer.from(head).toString("base64")) ?? mimeType;
    } finally {
      handle.close();
    }
  }
  const image = kind === "image" || isImageResource(name, mimeType);
  const isText = !image && !kind && size <= MAX_INLINE_BYTES && isUtf8TextBytes(await file.bytes());
  return {
    id: randomUUID(), kind: image ? "image" : kind ?? "resource", name, size, isText, uri, mimeType, data: "",
    source: {
      readBase64: () => file.base64(),
      readChunks: () => fileChunks(file, size),
      ...(isText ? { readText: () => file.text() } : {}),
      dispose() {
        if (file.uri.startsWith(Paths.cache.uri)) {
          try { file.delete(); } catch { /* The OS may already have evicted the cache entry. */ }
        }
      },
    },
  };
}
