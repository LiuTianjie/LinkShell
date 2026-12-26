export interface ComposerAttachment {
  id: string;
  file: File;
  name: string;
  mimeType: string;
  size: number;
  isImage: boolean;
  /** True when this attachment points to a directory on the local host. */
  isDir?: boolean;
  /** The bytes are UTF-8 text, whatever the type says: the only files an agent can be handed inline. */
  isText?: boolean;
  /** Already uploaded host path (e.g. restored `resource_link` from queue or local host file path); skips `fs.upload`. */
  uploadedPath?: string;
  /** Pre-encoded base64 payload (e.g. restored `image`/`audio`/`resource` blob from queue). */
  inlineBase64?: string;
  /** Pre-decoded text payload (e.g. restored inline `resource` text from queue). */
  inlineText?: string;
  previewUrl?: string;
}

const MAX_IMAGE_SIDE = 2048;
const RECOMPRESS_ABOVE = 1.5 * 1024 * 1024;

/**
 * Shrinks PNG/JPEG/WebP images so the longest side fits within 2048px while preserving
 * PNG/WebP alpha transparency. Leaves small or non-decodable images untouched.
 */
export async function shrinkImage(file: File): Promise<File> {
  if (!/^image\/(png|jpe?g|webp)$/.test(file.type) || typeof createImageBitmap !== "function") {
    return file;
  }
  let bitmap: ImageBitmap;
  try {
    bitmap = await createImageBitmap(file);
  } catch {
    return file;
  }
  try {
    const scale = Math.min(1, MAX_IMAGE_SIDE / Math.max(bitmap.width, bitmap.height));
    if (scale === 1 && file.size <= RECOMPRESS_ABOVE) return file;
    const width = Math.max(1, Math.round(bitmap.width * scale));
    const height = Math.max(1, Math.round(bitmap.height * scale));
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext("2d");
    if (!context) return file;
    context.drawImage(bitmap, 0, 0, width, height);
    const type =
      file.type === "image/jpeg" || file.type === "image/jpg"
        ? "image/jpeg"
        : file.type === "image/webp"
          ? "image/webp"
          : "image/png";
    const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, type, 0.85));
    if (!blob || blob.size >= file.size) return file;
    return new File([blob], file.name, { type, lastModified: file.lastModified });
  } finally {
    bitmap.close();
  }
}

export async function fileToBase64(file: Blob): Promise<string> {
  const bytes = new Uint8Array(await file.arrayBuffer());
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
  }
  return btoa(binary);
}
