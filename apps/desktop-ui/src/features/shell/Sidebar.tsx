import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from "react";
import { useStore } from "zustand";
import type { SessionSummary } from "@linkshell/wire";
import { DESKTOP_LOCAL, hasDesktopSidecar, isElectronDesktop } from "../../bridge/desktop-bridge";
import {
  computerNames,
  computerSessionTrees,
  confirmAndDeleteSession,
  connectAndStartComputerFusion,
  desktopSessionTree,
  engine,
  evaluateFusionCapability,
  fusionCapabilityMessage,
  isLocalHostUnavailable,
  openProjectContextMenu,
  openSessionContextMenu,
  projectFoldKey,
  projectScopeStore,
  readTreeFold,
  refreshConnectionProjects,
  resolveLocalHostPhase,
  revealInFilesLabel,
  revealPathOnDesktop,
  sessionFamilies,
  sessionGroup,
  sessionTitle,
  setProjectScope,
  setTreeFold,
  treeFoldStore,
  useActiveDesktopPlatform,
  useFusionState,
  useI18n,
  useLocalHostState,
  useRouter,
  type Computer,
  type ComputerSessionTree,
  type Connection,
  type DesktopProjectGroup,
} from "../../core";
import { AgentMark, DesktopIcon, SubagentGlyph } from "../../icons";
import {
  ContextMenu,
  IconButton,
  Kbd,
  MenuItem,
  MenuSeparator,
  StatusDot,
  Tooltip,
  isImeComposing,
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

interface SidebarProps {
  isPeekDrawer?: boolean;
  onToggleSidebar?: () => void;
  onNavigateDone?: () => void;
  onRequestNewSession: (computerKey?: string, cwd?: string) => void;
  renderFusionStatusBadge?: (props: {
    computerKey: string;
    onClick?: () => void;
  }) => ReactNode;
}

interface SessionRowProps {
  session: SessionSummary;
  computerKey: string;
  connection: Connection | undefined;
  isChild?: boolean;
  isPinnedSection?: boolean;
  isActiveRoute: boolean;
  computerBadge?: string;
  onOpen: (computerKey: string, sessionId: string) => void;
  /** Not read: it changes once a minute so the memoised row re-renders its relative time. */
  minuteTick: number;
}

/**
 * Session Row:
 * - Inside a project group (`!isPinnedSection && !computerBadge`): single-line row (`AgentMark` + live `StatusDot` + `Title` + `wt` tag + timestamp) without repeating parent project monogram/slug.
 * - In pinned attention section (`isPinnedSection`) or cross-computer badge (`computerBadge`): shows compact context subline.
 */
// Memoised: a summary from one session must not re-render every row in the tree. Unchanged
// sessions keep their object identity in the store, so the shallow prop check holds.
const SidebarSessionRow = memo(function SidebarSessionRow({
  session,
  computerKey,
  connection,
  isChild = false,
  isPinnedSection = false,
  isActiveRoute,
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
  const repoSlug = folderBasename(session.cwd);
  const showSubline = Boolean(isPinnedSection || computerBadge);
  const actionDialogs = asSessionActionDialogs(dialogs);

  const run = (action: () => Promise<unknown>) => {
    void action().catch((error: unknown) => reportShellError(error, locale));
  };

  const handleRename = async () => {
    if (!connection) return;
    const next = await dialogs.prompt(
      t("desktop.shell.renameSessionTitle"),
      title,
      t("desktop.shell.save"),
    );
    if (next !== null && next.trim()) {
      await connection.store.getState().rename(session.id, next.trim());
    }
  };

  const handleFork = async (worktree: boolean) => {
    if (!connection) return;
    const created = await connection.store.getState().forkSession(session.id, { worktree });
    onOpen(computerKey, created.id);
  };

  const handleArchiveToggle = async () => {
    if (!connection) return;
    await connection.store.getState().archive(session.id, !session.archived);
    refreshConnectionProjects(connection);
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

  const fallbackMenu = (
    <>
      <MenuItem icon="edit" disabled={!online} onSelect={() => run(handleRename)}>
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
        disabled={!online || session.state === "running"}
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
      run(handleRename);
    } else if ((event.key === "Delete" || event.key === "Backspace") && online) {
      if (session.state === "running") return;
      event.preventDefault();
      run(handleDelete);
    }
  };

  const buttonNode = (
    <button
      type="button"
      data-session-id={session.id}
      data-pinned-session-id={isPinnedSection ? session.id : undefined}
      data-row-session-id={session.id}
      data-computer-key={computerKey}
      data-single-line={!showSubline ? "true" : undefined}
      data-active={isActiveRoute ? "true" : undefined}
      aria-current={isActiveRoute ? "page" : undefined}
      className="tree-session"
      onClick={() => onOpen(computerKey, session.id)}
      onKeyDown={handleKeyDown}
      onContextMenu={
        isElectronDesktop && connection
          ? (event) => {
              event.preventDefault();
              void openSessionContextMenu(session, {
                connection,
                dialogs: actionDialogs,
                navigateSession: (nextId) => onOpen(computerKey, nextId),
                at: { x: event.clientX, y: event.clientY },
                locale,
              });
            }
          : undefined
      }
    >
      <span className="tree-session__top">
        <span className="tree-session__lead" aria-hidden="true">
          {isChild && session.parentId ? (
            <SubagentGlyph seed={[session.parentId, session.id]} size={15} />
          ) : isChild && session.forkedFrom ? (
            <DesktopIcon name="session-fork" size="sm" />
          ) : (
            <AgentMark agent={session.agent} size={15} />
          )}
          {activity ? (
            <StatusDot tone={activity.kind} size="sm" className="tree-session__dot" />
          ) : null}
        </span>

        <span className="tree-session__title">{title}</span>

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

            {activity && activity.kind !== "neutral" ? (
              <span className={`tree-session__pill tree-session__pill--${activity.kind}`}>
                {activity.label}
              </span>
            ) : null}
          </span>
        </span>
      ) : null}
    </button>
  );

  return (
    <div className={`tree-session-row${isChild ? " tree-session-row--child" : ""}`}>
      {isElectronDesktop ? (
        buttonNode
      ) : (
        <ContextMenu label={title} menu={fallbackMenu}>
          {buttonNode}
        </ContextMenu>
      )}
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

  const families = useMemo(() => sessionFamilies(group.sessions), [group.sessions]);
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
      <span className="tree-project__name">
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
              <div className="tree-computer__empty">
                <DesktopIcon name="spinner" size="xs" />
                <span className="ls-truncate">{syncingRowLabel}</span>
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
  const mgmt = useLocalHostState();

  const activeComputer: Computer | undefined =
    activeConnection?.computer ?? localComputer ?? computers[0];
  const activeComputerKey = activeComputer?.key ?? DESKTOP_LOCAL;
  const activeIsRemote = Boolean(activeComputer && !isLocalComputer(activeComputer));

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
    () => desktopSessionTree(projectsList, sessions, { homeDir: machineHome }),
    [projectsList, sessions, machineHome],
  );

  const isAllScope = scope === "all";
  const showScopeSwitch = computers.length > 1 || isAllScope;

  // Retain live metadata connections when "All Computers" project scope is enabled
  const retainedMap = useRetainedMetadataConnections(computers, isAllScope);

  const allTrees = useMemo(() => {
    if (!isAllScope) return null;
    return computerSessionTrees(
      buildComputerSessionInputs(
        computers,
        activeConnection,
        retainedMap,
        names,
        locale,
      ),
    );
  }, [isAllScope, computers, activeConnection, retainedMap, names, locale]);

  const activeEntries = useMemo(() => {
    if (isAllScope && allTrees) {
      return allTrees.activeEntries;
    }
    return tree.active.map((session) => ({ computerKey: activeComputerKey, session }));
  }, [isAllScope, allTrees, tree.active, activeComputerKey]);

  const activeSessionKeys = useMemo(() => {
    const keys = new Set<string>();
    for (const entry of activeEntries) {
      keys.add(`${entry.computerKey}\n${entry.session.id}`);
    }
    return keys;
  }, [activeEntries]);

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

  // Exclude sessions already promoted to Active so no session renders twice in two styles.
  const visibleGroups = useMemo(() => {
    const groups: DesktopProjectGroup[] = [];
    for (const group of tree.groups) {
      const remaining = group.sessions.filter(
        (session) => !activeSessionKeys.has(`${activeComputerKey}\n${session.id}`),
      );
      if (remaining.length > 0) {
        groups.push(
          remaining.length === group.sessions.length
            ? group
            : { ...group, sessions: remaining, sessionCount: remaining.length },
        );
      }
    }
    return groups;
  }, [tree.groups, activeSessionKeys, activeComputerKey]);

  const visibleAllComputers = useMemo(() => {
    if (!allTrees) return [];
    const result: ComputerSessionTree[] = [];
    for (const compTree of allTrees.computers) {
      const filteredGroups: DesktopProjectGroup[] = [];
      for (const group of compTree.groups) {
        const remaining = group.sessions.filter(
          (session) => !activeSessionKeys.has(`${compTree.key}\n${session.id}`),
        );
        if (remaining.length > 0) {
          filteredGroups.push(
            remaining.length === group.sessions.length
              ? group
              : { ...group, sessions: remaining, sessionCount: remaining.length },
          );
        }
      }
      if (compTree.syncing || filteredGroups.length > 0) {
        result.push({ ...compTree, groups: filteredGroups });
      }
    }
    return result;
  }, [allTrees, activeSessionKeys]);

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
    <div className="sidebar-empty-hint" data-state="loading">
      <DesktopIcon name="spinner" size="xs" />
      <span>{t("desktop.shell.connectingTo", { name: activeComputerTitle })}</span>
    </div>
  ) : listState === "offline" ? (
    <div className="sidebar-empty-hint" data-state="offline">
      {t("desktop.shell.offlineTitle", { name: activeComputerTitle })}
    </div>
  ) : (
    <div className="sidebar-empty-hint">{t("desktop.shell.noSessions")}</div>
  );

  return (
    <aside
      aria-label={t("desktop.workspace")}
      className={isPeekDrawer ? "desktop-sidebar-peek" : "desktop-sidebar"}
      data-open={isPeekDrawer ? "true" : undefined}
      data-native-overlay={isPeekDrawer ? "" : undefined}
      onKeyDown={handleTreeKeyDown}
    >
      {isPeekDrawer ? (
        <div className="desktop-sidebar-peek-header">
          <span className="desktop-sidebar-brand">
            <DesktopIcon
              name="linkshell-mark"
              size="sm"
              className="desktop-sidebar-brand__mark"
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
            <DesktopIcon
              name="linkshell-mark"
              size="sm"
              className="desktop-sidebar-brand__mark"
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

      <div className="desktop-sidebar-scroll">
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
            </div>
          </div>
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

        {/* Workspaces & Session Tree (recency-ordered By Project; omits rows already shown in Active) */}
        {(isAllScope ? visibleAllComputers.length > 0 : visibleGroups.length > 0) ||
        activeEntries.length === 0 ? (
          <section className="sidebar-section" aria-label={t("desktop.nav.projects")}>
            <div className="sidebar-section__header">
              <span className="sidebar-section__title">
                <span>{t("desktop.shell.byProject")}</span>
              </span>
            </div>

            {isAllScope && allTrees ? (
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
