import { useSyncExternalStore } from "react";
import { desktopInvoke, isElectronRuntime } from "../bridge/desktop-bridge";

export type EditorApp = "vscode" | "cursor" | "zed" | "xcode";

/** A window that can't tell (a browser) offers them all, and the opening says if one is missing. */
let editors: readonly EditorApp[] = ["vscode", "cursor", "zed", "xcode"];
let askedAt = 0;
const listeners = new Set<() => void>();

function refresh(): void {
  // Asked again after a while: an editor can be installed while the window is open.
  if (!isElectronRuntime() || Date.now() - askedAt < 60_000) return;
  askedAt = Date.now();
  void desktopInvoke("editors")
    .then(({ apps }) => {
      editors = apps;
      for (const listener of listeners) listener();
    })
    .catch(() => undefined);
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  refresh();
  return () => void listeners.delete(listener);
}

/** The editors installed on this computer, so an "open in" menu offers no others. */
export function useInstalledEditors(): readonly EditorApp[] {
  return useSyncExternalStore(subscribe, () => editors, () => editors);
}
