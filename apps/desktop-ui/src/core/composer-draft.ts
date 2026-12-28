import { useCallback } from "react";
import { useStore } from "zustand";
import { createStore } from "zustand/vanilla";
import type { PendingSubmission } from "@linkshell/client-core";
import type { ComposerAttachment } from "./attachments";
import { getDesktopLocale, translateDesktop } from "./i18n";
import { STORAGE_KEYS, readLocal, saveLocal, subscribeStorageReady } from "./storage";

type DraftChange = string | ((current: string) => string);

/** Pasted text >= 32 KiB collapses into a removable chip with inline expand option. */
const LARGE_PASTE_BYTES = 32 * 1024;

export interface PastedTextBlock {
  id: string;
  text: string;
  lines: number;
  byteLength: number;
}

export function isLargePaste(text: string): boolean {
  return new TextEncoder().encode(text).byteLength >= LARGE_PASTE_BYTES;
}

export function createPastedBlock(text: string): PastedTextBlock {
  return {
    id: crypto.randomUUID(),
    text,
    lines: text.split("\n").length,
    byteLength: new TextEncoder().encode(text).byteLength,
  };
}

export function draftKeyFor(computerKey: string, sessionId = "new"): string {
  return STORAGE_KEYS.composerDraft(computerKey, sessionId);
}

/**
 * Clears the persisted composer draft ONLY after the Host confirms delivery.
 * On `"failed"`, preserves the draft and attachments so zero user work is lost.
 */
export async function finishComposerSend(
  delivery: Promise<string>,
  clearSubmitted: () => void,
): Promise<void> {
  if ((await delivery) === "failed") {
    throw new Error(translateDesktop(getDesktopLocale(), "desktop.composer.sendFailed"));
  }
  clearSubmitted();
}

export function createTextDrafts(storage: {
  read: (key: string) => string;
  write: (key: string, text: string | undefined) => void;
}) {
  // Negative-cache reads (including empty drafts) so Sidebar rows never hit localStorage + JSON.parse per keystroke.
  const readCache = new Map<string, string>();
  return createStore<{
    entries: Record<string, string>;
    read: (key: string) => string;
    update: (key: string, change: DraftChange) => void;
    clearSubmitted: (key: string, submitted: string) => void;
    resetCache: () => void;
  }>((set, get) => ({
    entries: {},
    read: (key) => {
      const inEntries = get().entries[key];
      if (inEntries !== undefined) return inEntries;
      const cached = readCache.get(key);
      if (cached !== undefined) return cached;
      const loaded = storage.read(key);
      readCache.set(key, loaded);
      return loaded;
    },
    update: (key, change) => {
      const current = get().read(key);
      const text = typeof change === "function" ? change(current) : change;
      if (text === current) return;
      readCache.set(key, text);
      set((state) => ({ entries: { ...state.entries, [key]: text } }));
      try {
        storage.write(key, text || undefined);
      } catch {
        // Storage quota must never block typing or sending.
      }
    },
    clearSubmitted: (key, submitted) =>
      get().update(key, (current) => (current === submitted ? "" : current)),
    resetCache: () => {
      readCache.clear();
      set({ entries: {} });
    },
  }));
}

export const composerDrafts = createTextDrafts({
  read: (key) => {
    const text = readLocal<unknown>(key, "");
    return typeof text === "string" ? text : "";
  },
  write: (key, text) => saveLocal(key, text),
});

const EMPTY_PASTED_BLOCKS: PastedTextBlock[] = [];
const storedPastedCache = new Map<string, PastedTextBlock[]>();

function pastedStorageKey(key: string): string {
  return `${key}:pasted`;
}

function readStoredPastedBlocks(key: string): PastedTextBlock[] {
  const cached = storedPastedCache.get(key);
  if (cached) return cached;
  const raw = readLocal<unknown>(pastedStorageKey(key), EMPTY_PASTED_BLOCKS);
  if (!Array.isArray(raw) || raw.length === 0) {
    storedPastedCache.set(key, EMPTY_PASTED_BLOCKS);
    return EMPTY_PASTED_BLOCKS;
  }
  const valid = raw.filter(
    (item): item is PastedTextBlock =>
      Boolean(item) &&
      typeof item === "object" &&
      typeof (item as PastedTextBlock).id === "string" &&
      typeof (item as PastedTextBlock).text === "string" &&
      typeof (item as PastedTextBlock).lines === "number" &&
      typeof (item as PastedTextBlock).byteLength === "number",
  );
  const result = valid.length > 0 ? valid : EMPTY_PASTED_BLOCKS;
  storedPastedCache.set(key, result);
  return result;
}

type PastedBlocksChange =
  | PastedTextBlock[]
  | ((current: PastedTextBlock[]) => PastedTextBlock[]);

export const composerPastedDrafts = createStore<{
  entries: Record<string, PastedTextBlock[]>;
  read: (key: string) => PastedTextBlock[];
  update: (key: string, change: PastedBlocksChange) => void;
  clear: (key: string) => void;
  resetCache: () => void;
}>((set, get) => ({
  entries: {},
  read: (key) => get().entries[key] ?? readStoredPastedBlocks(key),
  update: (key, change) => {
    const current = get().read(key);
    const nextRaw = typeof change === "function" ? change(current) : change;
    const next = nextRaw.length > 0 ? nextRaw : EMPTY_PASTED_BLOCKS;
    if (next === current) return;
    storedPastedCache.set(key, next);
    set((state) => ({ entries: { ...state.entries, [key]: next } }));
    try {
      saveLocal(pastedStorageKey(key), next.length > 0 ? next : undefined);
    } catch {
      // Large pastes remain preserved in memory across session switches even if localStorage is full.
    }
  },
  clear: (key) => get().update(key, EMPTY_PASTED_BLOCKS),
  resetCache: () => {
    storedPastedCache.clear();
    set({ entries: {} });
  },
}));

function pendingSubmissionStorageKey(key: string): string {
  return `${key}:pendingSubmission`;
}

// `read` is a store selector: it has to hand back the same object for the same stored value, or
// the composer of a session with a submission left from before a restart re-renders without end.
const storedPendingCache = new Map<string, PendingSubmission | undefined>();

function readStoredPendingSubmission(key: string): PendingSubmission | undefined {
  if (storedPendingCache.has(key)) return storedPendingCache.get(key);
  const result = parseStoredPendingSubmission(
    readLocal<unknown>(pendingSubmissionStorageKey(key), undefined),
  );
  storedPendingCache.set(key, result);
  return result;
}

function parseStoredPendingSubmission(raw: unknown): PendingSubmission | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const candidate = raw as Partial<PendingSubmission>;
  if (
    typeof candidate.clientMessageId !== "string" ||
    !candidate.clientMessageId ||
    typeof candidate.fingerprint !== "string" ||
    typeof candidate.createdAt !== "number"
  ) {
    return undefined;
  }
  return {
    clientMessageId: candidate.clientMessageId,
    fingerprint: candidate.fingerprint,
    createdAt: candidate.createdAt,
  };
}

/**
 * Per-draft U1 retry idempotency key store: retains `{ clientMessageId, fingerprint }`
 * across failed attempts and session switches so unedited retries reuse the same ID.
 */
export const composerPendingSubmissions = createStore<{
  entries: Record<string, PendingSubmission | undefined>;
  read: (key: string) => PendingSubmission | undefined;
  set: (key: string, submission: PendingSubmission | undefined) => void;
  clear: (key: string) => void;
  resetCache: () => void;
}>((set, get) => ({
  entries: {},
  read: (key) => (key in get().entries ? get().entries[key] : readStoredPendingSubmission(key)),
  set: (key, submission) => {
    const current = get().read(key);
    if (
      current?.clientMessageId === submission?.clientMessageId &&
      current?.fingerprint === submission?.fingerprint
    ) {
      return;
    }
    storedPendingCache.set(key, submission);
    set((state) => ({ entries: { ...state.entries, [key]: submission } }));
    try {
      saveLocal(pendingSubmissionStorageKey(key), submission);
    } catch {
      // Storage quota must never block sending or retrying.
    }
  },
  clear: (key) => get().set(key, undefined),
  resetCache: () => {
    storedPendingCache.clear();
    set({ entries: {} });
  },
}));

subscribeStorageReady(() => {
  composerDrafts.getState().resetCache();
  composerPastedDrafts.getState().resetCache();
  composerAttachments.getState().resetCache();
  composerPendingSubmissions.getState().resetCache();
  newSessionDraftMeta.getState().resetCache();
});

const EMPTY_ATTACHMENTS: ComposerAttachment[] = [];

type AttachmentsChange =
  | ComposerAttachment[]
  | ((current: ComposerAttachment[]) => ComposerAttachment[]);

/**
 * In-memory per-draft attachment store so pasted screenshots, images, and files
 * survive switching to other sessions/pages and returning (both New Session and existing sessions).
 * Preview object URLs stay valid while retained here and are revoked explicitly on remove/clear/send.
 */
export const composerAttachments = createStore<{
  entries: Record<string, ComposerAttachment[]>;
  read: (key: string) => ComposerAttachment[];
  update: (key: string, change: AttachmentsChange) => void;
  clear: (key: string) => void;
  resetCache: () => void;
}>((set, get) => ({
  entries: {},
  read: (key) => get().entries[key] ?? EMPTY_ATTACHMENTS,
  update: (key, change) => {
    const current = get().read(key);
    const next = typeof change === "function" ? change(current) : change;
    if (next === current) return;
    set((state) => {
      const entries = { ...state.entries };
      if (next.length > 0) entries[key] = next;
      else delete entries[key];
      return { entries };
    });
  },
  clear: (key) => get().update(key, EMPTY_ATTACHMENTS),
  resetCache: () => set({ entries: {} }),
}));

export interface NewSessionDraftMeta {
  cwd?: string;
  worktree?: boolean;
}

const EMPTY_NEW_SESSION_META: NewSessionDraftMeta = {};

/**
 * Remembers the user's chosen directory and Worktree toggle on NewSessionWorkspace
 * per computer across route switches so navigating away and returning does not reset them.
 */
export const newSessionDraftMeta = createStore<{
  entries: Record<string, NewSessionDraftMeta>;
  read: (computerKey: string) => NewSessionDraftMeta;
  update: (computerKey: string, patch: NewSessionDraftMeta) => void;
  clear: (computerKey: string) => void;
  resetCache: () => void;
}>((set, get) => ({
  entries: {},
  read: (computerKey) => get().entries[computerKey] ?? EMPTY_NEW_SESSION_META,
  update: (computerKey, patch) => {
    const current = get().read(computerKey);
    const next: NewSessionDraftMeta = { ...current, ...patch };
    if (next.cwd === current.cwd && next.worktree === current.worktree) return;
    set((state) => ({ entries: { ...state.entries, [computerKey]: next } }));
  },
  clear: (computerKey) =>
    set((state) => {
      if (!(computerKey in state.entries)) return state;
      const entries = { ...state.entries };
      delete entries[computerKey];
      return { entries };
    }),
  resetCache: () => set({ entries: {} }),
}));

export function useNewSessionDraftMeta(computerKey: string) {
  const meta = useStore(newSessionDraftMeta, (state) => state.read(computerKey));
  const updateMeta = useCallback(
    (patch: NewSessionDraftMeta) => newSessionDraftMeta.getState().update(computerKey, patch),
    [computerKey],
  );
  return { meta, updateMeta };
}

export function useComposerDraft(key: string) {
  const text = useStore(composerDrafts, (state) => state.read(key));
  const setText = useCallback(
    (change: DraftChange) => composerDrafts.getState().update(key, change),
    [key],
  );
  const readText = useCallback(() => composerDrafts.getState().read(key), [key]);
  const clearSubmitted = useCallback(
    (submitted: string) => composerDrafts.getState().clearSubmitted(key, submitted),
    [key],
  );
  const pastedBlocks = useStore(composerPastedDrafts, (state) => state.read(key));
  const setPastedBlocks = useCallback(
    (change: PastedBlocksChange) => composerPastedDrafts.getState().update(key, change),
    [key],
  );
  const clearPastedBlocks = useCallback(
    () => composerPastedDrafts.getState().clear(key),
    [key],
  );
  const attachments = useStore(composerAttachments, (state) => state.read(key));
  const setAttachments = useCallback(
    (change: AttachmentsChange) => composerAttachments.getState().update(key, change),
    [key],
  );
  const clearAttachments = useCallback(
    () => composerAttachments.getState().clear(key),
    [key],
  );
  const pendingSubmission = useStore(composerPendingSubmissions, (state) => state.read(key));
  const setPendingSubmission = useCallback(
    (submission: PendingSubmission | undefined) =>
      composerPendingSubmissions.getState().set(key, submission),
    [key],
  );
  const clearPendingSubmission = useCallback(
    () => composerPendingSubmissions.getState().clear(key),
    [key],
  );
  return {
    text,
    setText,
    readText,
    clearSubmitted,
    pastedBlocks,
    setPastedBlocks,
    clearPastedBlocks,
    attachments,
    setAttachments,
    clearAttachments,
    pendingSubmission,
    setPendingSubmission,
    clearPendingSubmission,
  };
}
