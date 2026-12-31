import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type DragEvent,
  type JSX,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react";
import { useStore } from "zustand";
import { createStore, type StoreApi } from "zustand/vanilla";
import { subagentDisplay, type ClientState } from "@linkshell/client-core";
import {
  DESKTOP_COMMAND_EVENT,
  type NativeContextMenuItem,
} from "../../bridge/desktop-bridge";
import {
  DESKTOP_SHORTCUTS,
  REOPEN_TAB_EVENT,
  formatShortcut,
  isImeComposing,
  matchesShortcut,
  useDesktopCommand,
} from "../../bridge/shortcuts";
import { TranscriptResultPanel } from "../session/TranscriptWidgetView";
import {
  INSPECTOR_DEFAULT_WIDTH,
  INSPECTOR_MAX_WIDTH,
  INSPECTOR_MIN_WIDTH,
  WORKBENCH_MAIN_MIN_WIDTH,
  routerStore,
  type InspectorTab,
} from "../../core/router-store";
import {
  MAX_TERMINAL_FONT_SIZE,
  MIN_TERMINAL_FONT_SIZE,
} from "../../core/terminal-replay";
import { DesktopIcon, SubagentGlyph, type DesktopIconName } from "../../icons";
import {
  Badge,
  ContextMenu,
  ErrorBoundary,
  IconButton,
  Menu,
  MenuItem,
  MenuLabel,
  MenuSeparator,
  SplitResizer,
  showToast,
  useDialogs,
} from "../../primitives";
import {
  ChangesPanel,
  useSessionChangeEntriesFromStore,
  type ChangesStatsSummary,
} from "./ChangesPanel";
import { FilesPanel } from "./FilesPanel";
import {
  FileViewerTabPanel,
  canOpenOnThisComputer,
  openPathInExternalApp,
} from "./FileViewerTabPanel";
import { FileExtBadge, formatCompactStat } from "./file-ext-badge";
import {
  useConnectionTargetPlatform,
  useInspectorI18n,
} from "./i18n-inspector";
import { InspectorNewTabView, McpAppList } from "./InspectorNewTabView";
import {
  activateInspectorTab,
  closeInspectorTab,
  cycleInspectorTab,
  inspectorScopeKey,
  inspectorTabsStore,
  openFileTabInInspector,
  openInspectorTab,
  openTerminalTabInInspector,
  promotePlaceholderTerminalTab,
  reopenLastClosedInspectorTab,
  reorderInspectorTabs,
  requestCloseInspectorTab,
  requestCloseInspectorTabsToRight,
  requestCloseOtherInspectorTabs,
  routerTabToTabItem,
  setActiveInspectorScope,
  setInspectorDiscardConfirm,
  setInspectorTerminalCloseHandler,
  useHasClosedInspectorTabs,
  useInspectorTabs,
  useIsTabDirty,
  type InspectorTabItem,
  type InspectorTabKind,
} from "./inspector-tabs-store";
import { McpAppPanel, useMcpAppsDiscovery } from "./McpAppPanel";
import { PreviewPanel } from "./PreviewPanel";
import { SideChatTabPanel } from "./SideChatTabPanel";
import { agentHasSide, sideCommandName } from "./side-chat-store";
import { SubagentTabPanel } from "./SubagentTabPanel";
import {
  SwarmPanel,
  countActiveSwarmMembers,
  useSwarmDiscovery,
} from "./SwarmPanel";
import { countRunningTasksAndSubagents, TasksPanel } from "./TasksPanel";
import { TerminalPanel } from "./TerminalPanel";
import { isDispatchingOpenFileInInspector } from "../session/session-helpers";
import {
  getTerminalStageController,
  type TerminalAlertTone,
} from "./terminal-runtime";
import { useInspectorConnection } from "./use-inspector-connection";
import "./InspectorWorkbench.css";

const INSPECTOR_OPEN_FILE_EVENT = "linkshell-inspector-open-file";
const INSPECTOR_TAB_DRAG_MIME = "text/x-linkshell-tab";
const NO_VIEWS_STORE: StoreApi<Pick<ClientState, "views">> = createStore(() => ({
  views: {},
}));

/**
 * Computes minimal disambiguated display titles for open `file` tabs:
 * unique basenames render as `index.ts`; colliding basenames expand parent segments
 * (`shell/index.ts` vs `session/index.ts`) until each tab is distinct.
 */
export function computeDisambiguatedFileTabLabels(
  tabs: readonly InspectorTabItem[],
): Map<string, string> {
  const labels = new Map<string, string>();
  const groups = new Map<
    string,
    Array<{ id: string; segments: string[]; fullPath: string }>
  >();

  for (const tab of tabs) {
    if (tab.kind !== "file" || !tab.path) continue;
    const normalized = tab.path.replace(/\\/g, "/").replace(/\/+$/, "");
    const segments = normalized.split("/").filter(Boolean);
    const base = segments[segments.length - 1] ?? tab.title ?? tab.path;
    const isWin = /^[A-Za-z]:[\\/]/.test(tab.path) || tab.path.startsWith("\\\\");
    const groupKey = isWin ? base.toLowerCase() : base;
    const list = groups.get(groupKey);
    const entry = { id: tab.id, segments, fullPath: normalized };
    if (list) list.push(entry);
    else groups.set(groupKey, [entry]);
  }

  for (const group of groups.values()) {
    if (group.length === 1) {
      const only = group[0]!;
      labels.set(
        only.id,
        only.segments[only.segments.length - 1] ?? only.fullPath,
      );
      continue;
    }
    for (const item of group) {
      const maxDepth = Math.max(1, item.segments.length);
      let chosen = item.segments.join("/") || item.fullPath;
      for (let depth = 2; depth <= maxDepth; depth += 1) {
        const candidate = item.segments.slice(-depth).join("/");
        const collides = group.some(
          (other) =>
            other.id !== item.id &&
            other.segments.slice(-depth).join("/") === candidate,
        );
        if (!collides) {
          chosen = candidate;
          break;
        }
      }
      labels.set(item.id, chosen);
    }
  }

  return labels;
}

function iconForTabKind(kind: InspectorTabKind): DesktopIconName {
  switch (kind) {
    case "new-tab":
      return "globe";
    case "changes":
      return "diff-changes";
    case "terminal":
      return "terminal";
    case "files":
    case "file":
      return "file-code";
    case "ports":
      return "port-preview";
    case "side":
      return "sparkles";
    case "tasks":
      return "activity";
    case "subagent":
      return "subagent";
    case "mcp":
      return "puzzle";
    case "swarm":
      return "grid";
  }
}

/** Ids of this scope's tabs that hold an unsaved draft, newline-joined so the selector is a primitive. */
export function dirtyTabIdsInScope(
  drafts: Readonly<Record<string, unknown>>,
  scopeKey: string,
): string {
  const prefix = `${scopeKey}|`;
  let out = "";
  for (const key in drafts) {
    if (!key.startsWith(prefix)) continue;
    out += (out ? "\n" : "") + key.slice(prefix.length);
  }
  return out;
}

interface InspectorWorkbenchProps {
  computerKey: string;
  sessionId?: string;
  cwd?: string;
  /** False while kept mounted warm inside a closed `.desktop-inspector` (`content-visibility: hidden`). */
  visible?: boolean;
}

export function InspectorWorkbench({
  computerKey,
  sessionId,
  cwd: cwdProp,
  visible = true,
}: InspectorWorkbenchProps): JSX.Element {
  const inspectorWidth = useStore(routerStore, (s) => s.inspectorWidth);
  const sidebarHidden = useStore(routerStore, (s) => s.sidebarHidden);
  const sidebarWidth = useStore(routerStore, (s) => s.sidebarWidth);
  const routerTab = useStore(routerStore, (s) => s.inspectorTab);
  const routerTabSeq = useStore(routerStore, (s) => s.inspectorTabRequestSeq);
  const bottomDockOpen = useStore(routerStore, (s) => s.bottomDockOpen);
  const asideRef = useRef<HTMLElement | null>(null);

  const computeInspectorMaxWidth = useCallback(
    (workbenchEl: HTMLElement | null): number => {
      const measured =
        workbenchEl?.getBoundingClientRect().width ||
        workbenchEl?.clientWidth ||
        0;
      if (!Number.isFinite(measured) || measured <= 0) {
        return INSPECTOR_MAX_WIDTH;
      }
      const { sidebarHidden: hidden, sidebarWidth: sw } =
        routerStore.getState();
      const activeSidebar = hidden ? 0 : sw;
      return Math.min(
        INSPECTOR_MAX_WIDTH,
        Math.max(
          INSPECTOR_MIN_WIDTH,
          Math.floor(measured - activeSidebar - WORKBENCH_MAIN_MIN_WIDTH),
        ),
      );
    },
    [],
  );

  const [inspectorMaxWidth, setInspectorMaxWidth] = useState<number>(
    INSPECTOR_MAX_WIDTH,
  );

  useEffect(() => {
    const workbench =
      asideRef.current?.closest<HTMLElement>(".desktop-workbench") ??
      document.querySelector<HTMLElement>(".desktop-workbench");
    const syncMax = () => {
      setInspectorMaxWidth(computeInspectorMaxWidth(workbench));
    };
    syncMax();
    if (!workbench || typeof ResizeObserver !== "function") {
      if (typeof window !== "undefined") {
        window.addEventListener("resize", syncMax);
        return () => window.removeEventListener("resize", syncMax);
      }
      return undefined;
    }
    const observer = new ResizeObserver(syncMax);
    observer.observe(workbench);
    return () => observer.disconnect();
  }, [computeInspectorMaxWidth, sidebarHidden, sidebarWidth]);

  const scopeTabs = useInspectorTabs(computerKey, sessionId);
  const hasClosedTabs = useHasClosedInspectorTabs(computerKey, sessionId);
  const activeTabItem: InspectorTabItem =
    scopeTabs.tabs.find((item) => item.id === scopeTabs.activeId) ??
    scopeTabs.tabs[0] ?? { id: "new-tab", kind: "new-tab" };
  const scopeKey = inspectorScopeKey(computerKey, sessionId);
  const terminalController = useMemo(
    () =>
      getTerminalStageController(
        computerKey || "default",
        computerKey || "default",
      ),
    [computerKey],
  );
  const termSnap = useStore(terminalController.store);
  const seenTerminalIdsRef = useRef<Set<string>>(new Set());
  const [dragTabId, setDragTabId] = useState<string | null>(null);
  const [dropTarget, setDropTarget] = useState<{
    tabId: string;
    position: "before" | "after";
  } | null>(null);
  // Which tabs of this scope hold a draft, as one string: the drafts map itself
  // is replaced on every keystroke in a file editor.
  const draftTabIds = useStore(inspectorTabsStore, (s) =>
    dirtyTabIdsInScope(s.drafts, scopeKey),
  );

  // Keep up to 6 most-recently-visited clean file tabs mounted for instant switching while
  // bounding DOM & line-array memory if a person clicks through dozens of files in one session.
  const recentFileTabsRef = useRef<string[]>([]);
  if (activeTabItem.kind === "file") {
    const prev = recentFileTabsRef.current;
    if (prev[0] !== activeTabItem.id) {
      recentFileTabsRef.current = [
        activeTabItem.id,
        ...prev.filter((id) => id !== activeTabItem.id),
      ].slice(0, 24);
    }
  }

  const tabstripRef = useRef<HTMLDivElement | null>(null);
  const lastRouterSyncRef = useRef<{
    tab: InspectorTab;
    seq: number;
  }>({
    tab: routerTab,
    seq: routerTabSeq,
  });

  const [portCount, setPortCount] = useState(0);
  const [gitBranch, setGitBranch] = useState<string | undefined>(undefined);

  // Changes and New Tab select what they need from the store themselves; only
  // the sub-agent tab renders the parent's live timeline.
  const needsLiveView = activeTabItem.kind === "subagent";
  const {
    connection,
    computer,
    online,
    machine,
    session,
    view,
    subagentViews,
    subagents,
    tasksMap,
    sides,
    cwd,
    agents,
    actions,
  } = useInspectorConnection({
    computerKey,
    sessionId,
    cwd: cwdProp,
    withView: needsLiveView,
    withSubagentViews: needsLiveView,
  });
  const targetPlatform = useConnectionTargetPlatform(connection);
  const { t, ti, locale, revealLabel } = useInspectorI18n(targetPlatform);
  const openLocally = canOpenOnThisComputer(connection);
  const fileTabLabels = useMemo(
    () => computeDisambiguatedFileTabLabels(scopeTabs.tabs),
    [scopeTabs.tabs],
  );

  // Derived from a diff signature, not the live view: streaming text does not re-render the
  // workbench, and the Changes pill keeps its numbers while another tab shows.
  const sessionEntries = useSessionChangeEntriesFromStore(connection, sessionId, cwd);
  const sessionSummaryStats = useMemo<ChangesStatsSummary>(() => {
    let added = 0;
    let removed = 0;
    for (const entry of sessionEntries) {
      added += entry.added;
      removed += entry.removed;
    }
    return { files: sessionEntries.length, added, removed };
  }, [sessionEntries]);

  const sessionAgent = session?.agent;
  const agentInfo = sessionAgent ? agents.find((agent) => agent.id === sessionAgent) : undefined;
  // Unknown until the machine's agent list arrives: don't hide the side chat on a guess.
  const sideSupported = agentInfo ? agentHasSide(agents, sessionAgent) : undefined;
  const [panelStats, setPanelStats] = useState<ChangesStatsSummary | null>(
    null,
  );
  const effectiveDiffStats = panelStats ?? sessionSummaryStats;

  const runningTasksCount = countRunningTasksAndSubagents(subagents, tasksMap);

  const mcpDiscovery = useMcpAppsDiscovery({
    connection,
    online,
    sessionId,
    sessionAgent: session?.agent,
    capable: agentInfo?.capabilities?.mcpApps,
  });

  const viewTurnMode = useStore(
    (connection?.store ?? NO_VIEWS_STORE) as StoreApi<Pick<ClientState, "views">>,
    (s) => (sessionId ? s.views[sessionId]?.turnMode : undefined),
  );
  const hasSwarmSubagent = useMemo(
    () => subagents.some((s) => s.agentType === "swarm"),
    [subagents],
  );
  const swarmDiscovery = useSwarmDiscovery({
    computerKey,
    sessionId,
    connection,
    online,
    sessionAgent: session?.agent,
    viewTurnMode,
    hasSwarmSubagent,
  });
  const activeSwarmMembersCount = useMemo(
    () => countActiveSwarmMembers(swarmDiscovery.snapshot),
    [swarmDiscovery.snapshot],
  );

  // Reset per-host/cwd derived branch & diff stats when switching workspace scope.
  useEffect(() => {
    setPanelStats(null);
    setGitBranch(session?.worktree?.branch);
  }, [computerKey, sessionId, cwd, session?.worktree?.branch]);

  // Lightweight branch & listening-port hydration for New Tab overview before Changes/Ports tabs mount.
  useEffect(() => {
    if (!connection || !online) return undefined;
    let alive = true;
    if (cwd) {
      const storeState = connection.store.getState();
      const gitInfoPromise =
        typeof storeState.gitInfo === "function"
          ? storeState.gitInfo(cwd)
          : connection.link
              .call("git.info", { path: cwd })
              .then((r) => r?.git ?? null)
              .catch(() => null);
      void Promise.resolve(gitInfoPromise)
        .then((info) => {
          if (alive && info?.branch) {
            setGitBranch((prev) => prev ?? info.branch ?? undefined);
          }
        })
        .catch(() => undefined);
    }
    void connection.link
      .call("ports.list", {})
      .then((res) => {
        if (alive && Array.isArray(res?.ports)) {
          setPortCount(res.ports.length);
        }
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [connection, online, cwd]);

  const openRouterTab = useCallback(
    (target: InspectorTab) => {
      // A restored "mcp" tab doesn't identify a tool or even distinguish a
      // historical result from a live app. Show the chooser until one is selected.
      openInspectorTab(
        computerKey,
        sessionId,
        routerTabToTabItem(target),
        { openPanel: false },
      );
    },
    [computerKey, sessionId],
  );

  // Only an explicit request (the router bumps its seq) opens a tab; switching sessions must
  // not replay the last session's tab into this one.
  const restoredOnMountRef = useRef(false);
  useEffect(() => {
    const prev = lastRouterSyncRef.current;
    lastRouterSyncRef.current = { tab: routerTab, seq: routerTabSeq };
    // At start-up the remembered tab comes back, once, into an untouched scope.
    if (!restoredOnMountRef.current) {
      restoredOnMountRef.current = true;
      const untouched =
        scopeTabs.tabs.length === 1 && scopeTabs.tabs[0]?.id === "new-tab";
      if (prev.seq === routerTabSeq && untouched && routerTab !== "new-tab") {
        openRouterTab(routerTab);
        return;
      }
    }
    if (prev.seq === routerTabSeq) return;
    if (routerTab === "new-tab") {
      openRouterTab("new-tab");
      return;
    }
    const alreadyActive =
      activeTabItem.kind === routerTab ||
      (routerTab === "files" && activeTabItem.kind === "file") ||
      (routerTab === "mcp" && activeTabItem.kind === "mcp");
    if (!alreadyActive) openRouterTab(routerTab);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- React only to a new request seq.
  }, [routerTab, routerTabSeq]);

  const dialogs = useDialogs();

  useEffect(() => {
    setActiveInspectorScope({ computerKey, sessionId });
    return () => setActiveInspectorScope(undefined);
  }, [computerKey, sessionId]);

  useEffect(
    () =>
      setInspectorDiscardConfirm((tab) =>
        dialogs.confirm(
          ti("discardDraftBody", { name: tab.title || tab.path || tab.id }),
          {
            title: ti("discardDraftTitle"),
            confirmLabel: ti("discardDraftConfirm"),
            cancelLabel: ti("cancel"),
            destructive: true,
          },
        ),
      ),
    [dialogs, ti],
  );

  // Closing a flat terminal tab in the workbench also closes that PTY on the host.
  useEffect(
    () =>
      setInspectorTerminalCloseHandler((targetComputerKey, terminalId) => {
        const ctrl = getTerminalStageController(
          targetComputerKey || "default",
          targetComputerKey || "default",
        );
        if (ctrl.store.getState().terminals.some((t) => t.id === terminalId)) {
          void ctrl.closeTerminal(terminalId);
        }
      }),
    [],
  );

  // Promote an unbound `id: "terminal"` placeholder tab in-place once a terminal exists,
  // and close any terminal tab whose host PTY was closed externally (e.g. from Bottom Dock).
  useEffect(() => {
    for (const term of termSnap.terminals) {
      seenTerminalIdsRef.current.add(term.id);
    }

    const hasPlaceholder = scopeTabs.tabs.some(
      (tab) => tab.kind === "terminal" && !tab.terminalId,
    );
    if (hasPlaceholder) {
      const candidateId =
        termSnap.activeId &&
        termSnap.terminals.some((item) => item.id === termSnap.activeId)
          ? termSnap.activeId
          : termSnap.terminals[0]?.id;
      if (candidateId) {
        const found = termSnap.terminals.find((item) => item.id === candidateId);
        promotePlaceholderTerminalTab(computerKey, sessionId, {
          id: candidateId,
          title: found?.title,
        });
      }
    }

    const liveIds = new Set(termSnap.terminals.map((t) => t.id));
    for (const tab of scopeTabs.tabs) {
      if (
        tab.kind === "terminal" &&
        tab.terminalId &&
        seenTerminalIdsRef.current.has(tab.terminalId) &&
        !liveIds.has(tab.terminalId)
      ) {
        seenTerminalIdsRef.current.delete(tab.terminalId);
        closeInspectorTab(computerKey, sessionId, tab.id);
      }
    }
  }, [
    computerKey,
    scopeTabs.tabs,
    sessionId,
    termSnap.activeId,
    termSnap.terminals,
  ]);

  // Clear any background terminal alert once its tab becomes active.
  useEffect(() => {
    if (activeTabItem.kind === "terminal" && activeTabItem.terminalId) {
      terminalController.clearTerminalAlert(activeTabItem.terminalId);
    }
  }, [activeTabItem.kind, activeTabItem.terminalId, terminalController]);

  const closeTab = useCallback(
    (tabId: string) => {
      void requestCloseInspectorTab(computerKey, sessionId, tabId);
    },
    [computerKey, sessionId],
  );

  const closeOtherTabs = useCallback(
    (keepTabId: string) => {
      void requestCloseOtherInspectorTabs(computerKey, sessionId, keepTabId);
    },
    [computerKey, sessionId],
  );

  const closeTabsToRight = useCallback(
    (pivotTabId: string) => {
      void requestCloseInspectorTabsToRight(computerKey, sessionId, pivotTabId);
    },
    [computerKey, sessionId],
  );

  const reopenClosedTab = useCallback(() => {
    reopenLastClosedInspectorTab(computerKey, sessionId);
  }, [computerKey, sessionId]);

  const copyTabPath = useCallback(
    (filePath: string) => {
      void navigator.clipboard?.writeText(filePath).catch(() => undefined);
      showToast({ message: ti("copiedPathToast"), tone: "ok" });
    },
    [ti],
  );

  const revealTabPath = useCallback(
    (filePath: string) => {
      void openPathInExternalApp({
        targetPath: filePath,
        app: "reveal",
        connection,
      }).catch((err: unknown) => {
        void dialogs.alert(err instanceof Error ? err.message : String(err));
      });
    },
    [connection, dialogs],
  );

  const dockTerminalTabToBottom = useCallback(
    (terminalId?: string) => {
      if (terminalId) {
        terminalController.selectTerminal(terminalId);
      }
      routerStore.getState().toggleBottomDock(true);
    },
    [terminalController],
  );

  // Keep active tab pill scrolled into view inside horizontal tab strip.
  useEffect(() => {
    const strip = tabstripRef.current;
    if (!strip) return;
    const activeEl = strip.querySelector<HTMLElement>(
      '[role="tab"][aria-selected="true"]',
    );
    if (activeEl && typeof activeEl.scrollIntoView === "function") {
      activeEl.scrollIntoView({ block: "nearest", inline: "nearest" });
    }
  }, [activeTabItem.id, scopeTabs.tabs.length]);

  const handleOpenFileInTab = useCallback(
    (spec: string, replaceNewTab = false) => {
      openFileTabInInspector(
        computerKey,
        sessionId,
        spec,
        replaceNewTab ? { replaceTabId: "new-tab" } : { openPanel: true },
      );
    },
    [computerKey, sessionId],
  );

  const openFileInTab = useCallback(
    (spec: string) => handleOpenFileInTab(spec, false),
    [handleOpenFileInTab],
  );
  const openFileReplacingNewTab = useCallback(
    (spec: string) => handleOpenFileInTab(spec, true),
    [handleOpenFileInTab],
  );
  const selectTasksTab = useCallback(
    (nextTab: "changes" | "files" | "terminal" | "ports" | "side") =>
      openInspectorTab(computerKey, sessionId, { id: nextTab, kind: nextTab }),
    [computerKey, sessionId],
  );
  const refreshMcpApps = mcpDiscovery.refresh;
  const refreshMcp = useCallback(() => {
    void refreshMcpApps();
  }, [refreshMcpApps]);

  useDesktopCommand((cmd) => {
    if (cmd.command === "reopen-closed-tab") {
      reopenLastClosedInspectorTab(computerKey, sessionId);
      return;
    }
    if (cmd.command === "inspector" && cmd.panel) {
      const rawPanel = String(cmd.panel);
      routerStore.getState().toggleInspector(true);
      if (rawPanel === "context" || rawPanel === "tasks") {
        openInspectorTab(computerKey, sessionId, { id: "tasks", kind: "tasks" });
      } else if (rawPanel === "preview" || rawPanel === "ports") {
        openInspectorTab(computerKey, sessionId, { id: "ports", kind: "ports" });
      } else if (rawPanel === "side") {
        openInspectorTab(computerKey, sessionId, { id: "side", kind: "side" });
      } else if (rawPanel === "swarm") {
        openInspectorTab(computerKey, sessionId, { id: "swarm", kind: "swarm" });
      } else if (
        rawPanel === "new-tab" ||
        rawPanel === "changes" ||
        rawPanel === "files" ||
        rawPanel === "terminal"
      ) {
        if (rawPanel === "terminal" && routerStore.getState().bottomDockOpen) {
          routerStore.getState().toggleBottomDock(false);
        }
        openInspectorTab(computerKey, sessionId, {
          id: rawPanel,
          kind: rawPanel,
        });
      }
    }
  });

  useEffect(() => {
    if (typeof window === "undefined") return undefined;
    const onRawCommand = (event: Event) => {
      const detail =
        (event as CustomEvent<Record<string, unknown>>).detail ?? {};
      if (
        detail.command === "toggleBottomTerminal" ||
        detail.command === "bottom-terminal"
      ) {
        routerStore.getState().toggleBottomDock();
        return;
      }
      if (
        detail.command === "open-file" &&
        typeof detail.path === "string" &&
        detail.path.length > 0
      ) {
        handleOpenFileInTab(detail.path);
      }
    };
    const onOpenFileEvent = (event: Event) => {
      // `openFileInInspector` already opens the tab with its full `#Lstart-Lend` range before
      // broadcasting the event; skipping avoids a duplicate `fs.read` and dropping `endLine`.
      if (isDispatchingOpenFileInInspector()) return;
      const detail = (
        event as CustomEvent<{
          computerKey?: string;
          sessionId?: string;
          path?: string;
          line?: number;
          endLine?: number;
        }>
      ).detail;
      if (!detail?.path) return;
      if (
        detail.computerKey &&
        computerKey &&
        detail.computerKey !== computerKey
      ) {
        return;
      }
      const spec =
        typeof detail.line === "number" && detail.line > 0
          ? typeof detail.endLine === "number" && detail.endLine > detail.line
            ? `${detail.path}#L${detail.line}-L${detail.endLine}`
            : `${detail.path}#L${detail.line}`
          : detail.path;
      handleOpenFileInTab(spec);
    };
    const onReopenTabEvent = (event: Event) => {
      if (reopenLastClosedInspectorTab(computerKey, sessionId)) {
        event.preventDefault();
      }
    };
    window.addEventListener(DESKTOP_COMMAND_EVENT, onRawCommand);
    window.addEventListener(INSPECTOR_OPEN_FILE_EVENT, onOpenFileEvent);
    window.addEventListener(REOPEN_TAB_EVENT, onReopenTabEvent);
    return () => {
      window.removeEventListener(DESKTOP_COMMAND_EVENT, onRawCommand);
      window.removeEventListener(INSPECTOR_OPEN_FILE_EVENT, onOpenFileEvent);
      window.removeEventListener(REOPEN_TAB_EVENT, onReopenTabEvent);
    };
  }, [computerKey, handleOpenFileInTab, sessionId]);

  const handleOpenTerminalAt = useCallback(
    (dir: string) => {
      terminalController.bindConnection(connection);
      void terminalController
        .createTerminal({ cwd: dir, sessionId })
        .then((created) => {
          if (created && !routerStore.getState().bottomDockOpen) {
            openTerminalTabInInspector(computerKey, sessionId, {
              id: created.id,
              title: created.title,
            });
          }
        })
        .catch((err: unknown) => {
          void dialogs.alert(err instanceof Error ? err.message : String(err));
        });
      if (!routerStore.getState().bottomDockOpen) {
        const hasAnyTerminalTab = scopeTabs.tabs.some(
          (t) => t.kind === "terminal",
        );
        if (!hasAnyTerminalTab) {
          openInspectorTab(computerKey, sessionId, {
            id: "terminal",
            kind: "terminal",
          });
        }
      }
    },
    [computerKey, connection, dialogs, scopeTabs.tabs, sessionId, terminalController],
  );

  const handleCreateNewTerminalTab = useCallback(
    (replaceTabId?: string) => {
      if (routerStore.getState().bottomDockOpen) {
        routerStore.getState().toggleBottomDock(false);
      }
      terminalController.bindConnection(connection);
      void terminalController
        .createTerminal({ cwd, sessionId })
        .then((created) => {
          if (created) {
            openTerminalTabInInspector(
              computerKey,
              sessionId,
              { id: created.id, title: created.title },
              { replaceTabId },
            );
          }
        })
        .catch((err: unknown) => {
          void dialogs.alert(err instanceof Error ? err.message : String(err));
        });
    },
    [computerKey, connection, cwd, dialogs, sessionId, terminalController],
  );

  const handleOpenTerminalFromNewTab = useCallback(() => {
    if (routerStore.getState().bottomDockOpen) {
      routerStore.getState().toggleBottomDock(false);
    }
    const hasExistingTerminalTab = scopeTabs.tabs.some(
      (t) => t.kind === "terminal",
    );
    if (hasExistingTerminalTab && online && connection) {
      handleCreateNewTerminalTab("new-tab");
      return;
    }
    openInspectorTab(
      computerKey,
      sessionId,
      { id: "terminal", kind: "terminal" },
      { replaceTabId: "new-tab" },
    );
  }, [
    computerKey,
    connection,
    handleCreateNewTerminalTab,
    online,
    scopeTabs.tabs,
    sessionId,
  ]);

  const labelForTab = (tab: InspectorTabItem): string => {
    switch (tab.kind) {
      case "new-tab":
        return ti("tabNewTab");
      case "changes":
        return ti("tabChanges");
      case "terminal": {
        if (tab.terminalId) {
          const idx = termSnap.terminals.findIndex(
            (term) => term.id === tab.terminalId,
          );
          const found = idx >= 0 ? termSnap.terminals[idx] : undefined;
          return (
            found?.title?.trim() ||
            tab.title?.trim() ||
            ti("terminalTabLabel", { index: idx >= 0 ? idx + 1 : 1 })
          );
        }
        return tab.title?.trim() || ti("tabTerminal");
      }
      case "files":
        return ti("tabFiles");
      case "file":
        return (
          fileTabLabels.get(tab.id) ||
          tab.title ||
          tab.path?.replace(/\\/g, "/").split("/").pop() ||
          ti("tabFiles")
        );
      case "ports":
        return ti("tabPorts");
      case "side":
        return ti("tabSideChat");
      case "tasks":
        return ti("tabBackgroundTasks");
      case "subagent": {
        if (tab.title) return tab.title;
        const found = subagents.find((s) => s.toolCallId === tab.toolCallId);
        return subagentDisplay({ name: found?.name, agentType: found?.agentType }, locale).title;
      }
      case "mcp":
        return tab.title || ti("tabPlugins");
      case "swarm":
        return ti("tabSwarm");
    }
  };

  const handleTabKeyDown = (
    event: ReactKeyboardEvent<HTMLButtonElement>,
    index: number,
  ) => {
    if (
      (event.key === "Delete" || event.key === "Backspace") &&
      !event.metaKey &&
      !event.ctrlKey
    ) {
      const target = scopeTabs.tabs[index];
      if (target) {
        event.preventDefault();
        closeTab(target.id);
      }
      return;
    }
    if (event.key !== "ArrowRight" && event.key !== "ArrowLeft") return;
    event.preventDefault();
    const count = scopeTabs.tabs.length;
    if (count <= 1) return;
    const nextIdx =
      event.key === "ArrowRight"
        ? (index + 1) % count
        : (index - 1 + count) % count;
    const nextTab = scopeTabs.tabs[nextIdx];
    if (!nextTab) return;
    activateInspectorTab(computerKey, sessionId, nextTab.id);
    const buttons =
      tabstripRef.current?.querySelectorAll<HTMLButtonElement>('[role="tab"]');
    buttons?.[nextIdx]?.focus();
  };

  // Ctrl+Tab & Mod+Shift+T while focus is in the inspector; app-wide bindings call the same functions.
  const handleWorkbenchKeyDown = (event: ReactKeyboardEvent<HTMLElement>) => {
    if (event.defaultPrevented || isImeComposing(event)) return;
    if (matchesShortcut(event.nativeEvent, DESKTOP_SHORTCUTS.reopenTab)) {
      if (reopenLastClosedInspectorTab(computerKey, sessionId)) {
        event.preventDefault();
        event.stopPropagation();
      }
      return;
    }
    if (event.key !== "Tab" || !event.ctrlKey || event.metaKey || event.altKey) return;
    if (cycleInspectorTab(event.shiftKey ? -1 : 1)) {
      event.preventDefault();
      event.stopPropagation();
    }
  };

  const handleTabDragStart = useCallback(
    (tabId: string, event: DragEvent<HTMLDivElement>) => {
      setDragTabId(tabId);
      setDropTarget(null);
      if (event.dataTransfer) {
        event.dataTransfer.effectAllowed = "move";
        event.dataTransfer.setData(INSPECTOR_TAB_DRAG_MIME, tabId);
      }
    },
    [],
  );

  const handleTabDragOver = useCallback(
    (tabId: string, event: DragEvent<HTMLDivElement>) => {
      const fromId =
        dragTabId ||
        (event.dataTransfer?.types &&
        Array.from(event.dataTransfer.types).includes(INSPECTOR_TAB_DRAG_MIME)
          ? event.dataTransfer.getData(INSPECTOR_TAB_DRAG_MIME)
          : "");
      if (!dragTabId && !event.dataTransfer?.types?.includes(INSPECTOR_TAB_DRAG_MIME)) {
        return;
      }
      if (fromId === tabId) return;
      event.preventDefault();
      if (event.dataTransfer) {
        event.dataTransfer.dropEffect = "move";
      }
      const rect = event.currentTarget.getBoundingClientRect();
      const position: "before" | "after" =
        rect.width > 0 && event.clientX > rect.left + rect.width / 2
          ? "after"
          : "before";
      setDropTarget((prev) =>
        prev?.tabId === tabId && prev.position === position
          ? prev
          : { tabId, position },
      );
    },
    [dragTabId],
  );

  const handleTabDragLeave = useCallback((tabId: string) => {
    setDropTarget((prev) => (prev?.tabId === tabId ? null : prev));
  }, []);

  const handleTabDrop = useCallback(
    (targetTabId: string, event: DragEvent<HTMLDivElement>) => {
      const fromId =
        dragTabId || event.dataTransfer?.getData(INSPECTOR_TAB_DRAG_MIME) || "";
      setDragTabId(null);
      setDropTarget(null);
      if (!fromId || fromId === targetTabId) return;
      event.preventDefault();
      reorderInspectorTabs(computerKey, sessionId, fromId, targetTabId);
    },
    [computerKey, dragTabId, sessionId],
  );

  const handleTabDragEnd = useCallback(() => {
    setDragTabId(null);
    setDropTarget(null);
  }, []);

  const isWide = inspectorWidth >= 520;

  return (
    <aside
      ref={asideRef}
      aria-label={ti("inspectorAria")}
      className="inspector-workbench"
      data-active-tab={activeTabItem.kind}
      data-testid="inspector-workbench"
      onKeyDown={handleWorkbenchKeyDown}
    >
      <SplitResizer
        orientation="vertical"
        side="start"
        size={inspectorWidth}
        min={INSPECTOR_MIN_WIDTH}
        max={inspectorMaxWidth}
        resolveMax={computeInspectorMaxWidth}
        defaultSize={INSPECTOR_DEFAULT_WIDTH}
        cssVariable="--inspector-w"
        targetSelector=".desktop-workbench"
        paneSelector=".desktop-inspector"
        label={ti("resizeInspector")}
        className="inspector-edge-resizer"
        collapse={{
          threshold: 200,
          onCollapse: () => routerStore.getState().toggleInspector(false),
        }}
        onResize={(nextWidth) =>
          routerStore.getState().setInspectorWidth(nextWidth)
        }
      />

      <div className="inspector-tabs-root inspector-tabs">
        <header className="ls-inspector-header desktop-inspector-header chrome-bar app-drag">
          <div
            ref={tabstripRef}
            role="tablist"
            aria-label={ti("inspectorAria")}
            focusgroup="tablist nomemory"
            className="ls-inspector-tabstrip inspector-header-tablist no-drag"
          >
            {scopeTabs.tabs.map((tab, idx) => {
              const title = labelForTab(tab);
              const selected = tab.id === activeTabItem.id;
              const termInfo =
                tab.kind === "terminal" && tab.terminalId
                  ? termSnap.terminals.find((item) => item.id === tab.terminalId)
                  : undefined;
              const terminalAlert: TerminalAlertTone | undefined =
                !selected && tab.kind === "terminal" && tab.terminalId
                  ? termSnap.alerts[tab.terminalId]
                  : undefined;
              return (
                <InspectorTabButton
                  key={tab.id}
                  tab={tab}
                  index={idx}
                  tabCount={scopeTabs.tabs.length}
                  computerKey={computerKey}
                  sessionId={sessionId}
                  selected={selected}
                  title={title}
                  closeLabel={ti("closeTab")}
                  closeNamedLabel={ti("closeTabNamed", { name: title })}
                  closeOthersLabel={ti("closeOtherTabs")}
                  closeRightLabel={ti("closeTabsToRight")}
                  reopenLabel={ti("reopenClosedTab")}
                  copyPathLabel={t("desktop.menu.copyPath")}
                  revealLabel={revealLabel}
                  dockBottomLabel={ti("dockToBottom")}
                  dirtyLabel={ti("unsavedBadge")}
                  hasClosedTabs={hasClosedTabs}
                  openLocally={openLocally}
                  terminalAlert={terminalAlert}
                  terminalAlertLabel={
                    terminalAlert === "error"
                      ? ti("terminalExitedError", {
                          code: termInfo?.exitCode ?? 1,
                        })
                      : terminalAlert === "bell"
                        ? ti("terminalBellActivity")
                        : undefined
                  }
                  dragging={dragTabId === tab.id}
                  dropIndicator={
                    dropTarget?.tabId === tab.id ? dropTarget.position : undefined
                  }
                  diffStats={tab.kind === "changes" ? effectiveDiffStats : undefined}
                  count={
                    tab.kind === "ports"
                      ? portCount
                      : tab.kind === "tasks"
                        ? runningTasksCount
                        : tab.kind === "swarm"
                          ? activeSwarmMembersCount
                          : 0
                  }
                  onKeyDown={handleTabKeyDown}
                  onClose={closeTab}
                  onCloseOthers={closeOtherTabs}
                  onCloseToRight={closeTabsToRight}
                  onReopenClosed={reopenClosedTab}
                  onCopyPath={copyTabPath}
                  onRevealPath={revealTabPath}
                  onDockTerminalBottom={dockTerminalTabToBottom}
                  onDragStart={handleTabDragStart}
                  onDragOver={handleTabDragOver}
                  onDragLeave={handleTabDragLeave}
                  onDrop={handleTabDrop}
                  onDragEnd={handleTabDragEnd}
                />
              );
            })}
          </div>

          <IconButton
            icon="plus"
            size="icon-sm"
            className="ls-inspector-newtab-btn no-drag"
            label={ti("tabNewTab")}
            onClick={() =>
              openInspectorTab(computerKey, sessionId, {
                id: "new-tab",
                kind: "new-tab",
              })
            }
          />

          <div className="ls-inspector-header__actions inspector-header-actions no-drag">
            {activeTabItem.kind === "terminal" ? (
              <>
                <IconButton
                  icon="terminal"
                  size="icon-sm"
                  label={ti("newTerminal")}
                  disabled={!online}
                  disabledReason={!online ? ti("offlineTitle") : undefined}
                  onClick={() => handleCreateNewTerminalTab()}
                />
                <Menu
                  placement="bottom-end"
                  label={ti("moreActions")}
                  trigger={
                    <IconButton
                      icon="more-horizontal"
                      size="icon-sm"
                      label={ti("moreActions")}
                    />
                  }
                >
                  <MenuItem
                    icon="plus"
                    disabled={!online}
                    onSelect={() => handleCreateNewTerminalTab()}
                  >
                    {ti("newTerminal")}
                  </MenuItem>
                  <MenuSeparator />
                  <MenuLabel>{`${ti("tabTerminal")} · ${termSnap.fontSize}px`}</MenuLabel>
                  <MenuItem
                    icon="minus"
                    keepOpen
                    disabled={termSnap.fontSize <= MIN_TERMINAL_FONT_SIZE}
                    onSelect={() =>
                      terminalController.setFontSize(termSnap.fontSize - 1)
                    }
                  >
                    {ti("fontSmaller")}
                  </MenuItem>
                  <MenuItem
                    icon="plus"
                    keepOpen
                    disabled={termSnap.fontSize >= MAX_TERMINAL_FONT_SIZE}
                    onSelect={() =>
                      terminalController.setFontSize(termSnap.fontSize + 1)
                    }
                  >
                    {ti("fontLarger")}
                  </MenuItem>
                </Menu>
                <IconButton
                  icon="bottom-dock"
                  size="icon-sm"
                  aria-pressed={bottomDockOpen}
                  shortcut={formatShortcut(DESKTOP_SHORTCUTS.terminal)}
                  label={bottomDockOpen ? ti("dockToRight") : ti("dockToBottom")}
                  onClick={() => routerStore.getState().toggleBottomDock()}
                />
              </>
            ) : null}

            <IconButton
              icon={isWide ? "minimize" : "maximize"}
              size="icon-sm"
              label={isWide ? ti("narrowPanel") : ti("widenPanel")}
              onClick={() =>
                routerStore.getState().setInspectorWidth(isWide ? 380 : 580)
              }
            />

            <IconButton
              icon="inspector-toggle"
              size="icon-sm"
              label={t("desktop.toggleInspector")}
              shortcut={formatShortcut(DESKTOP_SHORTCUTS.toggleInspector)}
              onClick={() => routerStore.getState().toggleInspector(false)}
            />
          </div>
        </header>

        <div className="inspector-body">
          {(() => {
            const MAX_MOUNTED_FILE_TABS = 6;
            const openFileIds = new Set(
              scopeTabs.tabs.filter((t) => t.kind === "file").map((t) => t.id),
            );
            const draftIds = new Set(draftTabIds ? draftTabIds.split("\n") : []);
            const mountedFileIds = new Set<string>();
            if (activeTabItem.kind === "file") {
              mountedFileIds.add(activeTabItem.id);
            }
            for (const t of scopeTabs.tabs) {
              if (t.kind === "file" && draftIds.has(t.id)) {
                mountedFileIds.add(t.id);
              }
            }
            for (const id of recentFileTabsRef.current) {
              if (mountedFileIds.size >= MAX_MOUNTED_FILE_TABS) break;
              if (openFileIds.has(id)) mountedFileIds.add(id);
            }
            for (const t of scopeTabs.tabs) {
              if (mountedFileIds.size >= MAX_MOUNTED_FILE_TABS) break;
              if (t.kind === "file") mountedFileIds.add(t.id);
            }
            return scopeTabs.tabs.map((tab) => {
            const isSelected = tab.id === activeTabItem.id;
            const isTabActive = visible && isSelected;
            const unmountBackgroundFile =
              tab.kind === "file" && !isSelected && !mountedFileIds.has(tab.id);
            return (
              // Keyed per scope: a tab id like "changes" exists in every session, and sharing
              // one component instance would carry drafts and commit messages across sessions.
              <div
                key={`${scopeKey}:${tab.id}`}
                role="tabpanel"
                data-tab-id={tab.id}
                data-tab-kind={tab.kind}
                data-inactive={isSelected ? undefined : "true"}
                aria-hidden={!isTabActive || undefined}
                className="ls-tab-panel inspector-panel-fill"
              >
                <ErrorBoundary resetKeys={[computerKey, sessionId, tab.id]}>
                  {tab.kind === "new-tab" ? (
                    <MemoNewTabView
                      computerKey={computerKey}
                      sessionId={sessionId}
                      connection={connection}
                      computer={computer}
                      online={online}
                      machine={machine}
                      cwd={cwd}
                      gitBranch={gitBranch}
                      view={view}
                      diffStats={effectiveDiffStats}
                      portCount={portCount}
                      subagents={subagents}
                      tasksMap={tasksMap}
                      sides={sides}
                      sideSupported={sideSupported}
                      sideCommand={sideCommandName(sessionAgent)}
                      mcpApps={mcpDiscovery.apps}
                      swarmSnapshot={swarmDiscovery.snapshot}
                      onOpenFile={openFileReplacingNewTab}
                      onOpenTerminal={handleOpenTerminalFromNewTab}
                    />
                  ) : tab.kind === "changes" ? (
                    <MemoChangesPanel
                      connection={connection}
                      online={online}
                      active={isTabActive}
                      sessionId={sessionId}
                      session={session}
                      cwd={cwd}
                      actions={actions}
                      onStatsChange={setPanelStats}
                      onBranchChange={setGitBranch}
                      onOpenFile={openFileInTab}
                    />
                  ) : tab.kind === "files" ? (
                    <MemoFilesPanel
                      connection={connection}
                      online={online}
                      cwd={cwd}
                      agents={agents}
                      onOpenFile={openFileInTab}
                      onOpenTerminalAt={handleOpenTerminalAt}
                    />
                  ) : tab.kind === "file" ? (
                    unmountBackgroundFile ? null : (
                      <MemoFileViewer
                        computerKey={computerKey}
                        sessionId={sessionId}
                        tabId={tab.id}
                        active={isTabActive}
                        connection={connection}
                        online={online}
                        cwd={cwd}
                        agents={agents}
                        filePath={tab.path ?? ""}
                        lineSpec={tab.lineSpec}
                        reloadNonce={tab.reloadNonce}
                        onOpenTerminalAt={handleOpenTerminalAt}
                      />
                    )
                  ) : tab.kind === "terminal" ? (
                    <MemoTerminalPanel
                      computerKey={computerKey}
                      connection={connection}
                      online={online}
                      sessionId={sessionId}
                      cwd={cwd}
                      terminalId={tab.terminalId}
                      active={isTabActive}
                    />
                  ) : tab.kind === "ports" ? (
                    <MemoPreviewPanel
                      computerKey={computerKey}
                      connection={connection}
                      online={online}
                      active={isTabActive}
                      cwd={cwd}
                      actions={actions}
                      requestedPort={tab.port}
                      requestedPath={tab.path}
                      requestNonce={tab.portRequestNonce}
                      onPortCountChange={setPortCount}
                    />
                  ) : tab.kind === "side" ? (
                    <MemoSideChat
                      computerKey={computerKey}
                      online={online}
                      sessionId={sessionId}
                      cwd={cwd}
                      sides={sides}
                      actions={actions}
                      supported={sideSupported}
                      agentLabel={agentInfo?.label}
                    />
                  ) : tab.kind === "tasks" ? (
                    <MemoTasksPanel
                      computerKey={computerKey}
                      computer={computer}
                      machine={machine}
                      connection={connection}
                      online={online}
                      sessionId={sessionId}
                      cwd={cwd}
                      gitBranch={gitBranch}
                      diffStats={effectiveDiffStats}
                      subagents={subagents}
                      tasksMap={tasksMap}
                      actions={actions}
                      onSelectTab={selectTasksTab}
                      onOpenTerminalAt={handleOpenTerminalAt}
                    />
                  ) : tab.kind === "subagent" ? (
                    <MemoSubagentPanel
                      computerKey={computerKey}
                      sessionId={sessionId}
                      cwd={cwd}
                      toolCallId={tab.toolCallId ?? tab.id.replace(/^subagent:/, "")}
                      fallbackTitle={tab.title}
                      parentView={view}
                      subagentViews={subagentViews}
                      subagents={subagents}
                      actions={actions}
                    />
                  ) : tab.kind === "swarm" ? (
                    <MemoSwarmPanel
                      computerKey={computerKey}
                      sessionId={sessionId}
                      connection={connection}
                      online={online}
                      active={isTabActive}
                      cwd={cwd}
                      subagents={subagents}
                    />
                  ) : tab.toolCallId !== undefined ? (
                    connection && sessionId ? (
                      <TranscriptResultPanel connection={connection} sessionId={sessionId}
                        callId={tab.toolCallId} appKey={tab.appId} />
                    ) : null
                  ) : tab.appId === undefined && mcpDiscovery.apps.length > 0 ? (
                    <div className="ls-newtab inspector-panel-scroll">
                      <McpAppList computerKey={computerKey} sessionId={sessionId}
                        mcpApps={mcpDiscovery.apps} replaceTabId={tab.id} />
                    </div>
                  ) : (
                    <MemoMcpAppPanel
                      connection={connection}
                      online={online}
                      sessionId={sessionId}
                      apps={mcpDiscovery.apps}
                      loading={mcpDiscovery.loading}
                      onRefresh={refreshMcp}
                      actions={actions}
                      initialAppKey={tab.appId}
                    />
                  )}
                </ErrorBoundary>
              </div>
            );
          });
          })()}
        </div>
      </div>
    </aside>
  );
}

// Streaming agent output re-renders the workbench per event; panels whose props did not
// change (an open file, the terminal, a preview) skip that work.
const MemoNewTabView = memo(InspectorNewTabView);
const MemoChangesPanel = memo(ChangesPanel);
const MemoFilesPanel = memo(FilesPanel);
const MemoFileViewer = memo(FileViewerTabPanel);
const MemoTerminalPanel = memo(TerminalPanel);
const MemoPreviewPanel = memo(PreviewPanel);
const MemoSideChat = memo(SideChatTabPanel);
const MemoTasksPanel = memo(TasksPanel);
const MemoSubagentPanel = memo(SubagentTabPanel);
const MemoSwarmPanel = memo(SwarmPanel);
const MemoMcpAppPanel = memo(McpAppPanel);

interface InspectorTabButtonProps {
  tab: InspectorTabItem;
  index: number;
  tabCount: number;
  computerKey: string;
  sessionId?: string;
  selected: boolean;
  title: string;
  closeLabel: string;
  closeNamedLabel: string;
  closeOthersLabel: string;
  closeRightLabel: string;
  reopenLabel: string;
  copyPathLabel: string;
  revealLabel: string;
  dockBottomLabel: string;
  dirtyLabel: string;
  hasClosedTabs: boolean;
  openLocally: boolean;
  terminalAlert?: TerminalAlertTone;
  terminalAlertLabel?: string;
  dragging?: boolean;
  dropIndicator?: "before" | "after";
  diffStats?: ChangesStatsSummary;
  count: number;
  onKeyDown: (event: ReactKeyboardEvent<HTMLButtonElement>, index: number) => void;
  onClose: (tabId: string) => void;
  onCloseOthers: (tabId: string) => void;
  onCloseToRight: (tabId: string) => void;
  onReopenClosed: () => void;
  onCopyPath: (path: string) => void;
  onRevealPath: (path: string) => void;
  onDockTerminalBottom: (terminalId?: string) => void;
  onDragStart: (tabId: string, event: DragEvent<HTMLDivElement>) => void;
  onDragOver: (tabId: string, event: DragEvent<HTMLDivElement>) => void;
  onDragLeave: (tabId: string) => void;
  onDrop: (tabId: string, event: DragEvent<HTMLDivElement>) => void;
  onDragEnd: () => void;
}

function InspectorTabButton({
  tab,
  index,
  tabCount,
  computerKey,
  sessionId,
  selected,
  title,
  closeLabel,
  closeNamedLabel,
  closeOthersLabel,
  closeRightLabel,
  reopenLabel,
  copyPathLabel,
  revealLabel,
  dockBottomLabel,
  dirtyLabel,
  hasClosedTabs,
  openLocally,
  terminalAlert,
  terminalAlertLabel,
  dragging,
  dropIndicator,
  diffStats,
  count,
  onKeyDown,
  onClose,
  onCloseOthers,
  onCloseToRight,
  onReopenClosed,
  onCopyPath,
  onRevealPath,
  onDockTerminalBottom,
  onDragStart,
  onDragOver,
  onDragLeave,
  onDrop,
  onDragEnd,
}: InspectorTabButtonProps): JSX.Element {
  const dirty = useIsTabDirty(computerKey, sessionId, tab.id);
  const canCloseOthers = tabCount > 1;
  const canCloseRight = index < tabCount - 1;
  const filePath = tab.kind === "file" ? tab.path : undefined;

  const nativeItems = (): NativeContextMenuItem[] => [
    { id: "close", label: closeLabel },
    { id: "close-others", label: closeOthersLabel, enabled: canCloseOthers },
    { id: "close-right", label: closeRightLabel, enabled: canCloseRight },
    { id: "sep-reopen", label: "", type: "separator" },
    { id: "reopen", label: reopenLabel, enabled: hasClosedTabs },
    ...(filePath
      ? [
          { id: "sep-file", label: "", type: "separator" as const },
          { id: "copy-path", label: copyPathLabel },
          ...(openLocally ? [{ id: "reveal", label: revealLabel }] : []),
        ]
      : []),
    ...(tab.kind === "terminal"
      ? [
          { id: "sep-term", label: "", type: "separator" as const },
          { id: "dock-bottom", label: dockBottomLabel },
        ]
      : []),
  ];

  const handleNativeAction = (actionId: string) => {
    if (actionId === "close") {
      onClose(tab.id);
    } else if (actionId === "close-others") {
      onCloseOthers(tab.id);
    } else if (actionId === "close-right") {
      onCloseToRight(tab.id);
    } else if (actionId === "reopen") {
      onReopenClosed();
    } else if (actionId === "copy-path" && filePath) {
      onCopyPath(filePath);
    } else if (actionId === "reveal" && filePath) {
      onRevealPath(filePath);
    } else if (actionId === "dock-bottom") {
      onDockTerminalBottom(tab.terminalId);
    }
  };

  const ariaLabel = dirty
    ? `${title} · ${dirtyLabel}`
    : terminalAlertLabel
      ? `${title} · ${terminalAlertLabel}`
      : title;

  return (
    <ContextMenu
      label={title}
      nativeItems={nativeItems}
      onNativeSelect={handleNativeAction}
      menu={
        <>
          <MenuItem
            icon="close"
            shortcut={formatShortcut(DESKTOP_SHORTCUTS.closeTab)}
            onSelect={() => onClose(tab.id)}
          >
            {closeLabel}
          </MenuItem>
          <MenuItem
            disabled={!canCloseOthers}
            onSelect={() => onCloseOthers(tab.id)}
          >
            {closeOthersLabel}
          </MenuItem>
          <MenuItem
            disabled={!canCloseRight}
            onSelect={() => onCloseToRight(tab.id)}
          >
            {closeRightLabel}
          </MenuItem>
          <MenuSeparator />
          <MenuItem
            icon="rotate-cw"
            shortcut={formatShortcut(DESKTOP_SHORTCUTS.reopenTab)}
            disabled={!hasClosedTabs}
            onSelect={onReopenClosed}
          >
            {reopenLabel}
          </MenuItem>
          {filePath ? (
            <>
              <MenuSeparator />
              <MenuItem icon="copy" onSelect={() => onCopyPath(filePath)}>
                {copyPathLabel}
              </MenuItem>
              {openLocally ? (
                <MenuItem
                  icon="folder-open"
                  onSelect={() => onRevealPath(filePath)}
                >
                  {revealLabel}
                </MenuItem>
              ) : null}
            </>
          ) : null}
          {tab.kind === "terminal" ? (
            <>
              <MenuSeparator />
              <MenuItem
                icon="bottom-dock"
                shortcut={formatShortcut(DESKTOP_SHORTCUTS.terminal)}
                onSelect={() => onDockTerminalBottom(tab.terminalId)}
              >
                {dockBottomLabel}
              </MenuItem>
            </>
          ) : null}
        </>
      }
    >
      <div
        className="ls-inspector-tab"
        draggable={tabCount > 1}
        data-active={selected ? "true" : undefined}
        data-tab-id={tab.id}
        data-tab-value={tab.kind}
        data-dirty={dirty ? "true" : undefined}
        data-terminal-alert={terminalAlert}
        data-dragging={dragging ? "true" : undefined}
        data-drop-indicator={dropIndicator}
        onDragStart={(e) => onDragStart(tab.id, e)}
        onDragOver={(e) => onDragOver(tab.id, e)}
        onDragLeave={() => onDragLeave(tab.id)}
        onDrop={(e) => onDrop(tab.id, e)}
        onDragEnd={onDragEnd}
        onAuxClick={(e) => {
          if (e.button === 1) {
            e.preventDefault();
            onClose(tab.id);
          }
        }}
      >
        <button
          type="button"
          role="tab"
          aria-selected={selected}
          aria-label={ariaLabel}
          title={tab.kind === "file" ? tab.path || title : title}
          tabIndex={selected ? 0 : -1}
          data-tab-id={tab.id}
          data-tab-value={tab.kind}
          className="ls-inspector-tab__main"
          onClick={() => {
            if (tab.kind === "terminal" && routerStore.getState().bottomDockOpen) {
              routerStore.getState().toggleBottomDock(false);
            }
            activateInspectorTab(computerKey, sessionId, tab.id);
          }}
          onKeyDown={(e) => onKeyDown(e, index)}
        >
          {tab.kind === "subagent" ? (
            <SubagentGlyph
              sessionId={sessionId}
              toolCallId={tab.toolCallId ?? tab.id}
              size="sm"
            />
          ) : tab.kind === "file" ? (
            <FileExtBadge path={tab.path ?? tab.title ?? ""} />
          ) : (
            <DesktopIcon name={iconForTabKind(tab.kind)} size="xs" />
          )}

          <span className="ls-inspector-tab__label">
            <span className="inspector-tab-title">{title}</span>
            {diffStats && (diffStats.added > 0 || diffStats.removed > 0) ? (
              <span className="inspector-diff-stat-pill" data-tabular="">
                {diffStats.added > 0 ? (
                  <span className="inspector-diff-stat-add">
                    +{formatCompactStat(diffStats.added)}
                  </span>
                ) : null}
                {diffStats.removed > 0 ? (
                  <span className="inspector-diff-stat-del">
                    -{formatCompactStat(diffStats.removed)}
                  </span>
                ) : null}
              </span>
            ) : null}
            {count > 0 ? (
              <Badge variant="count" tone="neutral">
                {count}
              </Badge>
            ) : null}
          </span>
          {dirty ? (
            <span className="ls-inspector-tab__dirty" aria-hidden="true" />
          ) : null}
          {terminalAlert ? (
            <span
              className="ls-inspector-tab__status"
              data-tone={terminalAlert === "error" ? "danger" : "waiting"}
              title={terminalAlertLabel}
              aria-hidden="true"
            />
          ) : null}
        </button>

        <button
          type="button"
          aria-label={closeNamedLabel}
          title={closeLabel}
          className="ls-inspector-tab__close"
          onClick={(e) => {
            e.stopPropagation();
            onClose(tab.id);
          }}
        >
          <DesktopIcon name="close" size="xs" />
        </button>
      </div>
    </ContextMenu>
  );
}
