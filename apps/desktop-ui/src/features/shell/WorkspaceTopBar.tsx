import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { useStore } from "zustand";
import { isHostOutdated } from "@linkshell/client-core";
import {
  computerNames,
  describeActionError,
  engine,
  revealInFilesLabel,
  revealPathOnDesktop,
  sessionGroup,
  sessionTitle,
  useActiveDesktopPlatform,
  useI18n,
  useLocalHostState,
  useManagement,
  useRouter,
  waitingLabel,
  type Computer,
} from "../../core";
import { DESKTOP_LOCAL, hasDesktopSidecar } from "../../bridge/desktop-bridge";
import {
  DESKTOP_SHORTCUTS,
  formatShortcut,
  isEditableTarget,
  isImeComposing,
} from "../../bridge/shortcuts";
import { AgentMark, DesktopIcon } from "../../icons";
import {
  Badge,
  IconButton,
  Menu,
  MenuItem,
  MenuSeparator,
  SessionRunningIcon,
  Tooltip,
  showToast,
} from "../../primitives";
import {
  ConnectionStatusGlyph,
  connectionRouteBadge,
  connectionStatusPresentation,
  displayComputerName,
  folderBasename,
  isLocalComputer,
  resolveActiveComputerConnectionStatus,
  useConnectionStore,
} from "./shell-helpers";
import "./WorkspaceTopBar.css";

interface WorkspaceTopBarProps {
  onToggleSidebar?: () => void;
  onRequestNewSession: (computerKey?: string, cwd?: string) => void;
  renderSessionHeaderActions?: (props: {
    computerKey: string;
    sessionId: string;
  }) => ReactNode;
  renderFusionStatusBadge?: (props: {
    computerKey: string;
    onClick?: () => void;
  }) => ReactNode;
  renderFusionQuickTrigger?: (props: {
    computerKey: string;
    compact?: boolean;
  }) => ReactNode;
}

export function WorkspaceTopBar({
  onToggleSidebar,
  onRequestNewSession,
  renderSessionHeaderActions,
}: WorkspaceTopBarProps) {
  const { locale, t } = useI18n();

  const activeRoute = useRouter((s) => s.activeRoute);
  const sidebarHidden = useRouter((s) => s.sidebarHidden);
  const inspectorOpen = useRouter((s) => s.inspectorOpen);
  const bottomDockOpen = useRouter((s) => s.bottomDockOpen);
  const canGoBack = useRouter((s) => s.canGoBack);
  const canGoForward = useRouter((s) => s.canGoForward);
  const navigate = useRouter((s) => s.navigate);
  const back = useRouter((s) => s.back);
  const forward = useRouter((s) => s.forward);
  const openSystemModal = useRouter((s) => s.openSystemModal);
  const routerToggleSidebar = useRouter((s) => s.toggleSidebar);
  const toggleInspector = useRouter((s) => s.toggleInspector);
  const toggleBottomDock = useRouter((s) => s.toggleBottomDock);
  const handleToggleSidebar = onToggleSidebar ?? routerToggleSidebar;

  const computers = useStore(engine.state, (s) => s.computers);
  const localComputer = useStore(engine.state, (s) => s.localComputer);
  const activeConnection = useStore(engine.state, (s) => s.connection);
  const names = useStore(computerNames.store);

  // The routed session alone: the whole map changes with every summary of every session.
  const routedSessionId = activeRoute.kind === "session" ? activeRoute.sessionId : undefined;
  const currentSession = useConnectionStore(activeConnection, (s) =>
    routedSessionId ? s.sessions[routedSessionId] : undefined,
  );
  const linkStatus = useConnectionStore(activeConnection, (s) => s.status);
  const machine = useConnectionStore(activeConnection, (s) => s.machine);
  const mgmt = useLocalHostState();
  const mgmtBusy = useManagement((s) => s.busy);
  const hostOutdated = linkStatus === "online" && isHostOutdated(machine);

  const activeComputer: Computer | undefined =
    activeConnection?.computer ?? localComputer ?? computers[0];
  const activeComputerTitle = displayComputerName(activeComputer, names, locale);
  const routeBadge = connectionRouteBadge(
    activeComputer,
    activeConnection?.transportMode,
    locale,
  );
  const isRemote = Boolean(activeComputer && !isLocalComputer(activeComputer));
  const computerConnectionStatus = resolveActiveComputerConnectionStatus({
    activeComputer,
    linkStatus,
    localHost: {
      status: mgmt.snapshot?.status,
      starting: mgmt.starting,
      busy: Boolean(mgmtBusy),
    },
  });
  const computerConnPres = connectionStatusPresentation(computerConnectionStatus);

  const currentSessionGroup = currentSession ? sessionGroup(currentSession) : undefined;
  const isSessionRoute = activeRoute.kind === "session";
  const canInlineRename = Boolean(
    isSessionRoute && currentSession && activeConnection && linkStatus === "online",
  );
  const currentTitle = currentSession
    ? sessionTitle(currentSession)
    : isSessionRoute
      ? activeRoute.sessionId.slice(0, 8)
      : "";

  const [renamingTitle, setRenamingTitle] = useState(false);
  const [draftTitle, setDraftTitle] = useState("");
  const renameInputRef = useRef<HTMLInputElement | null>(null);
  const renameSettledRef = useRef(false);

  // Cancel any active rename when switching sessions or routes.
  useEffect(() => {
    setRenamingTitle(false);
  }, [routedSessionId, isSessionRoute]);

  useEffect(() => {
    if (!renamingTitle) return;
    renameSettledRef.current = false;
    const input = renameInputRef.current;
    if (input) {
      input.focus({ preventScroll: true });
      input.select();
    }
  }, [renamingTitle]);

  const startInlineRename = useCallback(() => {
    if (!canInlineRename || !currentSession) return;
    setDraftTitle(sessionTitle(currentSession));
    setRenamingTitle(true);
  }, [canInlineRename, currentSession]);

  const cancelInlineRename = useCallback(() => {
    renameSettledRef.current = true;
    setRenamingTitle(false);
  }, []);

  const commitInlineRename = useCallback(async () => {
    if (renameSettledRef.current) return;
    renameSettledRef.current = true;
    setRenamingTitle(false);
    if (!currentSession || !activeConnection) return;
    const trimmed = draftTitle.trim();
    if (!trimmed || trimmed === sessionTitle(currentSession)) return;
    try {
      await activeConnection.store.getState().rename(currentSession.id, trimmed);
    } catch (error) {
      showToast({
        message: t("desktop.toast.renameFailed", {
          detail: describeActionError(error, locale),
        }),
        tone: "danger",
      });
    }
  }, [activeConnection, currentSession, draftTitle, locale, t]);

  // Global F2 renames the active session when focus is not inside an editable field, sidebar row, or modal.
  useEffect(() => {
    if (!canInlineRename || renamingTitle || typeof window === "undefined") return undefined;
    const onKeyDown = (event: KeyboardEvent) => {
      if (
        event.key !== "F2" ||
        event.defaultPrevented ||
        event.metaKey ||
        event.ctrlKey ||
        event.altKey ||
        event.shiftKey ||
        isImeComposing(event)
      ) {
        return;
      }
      if (isEditableTarget(event.target)) return;
      if (document.querySelector("dialog[open]")) return;
      if (event.target instanceof Element && event.target.closest(".tree-session")) return;
      event.preventDefault();
      startInlineRename();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [canInlineRename, renamingTitle, startInlineRename]);

  const activePlatform = useActiveDesktopPlatform();
  const sidebarShortcut = formatShortcut(DESKTOP_SHORTCUTS.toggleSidebar, activePlatform);
  const inspectorShortcut = formatShortcut(DESKTOP_SHORTCUTS.toggleInspector, activePlatform);
  const backShortcut = formatShortcut(DESKTOP_SHORTCUTS.back, activePlatform);
  const forwardShortcut = formatShortcut(DESKTOP_SHORTCUTS.forward, activePlatform);

  const isLocalSession =
    isSessionRoute && activeRoute.computerKey === DESKTOP_LOCAL;

  const handleCopyProjectPath = (cwd: string) => {
    void Promise.resolve(navigator.clipboard?.writeText(cwd))
      .then(() => {
        showToast({
          id: "topbar-copy-path",
          message: t("desktop.toast.pathCopied"),
          tone: "ok",
        });
      })
      .catch((error: unknown) => {
        showToast({
          message: describeActionError(error, locale),
          tone: "danger",
        });
      });
  };

  const handleRevealProjectPath = (cwd: string) => {
    void revealPathOnDesktop(cwd).catch((error: unknown) => {
      showToast({
        message: describeActionError(error, locale),
        tone: "danger",
      });
    });
  };

  return (
    <header className="chrome-bar desktop-main-header">
      <div className="workspace-topbar__left">
        {sidebarHidden ? (
          <IconButton
            icon="sidebar-toggle"
            variant="ghost"
            aria-pressed={false}
            label={t("desktop.toggleSidebar")}
            shortcut={sidebarShortcut}
            className="workspace-topbar__sidebar-toggle"
            onClick={() => handleToggleSidebar()}
          />
        ) : null}

        <div className="workspace-topbar__history">
          <IconButton
            icon="arrow-left"
            size="icon-sm"
            variant="ghost"
            disabled={!canGoBack}
            label={t("desktop.shell.back")}
            shortcut={backShortcut}
            onClick={() => back()}
          />
          <IconButton
            icon="arrow-right"
            size="icon-sm"
            variant="ghost"
            disabled={!canGoForward}
            label={t("desktop.shell.forward")}
            shortcut={forwardShortcut}
            onClick={() => forward()}
          />
        </div>

        <nav className="workspace-breadcrumbs" aria-label={t("desktop.workspace")}>
          {isSessionRoute ? (
            <>
              <span
                className="workspace-title-primary workspace-title-primary--session"
                data-editable={canInlineRename ? "true" : undefined}
                onDoubleClick={
                  canInlineRename && !renamingTitle
                    ? (event) => {
                        event.preventDefault();
                        startInlineRename();
                      }
                    : undefined
                }
              >
                {currentSession ? (
                  <AgentMark agent={currentSession.agent} size={15} />
                ) : (
                  <DesktopIcon name="terminal" size="sm" />
                )}
                {renamingTitle ? (
                  <input
                    ref={renameInputRef}
                    type="text"
                    className="workspace-title-rename-input"
                    aria-label={t("desktop.shell.renameSessionTitle")}
                    value={draftTitle}
                    onChange={(event) => setDraftTitle(event.target.value)}
                    onBlur={() => void commitInlineRename()}
                    onKeyDown={(event) => {
                      if (isImeComposing(event)) return;
                      if (event.key === "Enter") {
                        event.preventDefault();
                        void commitInlineRename();
                      } else if (event.key === "Escape") {
                        event.preventDefault();
                        cancelInlineRename();
                      }
                    }}
                  />
                ) : (
                  <span
                    className="ls-truncate"
                    onMouseEnter={(event) => {
                      const el = event.currentTarget;
                      if (el.scrollWidth > el.clientWidth + 1) {
                        if (el.title !== currentTitle) el.title = currentTitle;
                      } else if (el.title) {
                        el.removeAttribute("title");
                      }
                    }}
                  >
                    {currentTitle}
                  </span>
                )}
              </span>

              {currentSession?.cwd ? (
                <>
                  <span className="workspace-breadcrumb-sep" aria-hidden="true">
                    ·
                  </span>
                  <Menu
                    placement="bottom-start"
                    label={t("desktop.shell.projectMenu", {
                      name: folderBasename(currentSession.cwd),
                    })}
                    trigger={
                      <button
                        type="button"
                        className="workspace-project-slug"
                        title={currentSession.cwd}
                      >
                        <span className="ls-truncate">
                          {folderBasename(currentSession.cwd)}
                        </span>
                        <DesktopIcon
                          name="chevron-down"
                          size="xs"
                          className="workspace-project-slug__chevron"
                        />
                      </button>
                    }
                  >
                    <MenuItem
                      icon="copy"
                      onSelect={() => handleCopyProjectPath(currentSession.cwd)}
                    >
                      {t("desktop.menu.copyPath")}
                    </MenuItem>
                    {isLocalSession ? (
                      <MenuItem
                        icon="external-link"
                        onSelect={() => handleRevealProjectPath(currentSession.cwd)}
                      >
                        {revealInFilesLabel(locale, activePlatform)}
                      </MenuItem>
                    ) : null}
                    <MenuSeparator />
                    <MenuItem
                      icon="plus"
                      onSelect={() =>
                        onRequestNewSession(activeRoute.computerKey, currentSession.worktree?.source ?? currentSession.cwd)
                      }
                    >
                      {t("desktop.menu.newInProject")}
                    </MenuItem>
                  </Menu>
                </>
              ) : null}

              {currentSession && currentSessionGroup === "running" && linkStatus === "online" ? (
                <SessionRunningIcon
                  size="xs"
                  label={t("desktop.manage.serviceRunning")}
                  className="workspace-topbar__running"
                />
              ) : null}

              {currentSession && currentSessionGroup === "waiting" ? (
                <Badge dot="waiting" tone="waiting">
                  {waitingLabel(currentSession, locale)}
                </Badge>
              ) : null}

              {sidebarHidden && isRemote ? (
                <button
                  type="button"
                  className="workspace-computer-chip"
                  data-conn-state={computerConnPres.kind}
                  onClick={() => navigate({ kind: "computers" })}
                >
                  <ConnectionStatusGlyph status={computerConnectionStatus} size="sm" />
                  <span className="ls-truncate">{activeComputerTitle}</span>
                  <span className="workspace-computer-chip__tag">{routeBadge.label}</span>
                </button>
              ) : null}
            </>
          ) : activeRoute.kind === "new-session" ? (
            <>
              <span className="workspace-title-primary">
                <DesktopIcon name="plus" size="sm" />
                <span className="ls-truncate">{t("desktop.newSession")}</span>
              </span>
              {activeRoute.cwd ? (
                <>
                  <span className="workspace-breadcrumb-sep" aria-hidden="true">
                    ·
                  </span>
                  <span className="workspace-project-slug workspace-project-slug--static">
                    <span className="ls-truncate">{folderBasename(activeRoute.cwd)}</span>
                  </span>
                </>
              ) : null}
              {isRemote ? (
                <button
                  type="button"
                  className="workspace-computer-chip"
                  data-conn-state={computerConnPres.kind}
                  onClick={() => navigate({ kind: "computers" })}
                >
                  <ConnectionStatusGlyph status={computerConnectionStatus} size="sm" />
                  <span className="ls-truncate">{activeComputerTitle}</span>
                  <span className="workspace-computer-chip__tag">{routeBadge.label}</span>
                </button>
              ) : null}
            </>
          ) : (
            <>
              <span className="workspace-title-primary">
                {activeRoute.kind === "fusion" ? (
                  <DesktopIcon
                    name="fusion-mode"
                    size="sm"
                    className="workspace-title-primary__accent-icon"
                  />
                ) : activeRoute.kind === "screen" ? (
                  <DesktopIcon name="remote-screen" size="sm" />
                ) : activeRoute.kind === "projects" ? (
                  <DesktopIcon name="folder-open" size="sm" />
                ) : activeRoute.kind === "computers" ? (
                  <DesktopIcon name="computer-pc" size="sm" />
                ) : activeRoute.kind === "archive" ? (
                  <DesktopIcon name="archive" size="sm" />
                ) : activeRoute.kind === "agents" ? (
                  <DesktopIcon name="puzzle" size="sm" />
                ) : activeRoute.kind === "terminals" ? (
                  <DesktopIcon name="terminal" size="sm" />
                ) : activeRoute.kind === "files" ? (
                  <DesktopIcon name="file-code" size="sm" />
                ) : activeRoute.kind === "ports" ? (
                  <DesktopIcon name="port-preview" size="sm" />
                ) : activeRoute.kind === "worktrees" ? (
                  <DesktopIcon name="worktree" size="sm" />
                ) : (
                  <DesktopIcon name="host-daemon" size="sm" />
                )}
                <span className="ls-truncate">
                  {activeRoute.kind === "fusion"
                    ? t("desktop.fusion.title")
                    : activeRoute.kind === "screen"
                      ? t("desktop.nav.screen")
                      : activeRoute.kind === "projects"
                        ? t("desktop.nav.projects")
                        : activeRoute.kind === "computers"
                          ? t("desktop.nav.computers")
                          : activeRoute.kind === "archive"
                            ? t("desktop.nav.archive")
                            : activeRoute.kind === "agents"
                              ? t("desktop.nav.agents")
                            : activeRoute.kind === "terminals"
                              ? t("desktop.nav.terminals")
                              : activeRoute.kind === "files"
                                ? t("desktop.nav.files")
                                : activeRoute.kind === "ports"
                                  ? t("desktop.nav.ports")
                                  : activeRoute.kind === "worktrees"
                                    ? t("desktop.nav.worktrees")
                                    : t("desktop.workspace")}
                </span>
              </span>

              {isRemote && activeRoute.kind !== "computers" ? (
                <button
                  type="button"
                  className="workspace-computer-chip"
                  data-conn-state={computerConnPres.kind}
                  onClick={() => navigate({ kind: "computers" })}
                >
                  <ConnectionStatusGlyph status={computerConnectionStatus} size="sm" />
                  <span className="ls-truncate">{activeComputerTitle}</span>
                  <span className="workspace-computer-chip__tag">{routeBadge.label}</span>
                </button>
              ) : null}
            </>
          )}
        </nav>
      </div>

      {/* Right-Hand Action Strip:
          - Session route: SessionHeaderActions (☰, ⋯) + [>_] + [◨]
          - Non-session routes: clean empty right strip (sidebar expand lives in .workspace-topbar__left) */}
      <div className="workspace-topbar__right">
        {hostOutdated ? (
          <Tooltip content={t("desktop.shell.hostOutdatedDetail")}>
            <button
              type="button"
              role="status"
              data-host-outdated="true"
              className="workspace-host-outdated-banner"
              onClick={() => {
                if (!isRemote && hasDesktopSidecar()) {
                  openSystemModal("updates");
                } else {
                  navigate({ kind: "computers" });
                }
              }}
            >
              <DesktopIcon name="alert-triangle" size="xs" />
              <span>{t("desktop.shell.hostOutdatedBadge")}</span>
            </button>
          </Tooltip>
        ) : null}

        {isSessionRoute && renderSessionHeaderActions
          ? renderSessionHeaderActions({
              computerKey: activeRoute.computerKey,
              sessionId: activeRoute.sessionId,
            })
          : null}

        {isSessionRoute ? (
          <>
            <IconButton
              icon="terminal"
              variant="ghost"
              aria-pressed={bottomDockOpen}
              label={t("desktop.toggleBottomDock")}
              shortcut={formatShortcut(DESKTOP_SHORTCUTS.terminal, activePlatform)}
              onClick={() => toggleBottomDock()}
            />

            <IconButton
              icon="inspector-toggle"
              className="workspace-topbar__inspector-toggle"
              variant="ghost"
              aria-pressed={inspectorOpen}
              label={t("desktop.toggleInspector")}
              shortcut={inspectorShortcut}
              onClick={() => toggleInspector()}
            />
          </>
        ) : null}
      </div>
    </header>
  );
}
