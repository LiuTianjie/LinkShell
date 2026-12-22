import { useSyncExternalStore } from "react";
import { DESKTOP_VISIBILITY_EVENT, getShellVisible } from "../bridge/desktop-bridge";

/**
 * Whether anyone can see the workspace. Electron never lets Chromium background the window
 * (heartbeats must not come late), so `document.visibilityState` stays "visible" while it is
 * hidden or minimised; the main process says so with `linkshell-desktop-visibility`. In the
 * browser shell the document's own visibility is the answer.
 *
 * While hidden, `<html data-window-hidden="true">` pauses CSS animations (`styles/tokens.css`)
 * and `useWindowVisible()` lets repaint-only timers stop. Timers that keep a link or a stream
 * alive must not read this.
 */
const HIDDEN_ATTRIBUTE = "data-window-hidden";

let visible = true;
let installed = false;
const listeners = new Set<() => void>();

function computeVisible(shellVisible?: boolean): boolean {
  if (typeof document !== "undefined" && document.visibilityState === "hidden") return false;
  return shellVisible ?? getShellVisible();
}

function applyAttribute(): void {
  if (typeof document === "undefined") return;
  const root = document.documentElement;
  if (visible) root.removeAttribute(HIDDEN_ATTRIBUTE);
  else root.setAttribute(HIDDEN_ATTRIBUTE, "true");
}

function update(shellVisible?: boolean): void {
  const next = computeVisible(shellVisible);
  if (next === visible) return;
  visible = next;
  applyAttribute();
  for (const listener of [...listeners]) listener();
}

// The event's own detail is newer than what the preload cached when the listener ran first.
const onShellVisibility = (event: Event) => {
  const detail = (event as CustomEvent<{ visible?: unknown }>).detail;
  update(typeof detail?.visible === "boolean" ? detail.visible : undefined);
};
const onDocumentVisibility = () => update();

/** Starts listening; idempotent. The app calls it once at boot so the attribute is right from the first paint. */
export function installWindowVisibility(): void {
  if (installed || typeof window === "undefined") return;
  installed = true;
  visible = computeVisible();
  applyAttribute();
  window.addEventListener(DESKTOP_VISIBILITY_EVENT, onShellVisibility);
  if (typeof document !== "undefined") document.addEventListener("visibilitychange", onDocumentVisibility);
}

export function isWindowVisible(): boolean {
  return visible;
}

export function subscribeWindowVisible(listener: () => void): () => void {
  installWindowVisibility();
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** False while no one can see the window: stop timers that only repaint, and catch up when it turns true. */
export function useWindowVisible(): boolean {
  return useSyncExternalStore(subscribeWindowVisible, isWindowVisible, () => true);
}

export function resetWindowVisibilityForTests(): void {
  if (installed && typeof window !== "undefined") {
    window.removeEventListener(DESKTOP_VISIBILITY_EVENT, onShellVisibility);
    if (typeof document !== "undefined") document.removeEventListener("visibilitychange", onDocumentVisibility);
  }
  installed = false;
  visible = true;
  listeners.clear();
  if (typeof document !== "undefined") document.documentElement.removeAttribute(HIDDEN_ATTRIBUTE);
}
