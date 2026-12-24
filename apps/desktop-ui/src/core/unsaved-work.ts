import { setDesktopWindowMeta } from "../bridge/desktop-bridge";

const unsavedEntries = new Map<symbol, string>();
let beforeUnloadAttached = false;
let lastReportedEdited = false;

function handleBeforeUnload(event: BeforeUnloadEvent): void {
  if (unsavedEntries.size === 0) return;
  event.preventDefault();
  event.returnValue = "";
}

function syncBeforeUnloadListener(): void {
  const hasUnsaved = unsavedEntries.size > 0;
  if (hasUnsaved !== lastReportedEdited) {
    lastReportedEdited = hasUnsaved;
    setDesktopWindowMeta({ documentEdited: hasUnsaved });
  }
  if (typeof window === "undefined") return;
  if (hasUnsaved && !beforeUnloadAttached) {
    window.addEventListener("beforeunload", handleBeforeUnload);
    beforeUnloadAttached = true;
  } else if (!hasUnsaved && beforeUnloadAttached) {
    window.removeEventListener("beforeunload", handleBeforeUnload);
    beforeUnloadAttached = false;
  }
}

/**
 * Registers an independent dirty editor or form so closing one never clears another's guard.
 * Returns a cleanup callback to release the guard when saved or discarded.
 */
export function registerUnsavedWork(label = "editor"): () => void {
  const token = Symbol(label);
  unsavedEntries.set(token, label);
  syncBeforeUnloadListener();
  return () => {
    if (!unsavedEntries.delete(token)) return;
    syncBeforeUnloadListener();
  };
}

export function hasUnsavedWork(): boolean {
  return unsavedEntries.size > 0;
}

export function clearUnsavedWorkForTests(): void {
  unsavedEntries.clear();
  syncBeforeUnloadListener();
}
