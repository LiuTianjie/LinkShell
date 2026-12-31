import { useStore } from "zustand";
import { createStore } from "zustand/vanilla";
import type { DirectoryEntry } from "@linkshell/wire";
import { readOpenPortTabs, saveOpenPortTabs } from "../../core/port-tabs";
import { routerStore, type InspectorTab } from "../../core/router-store";
import { registerUnsavedWork } from "../../core/unsaved-work";

export type InspectorTabKind =
  | "new-tab"
  | "changes"
  | "terminal"
  | "files"
  | "file"
  | "ports"
  | "side"
  | "tasks"
  | "subagent"
  | "mcp"
  | "swarm";

export interface InspectorTabItem {
  id: string;
  kind: InspectorTabKind;
  title?: string;
  toolCallId?: string;
  appId?: string;
  terminalId?: string;
  port?: number;
  path?: string;
  lineSpec?: string;
  /** Bumped when an already open file is asked for again, so the viewer re-reads it. */
  reloadNonce?: number;
  /** Bumped with each explicit port request, so the preview applies `port`/`path` again. */
  portRequestNonce?: number;
}

interface InspectorScopeTabs {
  tabs: InspectorTabItem[];
  activeId: string;
}

/** An unsaved edit; kept outside the panel so unmounting it (session switch) loses nothing. */
interface InspectorFileDraft {
  text: string;
  baseText: string;
  baseModifiedAt?: number;
}

interface InspectorTabsState {
  byScope: Record<string, InspectorScopeTabs>;
  drafts: Record<string, InspectorFileDraft>;
  closedByScope: Record<string, InspectorTabItem[]>;
}

const MAX_CLOSED_TABS = 15;
const NEW_TAB_ITEM: InspectorTabItem = { id: "new-tab", kind: "new-tab" };

const DEFAULT_SCOPE_TABS: InspectorScopeTabs = {
  tabs: [NEW_TAB_ITEM],
  activeId: "new-tab",
};

const INSPECTOR_OPEN_PORT_EVENT = "linkshell-inspector-open-port";
export const INSPECTOR_FOCUS_FILE_SEARCH_EVENT = "linkshell-inspector-focus-file-search";
export const INSPECTOR_NAVIGATE_FOLDER_EVENT = "linkshell-inspector-navigate-folder";
/** A file was written from the viewer: lists showing its folder have a stale size and time. */
export const INSPECTOR_FILE_SAVED_EVENT = "linkshell-inspector-file-saved";
/** Files or folders were renamed or deleted: explorer trees and search lists refresh. */
export const INSPECTOR_FILES_CHANGED_EVENT = "linkshell-inspector-files-changed";

export function inspectorScopeKey(
  computerKey: string,
  sessionId?: string,
): string {
  return `${computerKey || "default"}::${sessionId ?? ""}`;
}

function draftKey(scopeKey: string, tabId: string): string {
  return `${scopeKey}|${tabId}`;
}

function kindToRouterTab(kind: InspectorTabKind): InspectorTab | undefined {
  switch (kind) {
    case "new-tab":
    case "changes":
    case "files":
    case "ports":
    case "mcp":
    case "terminal":
    case "tasks":
    case "side":
    case "swarm":
      return kind;
    case "file":
      return "files";
    case "subagent":
      return undefined;
  }
}

export function routerTabToTabItem(tab: InspectorTab): InspectorTabItem {
  return { id: tab, kind: tab };
}

export const inspectorTabsStore = createStore<InspectorTabsState>(() => ({
  byScope: {},
  drafts: {},
  closedByScope: {},
}));

// One window-close guard for every draft, whether or not its panel is mounted.
let releaseUnsavedGuard: (() => void) | undefined;
inspectorTabsStore.subscribe((state) => {
  const dirty = Object.keys(state.drafts).length > 0;
  if (dirty && !releaseUnsavedGuard) {
    releaseUnsavedGuard = registerUnsavedWork("inspector-file");
  } else if (!dirty && releaseUnsavedGuard) {
    releaseUnsavedGuard();
    releaseUnsavedGuard = undefined;
  }
});

export function getInspectorScopeTabs(
  computerKey: string,
  sessionId?: string,
): InspectorScopeTabs {
  const key = inspectorScopeKey(computerKey, sessionId);
  return inspectorTabsStore.getState().byScope[key] ?? DEFAULT_SCOPE_TABS;
}

export function useInspectorTabs(
  computerKey: string,
  sessionId?: string,
): InspectorScopeTabs {
  const key = inspectorScopeKey(computerKey, sessionId);
  return useStore(
    inspectorTabsStore,
    (state) => state.byScope[key] ?? DEFAULT_SCOPE_TABS,
  );
}

export function getFileDraft(
  computerKey: string,
  sessionId: string | undefined,
  tabId: string,
): InspectorFileDraft | undefined {
  return inspectorTabsStore.getState().drafts[
    draftKey(inspectorScopeKey(computerKey, sessionId), tabId)
  ];
}

export function setFileDraft(
  computerKey: string,
  sessionId: string | undefined,
  tabId: string,
  draft: InspectorFileDraft | undefined,
): void {
  const key = draftKey(inspectorScopeKey(computerKey, sessionId), tabId);
  const current = inspectorTabsStore.getState().drafts;
  if (!draft || draft.text === draft.baseText) {
    if (!(key in current)) return;
    const next = { ...current };
    delete next[key];
    inspectorTabsStore.setState({ drafts: next });
    return;
  }
  const existing = current[key];
  if (
    existing &&
    existing.text === draft.text &&
    existing.baseText === draft.baseText &&
    existing.baseModifiedAt === draft.baseModifiedAt
  ) {
    return;
  }
  inspectorTabsStore.setState({ drafts: { ...current, [key]: draft } });
}

export function useIsTabDirty(
  computerKey: string,
  sessionId: string | undefined,
  tabId: string,
): boolean {
  const key = draftKey(inspectorScopeKey(computerKey, sessionId), tabId);
  return useStore(inspectorTabsStore, (state) => key in state.drafts);
}

function isTabDirty(scopeKey: string, tabId: string): boolean {
  return draftKey(scopeKey, tabId) in inspectorTabsStore.getState().drafts;
}

type InspectorDiscardConfirm = (tab: InspectorTabItem) => Promise<boolean>;
let discardConfirm: InspectorDiscardConfirm | undefined;

type InspectorTerminalCloseHandler = (
  computerKey: string,
  terminalId: string,
) => void;
let terminalCloseHandler: InspectorTerminalCloseHandler | undefined;

/** The mounted workbench supplies its dialog, so closing from a menu or shortcut asks too. */
export function setInspectorDiscardConfirm(
  confirm: InspectorDiscardConfirm | undefined,
): () => void {
  discardConfirm = confirm;
  return () => {
    if (discardConfirm === confirm) discardConfirm = undefined;
  };
}

/** The mounted workbench wires host terminal closure when a flat terminal tab is closed. */
export function setInspectorTerminalCloseHandler(
  handler: InspectorTerminalCloseHandler | undefined,
): () => void {
  terminalCloseHandler = handler;
  return () => {
    if (terminalCloseHandler === handler) terminalCloseHandler = undefined;
  };
}

let activeScope: { computerKey: string; sessionId?: string } | undefined;

/** Which scope the visible workbench shows; the target of Cmd+W and Ctrl+Tab. */
export function setActiveInspectorScope(
  scope: { computerKey: string; sessionId?: string } | undefined,
): void {
  activeScope = scope;
}

export function openInspectorTab(
  computerKey: string,
  sessionId: string | undefined,
  item: InspectorTabItem,
  options?: { replaceTabId?: string; openPanel?: boolean },
): void {
  const key = inspectorScopeKey(computerKey, sessionId);
  inspectorTabsStore.setState((state) => {
    const current = state.byScope[key] ?? DEFAULT_SCOPE_TABS;
    const existingIdx = current.tabs.findIndex((t) => t.id === item.id);
    let nextTabs: InspectorTabItem[];
    if (existingIdx >= 0) {
      nextTabs = current.tabs.map((t, idx) =>
        idx === existingIdx ? { ...t, ...item } : t,
      );
    } else if (options?.replaceTabId) {
      const replaceIdx = current.tabs.findIndex(
        (t) => t.id === options.replaceTabId,
      );
      if (replaceIdx >= 0) {
        nextTabs = current.tabs.map((t, idx) =>
          idx === replaceIdx ? item : t,
        );
      } else {
        nextTabs = [...current.tabs, item];
      }
    } else if (
      item.kind !== "new-tab" &&
      current.tabs.length === 1 &&
      current.tabs[0]?.id === "new-tab"
    ) {
      nextTabs = [item];
    } else {
      nextTabs = [...current.tabs, item];
    }
    return {
      byScope: {
        ...state.byScope,
        [key]: {
          tabs: nextTabs,
          activeId: item.id,
        },
      },
    };
  });

  const routerTab = kindToRouterTab(item.kind);
  if (options?.openPanel !== false) {
    const router = routerStore.getState();
    if (!router.inspectorOpen || (routerTab && router.inspectorTab !== routerTab)) {
      routerStore.setState({
        inspectorOpen: true,
        ...(routerTab ? { inspectorTab: routerTab } : {}),
      });
    }
  } else if (routerTab && routerStore.getState().inspectorTab !== routerTab) {
    routerStore.setState({ inspectorTab: routerTab });
  }
}

export function activateInspectorTab(
  computerKey: string,
  sessionId: string | undefined,
  tabId: string,
): void {
  const key = inspectorScopeKey(computerKey, sessionId);
  const current = inspectorTabsStore.getState().byScope[key] ?? DEFAULT_SCOPE_TABS;
  const target = current.tabs.find((t) => t.id === tabId);
  if (!target) return;
  inspectorTabsStore.setState((state) => ({
    byScope: {
      ...state.byScope,
      [key]: {
        ...(state.byScope[key] ?? DEFAULT_SCOPE_TABS),
        activeId: tabId,
      },
    },
  }));
  const routerTab = kindToRouterTab(target.kind);
  if (routerTab && routerStore.getState().inspectorTab !== routerTab) {
    routerStore.setState({ inspectorTab: routerTab });
  }
}

function toRestorableClosedTab(tab: InspectorTabItem): InspectorTabItem | null {
  if (tab.kind === "new-tab") return null;
  if (tab.kind === "terminal") {
    // Reopening a closed terminal tab should open/attach a live shell rather than a dead PTY id.
    return {
      id: "terminal",
      kind: "terminal",
      ...(tab.title ? { title: tab.title } : {}),
    };
  }
  return { ...tab };
}

/** Closes without asking; discards the tab's draft. Use `requestCloseInspectorTab` from UI. */
export function closeInspectorTab(
  computerKey: string,
  sessionId: string | undefined,
  tabId: string,
  options?: { recordClosed?: boolean },
): void {
  const key = inspectorScopeKey(computerKey, sessionId);
  const before = inspectorTabsStore.getState().byScope[key] ?? DEFAULT_SCOPE_TABS;
  // Once no tool tabs remain (only the empty `new-tab` placeholder is left), closing again collapses the panel.
  if (
    before.tabs.length === 1 &&
    before.tabs[0]?.id === "new-tab" &&
    tabId === "new-tab"
  ) {
    routerStore.getState().toggleInspector(false);
    return;
  }
  let nextActiveKind: InspectorTabKind = "new-tab";
  inspectorTabsStore.setState((state) => {
    const current = state.byScope[key] ?? DEFAULT_SCOPE_TABS;
    const closedIdx = current.tabs.findIndex((t) => t.id === tabId);
    if (closedIdx < 0) return state;
    const closedTab = current.tabs[closedIdx]!;
    const drafts = { ...state.drafts };
    delete drafts[draftKey(key, tabId)];
    const restorable =
      options?.recordClosed === false ? null : toRestorableClosedTab(closedTab);
    let closedByScope = state.closedByScope;
    if (restorable) {
      const existingHistory = state.closedByScope[key] ?? [];
      const deduped = existingHistory.filter((item) => item.id !== restorable.id);
      closedByScope = {
        ...state.closedByScope,
        [key]: [restorable, ...deduped].slice(0, MAX_CLOSED_TABS),
      };
    }
    const remaining = current.tabs.filter((t) => t.id !== tabId);
    if (remaining.length === 0) {
      nextActiveKind = "new-tab";
      return {
        drafts,
        closedByScope,
        byScope: {
          ...state.byScope,
          [key]: DEFAULT_SCOPE_TABS,
        },
      };
    }
    const nextActive =
      current.activeId === tabId
        ? (remaining[Math.min(closedIdx, remaining.length - 1)] ?? remaining[0]!)
        : (remaining.find((t) => t.id === current.activeId) ?? remaining[0]!);
    nextActiveKind = nextActive.kind;
    return {
      drafts,
      closedByScope,
      byScope: {
        ...state.byScope,
        [key]: {
          tabs: remaining,
          activeId: nextActive.id,
        },
      },
    };
  });
  const routerTab = kindToRouterTab(nextActiveKind);
  if (routerTab && routerStore.getState().inspectorTab !== routerTab) {
    routerStore.setState({ inspectorTab: routerTab });
  }
}

/** Reopens the most recently closed tab in the given (or active) inspector scope. */
export function reopenLastClosedInspectorTab(
  computerKey?: string,
  sessionId?: string,
): boolean {
  const target =
    computerKey !== undefined
      ? { computerKey, sessionId }
      : activeScope;
  if (!target) return false;
  const key = inspectorScopeKey(target.computerKey, target.sessionId);
  const stack = inspectorTabsStore.getState().closedByScope[key];
  if (!stack || stack.length === 0) return false;
  const [restored, ...rest] = stack;
  if (!restored) return false;
  inspectorTabsStore.setState((state) => ({
    closedByScope: {
      ...state.closedByScope,
      [key]: rest,
    },
  }));
  const itemToOpen: InspectorTabItem =
    restored.kind === "file"
      ? { ...restored, reloadNonce: (restored.reloadNonce ?? 0) + 1 }
      : restored;
  openInspectorTab(target.computerKey, target.sessionId, itemToOpen, {
    openPanel: true,
  });
  return true;
}

export function useHasClosedInspectorTabs(
  computerKey: string,
  sessionId?: string,
): boolean {
  const key = inspectorScopeKey(computerKey, sessionId);
  return useStore(
    inspectorTabsStore,
    (state) => (state.closedByScope[key]?.length ?? 0) > 0,
  );
}

/** Reorders a tab from `fromId` to the position currently occupied by `toId`. */
export function reorderInspectorTabs(
  computerKey: string,
  sessionId: string | undefined,
  fromId: string,
  toId: string,
): void {
  if (!fromId || !toId || fromId === toId) return;
  const key = inspectorScopeKey(computerKey, sessionId);
  inspectorTabsStore.setState((state) => {
    const current = state.byScope[key];
    if (!current || current.tabs.length < 2) return state;
    const fromIdx = current.tabs.findIndex((t) => t.id === fromId);
    const toIdx = current.tabs.findIndex((t) => t.id === toId);
    if (fromIdx < 0 || toIdx < 0 || fromIdx === toIdx) return state;
    const nextTabs = current.tabs.slice();
    const [moved] = nextTabs.splice(fromIdx, 1);
    if (!moved) return state;
    nextTabs.splice(toIdx, 0, moved);
    return {
      byScope: {
        ...state.byScope,
        [key]: {
          ...current,
          tabs: nextTabs,
        },
      },
    };
  });
}

/** Closes every tab in the scope except `keepTabId` (asking on unsaved drafts). */
export async function requestCloseOtherInspectorTabs(
  computerKey: string,
  sessionId: string | undefined,
  keepTabId: string,
): Promise<number> {
  const scope = getInspectorScopeTabs(computerKey, sessionId);
  const targets = scope.tabs.filter((t) => t.id !== keepTabId).map((t) => t.id);
  let closed = 0;
  for (const id of targets) {
    if (await requestCloseInspectorTab(computerKey, sessionId, id)) {
      closed += 1;
    }
  }
  activateInspectorTab(computerKey, sessionId, keepTabId);
  return closed;
}

/** Closes all tabs positioned to the right of `pivotTabId` (asking on unsaved drafts). */
export async function requestCloseInspectorTabsToRight(
  computerKey: string,
  sessionId: string | undefined,
  pivotTabId: string,
): Promise<number> {
  const scope = getInspectorScopeTabs(computerKey, sessionId);
  const pivotIdx = scope.tabs.findIndex((t) => t.id === pivotTabId);
  if (pivotIdx < 0 || pivotIdx >= scope.tabs.length - 1) return 0;
  const targets = scope.tabs.slice(pivotIdx + 1).map((t) => t.id);
  let closed = 0;
  for (const id of targets) {
    if (await requestCloseInspectorTab(computerKey, sessionId, id)) {
      closed += 1;
    }
  }
  return closed;
}

/** Closes a tab, first asking when it holds an unsaved edit. Resolves whether it closed. */
export async function requestCloseInspectorTab(
  computerKey: string,
  sessionId: string | undefined,
  tabId: string,
): Promise<boolean> {
  const key = inspectorScopeKey(computerKey, sessionId);
  const tab = (inspectorTabsStore.getState().byScope[key] ?? DEFAULT_SCOPE_TABS).tabs.find(
    (t) => t.id === tabId,
  );
  if (!tab) return false;
  if (isTabDirty(key, tabId)) {
    // Without a dialog to ask through, keeping the edit is the only safe answer.
    if (!discardConfirm) return false;
    activateInspectorTab(computerKey, sessionId, tabId);
    if (!(await discardConfirm(tab))) return false;
  }
  closeInspectorTab(computerKey, sessionId, tabId);
  if (tab.kind === "terminal" && tab.terminalId) {
    terminalCloseHandler?.(computerKey, tab.terminalId);
  }
  return true;
}

/**
 * Cmd+W inside the inspector: closes the visible scope's active tab, or collapses the panel
 * when only the empty `new-tab` placeholder remains. False when the inspector is closed.
 */
export function closeActiveInspectorTab(): boolean {
  if (!activeScope || !routerStore.getState().inspectorOpen) return false;
  const { computerKey, sessionId } = activeScope;
  const scope = getInspectorScopeTabs(computerKey, sessionId);
  if (scope.tabs.length === 1 && scope.tabs[0]?.id === "new-tab") {
    routerStore.getState().toggleInspector(false);
    return true;
  }
  const target = scope.tabs.find((t) => t.id === scope.activeId) ?? scope.tabs[0];
  if (!target) return false;
  void requestCloseInspectorTab(computerKey, sessionId, target.id);
  return true;
}

/** Ctrl+Tab / Ctrl+Shift+Tab between the visible scope's tabs. */
export function cycleInspectorTab(direction: 1 | -1): boolean {
  if (!activeScope || !routerStore.getState().inspectorOpen) return false;
  const { computerKey, sessionId } = activeScope;
  const scope = getInspectorScopeTabs(computerKey, sessionId);
  if (scope.tabs.length < 2) return false;
  const idx = Math.max(0, scope.tabs.findIndex((t) => t.id === scope.activeId));
  const next = scope.tabs[(idx + direction + scope.tabs.length) % scope.tabs.length];
  if (!next) return false;
  activateInspectorTab(computerKey, sessionId, next.id);
  return true;
}

/** Mod+P: the Files tab with its search focused. */
export function openInspectorGoToFile(): boolean {
  if (!activeScope) return false;
  const { computerKey, sessionId } = activeScope;
  openInspectorTab(computerKey, sessionId, { id: "files", kind: "files" });
  if (typeof window !== "undefined") {
    // A panel that is already there answers the event; one that mounts for this request (the
    // inspector was closed, or showed another tab) takes the pending request when it appears.
    fileSearchFocusPending = true;
    window.dispatchEvent(new CustomEvent(INSPECTOR_FOCUS_FILE_SEARCH_EVENT));
  }
  return true;
}

export interface PendingFilesFolderListing {
  path: string;
  parent?: string;
  entries: DirectoryEntry[];
  truncated?: boolean;
  hidden: boolean;
}

export interface PendingFilesFolderRequest {
  path: string;
  initialListing?: PendingFilesFolderListing;
}

let fileSearchFocusPending = false;
let pendingFilesFolder:
  | (PendingFilesFolderRequest & { computerKey: string })
  | undefined;

/** The Files panel calls this once its search field exists; true when ⌘P is waiting for it. */
export function takeFileSearchFocus(): boolean {
  const pending = fileSearchFocusPending;
  fileSearchFocusPending = false;
  return pending;
}

/** Reads the pending folder target without consuming it (safe in render/useState initializers). */
export function peekPendingFilesFolder(computerKey: string): string | undefined {
  const owner = computerKey || "default";
  if (!pendingFilesFolder || pendingFilesFolder.computerKey !== owner) {
    return undefined;
  }
  return pendingFilesFolder.path;
}

/** Switches to the Files tab and directs `FilesPanel` to open `folderPath`. */
export function openFolderInInspectorFiles(
  computerKey: string,
  sessionId: string | undefined,
  folderPath: string,
  options?: {
    replaceTabId?: string;
    openPanel?: boolean;
    initialListing?: PendingFilesFolderListing;
  },
): void {
  const trimmed = folderPath.trim();
  if (!trimmed) return;
  const owner = computerKey || "default";
  const request: PendingFilesFolderRequest = {
    path: trimmed,
    ...(options?.initialListing
      ? { initialListing: options.initialListing }
      : {}),
  };

  const replaceTabId = options?.replaceTabId;
  let activateFiles = true;
  let shouldNavigate = true;

  if (replaceTabId && replaceTabId !== "files") {
    const key = inspectorScopeKey(computerKey, sessionId);
    const before =
      inspectorTabsStore.getState().byScope[key] ?? DEFAULT_SCOPE_TABS;
    const hasReplaceTarget = before.tabs.some((t) => t.id === replaceTabId);
    const hasFiles = before.tabs.some((t) => t.id === "files");
    // If the user switched away while a folder link was probing as a file,
    // drop the temporary tab without stealing focus or hijacking an open Files tab.
    if (hasReplaceTarget && before.activeId !== replaceTabId) {
      activateFiles = false;
      shouldNavigate = !hasFiles;
    }
    if (shouldNavigate) {
      pendingFilesFolder = { computerKey: owner, ...request };
    }
    inspectorTabsStore.setState((state) => {
      const current = state.byScope[key] ?? DEFAULT_SCOPE_TABS;
      const filesTab: InspectorTabItem = { id: "files", kind: "files" };
      const currentHasFiles = current.tabs.some((t) => t.id === "files");
      let nextTabs: InspectorTabItem[];
      if (currentHasFiles) {
        nextTabs = current.tabs.filter((t) => t.id !== replaceTabId);
      } else {
        const replaceIdx = current.tabs.findIndex((t) => t.id === replaceTabId);
        if (replaceIdx >= 0) {
          nextTabs = current.tabs.map((t, idx) =>
            idx === replaceIdx ? filesTab : t,
          );
        } else {
          nextTabs =
            current.tabs.length === 1 && current.tabs[0]?.id === "new-tab"
              ? [filesTab]
              : [...current.tabs, filesTab];
        }
      }
      const nextDrafts = { ...state.drafts };
      delete nextDrafts[draftKey(key, replaceTabId)];
      const nextActiveId = activateFiles
        ? "files"
        : (nextTabs.find((t) => t.id === current.activeId)?.id ??
          nextTabs[0]?.id ??
          "files");
      return {
        drafts: nextDrafts,
        byScope: {
          ...state.byScope,
          [key]: {
            tabs: nextTabs,
            activeId: nextActiveId,
          },
        },
      };
    });
    if (activateFiles) {
      if (options?.openPanel !== false) {
        const router = routerStore.getState();
        if (!router.inspectorOpen || router.inspectorTab !== "files") {
          routerStore.setState({ inspectorOpen: true, inspectorTab: "files" });
        }
      } else if (routerStore.getState().inspectorTab !== "files") {
        routerStore.setState({ inspectorTab: "files" });
      }
    }
  } else {
    pendingFilesFolder = { computerKey: owner, ...request };
    openInspectorTab(
      computerKey,
      sessionId,
      { id: "files", kind: "files" },
      { openPanel: options?.openPanel ?? true },
    );
  }

  if (shouldNavigate && typeof window !== "undefined") {
    window.dispatchEvent(
      new CustomEvent(INSPECTOR_NAVIGATE_FOLDER_EVENT, {
        detail: { computerKey: owner, ...request },
      }),
    );
  }
}

/** Consumes a pending folder-navigation request when `FilesPanel` mounts or hears the event. */
export function takePendingFilesFolder(
  computerKey: string,
): PendingFilesFolderRequest | undefined {
  const owner = computerKey || "default";
  if (!pendingFilesFolder || pendingFilesFolder.computerKey !== owner) {
    return undefined;
  }
  const { path, initialListing } = pendingFilesFolder;
  pendingFilesFolder = undefined;
  return {
    path,
    ...(initialListing ? { initialListing } : {}),
  };
}

export function openSubagentInInspector(
  computerKey: string,
  sessionId: string | undefined,
  sub: { toolCallId: string; title?: string; agent?: string },
): void {
  openInspectorTab(
    computerKey,
    sessionId,
    {
      id: `subagent:${sub.toolCallId}`,
      kind: "subagent",
      toolCallId: sub.toolCallId,
      title: sub.title || sub.agent,
    },
    { openPanel: true },
  );
}

function splitFileSpecPath(specOrPath: string): { path: string; suffix: string } {
  const hashIdx = specOrPath.lastIndexOf("#L");
  if (hashIdx > 0) {
    const anchor = specOrPath.slice(hashIdx + 2);
    if (/^(\d+)(?:C\d+)?(?:-L?(\d+)(?:C\d+)?)?$/i.test(anchor)) {
      return { path: specOrPath.slice(0, hashIdx), suffix: specOrPath.slice(hashIdx) };
    }
  }
  const colonMatch = /^(.*?):(\d+)(?::\d+)?(?:-L?(\d+)(?::\d+)?)?$/i.exec(specOrPath);
  if (colonMatch && colonMatch[1] && !/^[A-Za-z]$/.test(colonMatch[1])) {
    return { path: colonMatch[1], suffix: specOrPath.slice(colonMatch[1].length) };
  }
  return { path: specOrPath, suffix: "" };
}

function normalizeFileTabMatchKey(filePath: string): string {
  const clean = filePath.replace(/[\\/]+$/, "");
  if (/^[A-Za-z]:[\\/]/.test(clean) || clean.startsWith("\\\\")) {
    return clean.replace(/\\/g, "/").toLowerCase();
  }
  return clean || filePath;
}

function basenameOfFile(filePath: string): string {
  const cleaned = filePath.replace(/[\\/]+$/, "");
  if (!cleaned) return filePath;
  const parts = cleaned.split(/[\\/]/);
  return parts[parts.length - 1] || cleaned;
}

function normalizeComparePath(p: string): string {
  const clean = p.replace(/\\/g, "/");
  return clean.length > 1 ? clean.replace(/\/+$/, "") : clean;
}

export function isSameOrDescendantPath(candidate: string, target: string): boolean {
  const cand = normalizeComparePath(candidate);
  const tgt = normalizeComparePath(target);
  if (!cand || !tgt) return false;
  if (cand === tgt) return true;
  const prefix = tgt === "/" ? "/" : `${tgt}/`;
  return cand.startsWith(prefix);
}

export function rebaseRenamedPath(
  candidate: string,
  oldTarget: string,
  newTarget: string,
): string {
  const normCand = normalizeComparePath(candidate);
  const normOld = normalizeComparePath(oldTarget);
  if (normCand === normOld) return newTarget;
  const oldPrefix = normOld === "/" ? "/" : `${normOld}/`;
  if (!normCand.startsWith(oldPrefix)) return candidate;
  const rel = candidate.replace(/\\/g, "/").slice(oldPrefix.length);
  const useBackslash = newTarget.includes("\\") && !newTarget.includes("/");
  const trimmedNew = newTarget.replace(/[\\/]+$/, "");
  return `${trimmedNew}${useBackslash ? "\\" : "/"}${useBackslash ? rel.replace(/\//g, "\\") : rel}`;
}

export function findDirtyFileTabsForPath(
  computerKey: string,
  targetPath: string,
): InspectorTabItem[] {
  const prefix = `${computerKey || "default"}::`;
  const state = inspectorTabsStore.getState();
  const dirtyTabs: InspectorTabItem[] = [];
  for (const [scopeKey, scope] of Object.entries(state.byScope)) {
    if (!scopeKey.startsWith(prefix)) continue;
    for (const tab of scope.tabs) {
      if (tab.kind !== "file" || !tab.path) continue;
      if (!isSameOrDescendantPath(tab.path, targetPath)) continue;
      if (isTabDirty(scopeKey, tab.id)) {
        dirtyTabs.push(tab);
      }
    }
  }
  return dirtyTabs;
}

export function retargetOpenTabsAfterRename(
  computerKey: string,
  oldPath: string,
  newPath: string,
): void {
  const prefix = `${computerKey || "default"}::`;
  inspectorTabsStore.setState((state) => {
    let changed = false;
    const nextByScope = { ...state.byScope };
    const nextDrafts = { ...state.drafts };
    const nextClosedByScope = { ...state.closedByScope };

    for (const [scopeKey, scope] of Object.entries(state.byScope)) {
      if (!scopeKey.startsWith(prefix)) continue;
      let scopeChanged = false;
      let nextActiveId = scope.activeId;
      const nextTabs: InspectorTabItem[] = [];

      for (const tab of scope.tabs) {
        if (tab.kind !== "file" || !tab.path || !isSameOrDescendantPath(tab.path, oldPath)) {
          nextTabs.push(tab);
          continue;
        }
        scopeChanged = true;
        changed = true;
        const updatedPath = rebaseRenamedPath(tab.path, oldPath, newPath);
        const updatedId = `file:${updatedPath}`;
        let updatedSpec = updatedPath;
        if (tab.lineSpec && tab.lineSpec.startsWith(tab.path)) {
          updatedSpec = `${updatedPath}${tab.lineSpec.slice(tab.path.length)}`;
        }
        if (scope.activeId === tab.id) {
          nextActiveId = updatedId;
        }
        delete nextDrafts[draftKey(scopeKey, tab.id)];
        delete nextDrafts[draftKey(scopeKey, updatedId)];
        nextTabs.push({
          ...tab,
          id: updatedId,
          path: updatedPath,
          lineSpec: updatedSpec,
          title: basenameOfFile(updatedPath),
          reloadNonce: (tab.reloadNonce ?? 0) + 1,
        });
      }

      if (scopeChanged) {
        nextByScope[scopeKey] = {
          tabs: nextTabs,
          activeId: nextActiveId,
        };
      }
    }

    for (const [scopeKey, closed] of Object.entries(state.closedByScope)) {
      if (!scopeKey.startsWith(prefix)) continue;
      let closedChanged = false;
      const updated = closed.map((tab) => {
        if (tab.kind !== "file" || !tab.path || !isSameOrDescendantPath(tab.path, oldPath)) {
          return tab;
        }
        closedChanged = true;
        changed = true;
        const updatedPath = rebaseRenamedPath(tab.path, oldPath, newPath);
        const updatedId = `file:${updatedPath}`;
        return {
          ...tab,
          id: updatedId,
          path: updatedPath,
          lineSpec: updatedPath,
          title: basenameOfFile(updatedPath),
        };
      });
      if (closedChanged) {
        nextClosedByScope[scopeKey] = updated;
      }
    }

    return changed
      ? { byScope: nextByScope, drafts: nextDrafts, closedByScope: nextClosedByScope }
      : state;
  });
}

export function closeOpenTabsForDeletedPath(
  computerKey: string,
  targetPath: string,
): void {
  const prefix = `${computerKey || "default"}::`;
  const state = inspectorTabsStore.getState();
  const toClose: Array<{ sessionId: string | undefined; tabId: string }> = [];
  for (const [scopeKey, scope] of Object.entries(state.byScope)) {
    if (!scopeKey.startsWith(prefix)) continue;
    const rawSession = scopeKey.slice(prefix.length);
    const sessionId = rawSession || undefined;
    for (const tab of scope.tabs) {
      if (tab.kind === "file" && tab.path && isSameOrDescendantPath(tab.path, targetPath)) {
        toClose.push({ sessionId, tabId: tab.id });
      }
    }
  }
  for (const item of toClose) {
    closeInspectorTab(computerKey || "default", item.sessionId, item.tabId, {
      recordClosed: false,
    });
  }
  inspectorTabsStore.setState((prev) => {
    let changed = false;
    const nextClosedByScope = { ...prev.closedByScope };
    for (const [scopeKey, closed] of Object.entries(prev.closedByScope)) {
      if (!scopeKey.startsWith(prefix)) continue;
      const filtered = closed.filter(
        (tab) =>
          !(tab.kind === "file" && tab.path && isSameOrDescendantPath(tab.path, targetPath)),
      );
      if (filtered.length !== closed.length) {
        nextClosedByScope[scopeKey] = filtered;
        changed = true;
      }
    }
    return changed ? { closedByScope: nextClosedByScope } : prev;
  });
}

/**
 * Updates a file tab's path/title after fallback resolution locates the real file on disk
 * (e.g. an out-of-repo file opened via a bare filename or sibling-repo link). Keeps the tab
 * mounted seamlessly when no duplicate tab exists, or activates the existing tab if the real
 * path is already open.
 */
export function retargetResolvedFileTab(
  computerKey: string,
  sessionId: string | undefined,
  tabId: string,
  resolvedPath: string,
): void {
  const cleanResolved = resolvedPath.trim();
  if (!cleanResolved) return;
  const scopeKey = inspectorScopeKey(computerKey, sessionId);
  const matchKey = normalizeFileTabMatchKey(cleanResolved);

  inspectorTabsStore.setState((state) => {
    const scope = state.byScope[scopeKey];
    if (!scope) return state;
    const idx = scope.tabs.findIndex((t) => t.id === tabId && t.kind === "file");
    if (idx < 0) return state;
    const current = scope.tabs[idx]!;
    if (current.path && normalizeFileTabMatchKey(current.path) === matchKey) {
      return state;
    }

    const suffix = current.lineSpec ? splitFileSpecPath(current.lineSpec).suffix : "";
    const nextLineSpec = suffix ? `${cleanResolved}${suffix}` : cleanResolved;

    const duplicate = scope.tabs.find(
      (t) =>
        t.id !== tabId &&
        t.kind === "file" &&
        Boolean(t.path) &&
        normalizeFileTabMatchKey(t.path!) === matchKey,
    );
    if (duplicate) {
      const nextTabs = scope.tabs
        .filter((t) => t.id !== tabId)
        .map((t) =>
          t.id === duplicate.id
            ? {
                ...t,
                ...(suffix ? { lineSpec: nextLineSpec } : {}),
                reloadNonce: (t.reloadNonce ?? 0) + 1,
              }
            : t,
        );
      return {
        byScope: {
          ...state.byScope,
          [scopeKey]: {
            tabs: nextTabs,
            activeId: scope.activeId === tabId ? duplicate.id : scope.activeId,
          },
        },
      };
    }

    const nextTabs = scope.tabs.map((t) =>
      t.id === tabId
        ? {
            ...t,
            path: cleanResolved,
            lineSpec: nextLineSpec,
            title: basenameOfFile(cleanResolved),
          }
        : t,
    );
    return {
      byScope: {
        ...state.byScope,
        [scopeKey]: {
          ...scope,
          tabs: nextTabs,
        },
      },
    };
  });
}

export function openFileTabInInspector(
  computerKey: string,
  sessionId: string | undefined,
  specOrPath: string,
  options?: { replaceTabId?: string; openPanel?: boolean },
): void {
  const trimmed = specOrPath.trim();
  if (!trimmed) return;
  const parsed = splitFileSpecPath(trimmed);
  if (!parsed.path) return;
  const matchKey = normalizeFileTabMatchKey(parsed.path);
  const existing = getInspectorScopeTabs(computerKey, sessionId).tabs.find(
    (t) =>
      t.id === `file:${parsed.path}` ||
      (t.kind === "file" &&
        Boolean(t.path) &&
        normalizeFileTabMatchKey(t.path!) === matchKey),
  );
  const canonicalPath = existing?.path ?? parsed.path;
  const id = existing?.id ?? `file:${canonicalPath}`;
  const lineSpec = parsed.suffix ? `${canonicalPath}${parsed.suffix}` : canonicalPath;
  openInspectorTab(
    computerKey,
    sessionId,
    {
      id,
      kind: "file",
      path: canonicalPath,
      lineSpec,
      title: basenameOfFile(canonicalPath),
      // Asking for an open file again means "show me what is on disk now".
      reloadNonce: existing ? (existing.reloadNonce ?? 0) + 1 : 0,
    },
    {
      replaceTabId: options?.replaceTabId,
      openPanel: options?.openPanel ?? true,
    },
  );
}

export function requestOpenPortInInspector(
  computerKey: string,
  sessionId: string | undefined,
  port: number,
  path?: string,
  replaceTabId?: string,
): void {
  if (!Number.isInteger(port) || port < 1 || port > 65535) return;
  const storageKey = computerKey || "default";
  const existing = readOpenPortTabs(storageKey);
  const nextTabs = existing.tabs.some((t) => t.port === port)
    ? existing.tabs
    : [...existing.tabs, { port, revision: 0 }];
  saveOpenPortTabs(storageKey, {
    tabs: nextTabs,
    selected: port,
    focused: true,
  });

  const current = getInspectorScopeTabs(computerKey, sessionId).tabs.find(
    (t) => t.id === "ports",
  );
  // The tab item carries the request, so a Ports panel that mounts after this still sees it.
  openInspectorTab(
    computerKey,
    sessionId,
    {
      id: "ports",
      kind: "ports",
      port,
      path,
      portRequestNonce: (current?.portRequestNonce ?? 0) + 1,
    },
    { replaceTabId, openPanel: true },
  );

  if (typeof window !== "undefined") {
    window.dispatchEvent(
      new CustomEvent(INSPECTOR_OPEN_PORT_EVENT, {
        detail: { computerKey, port, path },
      }),
    );
  }
}

export function openTerminalTabInInspector(
  computerKey: string,
  sessionId: string | undefined,
  terminal: { id: string; title?: string },
  options?: { replaceTabId?: string; openPanel?: boolean },
): void {
  const scope = getInspectorScopeTabs(computerKey, sessionId);
  const placeholder = scope.tabs.find(
    (t) => t.kind === "terminal" && !t.terminalId,
  );
  const replaceTabId = options?.replaceTabId ?? placeholder?.id;
  openInspectorTab(
    computerKey,
    sessionId,
    {
      id: `terminal:${terminal.id}`,
      kind: "terminal",
      terminalId: terminal.id,
      title: terminal.title,
    },
    {
      replaceTabId,
      openPanel: options?.openPanel ?? true,
    },
  );
}

/** Upgrades a legacy unbound `id: "terminal"` placeholder tab in-place to a concrete terminal tab. */
export function promotePlaceholderTerminalTab(
  computerKey: string,
  sessionId: string | undefined,
  terminal: { id: string; title?: string },
): void {
  const key = inspectorScopeKey(computerKey, sessionId);
  const targetId = `terminal:${terminal.id}`;
  inspectorTabsStore.setState((state) => {
    const current = state.byScope[key];
    if (!current) return state;
    const placeholderIdx = current.tabs.findIndex(
      (t) => t.kind === "terminal" && !t.terminalId,
    );
    if (placeholderIdx < 0) return state;
    const placeholder = current.tabs[placeholderIdx]!;
    const alreadyExists = current.tabs.some(
      (t) => t.id === targetId || (t.kind === "terminal" && t.terminalId === terminal.id),
    );
    let nextTabs: InspectorTabItem[];
    if (alreadyExists) {
      nextTabs = current.tabs.filter((_, idx) => idx !== placeholderIdx);
    } else {
      nextTabs = current.tabs.map((t, idx) =>
        idx === placeholderIdx
          ? {
              id: targetId,
              kind: "terminal" as const,
              terminalId: terminal.id,
              title: terminal.title,
            }
          : t,
      );
    }
    const nextActiveId =
      current.activeId === placeholder.id ? targetId : current.activeId;
    return {
      byScope: {
        ...state.byScope,
        [key]: {
          tabs: nextTabs,
          activeId: nextActiveId,
        },
      },
    };
  });
}

/** Toggles the flat Swarm Board inspector tab open/closed (matches Antigravity `sidecar://` pill behavior). */
export function toggleSwarmInspectorTab(
  computerKey: string,
  sessionId: string | undefined,
): boolean {
  const scope = getInspectorScopeTabs(computerKey, sessionId);
  const { inspectorOpen } = routerStore.getState();
  if (inspectorOpen && scope.activeId === "swarm") {
    routerStore.getState().toggleInspector(false);
    return false;
  }
  openInspectorTab(
    computerKey,
    sessionId,
    { id: "swarm", kind: "swarm" },
    { openPanel: true },
  );
  return true;
}

export function resetInspectorTabsForTests(): void {
  inspectorTabsStore.setState({ byScope: {}, drafts: {}, closedByScope: {} });
  activeScope = undefined;
  discardConfirm = undefined;
  terminalCloseHandler = undefined;
  fileSearchFocusPending = false;
  pendingFilesFolder = undefined;
}
