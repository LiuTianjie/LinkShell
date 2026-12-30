import { useEffect, useMemo, useState } from "react";
import { useStore } from "zustand";
import {
  CLOSE_TAB_EVENT,
  DESKTOP_APPEARANCE_EVENT,
  DESKTOP_LOCAL,
  getDesktopCapability,
  getShellAppearance,
  GO_TO_FILE_EVENT,
  isImeComposing,
  keysBelongToRemoteOrPreview,
  postDesktopMessage,
  reportDesktopRendererReady,
  setDesktopWindowMeta,
  type DesktopAppearance,
} from "./bridge";
import {
  attachFusionCommandListener,
  attachRouterListeners,
  computerNames,
  engine,
  I18nProvider,
  isStorageBootstrapped,
  localeStore,
  pollManagementInBackground,
  readLocal,
  sessionTitle,
  setBaseWindowTitle,
  startManagement,
  startSessionAttention,
  STORAGE_KEYS,
  subscribeStorageReady,
  syncCodeFontFromStorage,
  useI18n,
  useRouter,
} from "./core";
import {
  BottomTerminalDock,
  closeActiveInspectorTab,
  cycleInspectorTab,
  InspectorWorkbench,
  openInspectorGoToFile,
  StandaloneToolWorkspace,
} from "./features/inspector";
import {
  FusionQuickTrigger,
  FusionStatusBadge,
  FusionWorkspace,
  RemoteScreenWorkspace,
} from "./features/remote";
import {
  NewSessionWorkspace,
  SessionHeaderActions,
  SessionWorkspace,
} from "./features/session";
import { DesktopAppShell } from "./features/shell";
import {
  displayComputerName,
  folderBasename,
  useConnectionStore,
} from "./features/shell/shell-helpers";
import {
  LocalPairingQrDialog,
  SignInPairModal,
  SystemHostModal,
} from "./features/system";
import {
  DialogProvider,
  ErrorBoundary,
  setPrimitiveLocale,
  ToastHost,
} from "./primitives";
import { applyDesktopAppearance, type ThemeMode } from "./theme";

// Capture `#desktop=<capability>` immediately before any route navigation mutates `location.hash`.
getDesktopCapability();

// The primitives carry their own fallback words (a dialog's Close, a confirm's answers).
setPrimitiveLocale(localeStore.getState().locale);
localeStore.subscribe((state) => setPrimitiveLocale(state.locale));

export function resolveStoredAppearance(): ThemeMode {
  const shellAppearance = getShellAppearance();
  if (
    shellAppearance === "light" ||
    shellAppearance === "dark" ||
    shellAppearance === "system"
  ) {
    return shellAppearance;
  }
  const stored = readLocal<string>(STORAGE_KEYS.appearance, "system");
  return stored === "light" || stored === "dark" ? stored : "system";
}

function DesktopWorkspaceRoot() {
  const { locale, t } = useI18n();
  const activeRoute = useRouter((s) => s.activeRoute);
  const connectModalOpen = useRouter((s) => s.connectModalOpen);
  const connectModalTab = useRouter((s) => s.connectModalTab);
  const setConnectModalOpen = useRouter((s) => s.setConnectModalOpen);
  const [localPairQrOpen, setLocalPairQrOpen] = useState(false);

  const computers = useStore(engine.state, (s) => s.computers);
  const localComputer = useStore(engine.state, (s) => s.localComputer);
  const activeConnection = useStore(engine.state, (s) => s.connection);
  const names = useStore(computerNames.store);
  const routedSessionId = activeRoute.kind === "session" ? activeRoute.sessionId : undefined;
  const routedSession = useConnectionStore(activeConnection, (s) =>
    routedSessionId ? s.sessions[routedSessionId] : undefined,
  );

  const windowMeta = useMemo(() => {
    const resolveComputerName = (computerKey: string) => {
      const target =
        computers.find((c) => c.key === computerKey) ??
        (localComputer?.key === computerKey ? localComputer : undefined) ??
        (activeConnection?.computer.key === computerKey ? activeConnection.computer : undefined);
      return displayComputerName(target, names, locale);
    };

    if (activeRoute.kind === "session") {
      const titleText = routedSession
        ? sessionTitle(routedSession)
        : activeRoute.sessionId.slice(0, 8);
      const cwd = routedSession?.cwd;
      const project = cwd ? folderBasename(cwd) : "";
      const title = project
        ? `${titleText} — ${project} · LinkShell`
        : `${titleText} · LinkShell`;
      const representedPath =
        activeRoute.computerKey === DESKTOP_LOCAL && cwd ? cwd : null;
      return { title, representedPath };
    }

    if (activeRoute.kind === "new-session") {
      const cwd = activeRoute.cwd;
      const project = cwd ? folderBasename(cwd) : "";
      const title = project
        ? `${t("desktop.newSession")} — ${project} · LinkShell`
        : `${t("desktop.newSession")} · LinkShell`;
      const targetKey =
        activeRoute.computerKey ?? activeConnection?.computer.key ?? DESKTOP_LOCAL;
      const representedPath = targetKey === DESKTOP_LOCAL && cwd ? cwd : null;
      return { title, representedPath };
    }

    if (activeRoute.kind === "screen") {
      const compName = resolveComputerName(activeRoute.computerKey);
      return {
        title: `${t("desktop.nav.screen")} — ${compName} · LinkShell`,
        representedPath: null,
      };
    }

    if (activeRoute.kind === "fusion") {
      const compName = resolveComputerName(activeRoute.computerKey);
      return {
        title: `${t("desktop.fusion.title")} — ${compName} · LinkShell`,
        representedPath: null,
      };
    }

    const pageTitle =
      activeRoute.kind === "projects"
        ? t("desktop.nav.projects")
        : activeRoute.kind === "computers"
          ? t("desktop.nav.computers")
          : activeRoute.kind === "archive"
            ? t("desktop.nav.archive")
            : activeRoute.kind === "terminals"
              ? t("desktop.nav.terminals")
              : activeRoute.kind === "files"
                ? t("desktop.nav.files")
                : activeRoute.kind === "ports"
                  ? t("desktop.nav.ports")
                  : activeRoute.kind === "worktrees"
                    ? t("desktop.nav.worktrees")
                    : t("desktop.workspace");

    const representedPath =
      activeRoute.kind === "files" &&
      activeRoute.computerKey === DESKTOP_LOCAL &&
      activeRoute.path
        ? activeRoute.path
        : null;

    return { title: `${pageTitle} · LinkShell`, representedPath };
  }, [activeConnection, activeRoute, computers, localComputer, locale, names, routedSession, t]);

  useEffect(() => {
    setBaseWindowTitle(windowMeta.title);
    setDesktopWindowMeta({
      title: windowMeta.title,
      representedPath: windowMeta.representedPath,
    });
  }, [windowMeta.representedPath, windowMeta.title]);

  useEffect(() => {
    getDesktopCapability();
    applyDesktopAppearance(resolveStoredAppearance());
    syncCodeFontFromStorage();

    void engine.start();
    startManagement();
    const stopManagementPoll = pollManagementInBackground();
    // The menu bar, tray and native dialogs are drawn by the main process: it follows the page's language.
    // Wait for storage bootstrap before syncing so an unbootstrapped system default cannot overwrite the saved locale.
    const sendLocale = () =>
      postDesktopMessage({ action: "locale", value: localeStore.getState().locale });
    if (isStorageBootstrapped()) sendLocale();

    // ⌘W closes the inspector's tab when it has one; unclaimed, the shell closes the dock or window.
    const onCloseTab = (event: Event) => {
      if (closeActiveInspectorTab()) event.preventDefault();
    };
    const onGoToFile = () => {
      openInspectorGoToFile();
    };
    // ⌃Tab walks the inspector's tabs from anywhere in the window, as in an editor.
    const onTabCycle = (event: KeyboardEvent) => {
      if (event.key !== "Tab" || !event.ctrlKey || event.metaKey || event.altKey) return;
      if (event.defaultPrevented || isImeComposing(event)) return;
      if (keysBelongToRemoteOrPreview()) return;
      if (document.querySelector("dialog[open]")) return;
      if (cycleInspectorTab(event.shiftKey ? -1 : 1)) event.preventDefault();
    };
    window.addEventListener(CLOSE_TAB_EVENT, onCloseTab);
    window.addEventListener(GO_TO_FILE_EVENT, onGoToFile);
    window.addEventListener("keydown", onTabCycle);
    const detachLocale = localeStore.subscribe((state, previous) => {
      if (state.locale !== previous.locale) sendLocale();
    });
    const detachRouter = attachRouterListeners();
    const detachFusion = attachFusionCommandListener();
    const stopAttention = startSessionAttention();
    const detachStorageTheme = subscribeStorageReady(() => {
      applyDesktopAppearance(resolveStoredAppearance());
      syncCodeFontFromStorage();
      sendLocale();
    });

    const onShellAppearance = (event: Event) => {
      const appearance = (
        (event as CustomEvent<{ appearance?: DesktopAppearance }>).detail
      )?.appearance;
      if (
        appearance === "light" ||
        appearance === "dark" ||
        appearance === "system"
      ) {
        applyDesktopAppearance(appearance);
      }
    };

    const mediaQuery =
      typeof window !== "undefined" && typeof window.matchMedia === "function"
        ? window.matchMedia("(prefers-color-scheme: dark)")
        : null;
    const onSystemColorSchemeChange = () => {
      const currentMode = document.documentElement.dataset.themeMode;
      if (!currentMode || currentMode === "system") {
        applyDesktopAppearance("system");
      }
    };

    window.addEventListener(DESKTOP_APPEARANCE_EVENT, onShellAppearance);
    mediaQuery?.addEventListener("change", onSystemColorSchemeChange);

    reportDesktopRendererReady();

    return () => {
      mediaQuery?.removeEventListener("change", onSystemColorSchemeChange);
      window.removeEventListener(DESKTOP_APPEARANCE_EVENT, onShellAppearance);
      detachStorageTheme();
      stopAttention();
      detachLocale();
      window.removeEventListener(CLOSE_TAB_EVENT, onCloseTab);
      window.removeEventListener(GO_TO_FILE_EVENT, onGoToFile);
      window.removeEventListener("keydown", onTabCycle);
      detachFusion();
      detachRouter();
      stopManagementPoll();
    };
  }, []);

  return (
    <>
      <DesktopAppShell
        renderSessionWorkspace={({ computerKey, sessionId }) => (
          // Attachments, send state and scroll position belong to one session: without the key
          // React reuses the instance and the next session inherits (and sends) them.
          <SessionWorkspace
            key={`${computerKey}:${sessionId}`}
            computerKey={computerKey}
            sessionId={sessionId}
          />
        )}
        renderNewSessionWorkspace={({ computerKey, initialCwd }) => (
          <NewSessionWorkspace
            computerKey={computerKey}
            initialCwd={initialCwd}
          />
        )}
        renderSessionHeaderActions={({ computerKey, sessionId }) => (
          <SessionHeaderActions
            computerKey={computerKey}
            sessionId={sessionId}
          />
        )}
        renderInspector={({ computerKey, sessionId, cwd, visible }) => (
          <InspectorWorkbench
            computerKey={computerKey}
            sessionId={sessionId}
            cwd={cwd}
            visible={visible}
          />
        )}
        renderBottomTerminal={({ computerKey, sessionId, cwd }) => (
          <BottomTerminalDock
            computerKey={computerKey}
            sessionId={sessionId}
            cwd={cwd}
          />
        )}
        renderStandaloneTool={({ mode, computerKey }) => (
          <StandaloneToolWorkspace mode={mode} computerKey={computerKey} />
        )}
        renderFusionWorkspace={({ computerKey }) => (
          <FusionWorkspace computerKey={computerKey} />
        )}
        renderRemoteScreenWorkspace={({ computerKey }) => (
          <RemoteScreenWorkspace computerKey={computerKey} />
        )}
        renderFusionStatusBadge={({ computerKey, onClick }) => (
          <FusionStatusBadge computerKey={computerKey} onClick={onClick} />
        )}
        renderFusionQuickTrigger={({ computerKey, compact }) => (
          <FusionQuickTrigger computerKey={computerKey} compact={compact} />
        )}
        onOpenLocalPairingQr={() => setLocalPairQrOpen(true)}
      />

      {/* Non-unmounting Top-Layer System, Account Sign-In & Pairing Modals */}
      <ErrorBoundary>
        <SystemHostModal />
      </ErrorBoundary>
      <ErrorBoundary>
        <SignInPairModal
          open={connectModalOpen}
          initialTab={connectModalTab}
          onOpenChange={(open) => setConnectModalOpen(open)}
        />
      </ErrorBoundary>
      <ErrorBoundary>
        <LocalPairingQrDialog
          open={localPairQrOpen}
          onOpenChange={setLocalPairQrOpen}
        />
      </ErrorBoundary>

      <ToastHost />
    </>
  );
}

export function App() {
  return (
    <I18nProvider>
      <DialogProvider>
        <ErrorBoundary>
          <DesktopWorkspaceRoot />
        </ErrorBoundary>
      </DialogProvider>
    </I18nProvider>
  );
}
