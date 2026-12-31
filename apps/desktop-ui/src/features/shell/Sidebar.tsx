import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from "react";
import { useStore } from "zustand";
import { sessionHasActiveWork } from "@linkshell/client-core";
import type { SessionSummary } from "@linkshell/wire";
import {
  DESKTOP_LOCAL,
  hasDesktopSidecar,
  isElectronDesktop,
  showNativeContextMenu,
} from "../../bridge/desktop-bridge";
import {
  composerDrafts,
  computerNames,
  computerSessionTrees,
  confirmAndDeleteSession,
  connectAndStartComputerFusion,
  describeActionError,
  desktopSessionTree,
  draftKeyFor,
  engine,
  evaluateFusionCapability,
  fusionCapabilityMessage,
  isLocalHostUnavailable,
  isSessionPinned,
  openProjectContextMenu,
  pinnedSessionsStore,
  probeGitDirectory,
  projectFoldKey,
  projectScopeStore,
  readTreeFold,
  recentSessionEntries,
  refreshConnectionProjects,
  resolveLocalHostPhase,
  resolvePinnedSidebarEntries,
  revealInFilesLabel,
  revealPathOnDesktop,
  sessionFamilies,
  sessionGroup,
  sessionTitle,
  setProjectScope,
  setSidebarSortMode,
  setTreeFold,
  sidebarSortStore,
  sortComputerSessionsByRecentActivity,
  togglePinnedSession,
  treeFoldStore,
  useActiveDesktopPlatform,
  useFusionState,
  useI18n,
  useLocalHostState,
  usePinnedSessions,
  useRouter,
  type Computer,
  type ComputerSessionTree,
  type Connection,
  type DesktopProjectGroup,
  type SidebarSortMode,
} from "../../core";
import { composerQuotes } from "../session/composer-quotes";
import { AgentMark, DesktopIcon, SubagentGlyph } from "../../icons";
import {
  ContextMenu,
  IconButton,
  Kbd,
  Menu,
  MenuItem,
  MenuLabel,
  MenuRadioGroup,
  MenuRadioItem,
  MenuSeparator,
  SessionRunningIcon,
  Skeleton,
  StatusDot,
  Tooltip,
  isImeComposing,
  showToast,
  startScopedViewTransition,
  useDialogs,
} from "../../primitives";
import { ComputerSwitcher } from "./ComputerSwitcher";
import { LocalHostCapsule } from "./LocalHostCapsule";
import {
  asSessionActionDialogs,
  buildComputerSessionInputs,
  computerPlatformIcon,
  currentFusionCapabilityEnv,
  displayComputerName,
  folderBasename,
  formatRelativeTimestamp,
  isLocalComputer,
  reportShellError,
  sessionActivity,
  sessionListState,
  useConnectionStore,
  useMinuteTick,
  useRetainedMetadataConnections,
} from "./shell-helpers";
import "./Sidebar.css";

const ROW_SELECTOR =
  ".tree-session, .tree-project__toggle, .tree-computer__toggle, .tree-show-more";

/** Opens the row's context menu from the keyboard by replaying the event the mouse would send. */
function openRowContextMenu(row: HTMLElement): void {
  const rect = row.getBoundingClientRect();
  row.dispatchEvent(
    new MouseEvent("contextmenu", {
      bubbles: true,
      cancelable: true,
      clientX: Math.round(rect.left + Math.min(24, rect.width / 2)),
      clientY: Math.round(rect.bottom),
    }),
  );
}

/** A collapse choice the user made, remembered per computer so reloads and the hover drawer keep it. */
function usePersistedFold(
  computerKey: string,
  groupOrKey: string | Pick<DesktopProjectGroup, "key" | "cwd" | "generated">,
  initial: () => boolean,
): [boolean, (next?: boolean | ((prev: boolean) => boolean)) => void] {
  useStore(treeFoldStore, (state) => state.revision);
  const foldKey = projectFoldKey(groupOrKey);
  const explicit = readTreeFold(computerKey, foldKey);
  const defaultRef = useRef<{ key: string; value: boolean } | null>(null);
  const scopeKey = `${computerKey}\n${foldKey}`;
  if (!defaultRef.current || defaultRef.current.key !== scopeKey) {
    defaultRef.current = { key: scopeKey, value: initial() };
  }
  const collapsed = explicit ?? defaultRef.current.value;
  const setCollapsed = useCallback(
    (next?: boolean | ((prev: boolean) => boolean)) => {
      const current = readTreeFold(computerKey, foldKey) ?? defaultRef.current?.value ?? false;
      const resolved =
        typeof next === "function" ? next(current) : next !== undefined ? next : !current;
      setTreeFold(computerKey, foldKey, resolved);
    },
    [computerKey, foldKey],
  );
  return [collapsed, setCollapsed];
}

const INITIAL_VISIBLE_SESSIONS = 8;
const INITIAL_VISIBLE_RECENT = 24;

interface SidebarProps {
  isPeekDrawer?: boolean;
  peekOpen?: boolean;
  exiting?: boolean;
  onToggleSidebar?: () => void;
  onNavigateDone?: () => void;
  onRequestNewSession: (computerKey?: string, cwd?: string) => void;
  renderFusionStatusBadge?: (props: {
    computerKey: string;
    onClick?: () => void;
  }) => ReactNode;
}

function applyTruncatedTitle(el: HTMLElement | null, fullText: string): void {
  if (!el) return;
  if (el.scrollWidth > el.clientWidth + 1) {
    if (el.title !== fullText) el.title = fullText;
  } else if (el.title) {
    el.removeAttribute("title");
  }
}

interface SessionRowProps {
  session: SessionSummary;
  computerKey: string;
  connection: Connection | undefined;
  isChild?: boolean;
  isPinnedSection?: boolean;
  isPinnedListRow?: boolean;
  isActiveRoute: boolean;
  projectLabel?: string;
  computerBadge?: string;
  onOpen: (computerKey: string, sessionId: string) => void;
  /** Not read: it changes once a minute so the memoised row re-renders its relative time. */
  minuteTick: number;
}

/**
 * Session Row:
 * - Inside a project group (`!isPinnedSection && !isPinnedListRow && !computerBadge && !projectLabel`): single-line row (`AgentMark` + live `StatusDot` + `Title` + `wt` tag + timestamp) without repeating parent project monogram/slug.
 * - In pinned section (`isPinnedListRow`), active attention section (`isPinnedSection`), flat recent mode (`projectLabel`), or cross-computer badge (`computerBadge`): shows compact context subline.
 */
// Memoised: a summary from one session must not re-render every row in the tree. Unchanged
// sessions keep their object identity in the store, so the shallow prop check holds.
const SidebarSessionRow = memo(function SidebarSessionRow({
  session,
  computerKey,
  connection,
  isChild = false,
  isPinnedSection = false,
  isPinnedListRow = false,
  isActiveRoute,
  projectLabel,
  computerBadge,
  onOpen,
}: SessionRowProps) {
  const { locale, t } = useI18n();
  const activePlatform = useActiveDesktopPlatform();
  const dialogs = useDialogs();
  const title = sessionTitle(session);
  const isLocal = computerKey === DESKTOP_LOCAL;
  const status = useConnectionStore(connection, (s) => s.status);
  const online = status === "online";
  const activity = sessionActivity(session, locale, online);
  const repoSlug = projectLabel || folderBasename(session.cwd);
  const showSubline = Boolean(isPinnedListRow || isPinnedSection || computerBadge || projectLabel);
  const actionDialogs = asSessionActionDialogs(dialogs);

  const isPinned = useStore(pinnedSessionsStore, (s) =>
    isSessionPinned(computerKey, session.id, s.keys),
  );
  const draftKey = draftKeyFor(computerKey, session.id);
  const hasTextDraft = useStore(
    composerDrafts,
    (s) => s.read(draftKey).trim().length > 0,
  );
  const hasQuoteDraft = useStore(
    composerQuotes,
    (s) => s.read(draftKey).length > 0,
  );
  const hasUnsavedDraft = hasTextDraft || hasQuoteDraft;

  const [renaming, setRenaming] = useState(false);
  const [draftTitle, setDraftTitle] = useState("");
  const [archiving, setArchiving] = useState(false);
  const mountedRef = useRef(true);
  const renameInputRef = useRef<HTMLInputElement | null>(null);
  const renameSettledRef = useRef(false);
  const hoverPrefetchRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (hoverPrefetchRef.current) {
        clearTimeout(hoverPrefetchRef.current);
        hoverPrefetchRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    if (!renaming) return;
    renameSettledRef.current = false;
    const input = renameInputRef.current;
    if (input) {
      input.focus({ preventScroll: true });
      input.select();
    }
  }, [renaming]);

  const startInlineRename = () => {
    if (!online || !connection) return;
    setDraftTitle(title);
    setRenaming(true);
  };

  const cancelInlineRename = () => {
    renameSettledRef.current = true;
    setRenaming(false);
  };

  const commitInlineRename = async () => {
    if (renameSettledRef.current) return;
    renameSettledRef.current = true;
    setRenaming(false);
    if (!connection) return;
    const trimmed = draftTitle.trim();
    if (!trimmed || trimmed === title) return;
    try {
      await connection.store.getState().rename(session.id, trimmed);
    } catch (error) {
      showToast({
        message: t("desktop.toast.renameFailed", {
          detail: describeActionError(error, locale),
        }),
        tone: "danger",
      });
    }
  };

  const run = (action: () => Promise<unknown>) => {
    void action().catch((error: unknown) => reportShellError(error, locale));
  };

  const handleTogglePin = () => {
    togglePinnedSession(computerKey, session.id);
  };

  const handleFork = async (worktree: boolean) => {
    if (!connection) return;
    const created = await connection.store.getState().forkSession(session.id, { worktree });
    onOpen(computerKey, created.id);
  };

  const handleArchiveToggle = async () => {
    if (!connection || archiving) return;
    const wasArchived = Boolean(session.archived);
    setArchiving(true);
    try {
      await connection.store.getState().archive(session.id, !wasArchived);
      refreshConnectionProjects(connection);
      if (!wasArchived) {
        showToast({
          id: `archive:${computerKey}:${session.id}`,
          message: t("desktop.toast.sessionArchived", { title }),
          durationMs: 5_000,
          action: {
            label: t("desktop.toast.undo"),
            onAction: () => {
              void connection.store
                .getState()
                .archive(session.id, false)
                .then(() => {
                  refreshConnectionProjects(connection);
                  showToast({
                    id: `restore:${computerKey}:${session.id}`,
                    message: t("desktop.toast.sessionRestored", { title }),
                    tone: "ok",
                  });
                })
                .catch((error: unknown) => reportShellError(error, locale));
            },
          },
        });
      }
    } finally {
      if (mountedRef.current) setArchiving(false);
    }
  };

  const handleDelete = async () => {
    if (!connection) return;
    const deleted = await confirmAndDeleteSession(
      session,
      connection.store.getState(),
      actionDialogs,
      locale,
      computerKey,
    );
    if (deleted) refreshConnectionProjects(connection);
  };

  const handleNativeContextMenu = async (at: { x: number; y: number }) => {
    if (!connection) return;
    const inGit =
      online && !session.worktree ? await probeGitDirectory(connection, session.cwd) : false;
    const items = [
      {
        id: "toggle-pin",
        label: isPinned ? t("desktop.menu.unpinSession") : t("desktop.menu.pinSession"),
      },
      { id: "rename", label: t("desktop.menu.rename"), enabled: online },
      { type: "separator" as const },
      {
        label: t("desktop.menu.fork"),
        enabled: online,
        submenu: [
          {
            id: "fork",
            label: session.worktree
              ? t("desktop.menu.forkSameWorktree")
              : t("desktop.menu.forkHere"),
          },
          ...(inGit
            ? [{ id: "fork-worktree", label: t("desktop.menu.forkNewWorktree") }]
            : []),
        ],
      },
      {
        label: t("desktop.menu.copy"),
        submenu: [
          { id: "copy-title", label: t("desktop.menu.copyTitle") },
          { id: "copy-cwd", label: t("desktop.menu.copyCwd") },
          { id: "copy-id", label: t("desktop.menu.copyId") },
        ],
      },
      ...(isLocal
        ? [
            { type: "separator" as const },
            { id: "reveal", label: revealInFilesLabel(locale, activePlatform) },
          ]
        : []),
      { type: "separator" as const },
      {
        id: "archive-toggle",
        label: session.archived ? t("desktop.menu.unarchive") : t("desktop.menu.archive"),
        enabled: online,
      },
      { type: "separator" as const },
      {
        id: "delete",
        label: t("desktop.menu.deletePermanent"),
        enabled: online && !sessionHasActiveWork(session),
      },
    ];
    const chosen = await showNativeContextMenu(items, at);
    if (!chosen) return;
    switch (chosen) {
      case "toggle-pin":
        handleTogglePin();
        return;
      case "rename":
        startInlineRename();
        return;
      case "fork":
        await handleFork(false);
        return;
      case "fork-worktree":
        await handleFork(true);
        return;
      case "copy-title":
        await navigator.clipboard?.writeText(title);
        return;
      case "copy-cwd":
        await navigator.clipboard?.writeText(session.cwd);
        return;
      case "copy-id":
        await navigator.clipboard?.writeText(session.id);
        return;
      case "reveal":
        await revealPathOnDesktop(session.cwd);
        return;
      case "archive-toggle":
        await handleArchiveToggle();
        return;
      case "delete":
        await handleDelete();
        return;
    }
  };

  const fallbackMenu = (
    <>
      <MenuItem icon="pin" onSelect={handleTogglePin}>
        {isPinned ? t("desktop.menu.unpinSession") : t("desktop.menu.pinSession")}
      </MenuItem>
      <MenuItem icon="edit" disabled={!online} onSelect={startInlineRename}>
        {t("desktop.menu.rename")}
      </MenuItem>
      <MenuItem icon="session-fork" disabled={!online} onSelect={() => run(() => handleFork(false))}>
        {session.worktree ? t("desktop.menu.forkSameWorktree") : t("desktop.menu.forkHere")}
      </MenuItem>
      {!session.worktree ? (
        <MenuItem icon="worktree" disabled={!online} onSelect={() => run(() => handleFork(true))}>
          {t("desktop.menu.forkNewWorktree")}
        </MenuItem>
      ) : null}
      <MenuSeparator />
      <MenuItem
        icon="copy"
        onSelect={() => {
          void navigator.clipboard?.writeText(title);
        }}
      >
        {t("desktop.menu.copyTitle")}
      </MenuItem>
      <MenuItem
        icon="folder"
        onSelect={() => {
          void navigator.clipboard?.writeText(session.cwd);
        }}
      >
        {t("desktop.menu.copyCwd")}
      </MenuItem>
      {isLocal ? (
        <MenuItem icon="external-link" onSelect={() => run(() => revealPathOnDesktop(session.cwd))}>
          {revealInFilesLabel(locale, activePlatform)}
        </MenuItem>
      ) : null}
      <MenuSeparator />
      <MenuItem
        icon={session.archived ? "archive-restore" : "archive"}
        disabled={!online}
        onSelect={() => run(handleArchiveToggle)}
      >
        {session.archived ? t("desktop.menu.unarchive") : t("desktop.menu.archive")}
      </MenuItem>
      <MenuItem
        icon="trash"
        destructive
        disabled={!online || sessionHasActiveWork(session)}
        onSelect={() => run(handleDelete)}
      >
        {t("desktop.menu.deletePermanent")}
      </MenuItem>
    </>
  );

  const handleKeyDown = (event: ReactKeyboardEvent<HTMLButtonElement>) => {
    if (isImeComposing(event) || event.metaKey || event.ctrlKey || event.altKey) return;
    if (event.key === "F2" && online) {
      event.preventDefault();
      event.stopPropagation();
      startInlineRename();
    } else if ((event.key === "Delete" || event.key === "Backspace") && online) {
      if (sessionHasActiveWork(session)) return;
      event.preventDefault();
      run(handleDelete);
    }
  };

  const isRunningActivity = activity?.kind === "running";

  const leadGlyph = (
    <span className="tree-session__lead" aria-hidden="true">
      {isChild && session.parentId ? (
        <SubagentGlyph seed={[session.parentId, session.id]} size={15} />
      ) : isChild && session.forkedFrom ? (
        <DesktopIcon name="session-fork" size="sm" />
      ) : (
        <AgentMark agent={session.agent} size={15} />
      )}
      {activity && !isRunningActivity ? (
        <StatusDot tone={activity.kind} size="sm" className="tree-session__dot" />
      ) : null}
    </span>
  );

  if (renaming) {
    return (
      <div className={`tree-session-row${isChild ? " tree-session-row--child" : ""}`}>
        <div
          className="tree-session tree-session--editing"
          data-session-id={session.id}
          data-row-session-id={session.id}
          data-computer-key={computerKey}
          data-single-line={!showSubline ? "true" : undefined}
          data-active={isActiveRoute ? "true" : undefined}
        >
          <span className="tree-session__top">
            {leadGlyph}
            <input
              ref={renameInputRef}
              type="text"
              className="tree-session__rename-input"
              aria-label={t("desktop.shell.renameSessionTitle")}
              value={draftTitle}
              onChange={(event) => setDraftTitle(event.target.value)}
              onBlur={() => void commitInlineRename()}
              onKeyDown={(event) => {
                if (isImeComposing(event)) return;
                if (event.key === "Enter") {
                  event.preventDefault();
                  event.stopPropagation();
                  void commitInlineRename();
                } else if (event.key === "Escape") {
                  event.preventDefault();
                  event.stopPropagation();
                  cancelInlineRename();
                }
              }}
            />
          </span>
        </div>
      </div>
    );
  }

  const handleRowPointerEnter = () => {
    if (!online || !connection || isActiveRoute) return;
    if (!session.worktree) void probeGitDirectory(connection, session.cwd);
    if (hoverPrefetchRef.current) return;
    hoverPrefetchRef.current = setTimeout(() => {
      hoverPrefetchRef.current = null;
      connection.sessions?.prefetch?.(session.id);
    }, 120);
  };

  const handleRowPointerLeave = () => {
    if (hoverPrefetchRef.current) {
      clearTimeout(hoverPrefetchRef.current);
      hoverPrefetchRef.current = null;
    }
  };

  const buttonNode = (
    <button
      type="button"
      data-session-id={session.id}
      data-pinned-session-id={isPinnedSection ? session.id : undefined}
      data-pinned-list-session-id={isPinnedListRow ? session.id : undefined}
      data-row-session-id={session.id}
      data-computer-key={computerKey}
      data-pinned={isPinned ? "true" : undefined}
      data-has-draft={hasUnsavedDraft ? "true" : undefined}
      data-single-line={!showSubline ? "true" : undefined}
      data-active={isActiveRoute ? "true" : undefined}
      aria-current={isActiveRoute ? "page" : undefined}
      className="tree-session"
      onClick={() => onOpen(computerKey, session.id)}
      onKeyDown={handleKeyDown}
      onPointerEnter={handleRowPointerEnter}
      onPointerLeave={handleRowPointerLeave}
      onContextMenu={
        isElectronDesktop && connection
          ? (event) => {
              event.preventDefault();
              run(() => handleNativeContextMenu({ x: event.clientX, y: event.clientY }));
            }
          : undefined
      }
    >
      <span className="tree-session__top">
        {leadGlyph}

        <span
          className="tree-session__title"
          onMouseEnter={(event) => applyTruncatedTitle(event.currentTarget, title)}
          onDoubleClick={
            online && connection
              ? (event) => {
                  event.preventDefault();
                  event.stopPropagation();
                  startInlineRename();
                }
              : undefined
          }
        >
          {title}
        </span>

        {isRunningActivity ? (
          <SessionRunningIcon
            size="xs"
            label={activity.label}
            className="tree-session__running"
          />
        ) : null}

        {isPinned && !isPinnedListRow ? (
          <span
            className="tree-session__pin"
            title={t("desktop.shell.pinnedSession")}
            aria-label={t("desktop.shell.pinnedSession")}
          >
            <DesktopIcon name="pin" size="xs" />
          </span>
        ) : null}

        {hasUnsavedDraft ? (
          <span
            className="tree-session__draft"
            data-draft-indicator="true"
            title={t("desktop.shell.unsavedDraft")}
            aria-label={t("desktop.shell.unsavedDraft")}
          >
            <DesktopIcon name="edit" size="xs" />
          </span>
        ) : null}

        {!showSubline && session.worktree ? (
          <span className="tree-session__pill">
            <DesktopIcon name="worktree" size="xs" />
            <span>{t("desktop.shell.worktreeTag")}</span>
          </span>
        ) : null}

        <span className="tree-session__meta">
          {formatRelativeTimestamp(session.updatedAt ?? session.createdAt, locale)}
        </span>
      </span>

      {showSubline ? (
        <span className="tree-session__sub">
          <span className="tree-session__repo">
            <span className="ls-truncate">
              {computerBadge ? `${repoSlug} · ${computerBadge}` : repoSlug}
            </span>
          </span>

          <span className="tree-session__badges">
            {session.worktree ? (
              <span className="tree-session__pill">
                <DesktopIcon name="worktree" size="xs" />
                <span>{t("desktop.shell.worktreeTag")}</span>
              </span>
            ) : null}

            {activity && activity.kind !== "neutral" && activity.kind !== "running" ? (
              <span className={`tree-session__pill tree-session__pill--${activity.kind}`}>
                {activity.label}
              </span>
            ) : null}
          </span>
        </span>
      ) : null}
    </button>
  );

  const pinActionLabel = isPinned
    ? t("desktop.menu.unpinSession")
    : t("desktop.menu.pinSession");
  const archiveActionLabel = session.archived
    ? t("desktop.menu.unarchive")
    : t("desktop.menu.archive");
  const canArchive = online && Boolean(connection) && !archiving;

  const rowActions = (
    <div className="tree-session__actions">
      <Tooltip content={pinActionLabel} placement="top">
        <button
          type="button"
          className="tree-session__action"
          data-action="pin"
          data-pinned={isPinned ? "true" : undefined}
          aria-pressed={isPinned}
          aria-label={pinActionLabel}
          onClick={(event) => {
            event.stopPropagation();
            handleTogglePin();
          }}
        >
          <DesktopIcon name="pin" size="xs" />
        </button>
      </Tooltip>
      <Tooltip content={canArchive ? archiveActionLabel : undefined} placement="top">
        <button
          type="button"
          className="tree-session__action"
          data-action="archive"
          disabled={!canArchive}
          aria-label={archiveActionLabel}
          onClick={(event) => {
            event.stopPropagation();
            run(handleArchiveToggle);
          }}
        >
          <DesktopIcon
            name={session.archived ? "archive-restore" : "archive"}
            size="xs"
          />
        </button>
      </Tooltip>
    </div>
  );

  return (
    <div
      className={`tree-session-row${isChild ? " tree-session-row--child" : ""}`}
      data-has-actions="true"
      data-single-line={!showSubline ? "true" : undefined}
    >
      {isElectronDesktop ? (
        buttonNode
      ) : (
        <ContextMenu label={title} menu={fallbackMenu}>
          {buttonNode}
        </ContextMenu>
      )}
      {rowActions}
    </div>
  );
});

interface ProjectTreeBlockProps {
  group: DesktopProjectGroup;
  groupIndex?: number;
  computerKey: string;
  connection: Connection | undefined;
  computerBadge?: string;
  activeSessionId?: string;
  activeComputerKey?: string;
  onOpenSession: (computerKey: string, sessionId: string) => void;
  onNewInProject: (computerKey: string, cwd: string) => void;
  minuteTick: number;
}

function sameValue(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
  return a.every((item, idx) => Object.is(item, b[idx]));
}

/** The tree is rebuilt for every summary, so each group is a new object even when nothing in it
 * changed. Compare it field by field (arrays item by item) to skip the projects left untouched. */
function sameProjectGroup(a: DesktopProjectGroup, b: DesktopProjectGroup): boolean {
  if (a === b) return true;
  const keys = Object.keys(a) as (keyof DesktopProjectGroup)[];
  if (keys.length !== Object.keys(b).length) return false;
  return keys.every((key) => sameValue(a[key], b[key]));
}

const ProjectTreeBlock = memo(function ProjectTreeBlock({
  group,
  groupIndex = 0,
  computerKey,
  connection,
  computerBadge,
  activeSessionId,
  activeComputerKey,
  onOpenSession,
  onNewInProject,
  minuteTick,
}: ProjectTreeBlockProps) {
  const { locale, t } = useI18n();
  const activePlatform = useActiveDesktopPlatform();
  const dialogs = useDialogs();
  const groupContainsActiveRoute = Boolean(
    activeSessionId &&
      activeComputerKey === computerKey &&
      group.sessions.some((s) => s.id === activeSessionId),
  );
  const [collapsed, setCollapsed] = usePersistedFold(computerKey, group, () => {
    if (group.running > 0 || groupContainsActiveRoute) return false;
    if (groupIndex < 3) return false;
    return (
      group.lastActiveAt >= 1_000_000_000_000 &&
      Date.now() - group.lastActiveAt > 3 * 86_400_000
    );
  });
  const [showAll, setShowAll] = useState(false);

  // Expand only when navigation newly lands on a session inside this project; never override a manual collapse of the active project.
  const activeRouteKey = groupContainsActiveRoute
    ? `${activeComputerKey}:${activeSessionId}`
    : undefined;
  const prevActiveRouteKeyRef = useRef(activeRouteKey);
  useEffect(() => {
    const prev = prevActiveRouteKeyRef.current;
    prevActiveRouteKeyRef.current = activeRouteKey;
    if (activeRouteKey && activeRouteKey !== prev && collapsed) {
      setCollapsed(false);
    }
  }, [activeRouteKey, collapsed, setCollapsed]);

  const families = useMemo(
    () => sessionFamilies(group.sessions),
    [group.sessions],
  );
  const visibleFamilies = showAll ? families : families.slice(0, INITIAL_VISIBLE_SESSIONS);
  const hiddenCount = Math.max(0, families.length - INITIAL_VISIBLE_SESSIONS);
  const isLocal = computerKey === DESKTOP_LOCAL;
  const status = useConnectionStore(connection, (s) => s.status);
  const online = status === "online";
  const projectPath = group.cwd || group.key;
  const newSessionCwd = group.generated ? "" : projectPath;

  const handleArchiveAll = async () => {
    if (!connection) return;
    const live = group.sessions.filter((s) => !s.archived);
    if (live.length === 0) return;
    const ok = await dialogs.confirm(
      t("desktop.shell.archiveAllConfirm", { name: group.name, count: live.length }),
      { confirmLabel: t("desktop.menu.archiveAll") },
    );
    if (!ok) return;
    try {
      for (const s of live) {
        await connection.store.getState().archive(s.id, true);
      }
    } catch (error) {
      reportShellError(error, locale);
    } finally {
      refreshConnectionProjects(connection);
    }
  };

  const projectFallbackMenu = (
    <>
      <MenuItem
        icon="plus"
        disabled={!online}
        onSelect={() => onNewInProject(computerKey, newSessionCwd)}
      >
        {t("desktop.menu.newInProject")}
      </MenuItem>
      <MenuSeparator />
      {isLocal && !group.generated ? (
        <MenuItem
          icon="external-link"
          onSelect={() => {
            void revealPathOnDesktop(projectPath).catch((error: unknown) =>
              reportShellError(error, locale),
            );
          }}
        >
          {revealInFilesLabel(locale, activePlatform)}
        </MenuItem>
      ) : null}
      {!group.generated ? (
        <MenuItem
          icon="copy"
          onSelect={() => {
            void navigator.clipboard?.writeText(projectPath);
          }}
        >
          {t("desktop.menu.copyPath")}
        </MenuItem>
      ) : null}
      <MenuSeparator />
      <MenuItem
        icon="archive"
        disabled={!online || group.sessions.length === 0}
        onSelect={() => void handleArchiveAll()}
      >
        {t("desktop.menu.archiveAll")}
      </MenuItem>
    </>
  );

  const headerButton = (
    <button
      type="button"
      aria-expanded={!collapsed}
      className="tree-project__toggle"
      onClick={() => setCollapsed()}
      onContextMenu={
        isElectronDesktop && connection
          ? (event) => {
              event.preventDefault();
              void openProjectContextMenu(group, {
                connection,
                dialogs: asSessionActionDialogs(dialogs),
                openNewSession: (cwd) => onNewInProject(computerKey, cwd),
                at: { x: event.clientX, y: event.clientY },
                locale,
              });
            }
          : undefined
      }
    >
      <span className="tree-project__chevron" aria-hidden="true">
        <DesktopIcon name="chevron-right" size="xs" />
      </span>
      <span className="tree-project__icon" aria-hidden="true">
        <DesktopIcon name={collapsed ? "folder" : "folder-open"} size={14} />
      </span>
      <span
        className="tree-project__name"
        onMouseEnter={(event) =>
          applyTruncatedTitle(
            event.currentTarget,
            computerBadge ? `${group.name} · ${computerBadge}` : group.name,
          )
        }
      >
        {computerBadge ? `${group.name} · ${computerBadge}` : group.name}
      </span>
      <span className="tree-project__count">{group.sessions.length}</span>
    </button>
  );

  return (
    <div className="tree-project" data-open={!collapsed ? "true" : "false"}>
      <div className="tree-project__header">
        {isElectronDesktop ? (
          headerButton
        ) : (
          <ContextMenu label={group.name} menu={projectFallbackMenu}>
            {headerButton}
          </ContextMenu>
        )}

        <div className="tree-project__actions">
          <IconButton
            icon="plus"
            label={`${t("desktop.menu.newInProject")}: ${group.name}`}
            tooltip={t("desktop.menu.newInProject")}
            onClick={() => onNewInProject(computerKey, newSessionCwd)}
          />
        </div>
      </div>

      <div className="ls-collapse-grid" data-open={!collapsed ? "true" : "false"}>
        <div className="ls-collapse-grid__inner" inert={collapsed || undefined}>
          <div className="tree-project__sessions">
            {visibleFamilies.map((family) => (
              <div key={family.root.id}>
                <SidebarSessionRow
                  session={family.root}
                  computerKey={computerKey}
                  connection={connection}
                  isActiveRoute={
                    activeSessionId === family.root.id &&
                    activeComputerKey === computerKey
                  }
                  onOpen={onOpenSession}
                  minuteTick={minuteTick}
                />
                {family.children.map((child) => (
                  <SidebarSessionRow
                    key={child.id}
                    session={child}
                    computerKey={computerKey}
                    connection={connection}
                    isChild
                    isActiveRoute={
                      activeSessionId === child.id &&
                      activeComputerKey === computerKey
                    }
                    onOpen={onOpenSession}
                    minuteTick={minuteTick}
                  />
                ))}
              </div>
            ))}

            {hiddenCount > 0 ? (
              <button
                type="button"
                className="tree-show-more"
                onClick={() => setShowAll((prev) => !prev)}
              >
                <DesktopIcon name={showAll ? "chevron-up" : "chevron-down"} size="xs" />
                <span>
                  {showAll
                    ? t("desktop.nav.showLess")
                    : t("desktop.nav.showMore", { count: hiddenCount })}
                </span>
              </button>
            ) : null}
          </div>
        </div>
      </div>
    </div>
  );
}, (prev, next) => {
  const { group: prevGroup, ...prevRest } = prev;
  const { group: nextGroup, ...nextRest } = next;
  const keys = Object.keys(prevRest) as (keyof typeof prevRest)[];
  return (
    keys.length === Object.keys(nextRest).length &&
    keys.every((key) => Object.is(prevRest[key], nextRest[key])) &&
    sameProjectGroup(prevGroup, nextGroup)
  );
});

interface ComputerTreeBlockProps {
  compTree: ComputerSessionTree;
  computer: Computer | undefined;
  computerTitle: string;
  connection: Connection | undefined;
  activeSessionId?: string;
  activeComputerKey?: string;
  onOpenSession: (computerKey: string, sessionId: string) => void;
  onNewInProject: (computerKey: string, cwd: string) => void;
  onNewOnComputer: (computerKey: string) => void;
  minuteTick: number;
}

/**
 * Level-1 Computer Group inside Left Sidebar when `scope === "all"` (`所有电脑`):
 * `电脑 → 项目 → 会话` with smooth `.ls-collapse-grid` accordion and vertical guide line.
 */
function ComputerTreeBlock({
  compTree,
  computer,
  computerTitle,
  connection,
  activeSessionId,
  activeComputerKey,
  onOpenSession,
  onNewInProject,
  onNewOnComputer,
  minuteTick,
}: ComputerTreeBlockProps) {
  const { t } = useI18n();
  const [collapsed, setCollapsed] = usePersistedFold(compTree.key, "__computer__", () => false);

  const visibleCompGroups = useMemo(
    () => compTree.groups.filter((g) => g.sessions.length > 0),
    [compTree.groups],
  );
  const visibleSessionCount = useMemo(
    () => visibleCompGroups.reduce((sum, g) => sum + g.sessions.length, 0),
    [visibleCompGroups],
  );

  if (!compTree.syncing && visibleCompGroups.length === 0) {
    return null;
  }

  const newOnComputerLabel = t("desktop.shell.newOnComputer");
  const syncingBadgeLabel = t("desktop.shell.syncing");
  const syncingRowLabel = t("desktop.shell.loadingSessions");

  return (
    <div
      className="tree-computer"
      data-computer-key={compTree.key}
      data-open={!collapsed ? "true" : "false"}
    >
      <div className="tree-computer__header">
        <button
          type="button"
          aria-expanded={!collapsed}
          className="tree-computer__toggle"
          onClick={() => setCollapsed()}
        >
          <span className="tree-computer__chevron" aria-hidden="true">
            <DesktopIcon name="chevron-right" size="xs" />
          </span>
          <span className="tree-computer__icon" aria-hidden="true">
            <DesktopIcon
              name={computerPlatformIcon(computer?.machine.platform)}
              size={14}
            />
          </span>
          <StatusDot tone={compTree.online ? "ok" : "offline"} size="sm" />
          <span className="tree-computer__name ls-truncate">{computerTitle}</span>
          {compTree.syncing ? (
            <span className="tree-computer__sync">{syncingBadgeLabel}</span>
          ) : (
            <span className="tree-computer__count">{visibleSessionCount}</span>
          )}
        </button>

        <div className="tree-computer__actions">
          <IconButton
            icon="plus"
            disabled={!compTree.online}
            label={`${newOnComputerLabel}: ${computerTitle}`}
            tooltip={newOnComputerLabel}
            onClick={() => onNewOnComputer(compTree.key)}
          />
        </div>
      </div>

      <div className="ls-collapse-grid" data-open={!collapsed ? "true" : "false"}>
        <div className="ls-collapse-grid__inner" inert={collapsed || undefined}>
          <div className="tree-computer__projects">
            {compTree.syncing ? (
              <div
                className="sidebar-skeleton-list sidebar-skeleton-list--compact"
                role="status"
                aria-label={syncingRowLabel}
              >
                <div className="sidebar-skeleton-row">
                  <Skeleton width={14} height={14} radius="xs" />
                  <Skeleton width="66%" height={12} radius="xs" />
                </div>
                <div className="sidebar-skeleton-row">
                  <Skeleton width={14} height={14} radius="xs" />
                  <Skeleton width="52%" height={12} radius="xs" />
                </div>
              </div>
            ) : (
              visibleCompGroups.map((group, idx) => (
                <ProjectTreeBlock
                  key={`${compTree.key}:${projectFoldKey(group)}`}
                  group={group}
                  groupIndex={idx}
                  computerKey={compTree.key}
                  connection={connection}
                  activeSessionId={activeSessionId}
                  activeComputerKey={activeComputerKey}
                  onOpenSession={onOpenSession}
                  onNewInProject={onNewInProject}
                  minuteTick={minuteTick}
                />
              ))
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

export function Sidebar({
  isPeekDrawer = false,
  peekOpen = true,
  exiting = false,
  onToggleSidebar,
  onNavigateDone,
  onRequestNewSession,
}: SidebarProps) {
  const { locale, t } = useI18n();
  const minuteTick = useMinuteTick();
  const activeRoute = useRouter((s) => s.activeRoute);
  const sidebarHidden = useRouter((s) => s.sidebarHidden);
  const routerToggleSidebar = useRouter((s) => s.toggleSidebar);
  const navigate = useRouter((s) => s.navigate);
  const openSession = useRouter((s) => s.openSession);
  const openScreen = useRouter((s) => s.openScreen);
  const openFusion = useRouter((s) => s.openFusion);
  const setCommandCenterOpen = useRouter((s) => s.setCommandCenterOpen);
  const setConnectModalOpen = useRouter((s) => s.setConnectModalOpen);
  const handleToggleSidebar = onToggleSidebar ?? routerToggleSidebar;

  const computers = useStore(engine.state, (s) => s.computers);
  const localComputer = useStore(engine.state, (s) => s.localComputer);
  const activeConnection = useStore(engine.state, (s) => s.connection);
  const names = useStore(computerNames.store);
  const scope = useStore(projectScopeStore, (s) => s.scope);
  const sortMode = useStore(sidebarSortStore, (s) => s.sortMode);
  const pinnedKeys = usePinnedSessions();
  const [showAllRecent, setShowAllRecent] = useState(false);
  const sortSectionRef = useRef<HTMLElement | null>(null);
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const mgmt = useLocalHostState();

  const activeComputer: Computer | undefined =
    activeConnection?.computer ?? localComputer ?? computers[0];
  const activeComputerKey = activeComputer?.key ?? DESKTOP_LOCAL;
  const activeIsRemote = Boolean(activeComputer && !isLocalComputer(activeComputer));

  const pinnedKeySet = useMemo(() => new Set(pinnedKeys), [pinnedKeys]);

  const sessionsMap = useConnectionStore(activeConnection, (s) => s.sessions);
  const projectsList = useConnectionStore(activeConnection, (s) => s.projects);
  const machineHome = useConnectionStore(activeConnection, (s) => s.machine?.home);
  const linkStatus = useConnectionStore(activeConnection, (s) => s.status);
  const sessionsLoaded = useConnectionStore(activeConnection, (s) => s.sessionsLoaded);
  const listState = sessionListState(activeComputer, linkStatus, sessionsLoaded);
  const activeComputerTitle = displayComputerName(activeComputer, names, locale);

  const sessions = useMemo(() => Object.values(sessionsMap), [sessionsMap]);
  const archivedCount = useMemo(
    () => sessions.filter((session) => session.archived).length,
    [sessions],
  );
  const tree = useMemo(
    () =>
      desktopSessionTree(projectsList, sessions, {
        homeDir: machineHome,
      }),
    [projectsList, sessions, machineHome],
  );

  const isAllScope = scope === "all";
  const showScopeSwitch = computers.length > 1 || isAllScope;

  // Retain live metadata connections when "All Computers" project scope is enabled
  const retainedMap = useRetainedMetadataConnections(computers, isAllScope);

  const computerSessionInputs = useMemo(
    () =>
      isAllScope
        ? buildComputerSessionInputs(
            computers,
            activeConnection,
            retainedMap,
            names,
            locale,
          )
        : [],
    [isAllScope, computers, activeConnection, retainedMap, names, locale],
  );

  const allTrees = useMemo(() => {
    if (!isAllScope) return null;
    return computerSessionTrees(computerSessionInputs);
  }, [isAllScope, computerSessionInputs]);

  const pinnedEntries = useMemo(() => {
    if (pinnedKeys.length === 0) return [];
    if (isAllScope) {
      return resolvePinnedSidebarEntries(pinnedKeys, computerSessionInputs);
    }
    return resolvePinnedSidebarEntries(pinnedKeys, [
      {
        key: activeComputerKey,
        isLocal: !activeIsRemote,
        online: linkStatus === "online",
        loaded: sessionsLoaded,
        homeDir: machineHome,
        projects: projectsList,
        sessions,
      },
    ]);
  }, [
    pinnedKeys,
    isAllScope,
    computerSessionInputs,
    activeComputerKey,
    activeIsRemote,
    linkStatus,
    sessionsLoaded,
    machineHome,
    projectsList,
    sessions,
  ]);

  const activeEntries = useMemo(() => {
    if (isAllScope && allTrees) {
      return allTrees.activeEntries;
    }
    return tree.active.map((session) => ({ computerKey: activeComputerKey, session }));
  }, [isAllScope, allTrees, tree.active, activeComputerKey]);

  const crossComputerWaiting = useMemo(() => {
    if (!isAllScope) return null;
    let count = 0;
    const compKeys = new Set<string>();
    for (const entry of activeEntries) {
      if (sessionGroup(entry.session) === "waiting") {
        count += 1;
        compKeys.add(entry.computerKey);
      }
    }
    return compKeys.size > 1 ? { computers: compKeys.size, count } : null;
  }, [isAllScope, activeEntries]);

  // Keep the full By Project and Recent lists intact: the Active section above is a live
  // shortcut strip and must never remove sessions or hide projects from the directory below.
  const visibleGroups = tree.groups;

  const visibleAllComputers = useMemo(() => {
    if (!allTrees) return [];
    return allTrees.computers.filter(
      (compTree) => compTree.syncing || compTree.groups.length > 0,
    );
  }, [allTrees]);

  const visibleRecentEntries = useMemo(() => {
    if (sortMode !== "recent") return [];
    const entries = isAllScope
      ? sortComputerSessionsByRecentActivity(computerSessionInputs)
      : recentSessionEntries(activeComputerKey, projectsList, sessions, {
          homeDir: machineHome,
        });
    if (pinnedKeySet.size === 0) return entries;
    return entries.filter(
      (entry) => !pinnedKeySet.has(`${entry.computerKey}:${entry.session.id}`),
    );
  }, [
    sortMode,
    isAllScope,
    computerSessionInputs,
    activeComputerKey,
    projectsList,
    sessions,
    machineHome,
    pinnedKeySet,
  ]);

  const visibleRecentSlice = showAllRecent
    ? visibleRecentEntries
    : visibleRecentEntries.slice(0, INITIAL_VISIBLE_RECENT);
  const hiddenRecentCount = Math.max(
    0,
    visibleRecentEntries.length - INITIAL_VISIBLE_RECENT,
  );
  const allComputersSyncing = Boolean(
    isAllScope && allTrees?.computers.some((c) => c.syncing),
  );
  const hasMainListContent =
    sortMode === "recent"
      ? visibleRecentEntries.length > 0 || allComputersSyncing
      : isAllScope
        ? visibleAllComputers.length > 0
        : visibleGroups.length > 0;

  const placesProjectCount =
    isAllScope && allTrees ? allTrees.totalProjects : tree.groups.length;

  const fusionState = useFusionState(activeComputerKey);
  const activePlatform = useActiveDesktopPlatform();
  const fusionCapability = evaluateFusionCapability(
    activeComputerKey,
    activeComputer?.machine.platform,
    currentFusionCapabilityEnv(activePlatform),
  );
  const fusionDisabledReason = !fusionCapability.supported
    ? fusionCapabilityMessage(fusionCapability.reason, locale)
    : !activeComputer?.machine.online
      ? t("desktop.fusion.offlineHost", {
          name: displayComputerName(activeComputer, names, locale),
        })
      : undefined;

  const activeSessionId =
    activeRoute.kind === "session" ? activeRoute.sessionId : undefined;
  const activeSessionComputer =
    activeRoute.kind === "session" ? activeRoute.computerKey : undefined;

  // Stable handlers keep the memoised rows from re-rendering with every Sidebar render. The
  // parent passes `onNavigateDone` inline, so the latest callbacks are read through a ref.
  const callbacksRef = useRef({ onNavigateDone, onRequestNewSession });
  callbacksRef.current = { onNavigateDone, onRequestNewSession };

  const handleOpenSession = useCallback(
    (computerKey: string, sessionId: string) => {
      const comp = engine.computerForKey(computerKey);
      if (comp && comp.key !== engine.state.getState().connection?.computer.key) {
        engine.select(comp);
      }
      openSession(computerKey, sessionId);
      callbacksRef.current.onNavigateDone?.();
    },
    [openSession],
  );

  const handleNewInProject = useCallback((computerKey: string, cwd: string) => {
    const comp = engine.computerForKey(computerKey);
    if (comp && comp.key !== engine.state.getState().connection?.computer.key) {
      engine.select(comp);
    }
    callbacksRef.current.onRequestNewSession(computerKey, cwd || undefined);
    callbacksRef.current.onNavigateDone?.();
  }, []);

  const handleNewOnComputer = (computerKey: string) => {
    const comp = engine.computerForKey(computerKey);
    if (comp && comp.key !== activeConnection?.computer.key) {
      engine.select(comp);
    }
    onRequestNewSession(computerKey);
    onNavigateDone?.();
  };

  const onlineComputersCount = computers.filter((c) => c.machine.online).length;

  // Rows are plain buttons in tab order; arrows move between the visible ones like a native list.
  const handleTreeKeyDown = (event: ReactKeyboardEvent<HTMLElement>) => {
    const target = event.target as HTMLElement;
    if (isImeComposing(event) || !target.matches?.(ROW_SELECTOR)) return;
    if (event.key === "ContextMenu" || (event.key === "F10" && event.shiftKey)) {
      event.preventDefault();
      openRowContextMenu(target);
      return;
    }
    if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
    if (
      (event.key === "ArrowLeft" || event.key === "ArrowRight") &&
      target.matches(".tree-project__toggle, .tree-computer__toggle")
    ) {
      const isExpanded = target.getAttribute("aria-expanded") === "true";
      if ((event.key === "ArrowLeft" && isExpanded) || (event.key === "ArrowRight" && !isExpanded)) {
        event.preventDefault();
        target.click();
        return;
      }
      if (event.key === "ArrowLeft" && target.matches(".tree-project__toggle")) {
        const parentToggle = target
          .closest(".tree-computer")
          ?.querySelector<HTMLElement>(".tree-computer__toggle");
        if (parentToggle) {
          event.preventDefault();
          parentToggle.focus();
          return;
        }
      }
      return;
    }
    const rows = Array.from(
      event.currentTarget.querySelectorAll<HTMLElement>(ROW_SELECTOR),
    ).filter((row) => !row.closest("[inert]"));
    const index = rows.indexOf(target);
    let next: HTMLElement | undefined;
    if (event.key === "ArrowDown") next = rows[index + 1];
    else if (event.key === "ArrowUp") next = index > 0 ? rows[index - 1] : undefined;
    else if (event.key === "Home") next = rows[0];
    else if (event.key === "End") next = rows[rows.length - 1];
    else return;
    event.preventDefault();
    next?.focus();
  };

  const emptyBrowser =
    !activeComputer &&
    !hasDesktopSidecar() &&
    !mgmt.snapshot &&
    !mgmt.starting &&
    !mgmt.problem;
  const localUnavailable = !emptyBrowser && !activeIsRemote && isLocalHostUnavailable(mgmt);

  const emptyHint = emptyBrowser ? (
    <div className="sidebar-empty-hint">{t("desktop.shell.fleetEmpty")}</div>
  ) : localUnavailable ? (
    <div className="sidebar-empty-hint" data-state="offline">
      {resolveLocalHostPhase(mgmt) === "stopped"
        ? t("desktop.fleet.localStoppedTitle")
        : t("desktop.fleet.localUnreachableTitle")}
    </div>
  ) : listState === "loading" ? (
    <div
      className="sidebar-skeleton-list"
      data-state="loading"
      role="status"
      aria-label={t("desktop.shell.connectingTo", { name: activeComputerTitle })}
    >
      <div className="sidebar-skeleton-row">
        <Skeleton width={15} height={15} radius="xs" />
        <Skeleton width="72%" height={12} radius="xs" />
      </div>
      <div className="sidebar-skeleton-row">
        <Skeleton width={15} height={15} radius="xs" />
        <Skeleton width="58%" height={12} radius="xs" />
      </div>
      <div className="sidebar-skeleton-row">
        <Skeleton width={15} height={15} radius="xs" />
        <Skeleton width="64%" height={12} radius="xs" />
      </div>
    </div>
  ) : listState === "offline" ? (
    <div className="sidebar-empty-hint" data-state="offline">
      {t("desktop.shell.offlineTitle", { name: activeComputerTitle })}
    </div>
  ) : (
    <div className="sidebar-empty-hint">{t("desktop.shell.noSessions")}</div>
  );

  // Keep the active session row visible inside the sidebar when navigating via keyboard, ⌘K, or notification.
  const activeRouteSessionKey =
    activeRoute.kind === "session" ? `${activeRoute.computerKey}:${activeRoute.sessionId}` : null;
  useLayoutEffect(() => {
    if (!activeRouteSessionKey || exiting || (isPeekDrawer && !peekOpen)) return;
    const container = scrollContainerRef.current;
    if (!container) return;
    const activeRow = container.querySelector<HTMLElement>(
      '.tree-session[aria-current="page"]',
    );
    if (activeRow && typeof activeRow.scrollIntoView === "function") {
      activeRow.scrollIntoView({ block: "nearest" });
    }
  }, [activeRouteSessionKey, exiting, isPeekDrawer, peekOpen]);

  // Pre-warm up to 2 running/waiting sessions once the session list lands so opening them is instant.
  const warmedActiveConnRef = useRef<string | null>(null);
  useEffect(() => {
    if (!activeConnection || linkStatus !== "online" || !sessionsLoaded) return;
    const key = activeConnection.computer.key;
    if (warmedActiveConnRef.current === key) return;
    warmedActiveConnRef.current = key;
    let warmed = 0;
    for (const entry of activeEntries) {
      if (entry.computerKey !== key) continue;
      activeConnection.sessions?.prefetch?.(entry.session.id);
      warmed += 1;
      if (warmed >= 2) break;
    }
  }, [activeConnection, activeEntries, linkStatus, sessionsLoaded]);

  return (
    <aside
      aria-label={t("desktop.workspace")}
      className={isPeekDrawer ? "desktop-sidebar-peek" : "desktop-sidebar"}
      data-open={isPeekDrawer ? (peekOpen ? "true" : "false") : undefined}
      data-exiting={exiting ? "true" : undefined}
      data-native-overlay={isPeekDrawer && peekOpen ? "" : undefined}
      inert={exiting || (isPeekDrawer && !peekOpen) || undefined}
      onKeyDown={handleTreeKeyDown}
    >
      {isPeekDrawer ? (
        <div className="desktop-sidebar-peek-header">
          <span className="desktop-sidebar-brand">
            <img
              src="/favicon.png"
              alt=""
              aria-hidden="true"
              draggable={false}
              data-icon="linkshell-mark"
              className="desktop-sidebar-brand__logo"
            />
            <span className="desktop-sidebar-wordmark">LinkShell</span>
          </span>
          <IconButton
            icon="sidebar-toggle"
            variant="ghost"
            aria-pressed={!sidebarHidden}
            label={t("desktop.toggleSidebar")}
            shortcut="Mod+B"
            className="desktop-sidebar-header__toggle"
            onClick={() => handleToggleSidebar()}
          />
        </div>
      ) : (
        <div className="chrome-bar desktop-sidebar-header">
          <span className="desktop-sidebar-brand">
            <img
              src="/favicon.png"
              alt=""
              aria-hidden="true"
              draggable={false}
              data-icon="linkshell-mark"
              className="desktop-sidebar-brand__logo"
            />
            <span className="desktop-sidebar-wordmark">LinkShell</span>
          </span>
          <IconButton
            icon="sidebar-toggle"
            variant="ghost"
            aria-pressed={!sidebarHidden}
            label={t("desktop.toggleSidebar")}
            shortcut="Mod+B"
            className="desktop-sidebar-header__toggle"
            onClick={() => handleToggleSidebar()}
          />
        </div>
      )}

      {/* Top Action Stack: Full-width sculpted ComputerSwitcher + quiet ghost action rows */}
      <div className="sidebar-top-stack">
        <ComputerSwitcher onSelectDone={onNavigateDone} />

        <button
          type="button"
          className="desktop-new-session"
          onClick={() => {
            if (emptyBrowser) {
              setConnectModalOpen(true);
            } else {
              onRequestNewSession(activeComputerKey);
            }
            onNavigateDone?.();
          }}
        >
          <span className="desktop-new-session__label">
            <DesktopIcon name="plus" size="sm" />
            <span className="ls-truncate">{t("desktop.newSession")}</span>
          </span>
          <Kbd shortcut="Mod+N" />
        </button>

        <button
          type="button"
          aria-label={t("desktop.commandCenter")}
          className="sidebar-search-row"
          onClick={() => {
            setCommandCenterOpen(true);
            onNavigateDone?.();
          }}
        >
          <span className="desktop-new-session__label">
            <DesktopIcon name="search" size="sm" />
            <span className="ls-truncate">{t("desktop.commandCenter")}</span>
          </span>
          <Kbd shortcut="Mod+K" />
        </button>
      </div>

      <div ref={scrollContainerRef} className="desktop-sidebar-scroll">
        {/* Primary Navigation Places (.desktop-places .desktop-place — E2E invariant!) */}
        <nav className="desktop-places" aria-label={t("desktop.workspace")}>
          <button
            type="button"
            aria-current={activeRoute.kind === "projects" ? "page" : undefined}
            className="desktop-place sidebar-nav-item"
            onClick={() => {
              navigate({ kind: "projects" });
              onNavigateDone?.();
            }}
          >
            <span className="desktop-place__icon" aria-hidden="true">
              <DesktopIcon name="folder-open" size="sm" />
            </span>
            <span className="desktop-place__label">{t("desktop.nav.projects")}</span>
            {placesProjectCount > 0 ? (
              <span className="desktop-place__count">{placesProjectCount}</span>
            ) : null}
          </button>

          <button
            type="button"
            aria-current={activeRoute.kind === "computers" ? "page" : undefined}
            className="desktop-place sidebar-nav-item"
            onClick={() => {
              navigate({ kind: "computers" });
              onNavigateDone?.();
            }}
          >
            <span className="desktop-place__icon" aria-hidden="true">
              <DesktopIcon name="computer-pc" size="sm" />
            </span>
            <span className="desktop-place__label">{t("desktop.nav.computers")}</span>
            {computers.length > 0 ? (
              <span className="desktop-place__count">
                {onlineComputersCount}/{computers.length}
              </span>
            ) : null}
          </button>

          <button
            type="button"
            aria-current={activeRoute.kind === "agents" ? "page" : undefined}
            className="desktop-place sidebar-nav-item"
            onClick={() => {
              navigate({ kind: "agents", computerKey: activeComputerKey });
              onNavigateDone?.();
            }}
          >
            <span className="desktop-place__icon" aria-hidden="true">
              <DesktopIcon name="puzzle" size="sm" />
            </span>
            <span className="desktop-place__label">{t("desktop.nav.agents")}</span>
          </button>

          <button
            type="button"
            aria-current={activeRoute.kind === "archive" ? "page" : undefined}
            className="desktop-place sidebar-nav-item"
            onClick={() => {
              navigate({ kind: "archive" });
              onNavigateDone?.();
            }}
          >
            <span className="desktop-place__icon" aria-hidden="true">
              <DesktopIcon name="archive" size="sm" />
            </span>
            <span className="desktop-place__label">{t("desktop.nav.archive")}</span>
            {archivedCount > 0 ? (
              <span className="desktop-place__count">{archivedCount}</span>
            ) : null}
          </button>

          {activeIsRemote && activeComputer ? (
            <>
              <Tooltip
                content={
                  !activeComputer.machine.online
                    ? t("desktop.fusion.offlineHost", {
                        name: displayComputerName(activeComputer, names, locale),
                      })
                    : undefined
                }
                wrapDisabled={!activeComputer.machine.online}
              >
                <button
                  type="button"
                  disabled={!activeComputer.machine.online}
                  aria-current={activeRoute.kind === "screen" ? "page" : undefined}
                  className="desktop-place sidebar-nav-item"
                  onClick={() => {
                    openScreen(activeComputer.key);
                    onNavigateDone?.();
                  }}
                >
                  <span className="desktop-place__icon" aria-hidden="true">
                    <DesktopIcon name="remote-screen" size="sm" />
                  </span>
                  <span className="desktop-place__label">{t("desktop.nav.screen")}</span>
                </button>
              </Tooltip>

              {fusionCapability.supported ? (
                <Tooltip
                  content={fusionDisabledReason}
                  wrapDisabled={Boolean(fusionDisabledReason)}
                >
                  <button
                    type="button"
                    disabled={Boolean(fusionDisabledReason)}
                    aria-current={activeRoute.kind === "fusion" ? "page" : undefined}
                    className="desktop-place sidebar-nav-item"
                    onClick={() => {
                      openFusion(activeComputer.key);
                      if (fusionState.phase === "idle") {
                        void connectAndStartComputerFusion(activeComputer.key);
                      }
                      onNavigateDone?.();
                    }}
                  >
                    <span className="desktop-place__icon" aria-hidden="true">
                      {fusionState.phase === "starting" ? (
                        <DesktopIcon name="spinner" size="sm" />
                      ) : (
                        <DesktopIcon name="fusion-mode" size="sm" />
                      )}
                    </span>
                    <span className="desktop-place__label">{t("desktop.nav.fusion")}</span>
                    {fusionState.connected ? <StatusDot tone="ok" size="sm" /> : null}
                  </button>
                </Tooltip>
              ) : null}
            </>
          ) : null}
        </nav>

        {/* Unified Sessions Scope Bar governing BOTH Active & By Project */}
        {showScopeSwitch ? (
          <div className="sidebar-sessions-scope-bar">
            <span className="sidebar-sessions-scope-bar__label">
              {t("desktop.nav.sessions")}
            </span>
            <div
              className="sidebar-scope-switch"
              role="group"
              aria-label={t("desktop.nav.sessions")}
            >
              <button
                type="button"
                aria-pressed={scope === "computer"}
                className="sidebar-scope-switch__btn"
                onClick={() => setProjectScope("computer")}
              >
                {t("desktop.nav.scopeComputer")}
              </button>
              <button
                type="button"
                aria-pressed={scope === "all"}
                className="sidebar-scope-switch__btn"
                onClick={() => setProjectScope("all")}
              >
                {t("desktop.nav.scopeAll")}
              </button>
              <span
                className="sidebar-scope-switch__indicator"
                aria-hidden="true"
                role="presentation"
              />
            </div>
          </div>
        ) : null}

        {/* Status Section 0: Pinned Sessions (always pinned to the very top across projects & computers) */}
        {pinnedEntries.length > 0 ? (
          <section
            className="sidebar-section"
            data-section="pinned"
            aria-label={t("desktop.nav.pinnedSessions")}
          >
            <div className="sidebar-section__header">
              <span className="sidebar-section__title">
                <DesktopIcon name="pin" size="xs" />
                <span>
                  {t("desktop.nav.pinnedSessions")} ({pinnedEntries.length})
                </span>
              </span>
            </div>
            <div className="sidebar-section__cards">
              {pinnedEntries.map((entry) => {
                const entryConn =
                  entry.computerKey === activeConnection?.computer.key
                    ? activeConnection
                    : retainedMap[entry.computerKey];
                const entryComp = computers.find((c) => c.key === entry.computerKey);
                const entryBadge = isAllScope
                  ? displayComputerName(entryComp, names, locale)
                  : undefined;
                return (
                  <SidebarSessionRow
                    key={`pinned-${entry.computerKey}-${entry.session.id}`}
                    session={entry.session}
                    computerKey={entry.computerKey}
                    connection={entryConn}
                    isPinnedListRow
                    projectLabel={entry.projectName}
                    computerBadge={entryBadge}
                    isActiveRoute={
                      activeSessionId === entry.session.id &&
                      activeSessionComputer === entry.computerKey
                    }
                    onOpen={handleOpenSession}
                    minuteTick={minuteTick}
                  />
                );
              })}
            </div>
          </section>
        ) : null}

        {/* Status Section 1: Active Sessions (waiting -> running only; hidden when none are active) */}
        {activeEntries.length > 0 ? (
          <section
            className="sidebar-section"
            data-section="active"
            aria-label={t("desktop.nav.activeSessions")}
          >
            <div className="sidebar-section__header">
              <span className="sidebar-section__title">
                {activeEntries.some(({ session }) => sessionGroup(session) === "waiting") ? (
                  <StatusDot tone="waiting" size="sm" />
                ) : activeEntries.some(({ session }) => sessionGroup(session) === "running") ? (
                  <StatusDot tone="running" size="sm" />
                ) : null}
                <span>
                  {t("desktop.nav.activeSessions")} ({activeEntries.length})
                </span>
              </span>
            </div>
            {crossComputerWaiting ? (
              <div className="sidebar-waiting-summary" role="status">
                <StatusDot tone="waiting" size="sm" />
                <span className="ls-truncate">
                  {t("desktop.nav.waitingAcrossComputers", {
                    computers: crossComputerWaiting.computers,
                    count: crossComputerWaiting.count,
                  })}
                </span>
              </div>
            ) : null}
            <div className="sidebar-section__cards">
              {activeEntries.map(({ computerKey: entryCompKey, session }) => {
                const entryConn =
                  entryCompKey === activeConnection?.computer.key
                    ? activeConnection
                    : retainedMap[entryCompKey];
                const entryComp = computers.find((c) => c.key === entryCompKey);
                const entryBadge = isAllScope
                  ? displayComputerName(entryComp, names, locale)
                  : undefined;
                return (
                  <SidebarSessionRow
                    key={`active-${entryCompKey}-${session.id}`}
                    session={session}
                    computerKey={entryCompKey}
                    connection={entryConn}
                    isPinnedSection
                    computerBadge={entryBadge}
                    isActiveRoute={
                      activeSessionId === session.id &&
                      activeSessionComputer === entryCompKey
                    }
                    onOpen={handleOpenSession}
                    minuteTick={minuteTick}
                  />
                );
              })}
            </div>
          </section>
        ) : null}

        {/* Workspaces & Session Tree (By Project or By Recent Activity) */}
        {hasMainListContent ||
        (activeEntries.length === 0 && pinnedEntries.length === 0) ||
        (sortMode === "recent" && pinnedEntries.length > 0) ? (
          <section
            ref={sortSectionRef}
            className="sidebar-section"
            data-sort-mode={sortMode}
            aria-label={
              sortMode === "recent"
                ? t("desktop.shell.recentActivity")
                : t("desktop.nav.projects")
            }
          >
            <div className="sidebar-section__header">
              <span className="sidebar-section__title">
                <span>
                  {sortMode === "recent"
                    ? t("desktop.shell.recentActivity")
                    : t("desktop.shell.byProject")}
                </span>
              </span>

              <Menu
                placement="bottom-end"
                label={t("desktop.shell.sortSessions")}
                trigger={
                  <button
                    type="button"
                    className="sidebar-sort-trigger"
                    data-sort-mode={sortMode}
                    aria-label={t("desktop.shell.sortSessions")}
                    title={t("desktop.shell.sortSessions")}
                  >
                    <DesktopIcon name="sliders" size="xs" />
                  </button>
                }
              >
                <MenuLabel>{t("desktop.shell.sortSessions")}</MenuLabel>
                <MenuRadioGroup
                  value={sortMode}
                  label={t("desktop.shell.sortSessions")}
                  onValueChange={(next) => {
                    void startScopedViewTransition(sortSectionRef.current, () => {
                      setSidebarSortMode(next as SidebarSortMode);
                      setShowAllRecent(false);
                    });
                  }}
                >
                  <MenuRadioItem value="project" icon="folder">
                    {t("desktop.shell.sortByProject")}
                  </MenuRadioItem>
                  <MenuRadioItem value="recent" icon="clock">
                    {t("desktop.shell.sortByRecent")}
                  </MenuRadioItem>
                </MenuRadioGroup>
              </Menu>
            </div>

            {sortMode === "recent" ? (
              visibleRecentSlice.length > 0 ? (
                <div className="sidebar-recent-list">
                  {visibleRecentSlice.map((entry) => {
                    const entryConn =
                      entry.computerKey === activeConnection?.computer.key
                        ? activeConnection
                        : retainedMap[entry.computerKey];
                    const entryComp = computers.find(
                      (c) => c.key === entry.computerKey,
                    );
                    const entryBadge = isAllScope
                      ? displayComputerName(entryComp, names, locale)
                      : undefined;
                    return (
                      <SidebarSessionRow
                        key={`recent-${entry.computerKey}-${entry.session.id}`}
                        session={entry.session}
                        computerKey={entry.computerKey}
                        connection={entryConn}
                        projectLabel={entry.projectName}
                        computerBadge={entryBadge}
                        isActiveRoute={
                          activeSessionId === entry.session.id &&
                          activeSessionComputer === entry.computerKey
                        }
                        onOpen={handleOpenSession}
                        minuteTick={minuteTick}
                      />
                    );
                  })}

                  {hiddenRecentCount > 0 ? (
                    <button
                      type="button"
                      className="tree-show-more"
                      onClick={() => setShowAllRecent((prev) => !prev)}
                    >
                      <DesktopIcon
                        name={showAllRecent ? "chevron-up" : "chevron-down"}
                        size="xs"
                      />
                      <span>
                        {showAllRecent
                          ? t("desktop.nav.showLess")
                          : t("desktop.nav.showMore", {
                              count: hiddenRecentCount,
                            })}
                      </span>
                    </button>
                  ) : null}
                </div>
              ) : allComputersSyncing ? (
                <div
                  className="sidebar-skeleton-list"
                  role="status"
                  aria-label={t("desktop.shell.loadingSessions")}
                >
                  <div className="sidebar-skeleton-row">
                    <Skeleton width={15} height={15} radius="xs" />
                    <Skeleton width="70%" height={12} radius="xs" />
                  </div>
                  <div className="sidebar-skeleton-row">
                    <Skeleton width={15} height={15} radius="xs" />
                    <Skeleton width="54%" height={12} radius="xs" />
                  </div>
                </div>
              ) : pinnedEntries.length > 0 ? null : isAllScope ? (
                <div className="sidebar-empty-hint">{t("desktop.shell.noSessions")}</div>
              ) : (
                emptyHint
              )
            ) : isAllScope && allTrees ? (
              visibleAllComputers.length > 0 ? (
                visibleAllComputers.map((compTree) => {
                  const comp = computers.find((c) => c.key === compTree.key);
                  const conn =
                    compTree.key === activeConnection?.computer.key
                      ? activeConnection
                      : retainedMap[compTree.key];
                  const compTitle = displayComputerName(comp, names, locale);
                  return (
                    <ComputerTreeBlock
                      key={compTree.key}
                      compTree={compTree}
                      computer={comp}
                      computerTitle={compTitle}
                      connection={conn}
                      activeSessionId={activeSessionId}
                      activeComputerKey={activeSessionComputer}
                      onOpenSession={handleOpenSession}
                      onNewInProject={handleNewInProject}
                      onNewOnComputer={handleNewOnComputer}
                      minuteTick={minuteTick}
                    />
                  );
                })
              ) : (
                <div className="sidebar-empty-hint">{t("desktop.shell.noSessions")}</div>
              )
            ) : visibleGroups.length > 0 ? (
              visibleGroups.map((group, idx) => (
                <ProjectTreeBlock
                  key={`${activeComputerKey}:${projectFoldKey(group)}`}
                  group={group}
                  groupIndex={idx}
                  computerKey={activeComputerKey}
                  connection={activeConnection}
                  activeSessionId={activeSessionId}
                  activeComputerKey={activeSessionComputer}
                  onOpenSession={handleOpenSession}
                  onNewInProject={handleNewInProject}
                  minuteTick={minuteTick}
                />
              ))
            ) : (
              emptyHint
            )}
          </section>
        ) : null}
      </div>

      <LocalHostCapsule onActionDone={onNavigateDone} />
    </aside>
  );
}
