import { useCallback, useDeferredValue, useEffect, useMemo, useRef, useState, type DragEvent } from "react";
import { cardsAtTurnEnd, emptyView, transcriptAdapter } from "@linkshell/client-core";
import type { SessionNotice, SessionSummary } from "@linkshell/wire";
import { DESKTOP_LOCAL, DESKTOP_SHORTCUTS, FOCUS_COMPOSER_EVENT, matchesShortcut } from "@/bridge";
import { isLocalHostUnavailable, useLocalHostState, useT, type Connection } from "@/core";
import { DesktopIcon } from "@/icons";
import { Button, ErrorBoundary, IconButton, Input, isImeComposing } from "@/primitives";
import { LocalHostRecovery } from "../shell/LocalHostRecovery";
import { SessionComposer } from "./SessionComposer";
import { TimelineView } from "./TimelineView";
import { collectSessionSearchMatches } from "./session-search";
import {
  desktopTimelineItems,
  extractDroppedFiles,
  sessionKeyOf,
  sessionUiStore,
  useClientSelector,
  useSessionConnection,
  useSessionCopy,
  useSessionUi,
  type DroppedFileItem,
} from "./session-helpers";
import "./SessionWorkspace.css";

function dataTransferHasFiles(transfer: DataTransfer | null | undefined): boolean {
  if (!transfer) return false;
  if (transfer.files && transfer.files.length > 0) return true;
  if (transfer.types) {
    return Array.from(transfer.types).includes("Files");
  }
  return false;
}

const EMPTY_NOTICES: (SessionNotice & { id: string })[] = [];

interface SessionWorkspaceProps {
  computerKey: string;
  sessionId: string;
}

export function SessionWorkspace({
  computerKey,
  sessionId,
}: SessionWorkspaceProps) {
  const copy = useSessionCopy();
  const mgmt = useLocalHostState();
  const connection = useSessionConnection(computerKey);
  const sessionKey = sessionKeyOf(computerKey, sessionId);
  const ui = useSessionUi(computerKey, sessionId);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const [systemNote, setSystemNote] = useState<string | undefined>();
  const [canvasDragging, setCanvasDragging] = useState(false);
  const dragDepthRef = useRef(0);
  const attachDroppedFilesRef = useRef<((files: Array<File | DroppedFileItem>) => void) | null>(null);

  const registerFileDrop = useCallback((handler: ((files: Array<File | DroppedFileItem>) => void) | null) => {
    attachDroppedFilesRef.current = handler;
  }, []);

  const resetCanvasDrag = useCallback(() => {
    dragDepthRef.current = 0;
    setCanvasDragging(false);
  }, []);

  useEffect(() => {
    if (!canvasDragging || typeof window === "undefined") return undefined;
    window.addEventListener("dragend", resetCanvasDrag);
    window.addEventListener("blur", resetCanvasDrag);
    return () => {
      window.removeEventListener("dragend", resetCanvasDrag);
      window.removeEventListener("blur", resetCanvasDrag);
    };
  }, [canvasDragging, resetCanvasDrag]);

  useEffect(() => {
    resetCanvasDrag();
  }, [computerKey, resetCanvasDrag, sessionId]);

  // Acquire ref-counted session event stream subscription on mount.
  useEffect(() => {
    if (!connection || !sessionId) return;
    setSystemNote(undefined);
    return connection.sessions.acquire(sessionId);
  }, [connection, sessionId]);

  // ⌘L (and the menu's composer command) land in this session's message box.
  const workspaceRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    const focusComposer = () =>
      workspaceRef.current
        ?.querySelector<HTMLTextAreaElement>(".ls-composer-box textarea")
        ?.focus();
    window.addEventListener(FOCUS_COMPOSER_EVENT, focusComposer);
    return () => window.removeEventListener(FOCUS_COMPOSER_EVENT, focusComposer);
  }, []);

  // Focus search input when Find bar opens.
  useEffect(() => {
    if (ui.searchOpen) {
      queueMicrotask(() => searchInputRef.current?.focus());
    }
  }, [ui.searchOpen]);

  const status = useClientSelector(connection, (s) => s.status, "offline");
  const statusDetail = useClientSelector(connection, (s) => s.statusDetail, undefined);
  const storedSession = useClientSelector(
    connection,
    (s) => s.sessions[sessionId],
    undefined,
  );
  // Only read fallback metadata from `views[sessionId]` before `sessions[sessionId]` arrives so
  // 60 Hz streaming updates inside `views[sessionId]` never re-render SessionWorkspace or Composer.
  const fallbackViewMeta = useClientSelector(
    connection,
    (s) => {
      if (s.sessions[sessionId]) return null;
      const v = s.views[sessionId];
      return v ? `${v.state}\0${v.permissions.length}\0${v.lastSeq}` : null;
    },
    null,
  );
  const notices = useClientSelector(
    connection,
    (s) => s.notices[sessionId] ?? EMPTY_NOTICES,
    EMPTY_NOTICES,
  );

  const fallbackSession = useMemo<SessionSummary | undefined>(() => {
    if (storedSession) return storedSession;
    const colon = sessionId.indexOf(":");
    if (colon <= 0) return undefined;
    const [rawState, rawPerms, rawSeq] = fallbackViewMeta ? fallbackViewMeta.split("\0") : [];
    const fallbackView = emptyView(sessionId);
    return {
      id: sessionId,
      agent: sessionId.slice(0, colon),
      nativeId: sessionId.slice(colon + 1),
      cwd: "",
      state: (rawState as SessionSummary["state"] | undefined) || fallbackView.state,
      pendingPermissions: rawPerms ? Number(rawPerms) : 0,
      createdAt: 0,
      updatedAt: 0,
      lastSeq: rawSeq ? Number(rawSeq) : 0,
      archived: false,
    };
  }, [fallbackViewMeta, sessionId, storedSession]);

  const closeFind = () => {
    sessionUiStore.getState().setSearchOpen(sessionKey, false);
    // Back to typing, where the person was before searching.
    queueMicrotask(() =>
      document.querySelector<HTMLTextAreaElement>(".ls-session-workspace .ls-composer-textarea")?.focus(),
    );
  };

  const rawConnectionBar =
    status !== "online" && Boolean(statusDetail || status === "reconnecting" || status === "locked");
  const isTransientReconnect =
    rawConnectionBar && (status === "reconnecting" || status === "connecting");
  const [showTransientBar, setShowTransientBar] = useState(false);
  const transientShownAtRef = useRef(0);

  useEffect(() => {
    if (isTransientReconnect) {
      if (showTransientBar) return undefined;
      const timer = setTimeout(() => {
        transientShownAtRef.current = Date.now();
        setShowTransientBar(true);
      }, 600);
      return () => clearTimeout(timer);
    }
    if (!showTransientBar) return undefined;
    const elapsed = Date.now() - transientShownAtRef.current;
    const holdRemaining = Math.max(0, 400 - elapsed);
    if (holdRemaining === 0) {
      setShowTransientBar(false);
      return undefined;
    }
    const timer = setTimeout(() => setShowTransientBar(false), holdRemaining);
    return () => clearTimeout(timer);
  }, [isTransientReconnect, showTransientBar]);

  if (!connection || !fallbackSession) {
    if (!connection && computerKey === DESKTOP_LOCAL && isLocalHostUnavailable(mgmt)) {
      return (
        <div
          className="ls-session-workspace ls-session-workspace--placeholder"
          data-padded="true"
        >
          <LocalHostRecovery compact />
        </div>
      );
    }

    return (
      <div
        className="ls-session-workspace ls-session-workspace--placeholder"
      >
        <div className="ls-session-workspace__status">
          <DesktopIcon name="spinner" size="sm" />
          <span>{connection ? copy.sessionNotFound : copy.connectingComputer}</span>
        </div>
      </div>
    );
  }

  const handleCanvasDragEnter = (event: DragEvent<HTMLDivElement>) => {
    if (!dataTransferHasFiles(event.dataTransfer)) return;
    event.preventDefault();
    dragDepthRef.current += 1;
    setCanvasDragging(true);
  };

  const handleCanvasDragOver = (event: DragEvent<HTMLDivElement>) => {
    if (!dataTransferHasFiles(event.dataTransfer)) return;
    event.preventDefault();
    if (!canvasDragging) setCanvasDragging(true);
  };

  const handleCanvasDragLeave = (event: DragEvent<HTMLDivElement>) => {
    if (!canvasDragging) return;
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
    if (
      dragDepthRef.current === 0 ||
      !event.currentTarget.contains(event.relatedTarget as Node | null)
    ) {
      resetCanvasDrag();
    }
  };

  const handleCanvasDropCapture = () => {
    resetCanvasDrag();
  };

  const handleCanvasDrop = (event: DragEvent<HTMLDivElement>) => {
    if (!dataTransferHasFiles(event.dataTransfer)) return;
    event.preventDefault();
    resetCanvasDrag();
    const dropped = extractDroppedFiles(event.dataTransfer);
    if (dropped.length > 0) {
      attachDroppedFilesRef.current?.(dropped);
    }
  };

  const showConnectionBar = rawConnectionBar && (!isTransientReconnect || showTransientBar);

  return (
    <div
      ref={workspaceRef}
      className="ls-session-workspace"
      data-canvas-dragging={canvasDragging ? "true" : undefined}
      onDragEnter={handleCanvasDragEnter}
      onDragOver={handleCanvasDragOver}
      onDragLeave={handleCanvasDragLeave}
      onDropCapture={handleCanvasDropCapture}
      onDrop={handleCanvasDrop}
      onKeyDown={(event) => {
        if (matchesShortcut(event.nativeEvent, DESKTOP_SHORTCUTS.findInSession)) {
          event.preventDefault();
          sessionUiStore.getState().setSearchOpen(sessionKey, true);
          queueMicrotask(() => searchInputRef.current?.select());
        }
      }}
    >
      {canvasDragging && (
        <div
          className="ls-session-drop-overlay"
          role="status"
          aria-live="polite"
        >
          <div className="ls-session-drop-overlay__card">
            <DesktopIcon name="upload" size="lg" />
            <span className="ls-session-drop-overlay__title">
              {copy.canvasDropFilesTitle}
            </span>
            <span className="ls-session-drop-overlay__sub">
              {copy.canvasDropFilesSubtitle}
            </span>
          </div>
        </div>
      )}
      {/* In-session Find bar (`⌘/Ctrl+F`): only subscribes to `views[sessionId]` while open */}
      {ui.searchOpen && (
        <SessionFindBar
          connection={connection}
          sessionId={sessionId}
          sessionKey={sessionKey}
          searchQuery={ui.searchQuery}
          searchInputRef={searchInputRef}
          onClose={closeFind}
        />
      )}

      {/* Offline / Reconnecting / Locked recovery bar (floating overlay so transient blips never jump timeline layout) */}
      {showConnectionBar && (
        <div
          className="ls-session-connection-bar"
          data-tone={status === "locked" ? "waiting" : status === "connecting" || status === "reconnecting" ? "waiting" : "danger"}
          role={status === "locked" || status === "stopped" ? "alert" : "status"}
        >
          <span className="ls-session-connection-bar__main">
            <DesktopIcon
              name={
                status === "locked"
                  ? "lock"
                  : status === "connecting" || status === "reconnecting"
                    ? "spinner"
                    : "info"
              }
              size="xs"
            />
            <span className="ls-session-connection-bar__title">
              {status === "locked"
                ? copy.connectionLocked
                : status === "connecting" || status === "reconnecting"
                  ? copy.connectionReconnecting
                  : copy.connectionOffline}
            </span>
            {statusDetail ? (
              <span className="ls-session-connection-bar__detail" title={statusDetail}>
                {statusDetail}
              </span>
            ) : null}
          </span>
          {status !== "locked" && typeof connection.link?.reconnectNow === "function" ? (
            <Button
              size="xs"
              variant="secondary"
              leadingIcon="refresh"
              onClick={() => connection.link.reconnectNow(true)}
            >
              {copy.reconnectNow}
            </Button>
          ) : null}
        </div>
      )}

      {/* Live transient ACP session notices */}
      {notices.map((notice) => (
        <div
          key={notice.id}
          className="ls-notice-card ls-notice-card--strip"
        >
          <DesktopIcon name="info" size="xs" />
          <span className="ls-notice-card__text">
            <strong>{notice.title}</strong>
            {notice.description ? ` · ${notice.description}` : ""}
          </span>
          <IconButton
            icon="close"
            size="icon-sm"
            label={copy.dismissNotice}
            onClick={() =>
              connection.store.getState().dismissNotice(sessionId, notice.id)
            }
          />
        </div>
      ))}

      {/* Separate boundaries: a timeline fault must leave the message box usable, and the reverse. */}
      <ErrorBoundary resetKeys={[computerKey, sessionId]} source="session-timeline">
        <TimelineView
          connection={connection}
          session={fallbackSession}
          systemNote={systemNote}
        />
      </ErrorBoundary>

      <ErrorBoundary resetKeys={[computerKey, sessionId]} source="session-composer">
        <SessionComposer
          connection={connection}
          session={fallbackSession}
          onSystemFeedback={setSystemNote}
          onRegisterFileDrop={registerFileDrop}
        />
      </ErrorBoundary>
    </div>
  );
}

function SessionFindBar({
  connection,
  sessionId,
  sessionKey,
  searchQuery,
  searchInputRef,
  onClose,
}: {
  connection: Connection;
  sessionId: string;
  sessionKey: string;
  searchQuery: string;
  searchInputRef: React.RefObject<HTMLInputElement | null>;
  onClose: () => void;
}) {
  const t = useT();
  const copy = useSessionCopy();
  const deferredQuery = useDeferredValue(searchQuery);
  const { transcriptMode } = useSessionUi(connection.computer.key, sessionId);
  const agent = useClientSelector(connection, (s) => s.sessions[sessionId]?.agent, undefined);
  const adapter = transcriptAdapter(agent, transcriptMode);
  const view = useClientSelector(
    connection,
    (s) => s.views[sessionId],
    undefined,
  );
  const subagents = useClientSelector(
    connection,
    (s) => s.subagents?.[sessionId],
    undefined,
  );
  const workflows = useClientSelector(
    connection,
    (s) => s.workflows?.[sessionId],
    undefined,
  );
  const orderedItems = useMemo(
    () =>
      view
        ? desktopTimelineItems(
            cardsAtTurnEnd(view.items, view.turnBreaks),
            workflows,
            subagents,
          )
        : undefined,
    [subagents, view, workflows],
  );
  const searchMatches = useMemo(
    () => collectSessionSearchMatches(orderedItems, deferredQuery, adapter),
    [deferredQuery, orderedItems, adapter],
  );
  const [searchIndex, setSearchIndex] = useState(0);

  const firstMatch = searchMatches[0];
  const lastAutoScrolledRef = useRef<string | null>(null);
  useEffect(() => {
    setSearchIndex(0);
    lastAutoScrolledRef.current = null;
  }, [deferredQuery, sessionKey]);

  useEffect(() => {
    const queryKey = `${sessionKey}\0${deferredQuery.trim().toLowerCase()}`;
    if (!firstMatch) {
      sessionUiStore.getState().setActiveSearchMatch(sessionKey, undefined);
      return;
    }
    if (lastAutoScrolledRef.current === queryKey) return;
    lastAutoScrolledRef.current = queryKey;
    const ui = sessionUiStore.getState();
    ui.setActiveSearchMatch(sessionKey, firstMatch);
    ui.requestScrollToItem(sessionKey, firstMatch.itemId);
  }, [deferredQuery, firstMatch, sessionKey]);

  const safeSearchIndex =
    searchMatches.length > 0 ? Math.min(searchIndex, searchMatches.length - 1) : 0;
  const activeMatch = searchMatches[safeSearchIndex];

  useEffect(() => {
    sessionUiStore.getState().setActiveSearchMatch(sessionKey, activeMatch);
  }, [activeMatch, sessionKey]);

  const stepMatch = (delta: number) => {
    if (searchMatches.length === 0) return;
    const next = (safeSearchIndex + delta + searchMatches.length) % searchMatches.length;
    setSearchIndex(next);
    const target = searchMatches[next];
    if (target) {
      const ui = sessionUiStore.getState();
      ui.setActiveSearchMatch(sessionKey, target);
      ui.requestScrollToItem(sessionKey, target.itemId);
    }
  };

  return (
    <div className="ls-session-find-bar" role="search">
      <DesktopIcon name="search" size="xs" />
      <Input
        ref={searchInputRef}
        type="search"
        value={searchQuery}
        placeholder={t("desktop.timeline.searchPlaceholder")}
        onChange={(e) =>
          sessionUiStore.getState().setSearchQuery(sessionKey, e.target.value)
        }
        onKeyDown={(e) => {
          if (isImeComposing(e)) return;
          if (e.key === "Escape") {
            e.preventDefault();
            onClose();
          } else if (e.key === "Enter") {
            e.preventDefault();
            stepMatch(e.shiftKey ? -1 : 1);
          }
        }}
      />
      {deferredQuery.trim() && (
        <span className="ls-session-find-count" aria-live="polite">
          {searchMatches.length > 0
            ? copy.matchPosition(safeSearchIndex + 1, searchMatches.length)
            : copy.noMatches}
        </span>
      )}
      <IconButton
        icon="chevron-up"
        size="icon-sm"
        label={copy.findPrevious}
        disabled={searchMatches.length === 0}
        onClick={() => stepMatch(-1)}
      />
      <IconButton
        icon="chevron-down"
        size="icon-sm"
        label={copy.findNext}
        disabled={searchMatches.length === 0}
        onClick={() => stepMatch(1)}
      />
      <IconButton
        icon="close"
        size="icon-sm"
        label={copy.closeFind}
        onClick={onClose}
      />
    </div>
  );
}
