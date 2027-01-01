import { UPLOAD_CHUNK_RAW_BYTES, uploadAttachmentChunks, type HostLink } from "@linkshell/client-core";
import { Buffer } from "buffer";
import * as DocumentPicker from "expo-document-picker";
import { File, FileMode } from "expo-file-system";
import * as ImagePicker from "expo-image-picker";
import { localText } from "./locale-text";

// Sending a file from the phone to the computer: pick it, then write it into
// a directory there (never over an existing file).

export interface Picked {
  uri: string;
  name: string;
  size?: number;
}

export async function pickPhoto(): Promise<Picked | null> {
  const result = await ImagePicker.launchImageLibraryAsync({ mediaTypes: ["images", "videos"], quality: 1, exif: false });
  const asset = result.canceled ? undefined : result.assets[0];
  if (!asset) return null;
  const ext = asset.mimeType?.split("/")[1]?.replace("jpeg", "jpg") ?? "jpg";
  return { uri: asset.uri, name: asset.fileName ?? `photo-${Date.now()}.${ext}`, size: asset.fileSize };
}

export async function pickFile(): Promise<Picked | null> {
  const result = await DocumentPicker.getDocumentAsync({ copyToCacheDirectory: true, multiple: false });
  const asset = result.canceled ? undefined : result.assets[0];
  return asset ? { uri: asset.uri, name: asset.name, size: asset.size } : null;
}

// The generator stays suspended during each RPC. A failed write also closes the handle.
export function* fileChunks(file: File, size: number): Generator<string> {
  const handle = file.open(FileMode.ReadOnly);
  try {
    let remaining = size;
    while (remaining > 0) {
      const bytes = handle.readBytes(Math.min(remaining, UPLOAD_CHUNK_RAW_BYTES));
      if (!bytes.length) throw new Error(localText({ zh: "文件读取不完整，请重新选择", en: "Incomplete file. Please select it again.", ja: "ファイルを再選択してください" }));
      remaining -= bytes.length;
      yield Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64");
    }
  } finally {
    handle.close();
  }
}

/** Writes `file` into `dir` on the computer; resolves to where it landed. */
export async function upload(link: HostLink, file: Picked, dir: string): Promise<string> {
  const source = new File(file.uri);
  const result = await uploadAttachmentChunks({
    dir,
    name: file.name,
    chunks: fileChunks(source, source.size),
    callUpload: (params, timeoutMs) => link.call("fs.upload", params, timeoutMs),
  });
  return result.path;
}

/** A path typed into a shell as one word. */
export function shellQuote(path: string): string {
  return /^[\w@%+=:,./-]+$/.test(path) ? path : `'${path.replace(/'/g, `'\\''`)}'`;
}
