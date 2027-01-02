import { app, BrowserWindow, ClipboardItem, clipboard, dialog, globalShortcut, ipcMain, nativeImage, nativeTheme, powerMonitor, powerSaveBlocker, protocol, screen, shell, type WebContents } from "electron";
import { randomUUID } from "node:crypto";
import { execFile, spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { ClipboardFileRegistry, extractClipboardFilePaths } from "./clipboard-files.js";
import { CommandQueue, type PageCommand } from "./command-queue.js";
import { DesktopError, desktopError, failureReply, type DesktopFailureReply } from "./errors.js";
import type {
  DesktopBoot,
  DesktopClipboardFile,
  DesktopInvokeHandlers,
  DesktopInvokeMethod,
  DesktopInvokeReply,
  DesktopMessageAction,
  MacVirtualMicStatus,
  WindowsElevatedServiceStatus,
  WindowsVirtualDisplayStatus,
} from "./ipc-contract.js";
import { recordChildProcessCrash, recordRendererCrash } from "./crash-log.js";
import { installEditingContextMenu } from "./editing-context-menu.js";
import { FusionController } from "./fusion-controller.js";
import { KeepAwake, normalizeKeepAwakeMode } from "./keep-awake.js";
import { LocalHostWsBridge } from "./local-ws-bridge.js";
import { localizeMainError, normalizeMainLocale, translateMain, type MainKey, type MainLocale } from "./locale.js";
import { Management } from "./management.js";
import { MdnsLanBrowser } from "./mdns-browser.js";
import { native, type NativeModule } from "./native.js";
import { PageVisibility } from "./page-visibility.js";
import { isFatalWindowsNativeScreenError, WindowsNativeScreenManager } from "./windows-native-screen.js";
import { badgeCount } from "./notify.js";
import { installedEditors, isOpenPathApp, openPathPlan } from "./open-path.js";
import { desktopOriginMode, WORKSPACE_SCHEME, WorkspacePolicy } from "./policy.js";
import { normalizePreviewSubPath, RemotePortProxyManager, validatePreviewPort } from "./remote-port-proxy.js";
import { installCliSymlink, launchOptions, resolveScopedUserData, Runtime } from "./runtime.js";
import { SettingsStore } from "./settings-store.js";
import { Summon, summonAction, summonShortcut } from "./summon.js";
import { TrayMenuController } from "./tray-menu.js";
import { UpdaterController } from "./updater-controller.js";
import { restoreWindowBounds } from "./window-bounds.js";
import { applyTaskbarProgress, applyWindowMeta } from "./window-meta.js";
import { SidecarUnavailableError, WorkspaceServer } from "./workspace.js";
import { trace, tracing } from "./launch-trace.js";

trace("main module");

const here = dirname(fileURLToPath(import.meta.url));
const launch = launchOptions(process.argv);
const runtime = new Runtime(app.getAppPath(), launch);
const management = new Management(runtime);
const server = new WorkspaceServer(runtime);
const settings = new SettingsStore(() => app.getPath("userData"));
const keepAwake = new KeepAwake(powerSaveBlocker);
const clipboardFiles = new ClipboardFileRegistry();

let locale: MainLocale = "zh";
const t = (key: MainKey, params?: Record<string, string | number>) => translateMain(locale, key, params);

// A 38 px toolbar: macOS traffic lights sit optically centered in it at { x: 14, y: 11 }.
const TOOLBAR = 38;
const TRAFFIC_LIGHTS = { x: 14, y: 11 };
const MAC = process.platform === "darwin";
const WINDOWS = process.platform === "win32";
/** The page's own ground where the window is not translucent (`--ls-ground` L0). */
const ground = () => (nativeTheme.shouldUseDarkColors ? "#10100f" : "#ebe9e2");
/** Windows draws its caption buttons over the page's 38 px title row (--chrome-h), dimming cleanly when unfocused. */
const overlay = (focused = true) => ({
  color: "#00000000",
  symbolColor: focused
    ? (nativeTheme.shouldUseDarkColors ? "#f2f0ea" : "#1a1918")
    : (nativeTheme.shouldUseDarkColors ? "#98958c" : "#64615b"),
  height: TOOLBAR,
});

let surfaceDark: boolean | undefined;
let surfaceTranslucent: boolean | undefined;
let userRequestedShow = false;
let hideAfterLeaveFullScreen = false;
let boundsTimer: ReturnType<typeof setTimeout> | undefined;
let resumeTimer: ReturnType<typeof setTimeout> | undefined;

let window: BrowserWindow | undefined;
let nativeModule: NativeModule | undefined;
const windowsNativeScreen = new WindowsNativeScreenManager();
let visible = false;
// What the page is told: `visible` drives the native screen views, this also counts a locked or sleeping computer.
const pageVisibility = new PageVisibility((shown) => send("linkshell-desktop-visibility", { visible: shown }));
let systemShortcutCaptured = false;
let menuShortcutsIgnored = false;
let nativeScreenShown = false;
let pageReady = false;
let quitting = false;
let quitConfirmed = false;
let quitStopAll = false;
let workspaceProtocolRegistered = false;

function requestQuitAll(): void {
  quitStopAll = true;
  app.quit();
}

const mdnsBrowser = new MdnsLanBrowser({ log: (line) => console.log(line) });
mdnsBrowser.onChange((hosts) => send("linkshell-desktop-lan-hosts", hosts));

const fusion = new FusionController({
  mac: MAC,
  windows: WINDOWS,
  runtime,
  preload: join(here, "../preload/fusion-hub.cjs"),
  homePath: () => app.getPath("home"),
  appDataPath: () => app.getPath("appData"),
  pageURL: () => server.url,
  isTrusted: (url) => server.policy?.isTrusted(url) ?? false,
  send,
});

const summon = new Summon(globalShortcut, () => {
  const state = window && !window.isDestroyed()
    ? { visible: window.isVisible(), focused: window.isFocused(), minimized: window.isMinimized() }
    : { visible: false, focused: false, minimized: false };
  if (summonAction(state) === "show") { app.focus({ steal: true }); showWindow(); }
  else if (MAC) app.hide();
  else window?.minimize();
});

const trayMenu = new TrayMenuController({
  mac: MAC,
  windows: WINDOWS,
  runtime,
  settings,
  t,
  getLocale: () => locale,
  getHostMode: () => settings.hostMode() ?? "app",
  quitAll: requestQuitAll,
  getWindow: () => window,
  isVisible: () => visible,
  showWindow,
  openWorkspace,
  openManagement,
  checkUpdates: () => { updater.check(); },
  closeTab,
  toggleFullScreen: toggleWindowFullScreen,
  command,
});

const updater = new UpdaterController({
  mac: MAC,
  windows: WINDOWS,
  runtime,
  settings,
  appVersion: () => app.getVersion(),
  userData: () => app.getPath("userData"),
  getLocale: () => locale,
  t,
  getNative: () => nativeModule,
  runHostAction: (name, input) => runManagementAction(name, input),
  send,
  noteUpdate: (name, version) => trayMenu.noteUpdate(name, version),
  getUpdateAvailable: () => trayMenu.getUpdateAvailable(),
  flush,
  flushOrConfirm,
  rememberBounds,
  prepareLocalMediaShutdown,
  quitForUpdate: async () => {
    quitConfirmed = true;
    quitting = true;
    await shutdownForQuit();
    app.quit();
  },
});

const remotePortProxies = new RemotePortProxyManager({
  dispatch: (payload) => {
    if (!pageReady || !window || window.isDestroyed() || !server.policy?.isTrusted(window.webContents.getURL())) return false;
    send("linkshell-desktop-remote-port-req", payload);
    return true;
  },
  cancel: (reqId) => {
    send("linkshell-desktop-remote-port-cancel", { reqId });
  },
});

const localHostWs = new LocalHostWsBridge({
  getEndpoint: () => server.endpoint(),
  sendEvent: (event) => {
    if (!window || window.isDestroyed() || !server.policy?.isTrusted(window.webContents.getURL())) return;
    window.webContents.send("linkshell:local-ws-event", event);
  },
});

// ── App bootstrap & single instance ──────────────────────────────────────────────────────

app.setName("LinkShell");
if (desktopOriginMode() === "custom") {
  protocol.registerSchemesAsPrivileged([
    {
      scheme: WORKSPACE_SCHEME,
      privileges: {
        standard: true,
        secure: true,
        supportFetchAPI: true,
        stream: true,
        // Without it every launch compiles the workspace's scripts (several MB) from scratch.
        codeCache: true,
      },
    },
  ]);
}
// Hidden or behind other windows, Chromium throttles timers: heartbeats would then come late, and a dead link look alive.
app.commandLine.appendSwitch("disable-background-timer-throttling");
app.commandLine.appendSwitch("disable-renderer-backgrounding");
// Never send loopback addresses through manual OS HTTP/SOCKS proxies (local Host RPC also relays through Node IPC).
app.commandLine.appendSwitch("proxy-bypass-list", "127.0.0.1;localhost;[::1]");
// Emit real LAN host ICE candidates inside our privileged local workspace origin instead of hiding
// them behind `.local` mDNS hostnames that frequently time out on Windows and force LAN sessions through srflx/TURN.
app.commandLine.appendSwitch("disable-features", "WebRtcHideLocalIpsWithMdns");
app.commandLine.appendSwitch("webrtc-max-cpu-consumption-percentage", "100");
const forcedLanguage = ({ zh: "zh-CN", en: "en-US", ja: "ja" } as Record<string, string>)[process.env.LINKSHELL_LOCALE ?? ""];
if (forcedLanguage) app.commandLine.appendSwitch("lang", forcedLanguage);

const scopedUserData = resolveScopedUserData(app.getPath("userData"), runtime, process.argv, process.env);
if (scopedUserData !== app.getPath("userData")) {
  app.setPath("userData", scopedUserData);
}

if (!app.requestSingleInstanceLock({ scope: runtime.scope })) {
  app.exit(0); // A losing launcher must never run the primary's service shutdown.
} else {
  app.on("second-instance", (_event, argv) => {
    const opts = launchOptions(argv);
    if (quitting || opts.hidden) return;
    if (opts.checkUpdates) { openManagement("updates"); updater.check(); }
    if (opts.fusionConnect) {
      command({ command: "fusion", computerKey: opts.fusionConnect, launchBundle: opts.fusionLaunch });
      if (!opts.fusionLaunch) { app.focus({ steal: true }); showWindow(); }
      return;
    }
    app.focus({ steal: true });
    showWindow();
  });
  app.on("child-process-gone", (_event, details) => {
    recordChildProcessCrash(runtime.home, details, { version: app.getVersion() });
  });
  // The sidecar takes longer to start than Electron and the window together: it starts first.
  server.prestart();
  trace("sidecar spawn");
  void app.whenReady().then(ready);
}

// ── Window surface, fullscreen, visibility & lifecycle ───────────────────────────────────

function applyAppearance() {
  const value = settings.appearance();
  nativeTheme.themeSource = value;
  send("linkshell-desktop-appearance", { appearance: value });
  updateWindowSurface(true);
}

let activeNativeScreenId: string | undefined;
let nativeScreenHideTimer: ReturnType<typeof setTimeout> | undefined;
let lastReportedDisplayFps: number | undefined;
let lanBackgroundActive = false;
let lanDiscoveryLeases = 0;

function currentWindowDisplayFps(): number | undefined {
  try {
    const display = window && !window.isDestroyed()
      ? screen.getDisplayMatching(window.getBounds())
      : screen.getPrimaryDisplay();
    const freq = display?.displayFrequency;
    if (typeof freq === "number" && Number.isFinite(freq) && freq > 0) {
      return Math.round(freq);
    }
  } catch {
    // Display refresh rate unavailable on headless or early-boot environments.
  }
  return undefined;
}

function syncWindowDisplayFps(force = false): void {
  const next = currentWindowDisplayFps();
  if (next === undefined) return;
  if (!force && next === lastReportedDisplayFps) return;
  lastReportedDisplayFps = next;
  send("linkshell-desktop-display", { displayFps: next });
}

function syncWindowsNativeScreenScale(): void {
  if (!WINDOWS || !window || window.isDestroyed() || !windowsNativeScreen.currentId) return;
  try {
    const zoom = window.webContents.getZoomFactor();
    const displayScale = screen.getDisplayMatching(window.getBounds()).scaleFactor || 1;
    windowsNativeScreen.updateScaleFactor(zoom * displayScale);
  } catch {
    // Ignore transient display lookup errors during monitor hot-plug.
  }
}

function stopLanDiscoveryIfUnused(): Promise<void> {
  if (lanBackgroundActive || lanDiscoveryLeases > 0) return Promise.resolve();
  return mdnsBrowser.stop();
}

function stopAllLanDiscovery(): Promise<void> {
  lanBackgroundActive = false;
  lanDiscoveryLeases = 0;
  return mdnsBrowser.stop();
}

function setNativeScreenShown(value: boolean) {
  if (value) {
    if (nativeScreenHideTimer) {
      clearTimeout(nativeScreenHideTimer);
      nativeScreenHideTimer = undefined;
    }
    if (nativeScreenShown) return;
    nativeScreenShown = true;
    updateWindowSurface();
    return;
  }
  if (!nativeScreenShown) return;
  // Switching computers stops screen A right before starting screen B; briefly debounce vibrancy
  // restoration so AppKit does not thrash NSVisualEffectView while replacing the Metal subview.
  if (nativeScreenHideTimer) return;
  nativeScreenHideTimer = setTimeout(() => {
    nativeScreenHideTimer = undefined;
    if (activeNativeScreenId) return;
    if (!nativeScreenShown) return;
    nativeScreenShown = false;
    updateWindowSurface();
  }, 60);
}

/** Vibrancy only while it is worth it: below 4K, non-opaque, not fullscreen, and no native screen view.
 * AppKit's `visualEffectState: "followWindow"` handles inactive dimming smoothly without tearing down vibrancy on blur. */
function updateWindowSurface(force: unknown = false) {
  if (!window || window.isDestroyed()) return;
  const forceSync = force === true;
  const dark = nativeTheme.shouldUseDarkColors;
  if (!MAC) {
    if (dark !== surfaceDark) {
      surfaceDark = dark;
      window.setBackgroundColor(ground());
      if (WINDOWS) window.setTitleBarOverlay(overlay(window.isFocused()));
    }
    if (forceSync || surfaceTranslucent !== false) {
      surfaceTranslucent = false;
      send("linkshell-desktop-surface", { translucent: false });
    }
    return;
  }
  const bounds = window.getBounds();
  const display = screen.getDisplayMatching(bounds);
  const physical = bounds.width * display.scaleFactor * bounds.height * display.scaleFactor;
  const translucent = physical < 3840 * 2160 && !settings.opaqueWindow() && !nativeScreenShown && !isWindowFullScreen();
  const surfaceChanged = translucent !== surfaceTranslucent;
  const groundChanged = !translucent && dark !== surfaceDark;
  if (forceSync || surfaceChanged || groundChanged) {
    surfaceTranslucent = translucent;
    surfaceDark = dark;
    window.setVibrancy(translucent ? "sidebar" : null);
    window.setBackgroundColor(translucent ? "#00000000" : ground());
    send("linkshell-desktop-surface", { translucent });
  }
}

function send(name: string, detail: unknown) {
  if (!window || window.isDestroyed() || !server.policy?.isTrusted(window.webContents.getURL())) return;
  window.webContents.send("linkshell:event", name, detail);
}

function setSystemShortcutCaptureEnabled(enabled: boolean): boolean {
  if (enabled && MAC && nativeModule) {
    const active = Boolean(nativeModule.setSystemShortcutCapture(true));
    systemShortcutCaptured = active;
    return active;
  }
  nativeModule?.setSystemShortcutCapture(false);
  const changed = systemShortcutCaptured;
  systemShortcutCaptured = false;
  if (changed) send("linkshell-desktop-shortcut-capture", { captured: false });
  return false;
}

function resetSystemShortcutCapture(): void {
  if (systemShortcutCaptured) setSystemShortcutCaptureEnabled(false);
  else nativeModule?.setSystemShortcutCapture(false);
}

let wantedFullScreen: boolean | undefined;
let wantedImmersiveFullScreen = false;
/** True only when Remote Screen explicitly asked for fullscreen (never set by OS green button / Ctrl+Cmd+F). */
let wantedScreenFullScreen = false;
/** True when Remote Screen entered fullscreen while the App was already in macOS native fullscreen. */
let screenFullScreenInsideAppFullScreen = false;
let fullScreenMoving = false;
let preSimpleFullScreenBounds: Electron.Rectangle | undefined;
let fullScreenAsked = false;
let fullScreenRetry: ReturnType<typeof setTimeout> | undefined;

function isSimpleFullScreen(): boolean {
  return MAC && !!window && !window.isDestroyed() && window.isSimpleFullScreen();
}
function isWindowFullScreen(): boolean {
  return !!window && !window.isDestroyed() && (window.isFullScreen() || isSimpleFullScreen());
}
function syncImmersivePresentation() {
  if (!MAC) return;
  const active = isSimpleFullScreen() && visible && !!window && !window.isDestroyed() && window.isFocused() && !window.isFullScreen();
  nativeModule?.setImmersiveFullScreen(active);
}
function reconcileFullScreen() {
  if (!window || window.isDestroyed() || wantedFullScreen === undefined || fullScreenMoving) return;
  const wanted = wantedFullScreen;
  if (MAC && wanted && wantedImmersiveFullScreen && !window.isFullScreen()) {
    clearTimeout(fullScreenRetry);
    if (!window.isSimpleFullScreen()) {
      preSimpleFullScreenBounds = window.getBounds();
      rememberBounds();
      window.setSimpleFullScreen(true);
    }
    syncImmersivePresentation();
    updateWindowSurface();
    send("linkshell-desktop-window", { fullscreen: true });
    send("linkshell-desktop-fullscreen", { fullscreen: true });
    return;
  }
  if (MAC && !wanted && window.isSimpleFullScreen()) {
    clearTimeout(fullScreenRetry);
    wantedImmersiveFullScreen = false;
    const restoreBounds = preSimpleFullScreenBounds;
    preSimpleFullScreenBounds = undefined;
    window.setSimpleFullScreen(false);
    nativeModule?.setImmersiveFullScreen(false);
    const restoreChrome = () => {
      if (!window || window.isDestroyed() || isWindowFullScreen()) return;
      if (restoreBounds) window.setBounds(restoreBounds);
      window.setWindowButtonPosition(TRAFFIC_LIGHTS);
      updateWindowSurface();
    };
    restoreChrome();
    setTimeout(restoreChrome, 60);
    setTimeout(restoreChrome, 320);
    wantedFullScreen = undefined;
    wantedScreenFullScreen = false;
    send("linkshell-desktop-window", { fullscreen: false });
    send("linkshell-desktop-fullscreen", { fullscreen: false });
    return;
  }
  if (window.isFullScreen() === wanted) {
    clearTimeout(fullScreenRetry);
    syncImmersivePresentation();
    if (!wanted || wantedScreenFullScreen) {
      send("linkshell-desktop-fullscreen", { fullscreen: wanted && wantedScreenFullScreen });
    }
    if (!wanted) {
      wantedFullScreen = undefined;
      wantedImmersiveFullScreen = false;
      wantedScreenFullScreen = false;
    }
    return;
  }
  fullScreenMoving = true;
  if (!wanted) {
    fullScreenAsked = true;
    wantedImmersiveFullScreen = false;
    wantedScreenFullScreen = false;
  }
  syncImmersivePresentation();
  window.setFullScreen(wanted);
  clearTimeout(fullScreenRetry);
  fullScreenRetry = setTimeout(() => { fullScreenMoving = false; reconcileFullScreen(); }, 1500);
}

function toggleWindowFullScreen() {
  if (!window || window.isDestroyed()) return;
  if (isSimpleFullScreen() || window.isFullScreen()) {
    screenFullScreenInsideAppFullScreen = false;
    wantedScreenFullScreen = false;
    wantedFullScreen = false;
    wantedImmersiveFullScreen = false;
    reconcileFullScreen();
    return;
  }
  // macOS green button / View -> Full Screen / Ctrl+Cmd+F always toggles standard App native
  // fullscreen (with sidebar & tabs intact), never hijacking into remote-desktop-only kiosk mode.
  wantedFullScreen = true;
  wantedImmersiveFullScreen = false;
  wantedScreenFullScreen = false;
  reconcileFullScreen();
}

function setVisible(value: boolean) {
  visible = value;
  nativeModule?.screenVisible(value);
  if (WINDOWS) windowsNativeScreen.setVisible(value);
  syncImmersivePresentation();
  pageVisibility.setWindowShown(value);
}

function createWindow() {
  const state = restoreWindowBounds(settings.get("window"), screen.getAllDisplays().map((display) => display.workArea), { width: 940, height: 640 }, { width: 1280, height: 820 });
  surfaceDark = nativeTheme.shouldUseDarkColors;
  surfaceTranslucent = undefined;
  const initialOpaque = settings.opaqueWindow();
  window = new BrowserWindow({
    title: "LinkShell",
    width: state.width,
    height: state.height,
    x: state.x,
    y: state.y,
    minWidth: 940,
    minHeight: 640,
    show: false,
    ...(MAC
      ? {
          titleBarStyle: "hiddenInset" as const,
          trafficLightPosition: TRAFFIC_LIGHTS,
          ...(initialOpaque
            ? { backgroundColor: ground() }
            : { vibrancy: "sidebar" as const, visualEffectState: "followWindow" as const, backgroundColor: "#00000000" }),
        }
      : { titleBarStyle: "hidden" as const, titleBarOverlay: overlay(), backgroundColor: ground(), icon: join(app.getAppPath(), "assets/icon.png") }),
    acceptFirstMouse: true,
    fullscreenable: true,
    webPreferences: {
      preload: join(here, "../preload/preload.cjs"),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      webviewTag: false,
      spellcheck: false,
      scrollBounce: true,
      backgroundThrottling: false,
      navigateOnDragDrop: false,
      safeDialogs: true,
    },
  });
  const created = window;
  if (state.maximized) window.maximize();
  window.on("closed", () => {
    if (window === created) window = undefined;
    clearPageReadyTimer();
    clearBoundsTimer();
    clearHungTimer();
    clearTimeout(fullScreenRetry);
    hideAfterLeaveFullScreen = false;
    pageReady = false;
    menuShortcutsIgnored = false;
    resetSystemShortcutCapture();
    nativeModule?.setImmersiveFullScreen(false);
    nativeModule?.screenStop();
    windowsNativeScreen.stop();
    activeNativeScreenId = undefined;
    nativeScreenShown = false;
    localHostWs.closeAll();
    trayMenu.setAttention(undefined);
    void stopAllLanDiscovery();
  });
  const web = window.webContents;
  guard(web);
  window.on("focus", () => {
    if (!created.isDestroyed() && !visible && created.isVisible() && !created.isMinimized()) setVisible(true);
    pageVisibility.userReturned();
    if (WINDOWS && !created.isDestroyed()) {
      created.flashFrame(false);
      created.setTitleBarOverlay(overlay(true));
      windowsNativeScreen.raise();
    }
    syncImmersivePresentation();
    updateWindowSurface();
    send("linkshell-desktop-focus", { focused: true });
    updater.maybeAutoCheck();
  });
  window.on("blur", () => {
    if (WINDOWS && !created.isDestroyed()) {
      created.setTitleBarOverlay(overlay(false));
    }
    syncImmersivePresentation();
    updateWindowSurface();
    send("linkshell-desktop-focus", { focused: false });
    menuShortcutsIgnored = false;
    if (!created.isDestroyed()) created.webContents.setIgnoreMenuShortcuts(false);
    resetSystemShortcutCapture();
  });
  window.on("resize", () => { updateWindowSurface(); syncWindowDisplayFps(); syncWindowsNativeScreenScale(); scheduleRememberBounds(); });
  window.on("resized", () => { updateWindowSurface(); syncWindowDisplayFps(); syncWindowsNativeScreenScale(); });
  window.on("moved", () => { updateWindowSurface(); syncWindowDisplayFps(); syncWindowsNativeScreenScale(); scheduleRememberBounds(); });
  window.on("ready-to-show", () => {
    trace("ready-to-show");
    if (!quitting && (userRequestedShow || (!launch.hidden && !(launch.fusionConnect && launch.fusionLaunch)))) showWindow();
  });
  window.on("show", () => { if (!created.isDestroyed()) setVisible(!created.isMinimized()); });
  window.on("hide", () => { if (!created.isDestroyed() && !created.isVisible()) setVisible(false); });
  window.on("minimize", () => setVisible(false));
  window.on("restore", () => setVisible(true));
  window.on("close", (event) => {
    rememberBounds();
    if (quitConfirmed || created.isDestroyed()) return;
    event.preventDefault();
    if (quitting) return;
    wantedFullScreen = undefined;
    wantedImmersiveFullScreen = false;
    nativeModule?.setImmersiveFullScreen(false);
    if (isSimpleFullScreen()) {
      created.setSimpleFullScreen(false);
      if (preSimpleFullScreenBounds) {
        created.setBounds(preSimpleFullScreenBounds);
        preSimpleFullScreenBounds = undefined;
      }
      if (MAC) created.setWindowButtonPosition(TRAFFIC_LIGHTS);
      send("linkshell-desktop-window", { fullscreen: false });
      send("linkshell-desktop-fullscreen", { fullscreen: false });
      created.hide();
      if (MAC) app.dock?.hide();
    } else if (created.isFullScreen()) {
      hideAfterLeaveFullScreen = true;
      created.setFullScreen(false);
    } else {
      created.hide();
      if (MAC) app.dock?.hide();
    }
  });
  window.on("enter-full-screen", () => {
    fullScreenMoving = false;
    syncImmersivePresentation();
    if (wantedFullScreen === undefined) wantedFullScreen = true;
    send("linkshell-desktop-window", { fullscreen: true });
    reconcileFullScreen();
  });
  window.on("leave-full-screen", () => {
    fullScreenMoving = false;
    wantedImmersiveFullScreen = false;
    wantedScreenFullScreen = false;
    screenFullScreenInsideAppFullScreen = false;
    if (MAC && window && !window.isDestroyed()) window.setWindowButtonPosition(TRAFFIC_LIGHTS);
    syncImmersivePresentation();
    if (wantedFullScreen === true && !fullScreenAsked) wantedFullScreen = false;
    fullScreenAsked = false;
    send("linkshell-desktop-window", { fullscreen: false });
    if (wantedFullScreen !== true) send("linkshell-desktop-fullscreen", { fullscreen: false });
    if (hideAfterLeaveFullScreen) {
      hideAfterLeaveFullScreen = false;
      if (!quitting && window && !window.isDestroyed()) {
        window.hide();
        if (MAC) app.dock?.hide();
      }
      return;
    }
    reconcileFullScreen();
  });
  web.on("did-start-navigation", (details) => {
    if (details.isMainFrame && !details.isSameDocument) {
      clearPageReadyTimer();
      pageReady = false;
      menuShortcutsIgnored = false;
      resetSystemShortcutCapture();
      nativeModule?.screenStop();
      windowsNativeScreen.stop();
      activeNativeScreenId = undefined;
      setNativeScreenShown(false);
      localHostWs.closeAll();
      applyWindowMeta(created, process.platform, { title: "LinkShell", documentEdited: false, representedPath: null });
      applyTaskbarProgress(created, process.platform, { state: "none" });
      trayMenu.setAttention(undefined);
      void stopAllLanDiscovery();
    }
  });
  web.on("did-finish-load", () => {
    trace(`did-finish-load ${web.getURL().slice(0, 40)}`);
    if (!server.policy?.isTrusted(web.getURL())) return;
    pageVisibility.resend();
    applyAppearance();
    lanBackgroundActive = true;
    mdnsBrowser.start();
    const knownLanHosts = mdnsBrowser.getHosts();
    if (knownLanHosts.length > 0) {
      send("linkshell-desktop-lan-hosts", knownLanHosts);
    }
    if (!pageReady) {
      clearPageReadyTimer();
      pageReadyTimer = setTimeout(() => { markPageReady(); }, 2500);
    }
  });
  web.on("render-process-gone", (_event, details) => {
    recordRendererCrash(runtime.home, details, { version: app.getVersion() });
    clearHungTimer();
    clearPageReadyTimer();
    pageReady = false;
    resetSystemShortcutCapture();
    nativeModule?.setImmersiveFullScreen(false);
    nativeModule?.screenStop();
    windowsNativeScreen.stop();
    activeNativeScreenId = undefined;
    nativeScreenShown = false;
    localHostWs.closeAll();
    applyWindowMeta(created, process.platform, { title: "LinkShell", documentEdited: false, representedPath: null });
    applyTaskbarProgress(created, process.platform, { state: "none" });
    trayMenu.setAttention(undefined);
    void stopAllLanDiscovery();
    showProblem(t("problem.gone"));
  });
  web.on("unresponsive", () => {
    if (hungTimer || hungDialog) return;
    hungTimer = setTimeout(() => { hungTimer = undefined; void offerReload(); }, 10_000);
  });
  web.on("responsive", clearHungTimer);
  startServer();
}

function clearBoundsTimer() {
  if (!boundsTimer) return;
  clearTimeout(boundsTimer);
  boundsTimer = undefined;
}
function scheduleRememberBounds() {
  clearBoundsTimer();
  boundsTimer = setTimeout(() => { boundsTimer = undefined; rememberBounds(); }, 500);
}
function rememberBounds() {
  clearBoundsTimer();
  if (!window || window.isDestroyed() || isWindowFullScreen() || window.isMinimized()) return;
  settings.set("window", { ...window.getNormalBounds(), maximized: window.isMaximized() });
  void settings.save();
}

let hungTimer: ReturnType<typeof setTimeout> | undefined;
let hungDialog = false;
function clearHungTimer() { clearTimeout(hungTimer); hungTimer = undefined; }
async function offerReload() {
  if (!window || window.isDestroyed()) return;
  hungDialog = true;
  try {
    const { response } = await dialog.showMessageBox(window, {
      type: "warning", message: t("hung.message"), detail: t("hung.detail"),
      buttons: [t("hung.wait"), t("hung.reload")], defaultId: 0, cancelId: 0,
    });
    if (response !== 1 || !window || window.isDestroyed()) return;
    localHostWs.closeAll();
    remotePortProxies.stopAll();
    await server.stop();
    startServer();
  } finally { hungDialog = false; }
}

function guard(web: WebContents) {
  installEditingContextMenu(web, () => window, () => server.policy?.isTrusted(web.getURL()) ?? false, () => ({
    undo: t("menu.undo"), redo: t("menu.redo"), cut: t("menu.cut"), copy: t("menu.copy"), copyImage: t("menu.copyImage"),
    paste: t("menu.paste"), delete: t("menu.delete"), selectAll: t("menu.selectAll"),
  }));
  web.setWindowOpenHandler(({ url }) => {
    if (WorkspacePolicy.externalURL(url)) void shell.openExternal(url);
    return { action: "deny" };
  });
  web.on("will-navigate", (event, url) => {
    if (server.policy?.isTrusted(url)) return;
    event.preventDefault();
    if (url === "linkshell-retry:" && web.getURL().startsWith("data:")) { void retry(); return; }
    if (WorkspacePolicy.externalURL(url)) void shell.openExternal(url);
  });
  web.on("will-frame-navigate", (details) => {
    if (!details.isMainFrame && !server.policy?.allowsSubframe(details.url)) details.preventDefault();
  });
  web.on("will-redirect", (details) => {
    if (!server.policy?.allowsRedirect(details.url, details.isMainFrame)) details.preventDefault();
  });
  web.session.setPermissionRequestHandler((_contents, permission, callback, details) => {
    const trusted = server.policy?.isTrusted(details.requestingUrl) ?? false;
    callback(trusted && ["clipboard-sanitized-write", "clipboard-read", "media", "fullscreen", "notifications"].includes(permission));
  });
  web.session.on("will-download", (_event, item) => {
    const url = item.getURL();
    if (!server.policy || !(server.policy.isTrusted(url) || server.policy.allowsBlob(url) || url.startsWith("data:"))) { item.cancel(); return; }
    item.setSaveDialogOptions({ title: t("save.title"), buttonLabel: t("save.button"), defaultPath: item.getFilename() });
    item.once("done", (_done, state) => {
      if (state === "interrupted" && window && !window.isDestroyed()) void dialog.showMessageBox(window, { type: "warning", message: t("save.failed"), detail: t("save.failedDetail") });
    });
  });
  if (!MAC) {
    // Windows and Linux remove the Electron application menu, so wire standard zoom & DevTools shortcuts explicitly.
    web.on("before-input-event", (event, input) => {
      if (input.type !== "keyDown" || menuShortcutsIgnored) return;
      const ctrlOnly = input.control && !input.alt && !input.meta;
      if (ctrlOnly && !input.shift) {
        if (input.key === "=" || input.key === "+" || input.code === "Equal" || input.code === "NumpadAdd") {
          web.setZoomLevel(Math.min(5, web.getZoomLevel() + 0.5));
          syncWindowsNativeScreenScale();
          event.preventDefault();
          return;
        }
        if (input.key === "-" || input.key === "_" || input.code === "Minus" || input.code === "NumpadSubtract") {
          web.setZoomLevel(Math.max(-3, web.getZoomLevel() - 0.5));
          syncWindowsNativeScreenScale();
          event.preventDefault();
          return;
        }
        if (input.key === "0" || input.code === "Digit0" || input.code === "Numpad0") {
          web.setZoomLevel(0);
          syncWindowsNativeScreenScale();
          event.preventDefault();
          return;
        }
      }
      if (!app.isPackaged && ((ctrlOnly && input.shift && input.key.toLowerCase() === "i") || input.key === "F12")) {
        web.toggleDevTools();
        event.preventDefault();
      }
    });
  }
}

/** The sidecar starts with the app and usually answers within moments of the window: the spinner is for one that doesn't. */
const LOADING_GRACE_MS = 200;
let loadingTimer: ReturnType<typeof setTimeout> | undefined;

function startServer() {
  if (!window || window.isDestroyed()) return;
  clearTimeout(loadingTimer);
  if (!server.ready) loadingTimer = setTimeout(showLoading, LOADING_GRACE_MS);
  server.start((url) => {
    trace("sidecar ready");
    clearTimeout(loadingTimer);
    if (!window || window.isDestroyed()) return;
    void window.loadURL(url.href).catch((error: Error & { code?: string }) => {
      if (error.code !== "ERR_ABORTED") showProblem(t("problem.open", { message: error.message }));
    });
  }, (failure) => {
    clearTimeout(loadingTimer);
    showProblem(localizeMainError(locale, failure));
  });
}

function showLoading() {
  if (!window || window.isDestroyed()) return;
  const html = `<!doctype html><html lang="${locale}"><meta charset="utf-8"><meta name="color-scheme" content="light dark"><title>LinkShell</title><style>
    :root{color-scheme:light dark;font:13px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;-webkit-font-smoothing:antialiased}
    body{margin:0;height:100vh;display:grid;place-items:center;background:light-dark(#ebe9e2,#10100f);color:light-dark(rgb(26 25 24/.62),rgb(242 240 234/.62));-webkit-app-region:drag;user-select:none}
    main{display:flex;align-items:center;gap:10px;letter-spacing:-.01em}
    .spinner{width:14px;height:14px;border-radius:999px;border:1.5px solid light-dark(rgb(26 25 24/.16),rgb(242 240 234/.2));border-top-color:light-dark(#4c5fd5,#8d9bff);animation:spin 1s linear infinite}
    @keyframes spin{to{transform:rotate(360deg)}}
    @media (prefers-reduced-motion:reduce){.spinner{animation:none;border-color:light-dark(#4c5fd5,#8d9bff)}}
  </style><main><span class="spinner" aria-hidden="true"></span><span>${escapeHtml(t("loading"))}</span></main>`;
  void window.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`).catch(() => undefined);
}

function showProblem(message: string) {
  if (!window || window.isDestroyed()) return;
  const html = `<!doctype html><html lang="${locale}"><meta charset="utf-8"><meta name="color-scheme" content="light dark"><title>LinkShell</title><style>
    :root{color-scheme:light dark;font:14px/1.5 -apple-system,BlinkMacSystemFont,sans-serif;-webkit-font-smoothing:antialiased}
    body{margin:0;height:100vh;display:grid;place-items:center;background:transparent;color:light-dark(#1a1918,#f2f0ea);-webkit-app-region:drag}
    main{max-width:420px;text-align:center;padding:24px}h1{font-size:16px;font-weight:600;margin:0 0 8px}
    p{margin:0 0 20px;color:light-dark(rgb(26 25 24/.7),rgb(242 240 234/.7));overflow-wrap:anywhere}
    button{-webkit-app-region:no-drag;height:32px;padding:0 12px;border-radius:6px;border:0;font:inherit;font-size:13px;font-weight:500;background:light-dark(#4c5fd5,#5263e8);color:#fff}
    button:hover{background:light-dark(#4254c7,#4d5fe0)}
  </style><main><h1>${escapeHtml(t("problem.title"))}</h1><p></p><button>${escapeHtml(t("problem.retry"))}</button></main>
  <script>document.querySelector("p").textContent=${JSON.stringify(message).replace(/</g, "\\u003c").replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029")};document.querySelector("button").onclick=()=>location.href="linkshell-retry:";</script>`;
  void window.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`);
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);
}

async function retry() {
  if (!(await flushOrConfirm(t("flush.reconnect")))) return;
  localHostWs.closeAll();
  remotePortProxies.stopAll();
  await server.stop();
  startServer();
}

function showWindow() {
  userRequestedShow = true;
  hideAfterLeaveFullScreen = false;
  if (!window || window.isDestroyed()) return;
  if (MAC) void app.dock?.show();
  if (window.isMinimized()) window.restore();
  if (MAC) window.webContents.focus();
  window.show();
  window.focus();
  setVisible(true);
}

function cameBack<T>(result: T): T {
  app.focus({ steal: true });
  showWindow();
  return result;
}

function onSystemResume() {
  clearTimeout(resumeTimer);
  resumeTimer = setTimeout(() => {
    resumeTimer = undefined;
    if (quitting) return;
    if (lanBackgroundActive || lanDiscoveryLeases > 0) {
      mdnsBrowser.start();
      mdnsBrowser.refresh();
    }
    send("linkshell-desktop-resume", { at: Date.now() });
    updater.maybeAutoCheck();
  }, 500);
}

const pendingCommands = new CommandQueue();
let pageReadyTimer: ReturnType<typeof setTimeout> | undefined;
function clearPageReadyTimer() {
  if (!pageReadyTimer) return;
  clearTimeout(pageReadyTimer);
  pageReadyTimer = undefined;
}
function markPageReady() {
  clearPageReadyTimer();
  if (!window || window.isDestroyed() || !server.policy?.isTrusted(window.webContents.getURL())) return;
  if (!pageReady) {
    pageReady = true;
    updateWindowSurface(true);
    send("linkshell-desktop-window", { fullscreen: isWindowFullScreen() });
    send("linkshell-desktop-focus", { focused: window.isFocused() });
  }
  for (const queued of pendingCommands.drain()) send("linkshell-desktop-command", queued);
}
function command(detail: PageCommand) {
  if (pageReady) send("linkshell-desktop-command", detail);
  else pendingCommands.push(detail);
}
function openManagement(page?: string) { command({ command: "manage", ...(page ? { page } : {}) }); }
function openWorkspace() { command({ command: "workspace" }); }
function closeTab() {
  if (!window || window.isDestroyed()) return;
  if (pageReady && server.policy?.isTrusted(window.webContents.getURL())) command({ command: "close-tab" });
  else window.close();
}

// ── Sidecar-first management routing (zero child spawns on warm sidecar) ─────────────────

const ACTION_TIMEOUTS: Record<string, number> = {
  startup: 75_000, start: 55_000, stop: 45_000, restart: 65_000, logout: 25_000, "connect-gateway": 60_000,
  "account-refresh": 60_000, "set-gateway": 60_000, "set-password": 45_000, "remove-password": 45_000,
  "prepare-update": 60_000, "recover-update": 60_000, "stop-update-host": 45_000,
  "install-service": 60_000, "uninstall-service": 60_000, "set-host-mode": 60_000,
  takeover: 75_000, pair: 30_000, "pair-qr": 30_000,
};

function syncHostModeFromSnapshot(payload: unknown): void {
  if (!payload || typeof payload !== "object") return;
  const mode = (payload as { hostMode?: unknown }).hostMode;
  if (mode !== "app" && mode !== "service") return;
  if (settings.hostMode() !== mode) {
    settings.setHostMode(mode);
    void settings.save();
  }
  trayMenu.setHostMode(mode);
}

async function withSidecarFallback<T>(viaSidecar: () => Promise<T>, viaCli: () => Promise<T>): Promise<T> {
  try { return await viaSidecar(); }
  catch (error) {
    if (error instanceof SidecarUnavailableError) return viaCli();
    throw error;
  }
}

// An in-flight startup/restart must not bring the Host back after Quit has stopped it.
const pendingActions = new Set<Promise<unknown>>();
function runManagementAction(name: string, input?: unknown): Promise<Record<string, unknown>> {
  if (quitting) return Promise.reject(new Error(t("menu.quit")));
  const task = performManagementAction(name, input).then((result) => {
    syncHostModeFromSnapshot(result);
    return result;
  });
  pendingActions.add(task);
  return task.finally(() => pendingActions.delete(task));
}

async function performManagementAction(name: string, input?: unknown): Promise<Record<string, unknown>> {
  if (!(name in ACTION_TIMEOUTS)) throw desktopError("unsupported", "不支持的操作");
  if (name === "logout") {
    return withSidecarFallback(
      async () => {
        await server.logout();
        return (await server.snapshot({ fresh: true })) ?? management.snapshot();
      },
      () => management.action("logout"),
    );
  }
  return withSidecarFallback(
    () => server.action(name, input, ACTION_TIMEOUTS[name]),
    () => (name === "startup" ? management.startup() : management.action(name, input)),
  );
}

// ── IPC: Native invoke + fire-and-forget shell messages ──────────────────────────────────

ipcMain.on("linkshell:boot", (event) => {
  const nativeViewer = MAC
    ? (nativeModule && runtime.helper ? "metal" : undefined)
    : WINDOWS
      ? (runtime.windowsViewer ? "dxgi" : undefined)
      : undefined;
  const displayFps = currentWindowDisplayFps();
  if (displayFps !== undefined) lastReportedDisplayFps = displayFps;
  event.returnValue = server.policy?.isTrusted(event.senderFrame?.url)
    ? {
        appearance: settings.appearance(),
        visible: pageVisibility.visible,
        platform: process.platform,
        opaqueWindow: settings.opaqueWindow(),
        ...(nativeViewer ? { nativeViewer } : {}),
        ...(displayFps !== undefined ? { displayFps } : {}),
      } satisfies DesktopBoot
    : undefined;
});

function isTrustedBridgeSender(event: Electron.IpcMainEvent): boolean {
  const frame = event.senderFrame;
  return Boolean(
    window &&
    !window.isDestroyed() &&
    event.sender === window.webContents &&
    frame &&
    server.policy?.allowsBridge(frame.url, frame === event.sender.mainFrame),
  );
}

ipcMain.on("linkshell:local-ws-open", (event, id: unknown) => {
  if (!isTrustedBridgeSender(event) || typeof id !== "string") return;
  localHostWs.open(id);
});

ipcMain.on("linkshell:local-ws-send", (event, id: unknown, data: unknown) => {
  if (!isTrustedBridgeSender(event) || typeof id !== "string" || typeof data !== "string") return;
  localHostWs.send(id, data);
});

ipcMain.on("linkshell:local-ws-close", (event, id: unknown, code: unknown, reason: unknown) => {
  if (!isTrustedBridgeSender(event) || typeof id !== "string") return;
  localHostWs.close(
    id,
    typeof code === "number" && Number.isInteger(code) ? code : 1000,
    typeof reason === "string" ? reason : "",
  );
});

ipcMain.on("linkshell:fusion-hub", (event, body: unknown) => {
  if (body && typeof body === "object") fusion.fromHubPage(event.sender, body as Record<string, unknown>);
});

ipcMain.handle("linkshell:invoke", async (event, body: unknown): Promise<DesktopInvokeReply<unknown>> => {
  const frame = event.senderFrame;
  if (!window || window.isDestroyed() || event.sender !== window.webContents || !frame || !server.policy?.allowsBridge(frame.url, frame === event.sender.mainFrame)) {
    return failureReply(desktopError("untrusted", "来源不受信任"));
  }
  const payload = body && typeof body === "object" ? (body as Record<string, unknown>) : {};
  const method = typeof payload.method === "string" ? payload.method : "";
  const params = payload.params && typeof payload.params === "object" ? (payload.params as Record<string, unknown>) : {};
  try {
    return { ok: true, result: await handle(method, params) };
  } catch (failure) {
    return failureReply(failure);
  }
});

ipcMain.on("linkshell:message", (event, body: unknown) => {
  const frame = event.senderFrame;
  if (!window || window.isDestroyed() || event.sender !== window.webContents || !frame || !server.policy?.allowsBridge(frame.url, frame === event.sender.mainFrame)) return;
  if (!body || typeof body !== "object") return;
  const message = body as Record<string, unknown>;
  // A page may post anything, so the fields stay `unknown`. The cast only holds this switch to
  // the contract: a case it does not name, or an action it names with no case, does not compile.
  const action = message.action as DesktopMessageAction;
  switch (action) {
    case "renderer-ready": markPageReady(); return;
    case "appearance":
      if (WorkspacePolicy.validAppearance(message.value)) {
        const changed = settings.get("appearance") !== message.value;
        settings.set("appearance", message.value);
        if (changed) void settings.save();
        applyAppearance();
        if (changed) trayMenu.updateTray();
      }
      return;
    case "external":
      if (typeof message.url === "string" && WorkspacePolicy.externalURL(message.url)) void shell.openExternal(message.url);
      return;
    case "locale": {
      const next = normalizeMainLocale(message.value);
      if (!next || next === locale) return;
      locale = next;
      settings.set("locale", next);
      void settings.save();
      trayMenu.installMenu();
      trayMenu.updateTray();
      return;
    }
    case "hostMode":
      syncHostModeFromSnapshot({ hostMode: message.value });
      return;
    case "closeWindow": window.close(); return;
    case "focusWindow": cameBack(undefined); return;
    case "notify": trayMenu.notify(message); return;
    case "notifyClear": if (typeof message.id === "string") trayMenu.clearNotification(message.id); return;
    case "badge": {
      const count = badgeCount(message.count);
      if (count !== undefined) { try { app.setBadgeCount(count); } catch { /* Unsupported here. */ } }
      return;
    }
    case "setWindowMeta":
      applyWindowMeta(window, process.platform, message);
      return;
    case "setTaskbarProgress":
      applyTaskbarProgress(window, process.platform, message);
      return;
    case "setMenuBarAttention":
      trayMenu.setAttention(message);
      return;
    case "screen": {
      if ((!MAC && !WINDOWS) || typeof message.id !== "string" || !window || window.isDestroyed()) return;
      const screenId = message.id;
      try {
        const zoom = window.webContents.getZoomFactor();
        if (WINDOWS) {
          const displayScale = screen.getDisplayMatching(window.getBounds()).scaleFactor || 1;
          const pixelFactor = zoom * displayScale;
          if (message.type === "start") {
            activeNativeScreenId = screenId;
            windowsNativeScreen.start(
              window.getNativeWindowHandle(),
              runtime.windowsViewer,
              message,
              pixelFactor,
              (detail) => {
                if (detail.type === "error" && isFatalWindowsNativeScreenError(detail) && activeNativeScreenId === screenId) {
                  activeNativeScreenId = undefined;
                  setNativeScreenShown(false);
                }
                send("linkshell-native-screen", detail);
              },
            );
            if (activeNativeScreenId === screenId) {
              windowsNativeScreen.setVisible(visible);
              setNativeScreenShown(true);
            }
          } else {
            windowsNativeScreen.message(message, pixelFactor);
            if (message.type === "stop" && activeNativeScreenId === screenId) {
              activeNativeScreenId = undefined;
              setNativeScreenShown(false);
            }
          }
          return;
        }
        if (!nativeModule || !runtime.helper) throw desktopError("nativeScreenUnavailable", "原生屏幕组件不可用，请重新安装 LinkShell");
        const isFiniteRect = (raw: unknown): raw is Record<string, number> =>
          !!raw && typeof raw === "object" && ["x", "y", "width", "height"].every((key) => {
            const val = (raw as Record<string, unknown>)[key];
            return typeof val === "number" && Number.isFinite(val);
          });
        const scaleRect = (raw: Record<string, number>) => ({
          x: raw.x * zoom, y: raw.y * zoom, width: raw.width * zoom, height: raw.height * zoom,
        });
        const adjusted: Record<string, unknown> = { ...message };
        if (isFiniteRect(message.rect)) adjusted.rect = scaleRect(message.rect);
        if (Array.isArray(message.holes)) {
          adjusted.holes = message.holes.slice(0, 64).filter(isFiniteRect).map((hole) => ({
            ...scaleRect(hole),
            ...(typeof hole.radius === "number" && Number.isFinite(hole.radius) && hole.radius >= 0 ? { radius: hole.radius * zoom } : {}),
          }));
        }
        if ("overlayOpen" in message) adjusted.overlayOpen = Boolean(message.overlayOpen);
        if (message.type === "start") {
          if ("audioMuted" in message) adjusted.audioMuted = Boolean(message.audioMuted);
          if ("systemShortcutCapture" in message) adjusted.systemShortcutCapture = Boolean(message.systemShortcutCapture);
          activeNativeScreenId = screenId;
          nativeModule.screenStart(window.getNativeWindowHandle(), runtime.helper, adjusted, (detail) => {
            if ((detail as { type?: unknown }).type === "error" && activeNativeScreenId === screenId) {
              activeNativeScreenId = undefined;
              setNativeScreenShown(false);
            }
            send("linkshell-native-screen", detail);
          });
          nativeModule.screenVisible(visible);
          setNativeScreenShown(true);
        } else {
          if (message.type === "audio" || message.type === "mute") {
            if ("muted" in message) adjusted.muted = Boolean(message.muted);
            if ("enabled" in message) adjusted.enabled = Boolean(message.enabled);
          } else if (message.type === "liveVoice") {
            adjusted.enabled = Boolean(message.enabled);
            adjusted.mode = message.mode === "ptt" ? "ptt" : "handsfree";
            adjusted.talking = Boolean(message.talking);
          } else if (message.type === "liveBargeIn") {
            const rawReason = message.reason;
            adjusted.reason =
              rawReason === "touch" ||
              rawReason === "pointer" ||
              rawReason === "key" ||
              rawReason === "voice" ||
              rawReason === "speech_end" ||
              rawReason === "emergency_stop"
                ? rawReason
                : "emergency_stop";
            if (typeof message.epoch === "number" && Number.isFinite(message.epoch)) {
              adjusted.epoch = Math.max(0, Math.floor(message.epoch));
            }
          }
          nativeModule.screenMessage(adjusted);
          if (message.type === "stop" && activeNativeScreenId === screenId) {
            activeNativeScreenId = undefined;
            resetSystemShortcutCapture();
            setNativeScreenShown(false);
          }
        }
      } catch (error) {
        if (activeNativeScreenId === screenId) {
          activeNativeScreenId = undefined;
          setNativeScreenShown(false);
        }
        send("linkshell-native-screen", { id: screenId, type: "error", error: error instanceof Error ? error.message : String(error) });
      }
      return;
    }
    case "screenKeys":
      if (typeof message.captured === "boolean") {
        menuShortcutsIgnored = message.captured;
        if (!window.isDestroyed()) window.webContents.setIgnoreMenuShortcuts(message.captured);
      }
      return;
    case "screenFullScreen":
      if (window && !window.isDestroyed() && typeof message.enabled === "boolean") {
        // When the App is already in standard macOS native fullscreen, expand/collapse the remote
        // screen canvas inside that Space without kicking the user out of App fullscreen on exit.
        if (MAC && window.isFullScreen() && !isSimpleFullScreen()) {
          screenFullScreenInsideAppFullScreen = message.enabled;
          wantedScreenFullScreen = message.enabled;
          send("linkshell-desktop-fullscreen", { fullscreen: message.enabled });
          return;
        }
        if (!message.enabled && screenFullScreenInsideAppFullScreen) {
          screenFullScreenInsideAppFullScreen = false;
          wantedScreenFullScreen = false;
          send("linkshell-desktop-fullscreen", { fullscreen: false });
          return;
        }
        screenFullScreenInsideAppFullScreen = false;
        wantedScreenFullScreen = message.enabled;
        wantedFullScreen = message.enabled;
        wantedImmersiveFullScreen = message.enabled && message.immersive === true;
        reconcileFullScreen();
      }
      return;
    case "fusionTunnel": fusion.handleTunnelMessage(message); return;
    case "invoke": return void legacyInvoke(event.sender, message);
    default: return void (action satisfies never);
  }
});

async function legacyInvoke(sender: WebContents, message: Record<string, unknown>) {
  const id = typeof message.id === "string" ? message.id : undefined;
  const method = typeof message.method === "string" ? message.method : "";
  const params = (message.params && typeof message.params === "object" ? message.params : {}) as Record<string, unknown>;
  if (!id) return;
  let result: unknown;
  let failed: DesktopFailureReply | undefined;
  try { result = await handle(method, params); }
  catch (failure) { failed = failureReply(failure); }
  if (!sender.isDestroyed()) send("linkshell-desktop-reply", { id, result, ...(failed ? { error: failed.error, code: failed.code, params: failed.params } : {}) });
}

// One handler per method of the contract (apps/desktop-ui/src/bridge/ipc-contract.d.ts): a method
// added there without a handler here, or a handler answering with another shape, does not compile.
// Parameters come from the page, so they stay `unknown` and each handler checks what it reads.
const invokeHandlers: DesktopInvokeHandlers = {
  async snapshot() {
    const snap = await withSidecarFallback(() => server.request("GET", "/desktop/snapshot", undefined, 10_000), () => management.snapshot());
    syncHostModeFromSnapshot(snap);
    return snap;
  },
  wsTicket: () => server.wsTicket(),
  startup: () => runManagementAction("startup"),
  action: (params) => runManagementAction(String(params.name ?? ""), params.input),
  login: async () => cameBack(await withSidecarFallback(
    async () => { await server.login({ method: "web" }, 350_000); return (await server.snapshot({ fresh: true })) ?? management.snapshot(); },
    () => management.signIn(),
  )),
  loginPassword: (params) => withSidecarFallback(
    async () => {
      await server.login({ method: "password", email: params.email, password: params.password }, 60_000);
      return (await server.snapshot({ fresh: true })) ?? management.snapshot();
    },
    () => management.signInWithPassword(params.email, params.password),
  ),
  async loginOAuth(params) {
    const provider = params.provider;
    return cameBack(await withSidecarFallback(
      async () => {
        if (provider !== "github" && provider !== "google") throw desktopError("unsupportedSignIn", "不支持的登录方式");
        await server.login({ method: provider }, 350_000);
        return (await server.snapshot({ fresh: true })) ?? management.snapshot();
      },
      () => management.signInWithProvider(provider, (url) => send("linkshell-desktop-login", { provider, url })),
    ));
  },
  async cancelLogin() {
    management.cancelSignIn();
    await server.cancelLogin().catch(() => undefined);
    return {};
  },
  usage(params) {
    const days = Number(params.days);
    const agent = String(params.agent ?? "all");
    return withSidecarFallback(
      () => server.action("usage", { days, agent }, 125_000),
      () => management.usage(days, agent),
    );
  },
  log: () => withSidecarFallback(
    () => server.log(),
    async () => ({ text: await management.log(runtime.home), path: join(runtime.home, "host.log") }),
  ),
  revealLog() {
    shell.showItemInFolder(join(runtime.home, "host.log"));
    return {};
  },
  async upgrade() {
    if (runtime.standalone) return updater.install();
    await management.exec(["upgrade"], 240_000).catch(() => { throw desktopError("upgradeFailed", "更新未完成，请在终端运行 linkshell upgrade 查看详情。"); });
    return { message: "更新完成。重新打开 LinkShell 可加载新版界面。", code: "upgraded" };
  },
  about: async () => ({
    version: app.getVersion(), electron: process.versions.electron, standalone: runtime.standalone,
    bundle: runtime.bundle ?? runtime.folder, home: runtime.home, info: await management.standaloneInfo(),
  }),
  async permissions() {
    if (!WINDOWS) {
      const base = nativeModule?.permissions() ?? { recording: false, control: false, unavailable: true };
      const virtualMic = MAC ? await queryMacVirtualMic() : undefined;
      return virtualMic ? { ...base, virtualMic } : base;
    }
    const sharing = !existsSync(screenDisabled());
    const elevatedService = await queryWindowsElevatedService();
    const virtualDisplay = await queryWindowsVirtualDisplay();
    return { recording: sharing, control: sharing, notNeeded: true, sharing, elevatedService, virtualDisplay };
  },
  setScreenSharing(params) {
    if (!WINDOWS) throw desktopError("unsupported", "不支持的操作");
    if (params.enabled === true) rmSync(screenDisabled(), { force: true });
    else { mkdirSync(runtime.home, { recursive: true }); writeFileSync(screenDisabled(), "disabled\n"); }
    return { sharing: params.enabled === true };
  },
  async setElevatedScreenService(params) {
    if (!WINDOWS) throw desktopError("unsupported", "不支持的操作");
    const elevatedService = await setWindowsElevatedService(params.enabled === true);
    return { elevatedService };
  },
  async setVirtualDisplay(params) {
    if (!WINDOWS) throw desktopError("unsupported", "不支持的操作");
    const action = String(params.action ?? "");
    if (action !== "install" && action !== "uninstall" && action !== "enable" && action !== "disable") {
      throw desktopError("unknownVirtualDisplayAction", "未知的虚拟显示器操作");
    }
    const virtualDisplay = await setWindowsVirtualDisplay(action);
    return { virtualDisplay };
  },
  async setVirtualMic(params) {
    if (!MAC) throw desktopError("virtualMicUnsupported", "当前平台暂不支持虚拟麦克风驱动管理");
    const action = String(params.action ?? "");
    if (action !== "install" && action !== "uninstall") {
      throw desktopError("unknownVirtualMicAction", "未知的虚拟麦克风操作");
    }
    const virtualMic = await setMacVirtualMic(action);
    return { virtualMic };
  },
  openSetup: (params) => openSetup(params),
  loginItem: () => nativeModule?.loginItem() ?? { enabled: windowsLoginItem() ?? app.getLoginItemSettings().openAtLogin, approval: false },
  setLoginItem(params) {
    const enabled = params.enabled === true;
    if (nativeModule) { const failed = nativeModule.setLoginItem(enabled); if (failed) throw desktopError("loginItemFailed", `无法修改开机启动：${failed}`, { detail: failed }); }
    else if (WINDOWS) app.setLoginItemSettings({ openAtLogin: enabled, path: process.execPath, args: ["--hidden"], name: "LinkShell" });
    else app.setLoginItemSettings({ openAtLogin: enabled });
    return nativeModule?.loginItem() ?? { enabled: windowsLoginItem() ?? enabled, approval: false };
  },
  openLoginItems() {
    nativeModule?.openLoginItems();
    return {};
  },
  installCommand: async () => ({ path: await installCommand() }),
  async copyCommandPath() {
    if (!runtime.folder) throw desktopError("notWindowsInstall", "当前不是 Windows 安装");
    const path = join(runtime.folder, "linkshell.cmd");
    await clipboard.writeText(path);
    return { path };
  },
  copyImage: (params) => copyImageToClipboard(params),
  readClipboardFiles: () => readOsClipboardFiles(),
  readLocalFileBytes: (params) => params.range
    ? clipboardFiles.readAuthorizedChunk(params.path, params.range)
    : clipboardFiles.readAuthorizedBytes(params.path),
  settings: () => settings.snapshot(),
  async setSetting(params) {
    const key = String(params.key ?? "");
    if (!["opaqueWindow", "autoCheck", "updateChannel", "keepAwake", "notifications", "summonShortcut"].includes(key)) throw desktopError("unknownSetting", "未知设置");
    if (key === "summonShortcut") {
      const accelerator = summonShortcut(params.value, process.platform);
      if (params.value !== accelerator) throw desktopError("unknownSetting", "未知设置");
      if (!summon.apply(accelerator)) throw desktopError("shortcutTaken", "这个快捷键已被其他应用占用");
    }
    if (key === "notifications" && typeof params.value !== "boolean") throw desktopError("invalidNotificationSetting", "无效的通知设置");
    if (key === "updateChannel" && !["stable", "beta"].includes(String(params.value))) throw desktopError("unknownUpdateChannel", "未知更新通道");
    if (key === "updateChannel") updater.assertChannelSwitchAllowed();
    if (key === "keepAwake") {
      if (typeof params.value !== "boolean" && !["smart", "always", "off"].includes(String(params.value))) throw desktopError("invalidKeepAwake", "无效的保持唤醒设置");
      settings.set(key, normalizeKeepAwakeMode(params.value));
    } else {
      settings.set(key, params.value);
    }
    if (key === "updateChannel") updater.beforeChannelSave();
    await settings.save();
    if (key === "opaqueWindow") updateWindowSurface(true);
    if (key === "updateChannel") updater.afterChannelSave(String(params.value));
    return {};
  },
  checkUpdates: () => updater.check(),
  updateStatus: () => updater.status(),
  installUpdate: () => updater.install(),
  contextMenu: (params) => trayMenu.contextMenu(params.items, params.at),
  openPath: (params) => openPath(params),
  editors: () => ({ apps: installedEditors(process.platform, (url) => app.getApplicationNameForProtocol(url), existsSync, app.getPath("home")) }),
  reveal(params) {
    const path = typeof params.path === "string" ? params.path : "";
    if (!isAbsolute(path) || !existsSync(path)) throw desktopError("pathGone", "这个位置已经不在了");
    shell.showItemInFolder(path);
    return {};
  },
  fusionStart: (params) => fusion.start(params),
  fusionState: (params) => fusion.state(params),
  fusionIcons: (params) => fusion.icons(params),
  fusionLaunchApp: (params) => fusion.control(params, "launchApp"),
  fusionQuitApp: (params) => fusion.control(params, "quitApp"),
  fusionStop: (params) => fusion.stop(params),
  openRemotePortExternal: (params) => openRemotePortExternal(params),
  remotePortReply: (params) => remotePortProxies.reply(params),
  setSystemShortcutCapture: (params) => setSystemShortcutCaptureEnabled(params.enabled === true),
  startLanDiscovery(params) {
    if (params.refreshOnly !== true) lanDiscoveryLeases += 1;
    if (lanBackgroundActive || lanDiscoveryLeases > 0) {
      mdnsBrowser.start();
      mdnsBrowser.refresh();
    }
    return mdnsBrowser.getHosts();
  },
  async stopLanDiscovery() {
    lanDiscoveryLeases = Math.max(0, lanDiscoveryLeases - 1);
    await stopLanDiscoveryIfUnused();
    return {};
  },
  getLanHosts: () => mdnsBrowser.getHosts(),
};

async function handle(method: string, params: Record<string, unknown>): Promise<unknown> {
  // `hasOwn`: a name every object answers to ("toString") is still not a method of the contract.
  if (!Object.hasOwn(invokeHandlers, method)) throw desktopError("unsupported", "不支持的操作");
  const reply = invokeHandlers[method as DesktopInvokeMethod](params);
  if (tracing) {
    trace(`invoke ${method}`);
    void Promise.resolve(reply).then((value) => trace(`invoke ${method} done${value && typeof value === "object" && "status" in value ? ` status=${String((value as { status: unknown }).status)}` : ""}`), () => trace(`invoke ${method} failed`));
  }
  return reply;
}

// ── Saving & clean shutdown ──────────────────────────────────────────────────────────────

/** True unless the page says work is still unsaved. A page that doesn't answer (hung, crashed) can't be waited on. */
function flush(): Promise<boolean> {
  return new Promise((resolve) => {
    if (!window || window.isDestroyed() || !server.policy?.isTrusted(window.webContents.getURL())) return resolve(true);
    const nonce = randomUUID();
    const timer = setTimeout(() => { ipcMain.removeListener("linkshell:flushed", done); resolve(true); }, 1_500);
    const done = (event: Electron.IpcMainEvent, answered: unknown, result: unknown) => {
      if (answered !== nonce || event.sender !== window?.webContents) return;
      clearTimeout(timer);
      ipcMain.removeListener("linkshell:flushed", done);
      const value = result as { saved?: boolean; pending?: number } | undefined;
      resolve(value?.saved === true && value.pending === 0);
    };
    ipcMain.on("linkshell:flushed", done);
    window.webContents.send("linkshell:flush", nonce);
  });
}

async function flushOrConfirm(continuing: string): Promise<boolean> {
  if (await flush()) return true;
  const options = {
    type: "warning" as const, message: t("flush.message"), detail: t("flush.detail"),
    buttons: [t("flush.back"), continuing], defaultId: 0, cancelId: 0,
  };
  const liveWin = window && !window.isDestroyed() ? window : undefined;
  if (liveWin) showWindow();
  const { response } = liveWin ? await dialog.showMessageBox(liveWin, options) : await dialog.showMessageBox(options);
  return response === 1;
}

app.on("before-quit", (event) => {
  if (quitConfirmed) { quitting = true; return; }
  event.preventDefault();
  if (quitting) return;
  // Sparkle can send Quit as soon as a same-bundle screen helper exits. Keep
  // the sidecar alive until prepare-update finishes, even on that early Quit.
  if (updater.preparingMacUpdate) {
    trayMenu.stop();
    void updater.preparingMacUpdate.then(() => {
      if (updater.relaunching) app.quit();
      else trayMenu.start();
    });
    return;
  }
  if (updater.relaunching) trayMenu.stop();
  quitting = true;
  const stopAll = quitStopAll;
  quitStopAll = false;
  // Sparkle relaunch already flushed and confirmed before prepare-update tore down media and Host.
  const confirmQuit = updater.relaunching
    ? Promise.resolve(true)
    : flushOrConfirm(t("flush.quit"));
  trace("quit: asked");
  void confirmQuit.then(async (confirmed) => {
    trace(`quit: confirmed=${confirmed}`);
    if (!confirmed) { quitting = false; return; }
    // A Mac app quits when asked, at once. Stopping the background service is the sidecar's job from here: it
    // finishes it after the app is gone. A service that won't stop is taken over by the next launch.
    if (!updater.relaunching) {
      management.cancelSignIn();
      const action = stopAll ? "quit-all" : "quit-host";
      trace("quit: handing the host stop to the sidecar");
      if (!server.handOffQuit(action)) {
        // No sidecar: a detached one-shot CLI does it instead.
        try {
          const child = runtime.spawnCLI(["desktop", "--action", action]);
          child.stdin?.end();
          for (const stream of [child.stdout, child.stderr] as Array<(NodeJS.ReadableStream & { unref?: () => void }) | null>) stream?.unref?.();
          child.unref();
        } catch { /* The next launch takes the service over. */ }
      }
    }
    const bounded = <T>(work: Promise<T>, ms: number) => Promise.race([work.then(() => undefined, () => undefined), new Promise<void>((resolve) => setTimeout(resolve, ms))]);
    await bounded(shutdownForQuit(), 500);
    trace("quit: shut down");
    quitConfirmed = true;
    app.quit();
    // Backstop: nothing may keep the process alive once the user quit.
    setTimeout(() => app.exit(0), 1_000).unref();
  }).catch(() => {
    quitConfirmed = true;
    app.exit(0);
  });
});

async function prepareLocalMediaShutdown(): Promise<void> {
  menuShortcutsIgnored = false;
  resetSystemShortcutCapture();
  nativeModule?.setImmersiveFullScreen(false);
  nativeModule?.screenStop();
  windowsNativeScreen.stop();
  activeNativeScreenId = undefined;
  nativeScreenShown = false;
  fusion.stopAll();
  localHostWs.closeAll();
  remotePortProxies.stopAll();
  await stopAllLanDiscovery().catch(() => undefined);
}

async function shutdownForQuit(): Promise<void> {
  clearTimeout(resumeTimer);
  resumeTimer = undefined;
  clearTimeout(fullScreenRetry);
  fullScreenRetry = undefined;
  clearHungTimer();
  clearPageReadyTimer();
  clearBoundsTimer();
  await prepareLocalMediaShutdown();
  updater.stop();
  trayMenu.stop();
  keepAwake.set(false);
  rememberBounds();
  await Promise.all([settings.save(), server.stop()]);
}

app.on("activate", () => { showWindow(); updater.maybeAutoCheck(); });
app.on("window-all-closed", () => { /* LinkShell stays in the menu bar. */ });
app.on("will-quit", () => { trace("quit: will-quit"); keepAwake.set(false); summon.apply(""); });

// ── Native helpers ───────────────────────────────────────────────────────────────────────

const MAX_COPY_IMAGE_DATA_URL_CHARS = 40 * 1024 * 1024;

async function copyImageToClipboard(params: Record<string, unknown>): Promise<{ ok: true }> {
  const dataUrl = typeof params.dataUrl === "string" ? params.dataUrl : "";
  if (dataUrl) {
    if (dataUrl.length > MAX_COPY_IMAGE_DATA_URL_CHARS || !/^data:image\/(?:png|jpe?g);base64,/i.test(dataUrl)) {
      throw desktopError("imageFormatUnsupported", "图片格式不支持复制");
    }
    const image = nativeImage.createFromDataURL(dataUrl);
    if (image.isEmpty()) throw desktopError("imageUnreadable", "无法读取图片内容");
    const png = image.toPNG();
    await clipboard.write([
      new ClipboardItem({ "image/png": new Blob([new Uint8Array(png)], { type: "image/png" }) }),
    ]);
    return { ok: true };
  }
  const x = typeof params.x === "number" && Number.isFinite(params.x) ? params.x : undefined;
  const y = typeof params.y === "number" && Number.isFinite(params.y) ? params.y : undefined;
  if (x !== undefined && y !== undefined && window && !window.isDestroyed()) {
    const zoom = window.webContents.getZoomFactor();
    window.webContents.copyImageAt(Math.round(x * zoom), Math.round(y * zoom));
    return { ok: true };
  }
  throw desktopError("imageCopyFailed", "无法复制图片");
}

const CONCEALED_CLIPBOARD_FORMATS = [
  "ExcludeClipboardContentFromMonitorProcessing",
  "org.nspasteboard.ConcealedType",
];

const osClipboardMime = (format: string) => `electron application/osclipboard;format="${format}"`;

async function readOsClipboardFiles(): Promise<{ files: DesktopClipboardFile[] }> {
  let item: Electron.ClipboardItem | undefined;
  try {
    item = (await clipboard.read())[0];
  } catch {
    item = undefined;
  }
  for (const format of CONCEALED_CLIPBOARD_FORMATS) {
    if (await clipboard.has(osClipboardMime(format)).catch(() => false)) {
      return { files: [] };
    }
  }
  const legacy = clipboard as unknown as { readBuffer?: (fmt: string) => Buffer };
  const paths = await extractClipboardFilePaths({
    platform: process.platform,
    async readFormat(format: string): Promise<Buffer | undefined> {
      const mime = osClipboardMime(format);
      try {
        if (item && (await clipboard.has(mime).catch(() => false))) {
          const blob = await item.getType(mime);
          if (blob instanceof Blob) {
            const buf = Buffer.from(await blob.arrayBuffer());
            if (buf.length > 0) return buf;
          }
        }
      } catch {
        // Fall through to legacy `clipboard.readBuffer`.
      }
      if (typeof legacy.readBuffer === "function") {
        try {
          const buf = legacy.readBuffer(format);
          if (buf && buf.length > 0) return buf;
        } catch {
          return undefined;
        }
      }
      return undefined;
    },
    async readUriList(): Promise<string | undefined> {
      try {
        if (item && item.types.includes("text/uri-list")) {
          const blob = await item.getType("text/uri-list");
          if (blob instanceof Blob) return await blob.text();
        }
      } catch {
        return undefined;
      }
      return undefined;
    },
  });
  return { files: clipboardFiles.inspectPaths(paths) };
}

async function openPath(params: Record<string, unknown>): Promise<{ ok: boolean }> {
  const path = typeof params.path === "string" ? params.path : "";
  const targetApp = params.app ?? "default";
  if (!isAbsolute(path) || !existsSync(path)) throw desktopError("pathGone", "这个位置已经不在了");
  if (!isOpenPathApp(targetApp)) throw desktopError("unsupportedOpenWith", "不支持的打开方式");
  const line = typeof params.line === "number" && Number.isInteger(params.line) && params.line > 0 ? params.line : undefined;
  const column = typeof params.column === "number" && Number.isInteger(params.column) && params.column > 0 ? params.column : undefined;
  const plan = openPathPlan(process.platform, targetApp, path, { line, column });
  if (plan.kind === "default") {
    const failed = await shell.openPath(path);
    if (failed) throw new Error(failed);
  } else if (plan.kind === "reveal") shell.showItemInFolder(path);
  else if (plan.kind === "url") await shell.openExternal(plan.url);
  else {
    await new Promise<void>((done, fail) => {
      const child = spawn(plan.file, plan.args, { stdio: "ignore", shell: false, windowsHide: true });
      child.once("error", () => fail(desktopError("appNotFound", "没有找到对应的应用")));
      if (MAC) child.once("exit", (code) => (code === 0 ? done() : fail(desktopError("appNotFound", "没有找到对应的应用"))));
      else child.once("spawn", () => { child.unref(); done(); });
    });
  }
  return { ok: true };
}

function openSetup(params?: Record<string, unknown>) {
  if (WINDOWS) throw desktopError("permissionsNotNeeded", "Windows 不需要单独授权屏幕录制和控制");
  const helper = runtime.bundle;
  if (!helper) throw desktopError("setupNeedsBuiltApp", "开发模式下请从 apps/mac 构建的 LinkShell.app 打开权限引导");
  const requested = params?.permission;
  let target: "recording" | "control";
  if (requested === "recording" || requested === "control") target = requested;
  else {
    const current = nativeModule?.permissions();
    target = current && current.recording && !current.control ? "control" : "recording";
  }
  spawn("/usr/bin/open", ["-n", "-a", helper, "--args", "--guide-permission", target], { stdio: "ignore", detached: true }).unref();
  return {};
}

async function openRemotePortExternal(params: Record<string, unknown>): Promise<{ url: string; localPort: number }> {
  const computerKey = typeof params.computerKey === "string" ? params.computerKey.trim() : "";
  const isLocal = !computerKey || computerKey === "desktop:local";
  const forbiddenPort = isLocal && server.policy ? Number(server.policy.sidecarOrigin.port) : undefined;
  const port = validatePreviewPort(params.port, forbiddenPort);
  const safePath = normalizePreviewSubPath(params.path);
  const localPort = isLocal ? port : await remotePortProxies.ensureProxy(computerKey, port);
  const url = `http://127.0.0.1:${localPort}${safePath}`;
  if (params.open !== false) await shell.openExternal(url);
  return { url, localPort };
}

function screenDisabled() { return join(runtime.home, "windows-screen-disabled"); }

const execFileAsync = promisify(execFile);

async function queryMacVirtualMic(): Promise<MacVirtualMicStatus | undefined> {
  if (!MAC || !runtime.helper || !existsSync(runtime.helper)) return undefined;
  try {
    const { stdout } = await execFileAsync(runtime.helper, ["--mic-status"], {
      timeout: 5_000,
      encoding: "utf8",
      env: { ...process.env, LINKSHELL_HOME: runtime.home },
    });
    const parsed = JSON.parse(stdout.trim()) as {
      installed?: boolean;
      bundled?: boolean;
      deviceName?: string;
    };
    return {
      installed: parsed.installed === true,
      bundled: parsed.bundled === true,
      deviceName: typeof parsed.deviceName === "string" && parsed.deviceName ? parsed.deviceName : "LinkShell Microphone",
    };
  } catch {
    return undefined;
  }
}

async function setMacVirtualMic(action: "install" | "uninstall"): Promise<MacVirtualMicStatus> {
  if (!MAC || !runtime.helper || !existsSync(runtime.helper)) {
    throw desktopError("appBundleMissing", "未找到 LinkShell.app，请重新安装或构建桌面版");
  }
  const flag = action === "install" ? "--mic-install" : "--mic-uninstall";
  try {
    const { stdout } = await execFileAsync(runtime.helper, [flag], {
      timeout: 90_000,
      encoding: "utf8",
      env: { ...process.env, LINKSHELL_HOME: runtime.home },
    });
    const parsed = JSON.parse(stdout.trim()) as {
      ok?: boolean;
      installed?: boolean;
      bundled?: boolean;
      deviceName?: string;
      error?: string;
    };
    if (parsed.ok === false) {
      throw parsed.error ? new Error(parsed.error) : macVirtualMicFailure(action);
    }
    return {
      installed: parsed.installed === true,
      bundled: parsed.bundled !== false,
      deviceName: typeof parsed.deviceName === "string" && parsed.deviceName ? parsed.deviceName : "LinkShell Microphone",
    };
  } catch (error) {
    if (error instanceof DesktopError) throw error;
    const err = error as { stdout?: string; stderr?: string; message?: string };
    const out = typeof err.stdout === "string" ? err.stdout.trim() : "";
    if (out.startsWith("{")) {
      try {
        const parsed = JSON.parse(out) as { error?: string };
        if (parsed.error) throw new Error(parsed.error, { cause: error });
      } catch (inner) {
        if (inner instanceof Error && inner.message !== out) throw inner;
      }
    }
    throw err.message ? new Error(err.message, { cause: error }) : macVirtualMicFailure(action, error);
  }
}

function macVirtualMicFailure(action: "install" | "uninstall", cause?: unknown): DesktopError {
  return action === "install"
    ? desktopError("virtualMicInstallFailed", "虚拟麦克风安装失败", undefined, { cause })
    : desktopError("virtualMicUninstallFailed", "虚拟麦克风卸载失败", undefined, { cause });
}

function psSingleQuote(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

/** Formats one argument for Win32 CommandLineToArgvW before handing it to PowerShell Start-Process. */
function quoteWindowsArg(value: string): string {
  if (value.length > 0 && !/[\s"]/.test(value)) return value;
  return `"${value.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, "$1$1")}"`;
}

function buildWindowsRunAsScript(filePath: string, args: string[]): string {
  const commandLine = args.map(quoteWindowsArg).join(" ");
  return `$p = Start-Process -FilePath ${psSingleQuote(filePath)} -ArgumentList ${psSingleQuote(commandLine)} -Verb RunAs -Wait -PassThru -WindowStyle Hidden; if ($null -eq $p) { exit 1 }; exit $p.ExitCode`;
}

async function queryWindowsElevatedService(): Promise<WindowsElevatedServiceStatus | undefined> {
  if (!WINDOWS || !runtime.helper || !existsSync(runtime.helper)) return undefined;
  try {
    const { stdout } = await execFileAsync(runtime.helper, ["--service-status"], {
      windowsHide: true,
      timeout: 5_000,
      encoding: "utf8",
      env: { ...process.env, LINKSHELL_HOME: runtime.home },
    });
    const parsed = JSON.parse(stdout.trim()) as Partial<WindowsElevatedServiceStatus>;
    return {
      installed: parsed.installed === true,
      running: parsed.running === true,
      authorized: parsed.authorized === true,
      outdated: parsed.outdated === true,
    };
  } catch {
    return undefined;
  }
}

async function currentWindowsUserSid(): Promise<string> {
  const { stdout } = await execFileAsync("whoami.exe", ["/user", "/fo", "csv", "/nh"], {
    windowsHide: true,
    timeout: 5_000,
    encoding: "utf8",
  });
  const match = /"(S-1-[0-9-]+)"/.exec(stdout);
  if (!match?.[1]) throw desktopError("windowsSidUnavailable", "无法读取当前 Windows 用户 SID");
  return match[1];
}

async function setWindowsElevatedService(enable: boolean): Promise<WindowsElevatedServiceStatus> {
  const helper = runtime.helper;
  if (!WINDOWS || !helper || !existsSync(helper)) {
    throw desktopError("screenHelperMissing", "未找到 LinkShell.Screen.exe，请重新安装 Windows 桌面版");
  }
  const cleanHome = runtime.home.replace(/[\\]+$/, "");
  const errFile = join(runtime.home, "windows-service-last-error.txt");
  rmSync(errFile, { force: true });
  const helperArgs = enable
    ? ["--install-service", await currentWindowsUserSid(), cleanHome]
    : ["--uninstall-service", cleanHome];
  const script = buildWindowsRunAsScript(helper, helperArgs);
  const encoded = Buffer.from(script, "utf16le").toString("base64");
  try {
    await execFileAsync("powershell.exe", ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-EncodedCommand", encoded], {
      windowsHide: true,
      timeout: 60_000,
      encoding: "utf8",
    });
  } catch (error) {
    let detail = "";
    try {
      if (existsSync(errFile)) detail = readFileSync(errFile, "utf8").trim();
    } catch { /* Ignore unreadable error file. */ }
    if (detail) throw desktopError("elevatedServiceFailed", `系统控制服务操作失败：${detail}`, { detail }, { cause: error });
    const text = error instanceof Error ? `${error.message} ${String((error as { stderr?: string }).stderr ?? "")}` : String(error);
    if (/canceled by the user|被用户取消|1223/i.test(text)) {
      throw desktopError("elevatedServiceCancelled", "已取消管理员授权，未更改系统控制服务", undefined, { cause: error });
    }
    const reason = error instanceof Error ? error.message : String(error);
    throw desktopError("elevatedServiceFailed", `系统控制服务操作失败：${reason}`, { detail: reason }, { cause: error });
  }
  const next = await queryWindowsElevatedService();
  if (!next) throw desktopError("elevatedServiceUnknown", "无法确认系统控制服务状态，请重试");
  if (enable && (!next.installed || !next.running || !next.authorized)) {
    throw desktopError("elevatedServiceNotStarted", "系统控制服务未能启动，请在管理员权限下重试");
  }
  return next;
}

async function queryWindowsVirtualDisplay(): Promise<WindowsVirtualDisplayStatus | undefined> {
  if (!WINDOWS || !runtime.helper || !existsSync(runtime.helper)) return undefined;
  try {
    const { stdout } = await execFileAsync(runtime.helper, ["--vdd-status"], {
      windowsHide: true,
      timeout: 5_000,
      encoding: "utf8",
      env: { ...process.env, LINKSHELL_HOME: runtime.home, ...(runtime.folder ? { LINKSHELL_APP_BUNDLE: runtime.folder } : {}) },
    });
    const parsed = JSON.parse(stdout.trim()) as Partial<WindowsVirtualDisplayStatus>;
    return {
      installed: parsed.installed === true,
      enabled: parsed.enabled === true,
      active: parsed.active === true,
      virtualMonitors: typeof parsed.virtualMonitors === "number" ? parsed.virtualMonitors : 0,
      driverBundled: parsed.driverBundled === true,
    };
  } catch {
    return undefined;
  }
}

async function setWindowsVirtualDisplay(action: "install" | "uninstall" | "enable" | "disable"): Promise<WindowsVirtualDisplayStatus> {
  const helper = runtime.helper;
  if (!WINDOWS || !helper || !existsSync(helper)) {
    throw desktopError("screenHelperMissing", "未找到 LinkShell.Screen.exe，请重新安装 Windows 桌面版");
  }
  const cleanHome = runtime.home.replace(/[\\]+$/, "");
  const errFile = join(runtime.home, "windows-service-last-error.txt");
  rmSync(errFile, { force: true });
  const vddDir = runtime.folder ? join(runtime.folder, "vdd") : join(dirname(helper), "vdd");
  const helperArgs = action === "install"
    ? ["--install-vdd", vddDir, cleanHome]
    : action === "uninstall"
      ? ["--uninstall-vdd", cleanHome]
      : [action === "enable" ? "--enable-vdd" : "--disable-vdd"];
  const script = buildWindowsRunAsScript(helper, helperArgs);
  const encoded = Buffer.from(script, "utf16le").toString("base64");
  try {
    await execFileAsync("powershell.exe", ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-EncodedCommand", encoded], {
      windowsHide: true,
      timeout: 90_000,
      encoding: "utf8",
    });
  } catch (error) {
    let detail = "";
    try {
      if (existsSync(errFile)) detail = readFileSync(errFile, "utf8").trim();
    } catch { /* Ignore unreadable error file. */ }
    if (detail) throw desktopError("virtualDisplayFailed", `虚拟显示器操作失败：${detail}`, { detail }, { cause: error });
    const text = error instanceof Error ? `${error.message} ${String((error as { stderr?: string }).stderr ?? "")}` : String(error);
    if (/canceled by the user|被用户取消|1223/i.test(text)) {
      throw desktopError("virtualDisplayCancelled", "已取消管理员授权，未更改虚拟显示器驱动", undefined, { cause: error });
    }
    const reason = error instanceof Error ? error.message : String(error);
    throw desktopError("virtualDisplayFailed", `虚拟显示器操作失败：${reason}`, { detail: reason }, { cause: error });
  }
  const next = await queryWindowsVirtualDisplay();
  if (!next) throw desktopError("virtualDisplayUnknown", "无法确认虚拟显示器状态，请重试");
  if (action === "install" && !next.installed) {
    throw desktopError("virtualDisplayNotInstalled", "虚拟显示器驱动未能完成安装，请检查系统权限后重试");
  }
  return next;
}

async function installCommand(): Promise<string> {
  if (runtime.folder) {
    const path = join(runtime.folder, "linkshell.cmd");
    throw desktopError("commandInInstallFolder", `可直接使用安装目录中的 ${path}`, { path });
  }
  if (!runtime.standalone || !runtime.bundle) throw desktopError("notStandalone", "当前不是独立 App 安装");
  const link = join(app.getPath("home"), ".local/bin", "linkshell");
  const target = join(runtime.bundle, "Contents/MacOS/linkshell-cli");
  return installCliSymlink(link, target);
}

function windowsLoginItem(): boolean | undefined {
  if (!WINDOWS) return undefined;
  const info = app.getLoginItemSettings({ path: process.execPath, args: ["--hidden"] });
  return info.launchItems?.some((item) => item.name === "LinkShell" && item.enabled) ?? info.openAtLogin;
}

async function ready() {
  trace("app ready");
  await settings.load();
  trace("settings loaded");
  locale = normalizeMainLocale(process.env.LINKSHELL_LOCALE) ?? normalizeMainLocale(settings.get("locale")) ?? (/^ja/i.test(app.getLocale()) ? "ja" : /^zh/i.test(app.getLocale()) ? "zh" : app.getLocale() ? "en" : "zh");
  keepAwake.set("off");
  if (WINDOWS && runtime.standalone && !launch.home && !process.env.LINKSHELL_HOME && settings.get("windowsAutoLaunchInitialized") !== true) {
    try {
      app.setLoginItemSettings({ openAtLogin: true, path: process.execPath, args: ["--hidden"], name: "LinkShell" });
    } catch { /* Non-fatal if Group Policy blocks HKCU Run keys. */ }
    settings.set("windowsAutoLaunchInitialized", true);
    void settings.save();
  }
  nativeTheme.themeSource = settings.appearance();
  nativeModule = native(runtime.bundle, app.getAppPath());
  trace("native loaded");
  if (MAC && !runtime.bundle) {
    const dockIcon = join(app.getAppPath(), "../mac/assets/icon.png");
    if (existsSync(dockIcon)) app.dock?.setIcon(dockIcon);
  }
  if (desktopOriginMode() === "custom" && !workspaceProtocolRegistered) {
    workspaceProtocolRegistered = true;
    protocol.handle(WORKSPACE_SCHEME, (request) => server.handleProtocolRequest(request));
  }
  // The window first: the menu bar item and the shortcut are not what the first page waits for.
  createWindow();
  trace("window created");
  trayMenu.start();
  // Taken since it was picked: the setting stays, and the settings page offers another.
  summon.apply(summonShortcut(settings.get("summonShortcut"), process.platform));
  trace("tray + shortcut");
  screen.on("display-metrics-changed", () => {
    updateWindowSurface();
    syncWindowDisplayFps();
    syncWindowsNativeScreenScale();
  });
  nativeTheme.on("updated", updateWindowSurface);
  powerMonitor.on("resume", onSystemResume);
  powerMonitor.on("unlock-screen", onSystemResume);
  powerMonitor.on("suspend", () => pageVisibility.setSuspended(true));
  powerMonitor.on("resume", () => pageVisibility.setSuspended(false));
  powerMonitor.on("lock-screen", () => pageVisibility.setLocked(true));
  powerMonitor.on("unlock-screen", () => pageVisibility.setLocked(false));
  updater.start(launch.checkUpdates);
  if (launch.checkUpdates) { openManagement("updates"); updater.check(); }
  if (launch.fusionConnect) command({ command: "fusion", computerKey: launch.fusionConnect, launchBundle: launch.fusionLaunch });
}
