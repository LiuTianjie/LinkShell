import {
   useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from "react";
import { useStore } from "zustand";
import {
  DESKTOP_FOCUS_EVENT,
  DESKTOP_FULLSCREEN_EVENT,
  DESKTOP_LOCAL,
  DESKTOP_NATIVE_SCREEN_EVENT,
  DESKTOP_SURFACE_EVENT,
  DESKTOP_WINDOW_EVENT,
  gatewayDeployment,
  getActiveDesktopPlatform,
  getShellOpaqueWindow,
  hasDesktopSidecar,
  isElectronDesktop,
  isElectronRuntime,
  normalizeDesktopPlatform,
  notifyDesktopPlatformChanged,
  postDesktopMessage,
  type DesktopPlatform,
} from "../../bridge/desktop-bridge";
import {
  DESKTOP_SHORTCUT_META,
  DESKTOP_SHORTCUTS,
  isEditableTarget,
  isImeComposing,
  keysBelongToRemoteOrPreview,
  matchesShortcut,
  requestCloseTab,
  requestComposerFocus,
  requestGoToFile,
  requestGoToLine,
  requestQuoteSelection,
  requestReopenTab,
  requestTimelineJumpBottom,
  useDesktopCommand,
  type DesktopShortcutId,
  type ShortcutBinding,
} from "../../bridge/shortcuts";
import { registerOverlayOpen } from "../../bridge/top-layer-registry";
import {
  STORAGE_KEYS,
  canUseFusionMode,
  computerNames,
  connectAndStartComputerFusion,
  engine,
  isLocalHostUnavailable,
  readLocal,
  routerStore,
  sessionTitle,
  setNavigationConfirmer,
  useI18n,
  useManagement,
  useLocalHostState,
  useRouter,
  type Computer,
} from "../../core";
import { ScreenSessionSlot } from "../../core/screen-client";
import { AgentMark, DesktopIcon } from "../../icons";
import {
  Button,
  dismissToast,
  EmptyState,
  ErrorBoundary,
  SessionRunningIcon,
  showToast,
  SplitResizer,
  StatusDot,
  toastStore,
  useDialogs,
} from "../../primitives";
import { AccessUnlockView } from "./AccessUnlockView";
import { ArchiveView } from "./ArchiveView";
import { CommandCenter } from "./CommandCenter";
import { ComputersFleetView } from "./ComputersFleetView";
import { LocalHostRecovery } from "./LocalHostRecovery";
import { ProjectsOverview } from "./ProjectsOverview";
import {
  displayComputerName,
  folderBasename,
  formatRelativeTimestamp,
  isLocalComputer,
  isRouteStillValid,
  openSessionOnComputer,
  sessionActivity,
  sessionListState,
  sessionRecency,
  useConnectionStore,
  useMinuteTick,
  visibleSidebarSessions,
  type ShellRenderSlots,
} from "./shell-helpers";
import { ShortcutsHelpDialog } from "./ShortcutsHelpDialog";
import { Sidebar } from "./Sidebar";
import { WorkspaceSurfaceTabs } from "./WorkspaceSurfaceTabs";
import { WorkspaceTopBar } from "./WorkspaceTopBar";
import { BrowserAuthGate } from "../system";

function RenderSlot({ render }: { render: () => ReactNode }) {
  return <>{render()}</>;
}

const PANEL_EXIT_MS = 180;

function prefersReducedMotion(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
  );
}

/**
 * Keeps a collapsing pane mounted for `delayMs` so its CSS close transition glides cleanly
 * before DOM teardown, while allowing callers to force immediate unmount (e.g. route change
 * or hover-peek takeover).
 */
function useExitDelayedMount(
  open: boolean,
  delayMs = PANEL_EXIT_MS,
  immediateCollapse = false,
): boolean {
  const [mounted, setMounted] = useState(open);

  useEffect(() => {
    if (open) {
      setMounted(true);
      return undefined;
    }
    if (immediateCollapse || delayMs <= 0 || prefersReducedMotion()) {
      setMounted(false);
      return undefined;
    }
    const timer = setTimeout(() => {
      setMounted(false);
    }, delayMs);
    return () => clearTimeout(timer);
  }, [open, delayMs, immediateCollapse]);

  return open || (!immediateCollapse && mounted);
}

const NOTICE_DISMISS_MS = 6_000;
const SHELL_ERROR_TOAST_ID = "shell-engine-error";

/** Routes `engine.state.error` through the unified top-layer Toast stack so notices never overlap toasts or hide under macOS Metal. */
function ShellNoticeHost() {
  const error = useStore(engine.state, (s) => s.error);

  useEffect(() => {
    if (!error) {
      dismissToast(SHELL_ERROR_TOAST_ID);
      return undefined;
    }
    showToast({
      id: SHELL_ERROR_TOAST_ID,
      message: error,
      tone: "danger",
      durationMs: NOTICE_DISMISS_MS,
    });
    const unsub = toastStore.subscribe((state) => {
      if (!state.toasts.some((item) => item.id === SHELL_ERROR_TOAST_ID)) {
        if (engine.state.getState().error === error) engine.clearError();
      }
    });
    return () => {
      unsub();
    };
  }, [error]);

  return null;
}

/** Lets ⌘W / the menu's Close dismiss the topmost overlay first, the way native windows do. */
function closeTopOverlay(): boolean {
  if (typeof document === "undefined") return false;
  const router = routerStore.getState();
  if (router.commandCenterOpen) {
    router.setCommandCenterOpen(false);
    return true;
  }
  if (router.shortcutSheetOpen) {
    router.setShortcutSheetOpen(false);
    return true;
  }
  const dialogs = Array.from(document.querySelectorAll<HTMLDialogElement>("dialog[open]"));
  const top = dialogs[dialogs.length - 1];
  if (top) {
    const closable = top as HTMLDialogElement & { requestClose?: () => void };
    if (typeof closable.requestClose === "function") closable.requestClose();
    else top.close();
    return true;
  }
  if (router.systemModal.open) {
    router.closeSystemModal();
    return true;
  }
  return false;
}

interface DesktopAppShellProps extends ShellRenderSlots {
  /** Optional platform override used in deterministic cross-platform UI tests. */
  platformOverride?: DesktopPlatform;
}

interface WorkspaceHomeHubProps {
  activeComputer: Computer | undefined;
  effectivePlatform: DesktopPlatform;
  onRequestNewSession: (computerKey?: string, cwd?: string) => void;
}

function WorkspaceHomeHub({
  activeComputer,
  effectivePlatform,
  onRequestNewSession,
}: WorkspaceHomeHubProps) {
  const { locale, t } = useI18n();
  const mgmt = useLocalHostState();
  const openSession = useRouter((s) => s.openSession);
  const openFusion = useRouter((s) => s.openFusion);
  const openScreen = useRouter((s) => s.openScreen);

  const computers = useStore(engine.state, (s) => s.computers);
  const activeConnection = useStore(engine.state, (s) => s.connection);
  const account = useStore(engine.state, (s) => s.account);
  const accountUserId = useStore(engine.state, (s) => s.accountUserId);
  const names = useStore(computerNames.store);
  const sessionsMap = useConnectionStore(activeConnection, (s) => s.sessions);
  const activeOnline = useConnectionStore(activeConnection, (s) => s.status === "online");
  const linkStatus = useConnectionStore(activeConnection, (s) => s.status);
  const sessionsLoaded = useConnectionStore(activeConnection, (s) => s.sessionsLoaded);
  const [refreshingComputers, setRefreshingComputers] = useState(false);
  useMinuteTick();

  const activeComputerKey = activeComputer?.key ?? DESKTOP_LOCAL;
  const compTitle = displayComputerName(activeComputer, names, locale);
  const isLocal = !activeComputer || isLocalComputer(activeComputer);
  const listState = sessionListState(activeComputer, linkStatus, sessionsLoaded);
  const emptyBrowser =
    !activeComputer &&
    !hasDesktopSidecar() &&
    !mgmt.snapshot &&
    !mgmt.starting &&
    !mgmt.problem;
  const signedIn = Boolean(accountUserId || account);
  const selfHostedBrowser = !hasDesktopSidecar() && gatewayDeployment() === "self-hosted";

  if (emptyBrowser) {
    return (
      <div className="shell-page shell-page--centered shell-page--welcome">
        <div className="welcome-stage">
          <img
            src="/favicon.png"
            alt=""
            aria-hidden="true"
            draggable={false}
            width={44}
            height={44}
            className="welcome-stage__logo"
          />
          <h1 className="welcome-stage__title">
            {signedIn ? t("desktop.auth.waitingComputerTitle") : "LinkShell"}
          </h1>
          <p className="welcome-stage__desc">
            {signedIn
              ? t("desktop.auth.waitingComputerDesc", {
                  account: account ?? accountUserId ?? "",
                })
              : t("desktop.shell.fleetEmpty")}
          </p>
          <div className="welcome-stage__actions">
            {signedIn ? (
              <>
                <Button
                  size="lg"
                  variant="primary"
                  leadingIcon="refresh"
                  loading={refreshingComputers}
                  onClick={() => {
                    setRefreshingComputers(true);
                    void engine
                      .refreshComputers()
                      .catch(() => undefined)
                      .finally(() => setRefreshingComputers(false));
                  }}
                >
                  {t("desktop.shell.refresh")}
                </Button>
                <Button
                  size="lg"
                  variant="secondary"
                  leadingIcon="pair-qr"
                  onClick={() => routerStore.getState().setConnectModalOpen(true, "pair")}
                >
                  {t("desktop.auth.pairComputer")}
                </Button>
              </>
            ) : !selfHostedBrowser ? (
              <>
                <Button
                  size="lg"
                  variant="primary"
                  leadingIcon="user"
                  onClick={() => routerStore.getState().setConnectModalOpen(true, "account")}
                >
                  {t("desktop.auth.signInAccount")}
                </Button>
                <Button
                  size="lg"
                  variant="secondary"
                  leadingIcon="pair-qr"
                  onClick={() => routerStore.getState().setConnectModalOpen(true, "pair")}
                >
                  {t("desktop.fleet.connectComputer")}
                </Button>
              </>
            ) : (
              <Button
                size="lg"
                variant="primary"
                leadingIcon="pair-qr"
                onClick={() => routerStore.getState().setConnectModalOpen(true, "pair")}
              >
                {t("desktop.fleet.connectComputer")}
              </Button>
            )}
          </div>
        </div>
      </div>
    );
  }

  // Local daemon stopped or unreachable state: give immediate recovery CTA without trapping navigation
  if (isLocal && isLocalHostUnavailable(mgmt)) {
    return (
      <div className="shell-page shell-page--centered">
        <LocalHostRecovery computerName={compTitle} showConnect />
      </div>
    );
  }

  const recentSessions = Object.values(sessionsMap)
    .filter((s) => !s.archived)
    .sort((a, b) => sessionRecency(b) - sessionRecency(a))
    .slice(0, 8);

  const electronShell = isElectronRuntime();
  const fusionCandidates = computers.filter(
    (c) =>
      c.key !== DESKTOP_LOCAL &&
      c.machine.online &&
      canUseFusionMode(c.key, c.machine.platform, {
        electron: electronShell,
        localPlatform: effectivePlatform,
      }),
  );

  return (
    <div className="shell-page">
      <div className="shell-page__inner home-hub">
        <div className="home-compact-header">
          <div className="shell-page__heading">
            <h1 className="shell-page__title">{compTitle}</h1>
            <p className="shell-page__subtitle">{t("desktop.shell.homeSubtitle")}</p>
          </div>

          <div className="shell-page__actions">
            {!isLocal && activeComputer ? (
              <Button
                variant="secondary"
                leadingIcon="remote-screen"
                disabled={!activeComputer.machine.online}
                onClick={() => openScreen(activeComputer.key)}
              >
                {t("desktop.screen.openDesktop")}
              </Button>
            ) : null}

            <Button
              variant="primary"
              leadingIcon="plus"
              disabled={listState === "offline"}
              onClick={() => onRequestNewSession(activeComputerKey)}
            >
              {t("desktop.newSession")}
            </Button>
          </div>
        </div>

        {listState !== "ready" && recentSessions.length === 0 ? (
          <div className="home-state" data-state={listState}>
            {listState === "loading" ? <DesktopIcon name="spinner" size="sm" /> : null}
            <span>
              {listState === "loading"
                ? t("desktop.shell.connectingTo", { name: compTitle })
                : t("desktop.shell.offlineTitle", { name: compTitle })}
            </span>
            {listState === "offline" ? (
              <span className="home-state__hint">{t("desktop.shell.offlineDesc")}</span>
            ) : null}
          </div>
        ) : null}

        {/* Concise Fusion Mode Quick Row when eligible remote Macs are online */}
        {fusionCandidates.length > 0 ? (
          <div className="home-fusion-list">
            {fusionCandidates.map((mac) => {
              const macName = displayComputerName(mac, names, locale);
              return (
                <div key={mac.key} className="home-fusion-row">
                  <div className="home-fusion-row__body">
                    <span className="home-fusion-row__title">
                      <DesktopIcon name="fusion-mode" size="sm" className="home-fusion-row__icon" />
                      <span>{macName}</span>
                    </span>
                    <span className="home-fusion-row__subtitle">
                      {t("desktop.fusion.subtitle")}
                    </span>
                  </div>
                  <Button
                    size="sm"
                    variant="secondary"
                    leadingIcon="fusion-mode"
                    onClick={() => {
                      engine.select(mac);
                      openFusion(mac.key);
                      void connectAndStartComputerFusion(mac.key);
                    }}
                  >
                    {t("desktop.fusion.start")}
                  </Button>
                </div>
              );
            })}
          </div>
        ) : null}

        {recentSessions.length > 0 ? (
          <div className="home-recent-section">
            <h2 className="home-recent-section__heading">
              {t("desktop.shell.recentSessions")}
            </h2>
            <div className="home-recent-list">
              {recentSessions.map((session) => {
                const activity = sessionActivity(session, locale, activeOnline);
                return (
                <button
                  key={session.id}
                  type="button"
                  className="home-recent-row"
                  onClick={() => openSession(activeComputerKey, session.id)}
                >
                  <span className="home-recent-row__lead" aria-hidden="true">
                    <AgentMark agent={session.agent} size={15} />
                    {activity && activity.kind !== "running" ? (
                      <StatusDot tone={activity.kind} size="sm" className="tree-session__dot" />
                    ) : null}
                  </span>
                  <span className="home-recent-row__title ls-truncate">
                    {sessionTitle(session)}
                  </span>
                  {activity?.kind === "running" ? (
                    <SessionRunningIcon size="xs" label={activity.label} />
                  ) : activity && activity.kind !== "neutral" ? (
                    <span className={`tree-session__pill tree-session__pill--${activity.kind}`}>
                      {activity.label}
                    </span>
                  ) : null}
                  <span className="home-recent-row__cwd ls-truncate">
                    {folderBasename(session.cwd)}
                  </span>
                  <span className="home-recent-row__time">
                    {formatRelativeTimestamp(sessionRecency(session), locale)}
                  </span>
                </button>
                );
              })}
            </div>
          </div>
        ) : null}
      </div>
    </div>
  );
}

export function DesktopAppShell({
  platformOverride,
  renderSessionWorkspace,
  renderNewSessionWorkspace,
  renderSessionHeaderActions,
  renderInspector,
  renderBottomTerminal,
  renderStandaloneTool,
  renderFusionWorkspace,
  renderRemoteScreenWorkspace,
  renderFusionStatusBadge,
  renderFusionQuickTrigger,
  onOpenLocalPairingQr,
}: DesktopAppShellProps) {
  const { t } = useI18n();
  const dialogs = useDialogs();
  const rootElRef = useRef<HTMLDivElement | null>(null);
  const [runtimePlatform, setRuntimePlatform] = useState<DesktopPlatform>(() =>
    getActiveDesktopPlatform(),
  );
  const effectivePlatform = platformOverride ?? runtimePlatform;

  const activeRoute = useRouter((s) => s.activeRoute);
  const sidebarHidden = useRouter((s) => s.sidebarHidden);
  const sidebarWidth = useRouter((s) => s.sidebarWidth);
  const inspectorOpen = useRouter((s) => s.inspectorOpen);
  const inspectorWidth = useRouter((s) => s.inspectorWidth);
  const bottomDockOpen = useRouter((s) => s.bottomDockOpen);
  const bottomDockHeight = useRouter((s) => s.bottomDockHeight);

  const openNewSession = useRouter((s) => s.openNewSession);
  const openSystemModal = useRouter((s) => s.openSystemModal);
  const toggleSidebar = useRouter((s) => s.toggleSidebar);
  const setSidebarWidth = useRouter((s) => s.setSidebarWidth);
  const toggleInspector = useRouter((s) => s.toggleInspector);
  const toggleBottomDock = useRouter((s) => s.toggleBottomDock);
  const back = useRouter((s) => s.back);
  const forward = useRouter((s) => s.forward);

  const computers = useStore(engine.state, (s) => s.computers);
  const localComputer = useStore(engine.state, (s) => s.localComputer);
  const activeConnection = useStore(engine.state, (s) => s.connection);
  const account = useStore(engine.state, (s) => s.account);
  const accountUserId = useStore(engine.state, (s) => s.accountUserId);
  const locked = useStore(engine.state, (s) => s.locked);
  const mgmt = useLocalHostState();
  const opaqueWindow = useManagement((state) => state.settings.opaqueWindow);

  // The shell needs only the routed session's existence and folder; the whole map changes on
  // every session summary from any session and would re-render the entire window with it.
  const routedSessionId = activeRoute.kind === "session" ? activeRoute.sessionId : undefined;
  const routedSessionExists = useConnectionStore(activeConnection, (s) =>
    routedSessionId ? Boolean(s.sessions[routedSessionId]) : false,
  );
  const routedSessionCwd = useConnectionStore(activeConnection, (s) =>
    routedSessionId ? s.sessions[routedSessionId]?.cwd : undefined,
  );
  const linkStatus = useConnectionStore(activeConnection, (s) => s.status);
  const sessionsLoaded = useConnectionStore(activeConnection, (s) => s.sessionsLoaded);
  const restoredRoute = useRouter((s) => s.restoredRoute);

  const windowFocusedRef = useRef(true);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [nativeScreenActive, setNativeScreenActive] = useState(false);
  const [surfaceOpaque, setSurfaceOpaque] = useState(() => getShellOpaqueWindow());
  const [peekOpen, setPeekOpen] = useState(false);
  const [peekMounted, setPeekMounted] = useState(false);
  const peekOpenTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const peekCloseTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const suppressPeekUntilRef = useRef(0);
  const inspectorWarmScopeRef = useRef<string | null>(null);

  const activeComputer: Computer | undefined =
    activeConnection?.computer ?? localComputer ?? computers[0];
  const activeComputerKey = activeComputer?.key ?? DESKTOP_LOCAL;

  const handleRequestNewSession = useCallback(
    (computerKey?: string, cwd?: string) => {
      openNewSession(computerKey ?? activeComputerKey, cwd);
    },
    [activeComputerKey, openNewSession],
  );

  // Leaving the session family unmounts its panels; ask through the app's own dialog, not window.confirm.
  useEffect(
    () =>
      setNavigationConfirmer(() =>
        dialogs.confirm(t("desktop.shell.leaveSessionConfirm"), {
          title: t("desktop.shell.leaveSessionTitle"),
          confirmLabel: t("desktop.shell.leave"),
          cancelLabel: t("desktop.shell.cancel"),
          destructive: true,
        }),
      ),
    [dialogs, t],
  );

  useEffect(() => {
    const router = routerStore.getState();
    router.setRouteValidator(isRouteStillValid);
    return () => router.setRouteValidator(undefined);
  }, []);

  // A route restored from the last run may name a session deleted since; once the list is in, check.
  useEffect(() => {
    if (!restoredRoute) return;
    const route = activeRoute;
    if (route.kind !== "session") {
      routerStore.getState().markRouteVerified();
      return;
    }
    if (!activeConnection || activeConnection.computer.key !== route.computerKey) {
      if (!isRouteStillValid(route)) routerStore.getState().forgetSession(route.computerKey, route.sessionId);
      return;
    }
    if (!sessionsLoaded) return;
    if (routedSessionExists) routerStore.getState().markRouteVerified();
    else routerStore.getState().forgetSession(route.computerKey, route.sessionId);
  }, [activeConnection, activeRoute, restoredRoute, sessionsLoaded, routedSessionExists, computers]);

  const handleToggleSidebar = useCallback(() => {
    const willCollapse = !routerStore.getState().sidebarHidden;
    if (willCollapse) {
      suppressPeekUntilRef.current = Date.now() + 450;
      setPeekOpen(false);
    }
    toggleSidebar();
  }, [toggleSidebar]);

  // Sync window/surface/fullscreen/native-screen custom events from Electron preload
  useEffect(() => {
    if (typeof window === "undefined") return undefined;

    const onSurface = (event: Event) => {
      const detail = (
        event as CustomEvent<{
          opaque?: boolean;
          translucent?: boolean;
          value?: string;
        }>
      ).detail ?? {};
      if (typeof detail.translucent === "boolean") {
        setSurfaceOpaque(!detail.translucent);
      } else if (typeof detail.opaque === "boolean") {
        setSurfaceOpaque(detail.opaque);
      } else if (detail.value === "opaque") {
        setSurfaceOpaque(true);
      } else if (detail.value === "translucent") {
        setSurfaceOpaque(false);
      }
    };

    const applyWindowFocus = (focused: boolean) => {
      if (windowFocusedRef.current === focused) return;
      windowFocusedRef.current = focused;
      if (rootElRef.current) {
        rootElRef.current.dataset.windowFocused = focused ? "true" : "false";
      }
    };

    const onWindowState = (event: Event) => {
      const detail = ((
        event as CustomEvent<{ focused?: boolean; fullscreen?: boolean }>
      ).detail ?? {});
      if (typeof detail.focused === "boolean") applyWindowFocus(detail.focused);
      if (typeof detail.fullscreen === "boolean") setIsFullscreen(detail.fullscreen);
    };

    const onWindowFocus = (event: Event) => {
      const detail = ((event as CustomEvent<{ focused?: boolean }>).detail ?? {});
      if (typeof detail.focused === "boolean") applyWindowFocus(detail.focused);
    };

    const onFullscreen = (event: Event) => {
      const detail = ((event as CustomEvent<{ fullscreen?: boolean; value?: boolean }>).detail ??
        {});
      const next = detail.fullscreen ?? detail.value ?? Boolean(document.fullscreenElement);
      setIsFullscreen(Boolean(next));
    };

    const onDomFullscreen = () => {
      setIsFullscreen(Boolean(document.fullscreenElement));
    };

    const onNativeScreen = (event: Event) => {
      const detail = ((event as CustomEvent<{ active?: boolean; state?: string }>).detail ?? {});
      if (typeof detail.active === "boolean") {
        setNativeScreenActive(detail.active);
      } else if (typeof detail.state === "string") {
        setNativeScreenActive(detail.state === "active" || detail.state === "connected");
      }
    };

    const onFocus = () => applyWindowFocus(true);
    const onBlur = () => applyWindowFocus(false);

    window.addEventListener(DESKTOP_SURFACE_EVENT, onSurface);
    window.addEventListener(DESKTOP_WINDOW_EVENT, onWindowState);
    window.addEventListener(DESKTOP_FOCUS_EVENT, onWindowFocus);
    window.addEventListener(DESKTOP_FULLSCREEN_EVENT, onFullscreen);
    window.addEventListener(DESKTOP_NATIVE_SCREEN_EVENT, onNativeScreen);
    window.addEventListener("focus", onFocus);
    window.addEventListener("blur", onBlur);
    document.addEventListener("fullscreenchange", onDomFullscreen);

    return () => {
      window.removeEventListener(DESKTOP_SURFACE_EVENT, onSurface);
      window.removeEventListener(DESKTOP_WINDOW_EVENT, onWindowState);
      window.removeEventListener(DESKTOP_FOCUS_EVENT, onWindowFocus);
      window.removeEventListener(DESKTOP_FULLSCREEN_EVENT, onFullscreen);
      window.removeEventListener(DESKTOP_NATIVE_SCREEN_EVENT, onNativeScreen);
      window.removeEventListener("focus", onFocus);
      window.removeEventListener("blur", onBlur);
      document.removeEventListener("fullscreenchange", onDomFullscreen);
    };
  }, []);

  // Preserve pre-mount documentElement platform for isolated test teardown
  useEffect(() => {
    if (typeof document === "undefined") return undefined;
    const prevPlatform = document.documentElement.dataset.platform;
    return () => {
      if (prevPlatform === undefined) {
        delete document.documentElement.dataset.platform;
      } else {
        document.documentElement.dataset.platform = prevPlatform;
      }
      notifyDesktopPlatformChanged();
    };
  }, []);

  // Mirror platform & fullscreen onto documentElement synchronously before paint so Top-Layer <dialog>, <Kbd>, and i18n adapt immediately
  useLayoutEffect(() => {
    if (typeof document === "undefined") return;
    document.documentElement.dataset.platform = effectivePlatform;
    if (isFullscreen) {
      document.documentElement.dataset.fullscreen = "true";
    } else {
      delete document.documentElement.dataset.fullscreen;
    }
    notifyDesktopPlatformChanged();
  }, [effectivePlatform, isFullscreen]);

  // Honor live `data-platform` attribute switches on `:root` or `.desktop-root` when `platformOverride` is unset
  useEffect(() => {
    if (
      platformOverride ||
      typeof MutationObserver === "undefined" ||
      typeof document === "undefined"
    ) {
      return undefined;
    }
    const observer = new MutationObserver((records) => {
      for (const rec of records) {
        const target = rec.target as HTMLElement;
        const next = normalizeDesktopPlatform(target?.dataset?.platform);
        if (next) {
          setRuntimePlatform((prev) => (prev === next ? prev : next));
        }
      }
    });
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-platform"],
    });
    if (rootElRef.current) {
      observer.observe(rootElRef.current, {
        attributes: true,
        attributeFilter: ["data-platform"],
      });
    }
    return () => observer.disconnect();
  }, [platformOverride]);

  // Auto-collapse sidebar on narrow (<768px) initial browser viewports unless the user saved an explicit preference.
  useEffect(() => {
    if (
      hasDesktopSidecar() ||
      typeof window === "undefined" ||
      window.innerWidth <= 0 ||
      window.innerWidth >= 768
    ) {
      return;
    }
    if (readLocal<boolean | null>(STORAGE_KEYS.sidebarHidden, null) === null) {
      routerStore.getState().toggleSidebar(true);
    }
  }, []);

  // Close hover peek & unmount kept peek sidebar whenever docked sidebar re-opens
  useEffect(() => {
    if (!sidebarHidden) {
      if (peekOpenTimerRef.current) {
        clearTimeout(peekOpenTimerRef.current);
        peekOpenTimerRef.current = null;
      }
      setPeekOpen(false);
      setPeekMounted(false);
    }
  }, [sidebarHidden]);

  const handleCloseTab = useCallback(() => {
    if (closeTopOverlay()) return;
    if (requestCloseTab()) return;
    const router = routerStore.getState();
    if (router.bottomDockOpen && router.activeRoute.kind === "session") {
      router.toggleBottomDock(false);
      return;
    }
    postDesktopMessage({ action: "closeWindow" });
  }, []);

  useDesktopCommand((command) => {
    switch (command.command) {
      case "close-tab":
        handleCloseTab();
        break;
      case "composer":
        requestComposerFocus();
        break;
      case "reopen-closed-tab":
        if (routerStore.getState().activeRoute.kind === "session") {
          requestReopenTab();
        }
        break;
      case "go-back":
        back();
        break;
      case "go-forward":
        forward();
        break;
      case "open-session":
        openSessionOnComputer(command.computerKey, command.sessionId);
        break;
      case "command-center": {
        const r = routerStore.getState();
        if (!r.commandCenterOpen) {
          if (r.systemModal.open) r.closeSystemModal();
          if (r.shortcutSheetOpen) r.setShortcutSheetOpen(false);
        }
        r.setCommandCenterOpen(!r.commandCenterOpen);
        break;
      }
      case "toggle-inspector":
        if (routerStore.getState().activeRoute.kind === "session") {
          toggleInspector();
        }
        break;
      case "toggle-bottom-terminal":
        if (routerStore.getState().activeRoute.kind === "session") {
          toggleBottomDock();
        }
        break;
      case "shortcuts-help": {
        const r = routerStore.getState();
        r.setShortcutSheetOpen(!r.shortcutSheetOpen);
        break;
      }
    }
  });

  // Global keyboard shortcuts (honoring remote-screen capture & CJK IME composition guards)
  useEffect(() => {
    if (typeof window === "undefined") return undefined;

    const stepSession = (offset: number | { index: number }) => {
      const rows = visibleSidebarSessions();
      if (rows.length === 0) return;
      const route = routerStore.getState().activeRoute;
      let target: (typeof rows)[number] | undefined;
      if (typeof offset === "number") {
        const current =
          route.kind === "session"
            ? rows.findIndex(
                (row) => row.computerKey === route.computerKey && row.sessionId === route.sessionId,
              )
            : -1;
        const next = current < 0 ? (offset > 0 ? 0 : rows.length - 1) : current + offset;
        target = rows[Math.max(0, Math.min(rows.length - 1, next))];
      } else {
        target = rows[offset.index];
      }
      if (target) {
        openSessionOnComputer(target.computerKey, target.sessionId);
        if (typeof requestAnimationFrame === "function") {
          requestAnimationFrame(() => requestComposerFocus());
        } else {
          requestComposerFocus();
        }
      }
    };

    const run: Record<DesktopShortcutId, () => void> = {
      palette: () => {
        const r = routerStore.getState();
        if (!r.commandCenterOpen) {
          if (r.systemModal.open) r.closeSystemModal();
          if (r.shortcutSheetOpen) r.setShortcutSheetOpen(false);
        }
        r.setCommandCenterOpen(!r.commandCenterOpen);
      },
      newSession: () => {
        const r = routerStore.getState();
        // ⌘N from a session starts in that session's project, like a new tab in the same folder.
        const route = r.activeRoute;
        if (route.kind === "session") {
          const session = engine.state.getState().connection?.store.getState().sessions[route.sessionId];
          handleRequestNewSession(route.computerKey, session?.cwd || undefined);
          return;
        }
        handleRequestNewSession();
      },
      settings: () => {
        const r = routerStore.getState();
        if (r.commandCenterOpen) r.setCommandCenterOpen(false);
        if (r.shortcutSheetOpen) r.setShortcutSheetOpen(false);
        openSystemModal("settings");
      },
      back: () => back(),
      forward: () => forward(),
      previousSession: () => stepSession(-1),
      nextSession: () => stepSession(1),
      closeTab: () => handleCloseTab(),
      reopenTab: () => {
        requestReopenTab();
      },
      toggleSidebar: () => handleToggleSidebar(),
      terminal: () => {
        // Closing the terminal hands the keyboard back to the conversation, not to nothing.
        const wasOpen = routerStore.getState().bottomDockOpen;
        toggleBottomDock();
        if (wasOpen) requestComposerFocus();
      },
      toggleInspector: () => {
        const wasOpen = routerStore.getState().inspectorOpen;
        const focusInInspector =
          typeof document !== "undefined" &&
          document.activeElement instanceof Element &&
          Boolean(document.activeElement.closest(".desktop-inspector"));
        toggleInspector();
        if (wasOpen && focusInInspector) requestComposerFocus();
      },
      focusComposer: () => {
        // ⌘L quotes any active timeline/file selection into the composer first, then focuses composer.
        if (!requestQuoteSelection()) {
          requestComposerFocus();
        }
      },
      quoteSelection: () => {
        if (!requestQuoteSelection()) {
          requestComposerFocus();
        }
      },
      goToFile: () => {
        toggleInspector(true, "files");
        requestGoToFile();
      },
      goToLine: () => {
        requestGoToLine();
      },
      jumpToBottom: () => {
        requestTimelineJumpBottom();
      },
      findInSession: () => {
        const isMac = getActiveDesktopPlatform() === "macos";
        const activeFilePanel =
          document.activeElement instanceof Element
            ? document.activeElement.closest<HTMLElement>(".ls-file-tab-panel")
            : null;
        // If focus is inside an active file viewer, route Find there; otherwise the session workspace owns it.
        const target =
          activeFilePanel ??
          document.querySelector<HTMLElement>(".ls-session-workspace");
        target?.dispatchEvent(
          new KeyboardEvent("keydown", {
            key: "f",
            code: "KeyF",
            metaKey: isMac,
            ctrlKey: !isMac,
            bubbles: true,
            cancelable: true,
          }),
        );
      },
    };

    // Keys that edit text where they land: ⌘[ / ⌘] indent and ⌘↓ moves caret to end in editors.
    const editingKeys = new Set<DesktopShortcutId>(["back", "forward", "jumpToBottom"]);

    // Where Ctrl is the app's modifier it is also the shell's: in a terminal ^K ^L ^W ^B ^N ^P ^F
    // and ^[ belong to readline and tmux. Only chords that mean nothing to a shell still reach
    // the app from there (⌘ on a Mac never collides).
    const shellSafeKeys = new Set<DesktopShortcutId>(["terminal", "settings"]);

    const modalAllowedKeys = new Set<DesktopShortcutId>(["closeTab", "palette", "settings"]);

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || isImeComposing(event)) return;
      if (keysBelongToRemoteOrPreview()) return;
      const openDialogs = Array.from(document.querySelectorAll<HTMLDialogElement>("dialog[open]"));
      const modalOpen = openDialogs.length > 0;
      const hasBlockingModal = openDialogs.some((dialog) => {
        const closedBy = dialog.getAttribute("closedby");
        return closedBy === "none" || closedBy === "closerequest";
      });
      const inSession = routerStore.getState().activeRoute.kind === "session";
      const editable = isEditableTarget(event.target);
      const inCtrlTerminal =
        getActiveDesktopPlatform() !== "macos" &&
        event.target instanceof Element &&
        Boolean(event.target.closest(".xterm"));

      for (const id of Object.keys(DESKTOP_SHORTCUTS) as DesktopShortcutId[]) {
        const binding: ShortcutBinding = DESKTOP_SHORTCUTS[id];
        if (!matchesShortcut(event, binding)) continue;
        if (hasBlockingModal) return;
        if (modalOpen && !modalAllowedKeys.has(id)) return;
        if (inCtrlTerminal && !shellSafeKeys.has(id) && !binding.shift && !binding.alt) return;
        if (editable && editingKeys.has(id)) return;
        if (DESKTOP_SHORTCUT_META[id].scope === "session" && !inSession) return;
        if (id === "findInSession" && event.target instanceof Node) {
          // Already inside the workspace or file viewer: its own handler sees this keydown, don't open twice.
          const workspace = document.querySelector(".ls-session-workspace");
          const filePanel =
            event.target instanceof Element
              ? event.target.closest(".ls-file-tab-panel")
              : null;
          if (filePanel || workspace?.contains(event.target)) return;
        }
        event.preventDefault();
        run[id]();
        return;
      }

      if (modalOpen) return;

      // ⌘1…⌘9 jump to the sidebar's Nth visible session (never hijacking Ctrl+1..9 inside xterm).
      const digit = /^Digit([1-9])$/.exec(event.code)?.[1];
      if (!inCtrlTerminal && digit && matchesShortcut(event, { key: digit })) {
        event.preventDefault();
        stepSession({ index: Number(digit) - 1 });
        return;
      }

      // Bare `?` opens Keyboard Shortcuts sheet when focus is NOT inside an input/editor/xterm
      if (
        event.key === "?" &&
        !event.metaKey &&
        !event.ctrlKey &&
        !event.altKey &&
        !editable
      ) {
        event.preventDefault();
        const r = routerStore.getState();
        r.setShortcutSheetOpen(!r.shortcutSheetOpen);
      }
    };

    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    back,
    forward,
    handleCloseTab,
    handleRequestNewSession,
    handleToggleSidebar,
    openSystemModal,
    toggleBottomDock,
    toggleInspector,
  ]);

  // On macOS the native screen layer sits above the page; like dialogs, the drawer must make it yield.
  useEffect(() => (peekOpen ? registerOverlayOpen("sidebar-peek") : undefined), [peekOpen]);

  // Esc closes the hover drawer, matching every other transient surface.
  useEffect(() => {
    if (!peekOpen) return undefined;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || isImeComposing(event)) return;
      // Modals and open popovers/menus dismiss before the background hover drawer.
      if (
        document.querySelector(
          'dialog[open], [data-state="open"][role="menu"], [data-popover-open="true"]',
        )
      ) {
        return;
      }
      suppressPeekUntilRef.current = Date.now() + 450;
      setPeekOpen(false);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [peekOpen]);

  const isElectronShell = isElectronDesktop || isElectronRuntime();
  const isTranslucent =
    isElectronShell &&
    effectivePlatform === "macos" &&
    !opaqueWindow &&
    !surfaceOpaque &&
    !nativeScreenActive;

  // Mirror `data-translucent` onto `:root` so `html, body, #root` yield transparent background to NSVisualEffectView.
  useLayoutEffect(() => {
    if (typeof document === "undefined") return undefined;
    if (isTranslucent) {
      document.documentElement.dataset.translucent = "true";
    } else {
      delete document.documentElement.dataset.translucent;
    }
    return () => {
      delete document.documentElement.dataset.translucent;
    };
  }, [isTranslucent]);

  const isBrowserTabLocked = Boolean(locked && !activeConnection);
  const isConnectionLocked = Boolean(
    activeConnection && (locked || linkStatus === "locked"),
  );

  // Right Side Panel & Bottom Terminal ONLY follow active session routes (#73 C.2)
  const isSessionRoute = activeRoute.kind === "session";
  const showInspector = inspectorOpen && isSessionRoute;
  const showBottomDock = bottomDockOpen && isSessionRoute;
  const isStandaloneRemoteScreen =
    activeRoute.kind === "screen" && Boolean(renderRemoteScreenWorkspace);
  const isScreenFullscreen = activeRoute.kind === "screen" && isFullscreen;

  // Keep docked Sidebar mounted while visible; opening hover-peek immediately unmounts docked sidebar
  // so at most ONE <Sidebar /> exists in the DOM.
  const dockedSidebarMounted = useExitDelayedMount(
    !sidebarHidden && !isScreenFullscreen,
    PANEL_EXIT_MS,
    peekOpen || peekMounted || isScreenFullscreen,
  );
  // Keep Inspector warm (`content-visibility: hidden` + `inert`) while closed within the same session
  // so ⌥⌘B toggle never cold-restarts git diff / ports / scroll state; tear down immediately on route or session change.
  const currentSessionScope =
    isSessionRoute && !isScreenFullscreen
      ? `${activeRoute.computerKey}:${activeRoute.sessionId}`
      : null;
  if (showInspector && currentSessionScope) {
    inspectorWarmScopeRef.current = currentSessionScope;
  } else if (!currentSessionScope || inspectorWarmScopeRef.current !== currentSessionScope) {
    inspectorWarmScopeRef.current = null;
  }
  const inspectorMounted =
    Boolean(currentSessionScope) &&
    (showInspector || inspectorWarmScopeRef.current === currentSessionScope);

  const currentCwd =
    routedSessionCwd ??
    (activeRoute.kind === "new-session" ? activeRoute.cwd : undefined) ??
    (activeRoute.kind === "files" ? activeRoute.path : undefined);
  const currentSessionId =
    activeRoute.kind === "session" ? activeRoute.sessionId : undefined;

  const renderMainContent = () => {
    if (isBrowserTabLocked) {
      return (
        <div className="shell-page shell-page--centered">
          <EmptyState
            icon="gateway-relay"
            title={t("desktop.shell.tabLockedTitle")}
            description={t("desktop.shell.tabLockedDesc")}
            actions={
              <Button
                variant="primary"
                onClick={() => {
                  void engine.claim();
                }}
              >
                {t("desktop.shell.tabClaimAction")}
              </Button>
            }
          />
        </div>
      );
    }

    // Computers, Projects & System views are always reachable even if a remote computer is locked
    if (activeRoute.kind === "computers") {
      return (
        <ComputersFleetView
          onRequestNewSession={handleRequestNewSession}
          onOpenLocalPairingQr={onOpenLocalPairingQr}
          renderFusionQuickTrigger={renderFusionQuickTrigger}
          renderFusionStatusBadge={renderFusionStatusBadge}
        />
      );
    }

    if (activeRoute.kind === "projects") {
      return <ProjectsOverview onRequestNewSession={handleRequestNewSession} />;
    }

    if (isConnectionLocked && activeConnection) {
      return <AccessUnlockView connection={activeConnection} />;
    }

    if (activeRoute.kind === "archive") {
      return <ArchiveView />;
    }

    if (activeRoute.kind === "session") {
      if (renderSessionWorkspace) {
        return renderSessionWorkspace({
          computerKey: activeRoute.computerKey,
          sessionId: activeRoute.sessionId,
        });
      }
      return null;
    }

    if (activeRoute.kind === "new-session") {
      const targetComputer = activeRoute.computerKey ?? activeComputerKey;
      if (renderNewSessionWorkspace) {
        return (
          <div
            key={targetComputer}
            className="shell-new-session-host"
          >
            {renderNewSessionWorkspace({
              computerKey: targetComputer,
              initialCwd: activeRoute.cwd,
            })}
          </div>
        );
      }
      return null;
    }

    if (activeRoute.kind === "fusion") {
      if (renderFusionWorkspace) {
        return renderFusionWorkspace({ computerKey: activeRoute.computerKey });
      }
      return null;
    }

    if (activeRoute.kind === "screen") {
      if (renderRemoteScreenWorkspace) {
        return renderRemoteScreenWorkspace({ computerKey: activeRoute.computerKey });
      }
      return null;
    }

    if (
      activeRoute.kind === "terminals" ||
      activeRoute.kind === "files" ||
      activeRoute.kind === "ports" ||
      activeRoute.kind === "worktrees"
    ) {
      if (renderStandaloneTool) {
        return renderStandaloneTool({
          mode: activeRoute.kind,
          computerKey: activeRoute.computerKey,
        });
      }
      return null;
    }

    return (
      <WorkspaceHomeHub
        activeComputer={activeComputer}
        effectivePlatform={effectivePlatform}
        onRequestNewSession={handleRequestNewSession}
      />
    );
  };

  const workbenchStyle = {
    "--sidebar-w": `${sidebarWidth}px`,
    "--inspector-w": `${inspectorWidth}px`,
    "--bottom-dock-h": `${bottomDockHeight}px`,
  } as CSSProperties;

  // Key stage entrance animation by route family only: session→session and new-session cwd switches
  // happen instantaneously without flashing opacity 0 / translateY(4px). SessionWorkspace itself
  // stays keyed by `computerKey:sessionId` inside `renderSessionWorkspace` (AGENTS invariant #5).
  const stageMotionKey =
    activeRoute.kind === "session"
      ? "session"
      : activeRoute.kind === "new-session"
        ? `new-session:${activeRoute.computerKey ?? activeComputerKey}`
        : activeRoute.kind === "computers" || activeRoute.kind === "projects"
          ? activeRoute.kind
          : activeRoute.kind === "screen" ||
              activeRoute.kind === "fusion" ||
              activeRoute.kind === "terminals" ||
              activeRoute.kind === "files" ||
              activeRoute.kind === "ports" ||
              activeRoute.kind === "worktrees"
            ? `${activeRoute.kind}:${activeRoute.computerKey}`
            : `${activeRoute.kind}:${activeComputerKey}`;

  useEffect(() => () => {
    if (peekOpenTimerRef.current) {
      clearTimeout(peekOpenTimerRef.current);
      peekOpenTimerRef.current = null;
    }
    if (peekCloseTimerRef.current) {
      clearTimeout(peekCloseTimerRef.current);
      peekCloseTimerRef.current = null;
    }
  }, []);

  const schedulePeekOpen = () => {
    if (Date.now() < suppressPeekUntilRef.current) return;
    cancelPeekClose();
    if (peekOpenTimerRef.current) return;
    peekOpenTimerRef.current = setTimeout(() => {
      peekOpenTimerRef.current = null;
      if (Date.now() < suppressPeekUntilRef.current) return;
      setPeekMounted(true);
      setPeekOpen(true);
    }, 150);
  };

  const cancelPeekOpen = () => {
    if (peekOpenTimerRef.current) {
      clearTimeout(peekOpenTimerRef.current);
      peekOpenTimerRef.current = null;
    }
  };

  const schedulePeekClose = () => {
    cancelPeekOpen();
    if (typeof document !== "undefined" && document.querySelector(".desktop-sidebar-peek :popover-open")) {
      return;
    }
    if (peekCloseTimerRef.current) clearTimeout(peekCloseTimerRef.current);
    peekCloseTimerRef.current = setTimeout(() => {
      setPeekOpen(false);
    }, 180);
  };

  const cancelPeekClose = () => {
    if (peekCloseTimerRef.current) {
      clearTimeout(peekCloseTimerRef.current);
      peekCloseTimerRef.current = null;
    }
  };

  // Keep `:root[data-shell]` aligned with `.desktop-root` so sibling top-layer dialogs/toasts
  // inherit Electron cursor conventions and browser chrome guards consistently.
  useLayoutEffect(() => {
    if (typeof document === "undefined") return;
    document.documentElement.dataset.shell = isElectronShell ? "electron" : "browser";
  }, [isElectronShell]);

  const signedIn = Boolean(accountUserId || account);
  const isOfficialBrowser =
    !hasDesktopSidecar() &&
    !isElectronShell &&
    gatewayDeployment() !== "self-hosted";
  const emptyBrowserShell =
    !activeComputer &&
    !hasDesktopSidecar() &&
    !mgmt.snapshot &&
    !mgmt.starting &&
    !mgmt.problem;
  const showBrowserAuthGate =
    isOfficialBrowser && emptyBrowserShell && !signedIn && !locked;

  if (showBrowserAuthGate) {
    return (
      <div
        ref={rootElRef}
        className="desktop-root"
        data-shell="browser"
        data-platform={effectivePlatform}
        data-auth-gate="true"
      >
        <BrowserAuthGate />
        <ShellNoticeHost />
      </div>
    );
  }

  return (
    <div
      ref={rootElRef}
      className="desktop-root"
      data-shell={isElectronShell ? "electron" : "browser"}
      data-platform={effectivePlatform}
      data-translucent={isTranslucent ? "true" : undefined}
      data-window-focused={windowFocusedRef.current ? "true" : "false"}
      data-fullscreen={isFullscreen ? "true" : undefined}
      data-screen-fullscreen={isScreenFullscreen ? "true" : undefined}
      data-sidebar-collapsed={sidebarHidden ? "true" : undefined}
      data-inspector-open={showInspector ? "true" : undefined}
    >
      {/* Left-Edge 8px Hover Peek Sensor (150ms hover intent) & Floating Drawer when collapsed */}
      {sidebarHidden && !isScreenFullscreen ? (
        <>
          {!peekOpen ? (
            <div
              aria-hidden="true"
              className="desktop-sidebar-edge-sensor"
              onMouseEnter={schedulePeekOpen}
              onPointerEnter={schedulePeekOpen}
              onMouseLeave={cancelPeekOpen}
              onPointerLeave={cancelPeekOpen}
            />
          ) : null}
          {peekMounted ? (
            <div
              onMouseEnter={cancelPeekClose}
              onMouseLeave={schedulePeekClose}
              onPointerEnter={cancelPeekClose}
              onPointerLeave={schedulePeekClose}
            >
              <Sidebar
                isPeekDrawer
                peekOpen={peekOpen}
                onToggleSidebar={handleToggleSidebar}
                onNavigateDone={() => setPeekOpen(false)}
                onRequestNewSession={handleRequestNewSession}
                renderFusionStatusBadge={renderFusionStatusBadge}
              />
            </div>
          ) : null}
        </>
      ) : null}

      <div className="desktop-workbench" style={workbenchStyle}>
        {!sidebarHidden && !isScreenFullscreen ? (
          <div
            aria-hidden="true"
            className="desktop-sidebar-backdrop"
            onClick={handleToggleSidebar}
          />
        ) : null}

        {/* Column 1: L1 Left Sidebar Rail (exit-delayed unmount for smooth 180ms collapse; strictly single <Sidebar /> instance) */}
        {dockedSidebarMounted ? (
          <Sidebar
            exiting={sidebarHidden}
            onToggleSidebar={handleToggleSidebar}
            onNavigateDone={() => {
              if (
                typeof window !== "undefined" &&
                window.innerWidth > 0 &&
                window.innerWidth < 768 &&
                !routerStore.getState().sidebarHidden
              ) {
                handleToggleSidebar();
              }
            }}
            onRequestNewSession={handleRequestNewSession}
            renderFusionStatusBadge={renderFusionStatusBadge}
          />
        ) : (
          <div className="desktop-sidebar" aria-hidden="true" />
        )}

        {!sidebarHidden && !isScreenFullscreen ? (
          <div className="desktop-col-sash desktop-col-sash--sidebar">
            <SplitResizer
              label={t("desktop.toggleSidebar")}
              size={sidebarWidth}
              min={220}
              max={420}
              defaultSize={256}
              orientation="vertical"
              side="end"
              cssVariable="--sidebar-w"
              targetSelector=".desktop-workbench"
              paneSelector=".desktop-sidebar"
              collapse={{
                threshold: 140,
                onCollapse: handleToggleSidebar,
              }}
              onResize={setSidebarWidth}
            />
          </div>
        ) : null}

        {/* Column 2: L2 Sculpted Island Workspace Canvas + Surface Tabs + Optional Bottom Terminal */}
        <main className="desktop-main">
          {!isStandaloneRemoteScreen ? (
            <WorkspaceTopBar
              onToggleSidebar={handleToggleSidebar}
              onRequestNewSession={handleRequestNewSession}
              renderSessionHeaderActions={renderSessionHeaderActions}
              renderFusionStatusBadge={renderFusionStatusBadge}
              renderFusionQuickTrigger={renderFusionQuickTrigger}
            />
          ) : null}

          {!isStandaloneRemoteScreen ? (
            <WorkspaceSurfaceTabs onRequestNewSession={handleRequestNewSession} />
          ) : null}

          <div className="desktop-main-body">
            {renderRemoteScreenWorkspace ? (
              <ScreenSessionSlot
                activeKey={activeRoute.kind === "screen" ? activeRoute.computerKey : undefined}
                selectedKey={activeComputerKey}
              >
                {(screenKey) => (
                  <ErrorBoundary
                    fallbackTitle={t("desktop.shell.workspaceCrashed")}
                    resetKeys={["screen", screenKey]}
                  >
                    <div
                      data-stage-kind="screen"
                      className="desktop-stage-enter"
                    >
                      <RenderSlot
                        render={() =>
                          renderRemoteScreenWorkspace({ computerKey: screenKey })
                        }
                      />
                    </div>
                  </ErrorBoundary>
                )}
              </ScreenSessionSlot>
            ) : null}
            {activeRoute.kind !== "screen" || !renderRemoteScreenWorkspace ? (
              <ErrorBoundary
                fallbackTitle={t("desktop.shell.workspaceCrashed")}
                resetKeys={[activeRoute.kind, activeComputerKey, currentSessionId]}
              >
                <div
                  key={stageMotionKey}
                  data-stage-kind={activeRoute.kind}
                  className="desktop-stage-enter"
                >
                  <RenderSlot render={renderMainContent} />
                </div>
              </ErrorBoundary>
            ) : null}
          </div>

          {/* Persistent clipped slot so BottomTerminalDock glides open/closed smoothly without unmounting xterm */}
          {activeRoute.kind === "session" && renderBottomTerminal ? (
            <div
              className="desktop-bottom-dock-slot"
              data-open={showBottomDock ? "true" : "false"}
              inert={!showBottomDock || undefined}
            >
              <ErrorBoundary
                fallbackTitle={t("desktop.shell.dockCrashed")}
                resetKeys={[activeComputerKey, currentSessionId]}
              >
                <RenderSlot
                  render={() =>
                    renderBottomTerminal({
                      computerKey: activeComputerKey,
                      sessionId: currentSessionId,
                      cwd: currentCwd,
                    })
                  }
                />
              </ErrorBoundary>
            </div>
          ) : null}
        </main>

        {/* Column 3: L3 Right Inspector Workbench (InspectorWorkbench owns its left-edge <SplitResizer> per #31 §3) */}
        <div
          role="region"
          aria-label={t("desktop.toggleInspector")}
          className="desktop-inspector"
          inert={!showInspector || undefined}
        >
          {inspectorMounted && renderInspector ? (
            <div className="desktop-inspector__body">
              <ErrorBoundary
                fallbackTitle={t("desktop.shell.inspectorCrashed")}
                resetKeys={[activeComputerKey, currentSessionId]}
              >
                <RenderSlot
                  render={() =>
                    renderInspector({
                      computerKey: activeComputerKey,
                      sessionId: currentSessionId,
                      cwd: currentCwd,
                      visible: showInspector,
                    })
                  }
                />
              </ErrorBoundary>
            </div>
          ) : null}
        </div>
      </div>

      {/* Global Non-Unmounting Command Center & Shortcuts Reference */}
      <CommandCenter
        onRequestNewSession={handleRequestNewSession}
        onOpenLocalPairingQr={onOpenLocalPairingQr}
        platformOverride={platformOverride}
      />
      <ShortcutsHelpDialog />
      <ShellNoticeHost />
    </div>
  );
}
