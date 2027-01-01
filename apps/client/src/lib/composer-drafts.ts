import {
  restoreDraftFromBlocks,
  type ComposerAttachmentInput,
  type PendingSubmission,
  type RestoredAttachment,
} from "@linkshell/client-core";
import type { ContentBlock } from "@linkshell/wire";
import { Buffer } from "buffer";
import { createStore } from "zustand/vanilla";

export interface DraftAttachment {
  id?: string;
  kind?: "image" | "audio" | "resource" | "resource_link";
  name?: string;
  size?: number;
  isText?: boolean;
  text?: string;
  uri: string;
  mimeType: string;
  data: string;
  uploadedPath?: string;
  source?: Pick<ComposerAttachmentInput, "readBase64" | "readChunks" | "readText"> & { dispose(): void };
}

interface ComposerDraft {
  text: string;
  attachments: DraftAttachment[];
  pendingSubmission?: PendingSubmission;
}

export const EMPTY_DRAFT: ComposerDraft = { text: "", attachments: [] };

/** Computes the decoded byte length of a base64 payload without allocating a decoded buffer. */
export function base64ByteLength(base64: string): number {
  const clean = base64.replace(/\s+/g, "");
  if (!clean) return 0;
  const padding = clean.endsWith("==") ? 2 : clean.endsWith("=") ? 1 : 0;
  return Math.max(0, Math.floor((clean.length * 3) / 4) - padding);
}

/** Converts a mobile `DraftAttachment` into `@linkshell/client-core`'s canonical `ComposerAttachmentInput`. */
export function draftAttachmentToInput(
  attachment: DraftAttachment,
  fallbackIndex = 0,
): ComposerAttachmentInput {
  const id = attachment.id ?? `${attachment.kind ?? "image"}:${attachment.uri}:${fallbackIndex}`;
  const isText = attachment.isText ?? (attachment.kind === "resource" && attachment.text !== undefined);
  const uploadedPath =
    attachment.uploadedPath ?? (attachment.kind === "resource_link" ? attachment.uri : undefined);
  const ext = attachment.mimeType.split("/")[1]?.replace("jpeg", "jpg") ?? "bin";
  const name =
    attachment.name ||
    (uploadedPath
      ? uploadedPath.replace(/[\\/]+$/, "").split(/[\\/]/).filter(Boolean).pop() || "file"
      : attachment.kind === "audio"
        ? `audio-${fallbackIndex + 1}.${ext}`
        : `image-${fallbackIndex + 1}.${ext}`);
  const size =
    attachment.size ??
    (isText && attachment.text !== undefined
      ? Buffer.byteLength(attachment.text, "utf8")
      : base64ByteLength(attachment.data));

  return {
    id,
    name,
    mimeType: attachment.mimeType,
    size,
    isText,
    ...(uploadedPath ? { uploadedPath } : {}),
    readBase64: async () => {
      if (attachment.data) return attachment.data;
      if (attachment.text !== undefined) return Buffer.from(attachment.text, "utf8").toString("base64");
      return "";
    },
    ...attachment.source,
    ...(isText && attachment.text !== undefined ? { readText: async () => attachment.text! } : {}),
  };
}

let fallbackDraftAttachmentSeq = 0;
function defaultMintId(): string {
  fallbackDraftAttachmentSeq += 1;
  return `draft-att-${fallbackDraftAttachmentSeq}`;
}

/** Converts a restored attachment from `restoreDraftFromBlocks` back into a mobile `DraftAttachment`. */
function restoredAttachmentToDraft(
  entry: RestoredAttachment,
  mintId: () => string = defaultMintId,
): DraftAttachment {
  if (entry.kind === "image" || entry.kind === "audio") {
    return {
      id: mintId(),
      kind: entry.kind,
      name: entry.name,
      size: base64ByteLength(entry.data),
      isText: false,
      uri: `data:${entry.mimeType};base64,${entry.data}`,
      mimeType: entry.mimeType,
      data: entry.data,
    };
  }
  if (entry.kind === "resource_link") {
    return {
      id: mintId(),
      kind: "resource_link",
      name: entry.name,
      size: 0,
      isText: false,
      uri: entry.uri,
      mimeType: entry.mimeType ?? "application/octet-stream",
      data: "",
      uploadedPath: entry.uri,
    };
  }
  const isText = entry.text !== undefined;
  return {
    id: mintId(),
    kind: "resource",
    name: entry.name,
    size: isText ? Buffer.byteLength(entry.text!, "utf8") : base64ByteLength(entry.blob ?? ""),
    isText,
    uri: entry.uri,
    mimeType: entry.mimeType,
    data: entry.blob ?? "",
    ...(isText ? { text: entry.text } : {}),
  };
}

/** Restores mobile composer text and all attachment block types (`image`, `audio`, `resource`, `resource_link`). */
export function restoreComposerDraft(
  blocks: readonly ContentBlock[],
  mintId: () => string = defaultMintId,
): { text: string; attachments: DraftAttachment[] } {
  const restored = restoreDraftFromBlocks(blocks);
  return {
    text: restored.text,
    attachments: restored.attachments.map((entry) => restoredAttachmentToDraft(entry, mintId)),
  };
}

/** Where the words of unsent drafts are kept between launches. */
interface DraftStorage {
  load(): Record<string, string>;
  save(texts: Record<string, string>): void;
}

/** Drafts kept on disk: the newest few, each short enough to be something a person typed. */
const KEPT_DRAFTS = 40;
const KEPT_CHARS = 20_000;

/**
 * Unsent messages per conversation: switching panes or sessions must not discard them. With a
 * `storage`, the words also survive the app being closed in the background (the phone does that
 * whenever it needs memory); photos and files stay in memory only.
 */
export function createComposerDrafts(storage?: DraftStorage, saveDelayMs = 400) {
  const kept: Record<string, ComposerDraft> = {};
  try {
    for (const [key, text] of Object.entries(storage?.load() ?? {})) {
      if (typeof text === "string" && text) kept[key] = { text, attachments: [] };
    }
  } catch {
    // A draft store that can't be read starts empty.
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  const persist = (entries: Record<string, ComposerDraft>) => {
    if (!storage) return;
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = undefined;
      const texts = Object.entries(entries).filter(([, draft]) => draft.text && draft.text.length <= KEPT_CHARS).slice(-KEPT_DRAFTS);
      try {
        storage.save(Object.fromEntries(texts.map(([key, draft]) => [key, draft.text])));
      } catch {
        // Kept in memory regardless.
      }
    }, saveDelayMs);
  };
  return createStore<{
    entries: Record<string, ComposerDraft>;
    changedKey?: string;
    update: (key: string, change: (draft: ComposerDraft) => ComposerDraft) => void;
  }>((set) => ({
    entries: kept,
    update: (key, change) => set((state) => {
      const before = state.entries[key] ?? EMPTY_DRAFT;
      const draft = change(before);
      const entries = { ...state.entries };
      // Last touched, last in line: the oldest drafts are the ones that fall off the disk copy.
      delete entries[key];
      if (draft.text || draft.attachments.length) entries[key] = draft;
      if (draft.text !== before.text) persist(entries);
      return { entries, changedKey: key };
    }),
  }));
}

export function composerDraftKey(computer: string, session: string) {
  return JSON.stringify([computer, session]);
}
