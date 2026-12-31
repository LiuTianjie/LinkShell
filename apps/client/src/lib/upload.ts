import { uploadAttachmentBase64, validateAttachmentSize, type HostLink } from "@linkshell/client-core";
import { Buffer } from "buffer";
import * as DocumentPicker from "expo-document-picker";
import { File } from "expo-file-system";
import * as ImagePicker from "expo-image-picker";
import { currentLocale } from "./locale-text";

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

/** Writes `file` into `dir` on the computer; resolves to where it landed. */
export async function upload(link: HostLink, file: Picked, dir: string): Promise<string> {
  const source = new File(file.uri);
  validateAttachmentSize({ name: file.name, size: file.size ?? source.size }, currentLocale());
  const bytes = await source.arrayBuffer();
  validateAttachmentSize({ name: file.name, size: bytes.byteLength }, currentLocale());
  const result = await uploadAttachmentBase64({
    dir,
    name: file.name,
    base64: Buffer.from(bytes).toString("base64"),
    callUpload: (params, timeoutMs) => link.call("fs.upload", params, timeoutMs),
  });
  return result.path;
}

/** A path typed into a shell as one word. */
export function shellQuote(path: string): string {
  return /^[\w@%+=:,./-]+$/.test(path) ? path : `'${path.replace(/'/g, `'\\''`)}'`;
}
