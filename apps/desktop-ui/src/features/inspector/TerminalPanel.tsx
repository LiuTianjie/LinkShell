import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ClipboardEvent,
  type CSSProperties,
  type DragEvent,
  type JSX,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react";
import { useStore } from "zustand";
import {
  getPathForDroppedFile,
  isElectronRuntime,
  openExternalUrl,
  readDesktopClipboardFiles,
  type DesktopClipboardFile,
  type NativeContextMenuItem,
} from "../../bridge/desktop-bridge";
import {
  DESKTOP_SHORTCUTS,
  formatShortcut,
  isImeComposing,
  matchesShortcut,
  requestComposerFocus,
} from "../../bridge/shortcuts";
import { draftKeyFor } from "../../core/composer-draft";
import type { Connection } from "../../core/connections";
import { routerStore } from "../../core/router-store";
import {
  MAX_TERMINAL_FONT_SIZE,
  MIN_TERMINAL_FONT_SIZE,
} from "../../core/terminal-replay";
import { DesktopIcon } from "../../icons";
import {
  Badge,
  Button,
  ContextMenu,
  EmptyState,
  ErrorBoundary,
  IconButton,
  MenuItem,
  MenuSeparator,
  SplitResizer,
  Toolbar,
  showToast,
  useDialogs,
} from "../../primitives";
import { composerQuotes } from "../session/composer-quotes";
import { canOpenOnThisComputer } from "./FileViewerTabPanel";
import { useInspectorI18n } from "./i18n-inspector";
import {
  openTerminalTabInInspector,
  requestOpenPortInInspector,
} from "./inspector-tabs-store";
import {
  getTerminalStageController,
  type TerminalSearchMatch,
} from "./terminal-runtime";
import { useInspectorConnection } from "./use-inspector-connection";
import "./TerminalPanel.css";

function focusSessionComposer(): void {
  requestComposerFocus();
  const focusTextarea = (): boolean => {
    const area = document.querySelector<HTMLTextAreaElement>(
      ".ls-composer-box textarea",
    );
    if (!area) return false;
    area.focus();
    const end = area.value.length;
    try {
      area.setSelectionRange(end, end);
    } catch {
      // Ignore selection errors in detached test elements.
    }
    area.scrollTop = area.scrollHeight;
    return document.activeElement === area;
  };
  if (focusTextarea()) return;
  if (typeof requestAnimationFrame === "function") {
    requestAnimationFrame(() => {
      const area = document.querySelector<HTMLTextAreaElement>(
        ".ls-composer-box textarea",
      );
      if (!area) return;
      const activeEl = document.activeElement;
      if (activeEl && activeEl !== document.body && activeEl !== area) return;
      focusTextarea();
    });
  }
}

interface TerminalStageHostProps {
  stageKey: string;
  computerKey: string;
  connection?: Connection;
  online: boolean;
  sessionId?: string;
  cwd?: string;
  dockPosition: "right" | "bottom" | "standalone";
  /** When hosted inside a flat inspector tab, pins this stage to that tab's terminal id. */
  forcedTerminalId?: string;
  active?: boolean;
  /** Opened by its shortcut: the caret goes into the shell as soon as there is one. */
  focusOnOpen?: boolean;
  onToggleDock?: () => void;
  onCloseDock?: () => void;
}

export function TerminalStageHost({
  stageKey,
  computerKey,
  connection,
  online,
  sessionId,
  cwd,
  dockPosition,
  forcedTerminalId,
  active = true,
  focusOnOpen = false,
  onToggleDock,
  onCloseDock,
}: TerminalStageHostProps) {
  const { t, ti } = useInspectorI18n();
  const dialogs = useDialogs();
  const slotRef = useRef<HTMLDivElement | null>(null);
  const stageOwnerRef = useRef<object>({});
  const findInputRef = useRef<HTMLInputElement | null>(null);
  const [findOpen, setFindOpen] = useState(false);
  const [findQuery, setFindQuery] = useState("");
  const [findMatches, setFindMatches] = useState<TerminalSearchMatch[]>([]);
  const [activeFindIdx, setActiveFindIdx] = useState(0);
  const [ctxSelection, setCtxSelection] = useState("");

  const controller = useMemo(
    () => getTerminalStageController(stageKey, computerKey),
    [stageKey, computerKey],
  );
  const snap = useStore(controller.store);
  const activeTermId = forcedTerminalId ?? snap.activeId;
  const activeRestore = activeTermId ? snap.restore[activeTermId] : undefined;
  const activeScrollLocked = Boolean(
    activeTermId && snap.scrollLocked[activeTermId],
  );

  const showError = useCallback(
    (err: unknown) => {
      void dialogs.alert(err instanceof Error ? err.message : String(err));
    },
    [dialogs],
  );

  const createTerminal = useCallback(() => {
    controller
      .createTerminal({ cwd, sessionId, autoFocus: "force" })
      .catch(showError);
  }, [controller, cwd, sessionId, showError]);

  useEffect(() => {
    if (!active) return undefined;
    // A remote computer's localhost is only reachable through the preview tunnel.
    const remote = !canOpenOnThisComputer(connection);
    controller.setLinkHandler((url) => {
      let parsed: URL | undefined;
      try {
        parsed = new URL(url);
      } catch {
        return;
      }
      const loopback = ["localhost", "127.0.0.1", "0.0.0.0", "[::1]"].includes(parsed.hostname);
      if (remote && loopback && parsed.port) {
        requestOpenPortInInspector(
          computerKey,
          sessionId,
          Number(parsed.port),
          `${parsed.pathname}${parsed.search}${parsed.hash}`,
        );
        return;
      }
      openExternalUrl(url);
    });
    return undefined;
  }, [active, computerKey, connection, controller, sessionId]);

  useEffect(() => {
    controller.bindConnection(connection);
    if (connection && online && active) {
      void controller.refreshList({ cwd, sessionId });
    }
  }, [controller, connection, online, active, cwd, sessionId]);

  // Atomic DOM reparenting (`Element.prototype.moveBefore()`): moves the live stage element
  // into whichever active slot (Inspector tab vs BottomTerminalDock) currently owns it without unmounting xterm!
  useLayoutEffect(() => {
    if (!active) return undefined;
    const slot = slotRef.current;
    if (!slot) return undefined;
    if (forcedTerminalId && controller.store.getState().activeId !== forcedTerminalId) {
      controller.selectTerminal(forcedTerminalId);
    }
    controller.attachToSlot(slot);
    return () => {
      controller.parkBeforeUnmount(slot);
    };
  }, [controller, active, dockPosition, forcedTerminalId]);

  // Keep active terminal selection and xterm dimensions in sync without re-parking the stage.
  useLayoutEffect(() => {
    if (!active) return;
    if (forcedTerminalId && controller.store.getState().activeId !== forcedTerminalId) {
      controller.selectTerminal(forcedTerminalId);
    }
    const slot = slotRef.current;
    if (slot && controller.stageEl.parentElement !== slot) {
      controller.attachToSlot(slot);
    } else {
      controller.fitActive();
    }
  }, [controller, active, forcedTerminalId, snap.terminals.length, snap.activeId]);

  // When the user explicitly activates a terminal tab or clicks a terminal trigger inside the
  // workbench/standalone chrome, hand keyboard focus to the shell without ever stealing focus
  // from the chat composer or another text input.
  const prevActiveKeyRef = useRef<string>("");
  useEffect(() => {
    const nextKey = active && activeTermId ? activeTermId : "";
    const prevKey = prevActiveKeyRef.current;
    prevActiveKeyRef.current = nextKey;
    if (!nextKey || nextKey === prevKey) return;
    const focused = document.activeElement;
    const clickedTerminalChrome =
      !focused ||
      focused === document.body ||
      focused === document.documentElement ||
      (focused instanceof HTMLButtonElement &&
        Boolean(
          focused.closest(
            ".ls-inspector-tabstrip, .inspector-terminal-shell, .inspector-standalone",
          ),
        ));
    if (clickedTerminalChrome) {
      controller.requestAutoFocus(nextKey, "if-idle");
    }
  }, [active, activeTermId, controller]);

  // Once per opening: a shell that is still being created has no surface yet, so this waits for
  // the active terminal and then leaves focus alone (clicking elsewhere must stick).
  useEffect(() => {
    if (!focusOnOpen || !active) return undefined;
    let frame = 0;
    let tries = 0;
    const attempt = () => {
      const slot = slotRef.current;
      const focused = document.activeElement;
      if (!slot || slot.contains(focused)) return;
      // Focus that went somewhere else on purpose is the person's choice, not ours to take back.
      if (tries > 0 && focused && focused !== document.body) return;
      controller.focusActive();
      if (++tries < 120) frame = requestAnimationFrame(attempt);
    };
    frame = requestAnimationFrame(attempt);
    return () => cancelAnimationFrame(frame);
  }, [active, controller, focusOnOpen]);

  const uploadFiles = useCallback(
    async (files: File[]) => {
      try {
        const { skipped } = await controller.uploadFilesToActive(files, cwd);
        for (const name of skipped) {
          await dialogs.alert(ti("uploadTooLarge", { name }));
        }
      } catch (err) {
        showError(err);
      }
    },
    [controller, cwd, dialogs, showError, ti],
  );

  const handleDrop = useCallback(
    (event: DragEvent<HTMLDivElement>) => {
      const files = Array.from(event.dataTransfer?.files ?? []);
      if (files.length === 0) return;
      event.preventDefault();
      void uploadFiles(files);
    },
    [uploadFiles],
  );

  const pasteClipboardFiles = useCallback(
    async (entries: readonly DesktopClipboardFile[]) => {
      try {
        const { skipped } = await controller.pasteClipboardFilesToActive(entries, cwd);
        for (const name of skipped) {
          await dialogs.alert(ti("uploadTooLarge", { name }));
        }
      } catch (err) {
        showError(err);
      }
    },
    [controller, cwd, dialogs, showError, ti],
  );

  const handlePaste = useCallback(
    (event: ClipboardEvent<HTMLDivElement>) => {
      const files = Array.from(event.clipboardData?.files ?? []);
      if (files.length === 0) return;
      event.preventDefault();
      if (isElectronRuntime() && files.every((file) => !getPathForDroppedFile(file))) {
        void readDesktopClipboardFiles().then((osFiles) => {
          if (osFiles.length > 0) {
            void pasteClipboardFiles(osFiles);
          } else {
            void uploadFiles(files);
          }
        });
        return;
      }
      void uploadFiles(files);
    },
    [pasteClipboardFiles, uploadFiles],
  );

  // Keep stage visibility synced so background bells and non-zero exits mark inactive tabs.
  useEffect(() => {
    const owner = stageOwnerRef.current;
    controller.setStageActive(owner, active, activeTermId);
    return () => {
      controller.setStageActive(owner, false);
    };
  }, [active, activeTermId, controller]);

  const openFindBar = useCallback(() => {
    if (!activeTermId) return;
    setFindOpen(true);
    queueMicrotask(() => {
      findInputRef.current?.focus();
      findInputRef.current?.select();
    });
  }, [activeTermId]);

  const closeFindBar = useCallback(() => {
    setFindOpen(false);
    controller.selectTerminalMatch(null, activeTermId);
    controller.focusActive();
  }, [activeTermId, controller]);

  useEffect(() => {
    if (!findOpen) return;
    const matches = controller.searchTerminal(findQuery, activeTermId);
    setFindMatches(matches);
    setActiveFindIdx(0);
    controller.selectTerminalMatch(matches[0] ?? null, activeTermId);
  }, [activeTermId, controller, findOpen, findQuery]);

  const stepFindMatch = useCallback(
    (delta: 1 | -1) => {
      if (findMatches.length === 0) return;
      const nextIdx =
        ((activeFindIdx + delta) % findMatches.length + findMatches.length) %
        findMatches.length;
      setActiveFindIdx(nextIdx);
      controller.selectTerminalMatch(findMatches[nextIdx] ?? null, activeTermId);
    },
    [activeFindIdx, activeTermId, controller, findMatches],
  );

  const handleShellKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLDivElement>) => {
      if (!active || isImeComposing(event)) return;
      if (matchesShortcut(event.nativeEvent, DESKTOP_SHORTCUTS.findInSession)) {
        if (activeTermId) {
          event.preventDefault();
          event.stopPropagation();
          openFindBar();
        }
        return;
      }
      if (event.key === "Escape" && findOpen) {
        event.preventDefault();
        event.stopPropagation();
        closeFindBar();
      }
    },
    [active, activeTermId, closeFindBar, findOpen, openFindBar],
  );

  const quoteSelectionToChat = useCallback(
    (rawText: string) => {
      const trimmed = rawText.trim();
      if (!trimmed) return;
      composerQuotes
        .getState()
        .add(draftKeyFor(computerKey || "default", sessionId), trimmed, "Terminal");
      focusSessionComposer();
      showToast({ message: ti("quotedToChatToast"), tone: "ok" });
    },
    [computerKey, sessionId, ti],
  );

  const handleCopySelection = useCallback((text: string) => {
    if (!text) return;
    void navigator.clipboard?.writeText(text).catch(() => undefined);
  }, []);

  const handlePasteClipboard = useCallback(() => {
    void (async () => {
      if (isElectronRuntime()) {
        const osFiles = await readDesktopClipboardFiles();
        if (osFiles.length > 0) {
          await pasteClipboardFiles(osFiles);
          return;
        }
      }
      const text = await navigator.clipboard?.readText().catch(() => "");
      if (text) void controller.pasteToActive(text);
    })();
  }, [controller, pasteClipboardFiles]);

  const handleToggleDockPosition = useCallback(() => {
    if (onToggleDock) {
      onToggleDock();
    } else if (dockPosition === "right") {
      routerStore.getState().toggleBottomDock(true);
    } else if (dockPosition === "bottom") {
      routerStore.getState().toggleBottomDock(false);
    }
  }, [dockPosition, onToggleDock]);

  const buildTerminalNativeMenu = useCallback((): NativeContextMenuItem[] => {
    const selection = controller.getSelectionText(activeTermId);
    const hasSelection = selection.trim().length > 0;
    return [
      { id: "copy", label: ti("copySelection"), enabled: Boolean(selection) },
      { id: "paste", label: ti("paste") },
      ...(hasSelection
        ? [{ id: "quote", label: ti("quoteToChat") }]
        : []),
      { id: "sep-1", label: "", type: "separator" },
      { id: "find", label: ti("findInTerminal"), enabled: Boolean(activeTermId) },
      { id: "clear", label: ti("clearTerminal"), enabled: Boolean(activeTermId) },
      ...(dockPosition !== "standalone"
        ? [
            { id: "sep-2", label: "", type: "separator" as const },
            {
              id: "dock-toggle",
              label:
                dockPosition === "bottom" ? ti("dockToRight") : ti("dockToBottom"),
            },
          ]
        : []),
    ];
  }, [activeTermId, controller, dockPosition, ti]);

  const handleTerminalNativeAction = useCallback(
    (actionId: string) => {
      if (actionId === "copy") {
        handleCopySelection(controller.getSelectionText(activeTermId));
      } else if (actionId === "paste") {
        handlePasteClipboard();
      } else if (actionId === "quote") {
        quoteSelectionToChat(controller.getSelectionText(activeTermId));
      } else if (actionId === "find") {
        openFindBar();
      } else if (actionId === "clear") {
        controller.clearTerminal(activeTermId);
      } else if (actionId === "dock-toggle") {
        handleToggleDockPosition();
      }
    },
    [
      activeTermId,
      controller,
      handleCopySelection,
      handlePasteClipboard,
      handleToggleDockPosition,
      openFindBar,
      quoteSelectionToChat,
    ],
  );

  const dockShortcut = formatShortcut(DESKTOP_SHORTCUTS.terminal);
  const findShortcut = formatShortcut(DESKTOP_SHORTCUTS.findInSession);
  // In the right inspector workbench, each terminal is a flat top-level tab in `.ls-inspector-tabstrip`
  // — NEVER render a second nested tab bar inside the terminal panel!
  const showInnerTabBar = dockPosition !== "right";

  return (
    <div
      className="inspector-terminal-shell"
      data-dock-position={dockPosition}
      onKeyDown={handleShellKeyDown}
      onDragOver={(e) => {
        if (e.dataTransfer?.types?.includes("Files")) {
          e.preventDefault();
        }
      }}
      onDrop={handleDrop}
      onPaste={handlePaste}
    >
      {showInnerTabBar ? (
        <div className="inspector-terminal-bar">
          <div
            className="inspector-terminal-tabs"
            role="tablist"
            aria-label={t("desktop.inspector.terminal")}
          >
            {snap.terminals.map((term, idx) => {
              const isActive = snap.activeId === term.id;
              const titleText =
                term.title?.trim() ||
                ti("terminalTabLabel", { index: idx + 1 });
              return (
                <div
                  key={term.id}
                  data-active={isActive ? "true" : undefined}
                  className="inspector-terminal-tab"
                >
                  <button
                    type="button"
                    role="tab"
                    aria-selected={isActive}
                    className="inspector-terminal-tab__select"
                    onClick={() => {
                      controller.selectTerminal(term.id);
                      controller.focusActive();
                    }}
                  >
                    <DesktopIcon name="terminal" size="xs" />
                    <span className="ls-truncate">{titleText}</span>
                    {term.exitCode !== undefined && term.exitCode !== null ? (
                      <Badge variant="tag" tone="neutral" data-tabular="">
                        {term.exitCode}
                      </Badge>
                    ) : null}
                  </button>
                  <IconButton
                    icon="close"
                    size="icon-sm"
                    label={ti("closeTerminal")}
                    onClick={() => {
                      void controller.closeTerminal(term.id);
                    }}
                  />
                </div>
              );
            })}

            <IconButton
              icon="plus"
              size="icon-sm"
              label={ti("newTerminal")}
              disabled={!online}
              disabledReason={!online ? ti("offlineTitle") : undefined}
              onClick={createTerminal}
            />
          </div>

          <Toolbar label={t("desktop.inspector.terminal")}>
            <IconButton
              icon="minus"
              size="icon-sm"
              label={ti("fontSmaller")}
              disabled={snap.fontSize <= MIN_TERMINAL_FONT_SIZE}
              onClick={() => controller.setFontSize(snap.fontSize - 1)}
            />
            <Badge variant="tag" tone="neutral" data-tabular="">
              {`${snap.fontSize}px`}
            </Badge>
            <IconButton
              icon="plus"
              size="icon-sm"
              label={ti("fontLarger")}
              disabled={snap.fontSize >= MAX_TERMINAL_FONT_SIZE}
              onClick={() => controller.setFontSize(snap.fontSize + 1)}
            />

            {onToggleDock ? (
              <IconButton
                icon={
                  dockPosition === "bottom" ? "inspector-toggle" : "bottom-dock"
                }
                size="icon-sm"
                shortcut={dockShortcut}
                label={
                  dockPosition === "bottom"
                    ? ti("dockToRight")
                    : ti("dockToBottom")
                }
                onClick={onToggleDock}
              />
            ) : null}

            {onCloseDock ? (
              <IconButton
                icon="close"
                size="icon-sm"
                shortcut={dockShortcut}
                label={ti("closeBottomDock")}
                onClick={onCloseDock}
              />
            ) : null}
          </Toolbar>
        </div>
      ) : null}

      {findOpen ? (
        <div
          className="ls-terminal-find-bar"
          role="search"
          data-testid="terminal-find-bar"
        >
          <input
            ref={findInputRef}
            type="search"
            className="ls-file-find-input"
            aria-label={ti("findInTerminal")}
            placeholder={ti("findInTerminalPlaceholder")}
            value={findQuery}
            onChange={(e) => setFindQuery(e.target.value)}
            onKeyDown={(e) => {
              if (isImeComposing(e)) return;
              if (e.key === "Enter") {
                e.preventDefault();
                stepFindMatch(e.shiftKey ? -1 : 1);
              } else if (e.key === "Escape") {
                e.preventDefault();
                e.stopPropagation();
                closeFindBar();
              }
            }}
          />
          <span
            className="ls-file-find-count"
            data-tabular=""
            data-testid="terminal-find-count"
          >
            {!findQuery.trim()
              ? ""
              : findMatches.length === 0
                ? ti("noMatches")
                : `${(((activeFindIdx % findMatches.length) + findMatches.length) % findMatches.length) + 1} / ${findMatches.length}`}
          </span>
          <IconButton
            icon="chevron-up"
            size="icon-sm"
            label={ti("previousMatch")}
            disabled={findMatches.length === 0}
            onClick={() => stepFindMatch(-1)}
          />
          <IconButton
            icon="chevron-down"
            size="icon-sm"
            label={ti("nextMatch")}
            disabled={findMatches.length === 0}
            onClick={() => stepFindMatch(1)}
          />
          <IconButton
            icon="close"
            size="icon-sm"
            label={ti("cancel")}
            onClick={closeFindBar}
          />
        </div>
      ) : null}

      <ContextMenu
        label={t("desktop.inspector.terminal")}
        nativeItems={buildTerminalNativeMenu}
        onNativeSelect={handleTerminalNativeAction}
        menu={
          <>
            <MenuItem
              icon="copy"
              disabled={!ctxSelection}
              onSelect={() => handleCopySelection(ctxSelection)}
            >
              {ti("copySelection")}
            </MenuItem>
            <MenuItem icon="clipboard" onSelect={handlePasteClipboard}>
              {ti("paste")}
            </MenuItem>
            {ctxSelection.trim() ? (
              <MenuItem
                icon="quote"
                onSelect={() => quoteSelectionToChat(ctxSelection)}
              >
                {ti("quoteToChat")}
              </MenuItem>
            ) : null}
            <MenuSeparator />
            <MenuItem
              icon="search"
              shortcut={findShortcut}
              disabled={!activeTermId}
              onSelect={openFindBar}
            >
              {ti("findInTerminal")}
            </MenuItem>
            <MenuItem
              icon="trash"
              disabled={!activeTermId}
              onSelect={() => controller.clearTerminal(activeTermId)}
            >
              {ti("clearTerminal")}
            </MenuItem>
            {dockPosition !== "standalone" ? (
              <>
                <MenuSeparator />
                <MenuItem
                  icon={
                    dockPosition === "bottom"
                      ? "inspector-toggle"
                      : "bottom-dock"
                  }
                  shortcut={dockShortcut}
                  onSelect={handleToggleDockPosition}
                >
                  {dockPosition === "bottom"
                    ? ti("dockToRight")
                    : ti("dockToBottom")}
                </MenuItem>
              </>
            ) : null}
          </>
        }
      >
        <div
          ref={slotRef}
          className="inspector-terminal-slot"
          onContextMenu={() => {
            setCtxSelection(controller.getSelectionText(activeTermId));
          }}
        />
      </ContextMenu>

      {activeScrollLocked && activeTermId && snap.terminals.length > 0 ? (
        <button
          type="button"
          className="ls-terminal-jump-bottom"
          data-testid="terminal-jump-bottom"
          aria-label={t("desktop.timeline.jumpToBottom")}
          onClick={() => controller.scrollToBottom(activeTermId)}
        >
          <DesktopIcon name="arrow-down" size="xs" />
          <span>{t("desktop.timeline.jumpToBottom")}</span>
        </button>
      ) : null}

      {activeRestore && activeTermId ? (
        <div
          className="inspector-terminal-restore"
          data-state={activeRestore.status}
          role={activeRestore.status === "failed" ? "alert" : "status"}
        >
          {activeRestore.status === "restoring" ? (
            <span>{ti("terminalRestoring")}</span>
          ) : (
            <>
              <span className="ls-truncate" title={activeRestore.error}>
                {ti("terminalRestoreFailed")}: {activeRestore.error}
              </span>
              <Button
                size="xs"
                variant="secondary"
                leadingIcon="refresh"
                onClick={() => controller.retryRestore(activeTermId)}
              >
                {ti("retry")}
              </Button>
            </>
          )}
        </div>
      ) : null}

      {snap.terminals.length === 0 ? (
        <div className="inspector-terminal-empty">
          <EmptyState
            compact
            icon="terminal"
            title={online ? ti("emptyTerminalTitle") : ti("offlineTitle")}
            description={online ? ti("emptyTerminalDesc") : ti("offlineDesc")}
            actions={
              online ? (
                <Button
                  size="sm"
                  variant="primary"
                  leadingIcon="plus"
                  onClick={createTerminal}
                >
                  {ti("newTerminal")}
                </Button>
              ) : undefined
            }
          />
        </div>
      ) : null}
    </div>
  );
}

interface TerminalPanelProps {
  computerKey: string;
  connection?: Connection;
  online: boolean;
  sessionId?: string;
  cwd?: string;
  terminalId?: string;
  active?: boolean;
}

export function TerminalPanel({
  computerKey,
  connection,
  online,
  sessionId,
  cwd,
  terminalId,
  active = true,
}: TerminalPanelProps) {
  const { ti } = useInspectorI18n();
  const bottomDockOpen = useStore(routerStore, (s) => s.bottomDockOpen);

  return (
    <div className="inspector-panel-fill inspector-terminal-panel">
      <div
        className="inspector-panel-fill"
        style={bottomDockOpen ? { display: "none" } : undefined}
      >
        <TerminalStageHost
          stageKey={computerKey || "default"}
          computerKey={computerKey || "default"}
          connection={connection}
          online={online}
          sessionId={sessionId}
          cwd={cwd}
          dockPosition="right"
          forcedTerminalId={terminalId}
          active={active && !bottomDockOpen}
        />
      </div>

      {bottomDockOpen ? (
        <div className="inspector-panel-fill">
          <EmptyState
            icon="bottom-dock"
            title={ti("terminalDockedTitle")}
            description={ti("terminalDockedDesc")}
            actions={
              <Button
                size="sm"
                variant="secondary"
                leadingIcon="inspector-toggle"
                shortcut={formatShortcut(DESKTOP_SHORTCUTS.terminal)}
                onClick={() => routerStore.getState().toggleBottomDock(false)}
              >
                {ti("dockToRight")}
              </Button>
            }
          />
        </div>
      ) : null}
    </div>
  );
}

interface BottomTerminalDockProps {
  computerKey: string;
  sessionId?: string;
  cwd?: string;
}

export function BottomTerminalDock({
  computerKey,
  sessionId,
  cwd: cwdProp,
}: BottomTerminalDockProps): JSX.Element {
  const { t, ti } = useInspectorI18n();
  const bottomDockOpen = useStore(routerStore, (s) => s.bottomDockOpen);
  const bottomDockHeight = useStore(routerStore, (s) => s.bottomDockHeight);

  const { connection, online, cwd } = useInspectorConnection({
    computerKey,
    sessionId,
    cwd: cwdProp,
    withView: false,
  });

  // Stay mounted inside `.desktop-bottom-dock-slot` so open/close glides smoothly without
  // abrupt unmount or 60fps xterm ResizeObserver reflow thrashing.
  return (
    <section
      aria-label={t("desktop.inspector.terminal")}
      aria-hidden={!bottomDockOpen || undefined}
      data-open={bottomDockOpen ? "true" : "false"}
      className="desktop-bottom-dock inspector-bottom-dock"
      style={
        {
          blockSize: `var(--bottom-dock-h, ${bottomDockHeight}px)`,
        } as CSSProperties
      }
    >
      <SplitResizer
        orientation="horizontal"
        side="start"
        size={bottomDockHeight}
        min={140}
        max={640}
        defaultSize={260}
        cssVariable="--bottom-dock-h"
        targetSelector=".desktop-workbench"
        paneSelector=".desktop-bottom-dock"
        label={ti("resizeBottomDock")}
        className="inspector-bottom-resizer"
        collapse={{
          threshold: 96,
          onCollapse: () => routerStore.getState().toggleBottomDock(false),
        }}
        onResize={(next) => routerStore.getState().setBottomDockHeight(next)}
      />

      <ErrorBoundary resetKeys={[computerKey, sessionId]}>
        <TerminalStageHost
          stageKey={computerKey || "default"}
          computerKey={computerKey || "default"}
          connection={connection}
          online={online}
          sessionId={sessionId}
          cwd={cwd}
          dockPosition="bottom"
          active={bottomDockOpen}
          focusOnOpen={bottomDockOpen}
          onToggleDock={() => {
            const controller = getTerminalStageController(
              computerKey || "default",
              computerKey || "default",
            );
            const snap = controller.store.getState();
            const activeTerm = snap.terminals.find((item) => item.id === snap.activeId);
            routerStore.getState().toggleBottomDock(false);
            if (activeTerm) {
              openTerminalTabInInspector(computerKey, sessionId, {
                id: activeTerm.id,
                title: activeTerm.title,
              });
            } else {
              routerStore.getState().toggleInspector(true, "terminal");
            }
          }}
          onCloseDock={() => routerStore.getState().toggleBottomDock(false)}
        />
      </ErrorBoundary>
    </section>
  );
}
