import { useStore } from "zustand";
import { createStore } from "zustand/vanilla";

export const COMPOSER_SEND_KEY_STORAGE_KEY = "linkshell.desktop.composerSendKey";

export type ComposerSendKeyMode = "enter" | "mod-enter";

export interface ComposerSendKeyState {
  mode: ComposerSendKeyMode;
}

function normalizeComposerSendKeyMode(value: unknown): ComposerSendKeyMode {
  if (value === "mod-enter") return "mod-enter";
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed === "mod-enter") return "mod-enter";
    try {
      if (JSON.parse(trimmed) === "mod-enter") return "mod-enter";
    } catch {
      // Fall back to default "enter".
    }
  }
  return "enter";
}

function readStoredComposerSendKey(): ComposerSendKeyMode {
  try {
    if (typeof localStorage === "undefined") return "enter";
    const raw = localStorage.getItem(COMPOSER_SEND_KEY_STORAGE_KEY);
    return raw === null ? "enter" : normalizeComposerSendKeyMode(raw);
  } catch {
    return "enter";
  }
}

function writeStoredComposerSendKey(mode: ComposerSendKeyMode): void {
  try {
    if (typeof localStorage === "undefined") return;
    localStorage.setItem(COMPOSER_SEND_KEY_STORAGE_KEY, mode);
  } catch {
    // Ignore storage failures in restricted or private browsing environments.
  }
}

export const composerSendKeyStore = createStore<ComposerSendKeyState>(() => ({
  mode: readStoredComposerSendKey(),
}));

export function useComposerSendKey(): ComposerSendKeyMode {
  return useStore(composerSendKeyStore, (state) => state.mode);
}

export function setComposerSendKey(mode: ComposerSendKeyMode): void {
  const next = normalizeComposerSendKeyMode(mode);
  writeStoredComposerSendKey(next);
  if (composerSendKeyStore.getState().mode !== next) {
    composerSendKeyStore.setState({ mode: next });
  }
}

export function resetComposerSendKeyForTests(): void {
  composerSendKeyStore.setState({ mode: readStoredComposerSendKey() });
}
