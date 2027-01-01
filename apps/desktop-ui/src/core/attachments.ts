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
  /** OS clipboard source on this device, never a path on the remote host. */
  clipboardPath?: string;
  /** Pre-encoded base64 payload (e.g. restored `image`/`audio`/`resource` blob from queue). */
  inlineBase64?: string;
  /** Pre-decoded text payload (e.g. restored inline `resource` text from queue). */
  inlineText?: string;
  previewUrl?: string;
}

export async function fileToBase64(file: Blob): Promise<string> {
  const bytes = new Uint8Array(await file.arrayBuffer());
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
  }
  return btoa(binary);
}
