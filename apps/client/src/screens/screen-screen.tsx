import { nativeStatusBar } from "@/lib/native-status-bar";
import * as Clipboard from "expo-clipboard";
import { useKeepAwake } from "expo-keep-awake";
import { router, Stack, useIsFocused, useNavigation, type NativeStackNavigationProp } from "expo-router";
import { useHeaderHeight, type ParamListBase } from "expo-router/react-navigation";
import { StatusBar } from "expo-status-bar";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Alert, AppState, BackHandler, Platform, ScrollView, View } from "react-native";
import type { ScreenLockState } from "@linkshell/wire";
import { Text } from "@/components/fixed-text";
import { useAppWindowDimensions as useWindowDimensions } from "@/lib/window-dimensions";
import { useKeyboardState, useReanimatedKeyboardAnimation } from "react-native-keyboard-controller";
import { useAnimatedStyle } from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { clearOrientationRequest, LayoutProbe, requestLandscape } from "../../modules/link-layout";
import { useLayoutGeometry } from "@/lib/use-layout-geometry";
import { safeContentInsets } from "@/lib/adaptive-insets";
import { Button } from "@/components/button";
import { hasHostFeature, isLiveSessionActive } from "@linkshell/client-core";
import { HeaderActions, type HeaderAction } from "@/components/header-actions";
import { DesktopUnlockBanner } from "@/components/desktop-unlock-banner";
import { Icon } from "@/components/icon";
import { LiveHud, shouldShowLiveEntry } from "@/components/live-hud";
import { useActions, useClient, useConnection, useConnectionStatus } from "@/lib/client";
import { computerDisplayName, useComputerNames } from "@/lib/computer-names";
import {
  consumeDesktopJustUnlocked,
  detectDeviceAuthKind,
  unlockAndReadDesktopPassword,
  useDesktopUnlockStore,
  type DeviceAuthKind,
} from "@/lib/desktop-unlock";
import {
  describeLockUnavailableReason,
  deviceAuthKindLabel,
  resolveDesktopUnlockPollInterval,
  shouldAutoPromptDesktopUnlock,
} from "@/lib/desktop-unlock-policy";
import { useDiveAccess } from "@/lib/dive-access";
import { SCREEN_IDLE, screenFailureText, useScreenSession, type ScreenPageMessage, type ScreenPresentation, type ScreenViewport } from "@/lib/screen-session";
import { formatScreenConnectionPath } from "@/lib/screen-playback";
import { haptics } from "@/lib/haptics";
import { useLocale } from "@/lib/locale";
import { type ScreenMode, loadScreenShortcuts, saveScreenShortcuts, screenShortcuts } from "@/lib/settings";
import { type } from "@/theme/type";

/**
 * Guarantees the native header bar (including iOS 26 Liquid Glass back pill) is never covered
 * by the persistent screen overlay even when `useHeaderHeight()` momentarily reports 0.
 */
function resolveScreenHeaderInset(params: { fullscreen: boolean; headerHeight: number; safeTop: number }): number {
  if (params.fullscreen) return 0;
  return Math.max(params.headerHeight, params.safeTop + 56);
}

/**
 * Keep swipe-back enabled while connecting or before the live screen is shown, even when the
 * user's persisted control mode is trackpad or direct touch.
 */
function screenGestureEnabled(params: { fullscreen: boolean; pictureReady: boolean; mode: ScreenMode }): boolean {
  return !params.fullscreen && (!params.pictureReady || params.mode === "view");
}

/**
 * The app bundles the viewer's gestures and toolbar. The computer supplies
 * the screen stream through the encrypted connection. This screen gives the viewer
 * what a page can't take: the whole display, its orientation, room above the
 * keyboard and word of whether it is up, the phone's clipboard, and a place to
 * keep the user's own shortcuts.
 */
export function ScreenScreen() {
  const { computer, link } = useConnection();
  const actions = useActions();
  const linkStatus = useConnectionStatus();
  const machine = useClient((state) => state.machine);
  // Only what this page acts on: the transcript changes with every Dive line, and the HUD reads it itself.
  const liveState = useClient((state) => state.live.state);
  const liveId = useClient((state) => state.live.liveId);
  const liveError = useClient((state) => state.live.error);
  const liveHasMemory = useClient((state) => !!state.live.memory);
  const liveProfiles = useClient((state) => state.live.profiles);
  const liveDefaultProfileId = useClient((state) => state.live.defaultProfileId);
  const liveSupported = hasHostFeature(machine, "live");
  const screenUnlockSupported = hasHostFeature(machine, "screenUnlock");
  const liveActive = isLiveSessionActive({ state: liveState, liveId });
  const names = useComputerNames((state) => state.names);
  const computerName = computerDisplayName(computer, names);
  const desktopUnlockMeta = useDesktopUnlockStore((state) => state.entries[computer.key]);
  const desktopUnlockConfigured = Boolean(desktopUnlockMeta?.configured);
  const desktopUnlockAutoPrompt = desktopUnlockMeta ? desktopUnlockMeta.autoPrompt : true;
  const [appForeground, setAppForeground] = useState(AppState.currentState !== "background");
  const [deviceAuthKind, setDeviceAuthKind] = useState<DeviceAuthKind>("none");
  const [osLockState, setOsLockState] = useState<ScreenLockState | null>(null);
  const [unlockingDesktop, setUnlockingDesktop] = useState(false);
  const [justUnlockedDesktop, setJustUnlockedDesktop] = useState(false);
  const [desktopUnlockError, setDesktopUnlockError] = useState<string | null>(null);
  const [dismissedLockBanner, setDismissedLockBanner] = useState(false);
  const promptedForLockEpisodeRef = useRef(false);
  const unlockingDesktopRef = useRef(false);
  const prevOsLockedRef = useRef(false);
  const justUnlockedTimerRef = useRef<ReturnType<typeof setTimeout>>(undefined);
  const diveAccess = useDiveAccess();
  const { t, pick, locale } = useLocale();
  const {
    viewer,
    failure,
    pictureReady,
    display,
    mode,
    playback,
    nativePath,
    videoPath,
    audio,
    audioAvailable,
    match,
    canMatch,
    attach,
    detach,
    present: publishPresentation,
    inject,
    focus,
    selectDisplay,
    toggleAudio,
    liveVoiceMode,
    liveTalking,
    setLiveVoiceMode,
    setLiveTalking,
    triggerLiveBargeIn,
    triggerLiveSpeechEnd,
    retry,
    cancel,
  } = useScreenSession();
  const showLiveEntry = shouldShowLiveEntry({ supported: liveSupported, hasViewer: Boolean(viewer), failed: Boolean(failure) });
  const liveStartingRef = useRef(false);
  const lastLiveErrorKeyRef = useRef<string | null>(null);
  const owner = useRef({}).current;
  const focusGeneration = useRef(0);
  const routeActive = useRef(false);
  const transitioning = useRef(false);
  const anchor = useRef<View>(null);
  const navigation = useNavigation<NativeStackNavigationProp<ParamListBase>>();
  const focused = useIsFocused();
  const [viewport, setViewport] = useState<ScreenViewport | null>(null);
  const headerHeight = useHeaderHeight();
  const safeArea = useSafeAreaInsets();
  const geometry = useLayoutGeometry();
  const layout = geometry.metrics;
  const insets = safeContentInsets(layout, safeArea);
  const [shortcuts, setShortcuts] = useState(loadScreenShortcuts);
  const relayOnly = playback === "relay";
  const measureAnchor = useCallback(() => {
    if (!routeActive.current || transitioning.current) return;
    const generationAtMeasure = focusGeneration.current;
    anchor.current?.measureInWindow((x, y, width, height) => {
      if (!routeActive.current || transitioning.current || focusGeneration.current !== generationAtMeasure) return;
      if (width <= 0 || height <= 0 || Math.abs(x) >= width) return;
      setViewport((previous) => previous?.x === x && previous.y === y && previous.width === width && previous.height === height ? previous : { x, y, width, height });
    });
  }, []);
  const window = useWindowDimensions();
  const landscape = window.width > window.height;
  // A wide window needs no rotation lock. Respect an explicit exit until it goes portrait again.
  const [lockedFull, setLockedFull] = useState(false);
  const [exitedLandscape, setExitedLandscape] = useState(false);
  useEffect(() => {
    if (!landscape || !focused) setExitedLandscape(false);
  }, [landscape, focused]);
  const canPresent = !failure && (linkStatus === "online" || linkStatus === "connecting");
  const fullscreen = canPresent && (lockedFull || (landscape && !exitedLandscape));
  const fullscreenRef = useRef(fullscreen);
  fullscreenRef.current = fullscreen;
  const topInset = resolveScreenHeaderInset({ fullscreen, headerHeight, safeTop: insets.top });
  const clipInsets = useMemo(() => ({
    top: topInset,
    left: fullscreen ? 0 : insets.left,
    right: fullscreen ? 0 : insets.right,
  }), [fullscreen, topInset, insets.left, insets.right]);
  const exitScreen = useCallback(() => {
    cancel();
    if (router.canGoBack()) router.back();
    else router.replace("/");
  }, [cancel]);
  const present = useCallback((full: boolean) => {
    inject(owner, `window.linkshellPresent && window.linkshellPresent(${full}); true;`);
    setLockedFull(full);
    setExitedLandscape(!full);
    if (full) void requestLandscape().catch((error: unknown) => console.warn("[screen] landscape request failed", error));
    else void clearOrientationRequest().catch(() => {});
  }, [inject, owner]);

  const toggleLive = useCallback(() => {
    haptics.medium();
    if (liveActive) {
      liveStartingRef.current = false;
      triggerLiveBargeIn();
      setLiveTalking(false);
      void actions.liveStop().catch(() => {});
    } else {
      if (diveAccess.status === "pro_required") {
        Alert.alert(
          pick({ zh: "Pro 会员专属功能", en: "Pro members only", ja: "Pro メンバー限定" }),
          pick({ zh: "LinkShell Dive 面向 LinkShell Pro 会员开放（需填写您自己的 Gemini API Key）。请在电脑端管理会员后使用。", en: "LinkShell Dive is for LinkShell Pro members (with your own Gemini API key). Manage your membership on the computer, then try again.", ja: "LinkShell Dive は LinkShell Pro メンバー向けです（ご自身の Gemini API Key が必要）。メンバーシップはコンピュータ側で管理してください。" }),
        );
        return;
      }
      if (diveAccess.status === "sign_in_required") {
        Alert.alert(pick({ zh: "请先登录账号", en: "Sign in first", ja: "先にログインしてください" }), pick({ zh: "使用 LinkShell Dive 需要登录 LinkShell Pro 会员账号。", en: "LinkShell Dive needs a signed-in LinkShell Pro account.", ja: "LinkShell Dive を使うには LinkShell Pro アカウントでのログインが必要です。" }), [
          { text: t("common.cancel"), style: "cancel" },
          { text: pick({ zh: "去登录", en: "Sign In", ja: "ログイン" }), onPress: () => router.push("/account") },
        ]);
        return;
      }
      const activeProfile =
        liveProfiles.find((p) => p.id === (liveDefaultProfileId ?? liveProfiles[0]?.id)) ?? liveProfiles[0];
      if (activeProfile && !activeProfile.configured) {
        Alert.alert(
          pick({ zh: "需要填写 Gemini API Key", en: "Gemini API key needed", ja: "Gemini API Key が必要です" }),
          pick({ zh: "LinkShell Dive 由您自己的 Gemini API Key 驱动，密钥仅保存在您的 Mac 钥匙串中。", en: "LinkShell Dive runs on your own Gemini API key, kept only in your Mac's Keychain.", ja: "LinkShell Dive はご自身の Gemini API Key で動作します。キーは Mac のキーチェーンにのみ保存されます。" }),
          [
            { text: t("common.cancel"), style: "cancel" },
            { text: pick({ zh: "前往 Dive 设置", en: "Dive Settings", ja: "Dive 設定" }), onPress: () => router.push("/dive-settings") },
          ],
        );
        return;
      }
      if (liveStartingRef.current) return;
      liveStartingRef.current = true;
      void actions
        .liveStart({
          ...(display !== null ? { display: String(display) } : {}),
          mode: "copilot",
          voiceEnabled: true,
          voiceMode: liveVoiceMode,
          nativeAudioChannel: playback === "native",
        })
        .catch((err: unknown) => {
          const msg = err instanceof Error ? err.message : String(err);
          if (/api\s*key|live\.secret\.set|未配置.*(?:密钥|key)/i.test(msg)) {
            Alert.alert(
              pick({ zh: "需要填写 Gemini API Key", en: "Gemini API key needed", ja: "Gemini API Key が必要です" }),
              pick({ zh: "请先在 Dive 设置中填入您自己的 Gemini API Key（保存在您的电脑钥匙串中）。", en: "Enter your own Gemini API key in Dive settings first (it's kept in your computer's Keychain).", ja: "先に Dive 設定でご自身の Gemini API Key を入力してください（コンピュータのキーチェーンに保存されます）。" }),
              [
                { text: t("common.cancel"), style: "cancel" },
                { text: pick({ zh: "前往 Dive 设置", en: "Dive Settings", ja: "Dive 設定" }), onPress: () => router.push("/dive-settings") },
              ],
            );
          } else {
            Alert.alert(pick({ zh: "Dive 启动失败", en: "Dive failed to start", ja: "Dive を開始できませんでした" }), msg);
          }
        })
        .finally(() => {
          liveStartingRef.current = false;
        });
    }
  }, [liveActive, liveProfiles, liveDefaultProfileId, diveAccess.status, triggerLiveBargeIn, setLiveTalking, actions, display, liveVoiceMode, playback, t, pick]);

  useEffect(() => {
    inject(
      owner,
      `window.linkshellLiveState && window.linkshellLiveState(${JSON.stringify({ supported: showLiveEntry, active: liveActive })}); true;`,
    );
  }, [inject, owner, showLiveEntry, liveActive]);

  useEffect(() => {
    if (focused && canPresent) return;
    setLockedFull(false);
    void clearOrientationRequest().catch(() => {});
  }, [focused, canPresent]);

  // Sync any already-running Dive session and Dive Memory state on host when opening or reconnecting.
  useEffect(() => {
    if (!focused || !liveSupported || linkStatus !== "online") return;
    void actions.liveCapabilities().catch(() => {});
  }, [focused, liveSupported, linkStatus, actions]);

  useEffect(() => {
    if (!liveActive || !liveSupported || linkStatus !== "online" || liveHasMemory) return;
    void actions.liveMemoryGet().catch(() => {});
  }, [liveActive, liveSupported, linkStatus, liveHasMemory, actions]);

  // Surface mid-session Dive errors instead of silently dismissing the HUD.
  useEffect(() => {
    if (liveState !== "error" || !liveError) return;
    const key = `${liveId ?? ""}:${liveError}`;
    if (lastLiveErrorKeyRef.current === key) return;
    lastLiveErrorKeyRef.current = key;
    Alert.alert(pick({ zh: "Dive 已断开", en: "Dive disconnected", ja: "Dive が切断されました" }), liveError);
  }, [liveState, liveError, liveId, pick]);

  // Android's back leaves the full screen before it leaves the viewer.
  useEffect(() => {
    if (!focused || !fullscreen) return;
    const subscription = BackHandler.addEventListener("hardwareBackPress", () => {
      present(false);
      return true;
    });
    return () => subscription.remove();
  }, [focused, fullscreen, present]);

  const keyboardOpen = useKeyboardState((state) => state.isVisible);
  const keyboardUp = useRef(keyboardOpen);
  keyboardUp.current = keyboardOpen;
  const keyboardRetry = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(keyboardRetry.current), []);
  useEffect(() => () => clearTimeout(justUnlockedTimerRef.current), []);

  useEffect(() => {
    const sub = AppState.addEventListener("change", (next) => {
      setAppForeground(next !== "background");
    });
    return () => sub.remove();
  }, []);

  useEffect(() => {
    let alive = true;
    const refreshAuth = () => {
      void detectDeviceAuthKind().then((kind) => {
        if (alive) setDeviceAuthKind(kind);
      });
    };
    refreshAuth();
    const sub = AppState.addEventListener("change", (next) => {
      if (next === "active") refreshAuth();
    });
    return () => {
      alive = false;
      sub.remove();
    };
  }, []);

  // Reset per-computer lock-screen unlock state whenever switching computers.
  useEffect(() => {
    promptedForLockEpisodeRef.current = false;
    unlockingDesktopRef.current = false;
    prevOsLockedRef.current = false;
    setOsLockState(null);
    setUnlockingDesktop(false);
    setJustUnlockedDesktop(false);
    setDesktopUnlockError(null);
    setDismissedLockBanner(false);
  }, [computer.key]);

  // Poll remote OS lock screen state while viewing; invisible & idle when the computer is unlocked.
  useEffect(() => {
    const pollMs = resolveDesktopUnlockPollInterval({
      supported: screenUnlockSupported,
      focused,
      foreground: appForeground,
      online: linkStatus === "online",
      hasViewer: Boolean(viewer),
      hasFailure: Boolean(failure),
      locked: osLockState?.locked === true,
    });
    if (pollMs === null) return;
    let alive = true;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const probe = async () => {
      try {
        const next = await link.call("screen.lockState", {}, 4_000);
        if (!alive) return;
        const wasLocked = prevOsLockedRef.current;
        prevOsLockedRef.current = next.locked;
        if (wasLocked !== next.locked) {
          promptedForLockEpisodeRef.current = false;
          setDismissedLockBanner(false);
          setDesktopUnlockError(null);
        }
        setOsLockState((previous) => {
          if (
            previous &&
            previous.locked === next.locked &&
            previous.canUnlock === next.canUnlock &&
            previous.platform === next.platform &&
            previous.reason === next.reason
          ) {
            return previous;
          }
          return next;
        });
      } catch {
        // Older host or transient RPC failure: stay silent and keep normal screen behavior.
      }
      if (alive) {
        timer = setTimeout(() => void probe(), pollMs);
      }
    };

    void probe();
    return () => {
      alive = false;
      if (timer) clearTimeout(timer);
    };
  }, [screenUnlockSupported, focused, appForeground, linkStatus, viewer, failure, osLockState?.locked, link]);

  const computerKeyRef = useRef(computer.key);
  computerKeyRef.current = computer.key;
  const focusedRef = useRef(focused);
  focusedRef.current = focused;
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // Consume "just unlocked" signal from DesktopUnlockScreen before auto-prompt evaluates stale lock state.
  useEffect(() => {
    if (!focused) return;
    if (consumeDesktopJustUnlocked(computer.key)) {
      prevOsLockedRef.current = false;
      promptedForLockEpisodeRef.current = false;
      setDismissedLockBanner(false);
      setDesktopUnlockError(null);
      setOsLockState((prev) => (prev ? { ...prev, locked: false } : prev));
    }
  }, [focused, computer.key]);

  const runDesktopUnlock = useCallback(async () => {
    if (unlockingDesktopRef.current || !osLockState?.locked || !osLockState.canUnlock || deviceAuthKind === "none") return;
    const targetKey = computer.key;
    unlockingDesktopRef.current = true;
    promptedForLockEpisodeRef.current = true;
    setDesktopUnlockError(null);
    const authName = pick(deviceAuthKindLabel(deviceAuthKind));
    try {
      const auth = await unlockAndReadDesktopPassword(targetKey, {
        promptMessage: pick({
          zh: `使用${authName}解锁 ${computerName}`,
          en: `Unlock ${computerName} with ${authName}`,
          ja: `${authName} で ${computerName} のロックを解除`,
        }),
        cancelLabel: t("common.cancel"),
        fallbackLabel: pick({ zh: "使用手机密码", en: "Use Passcode", ja: "パスコードを使う" }),
      });
      // Re-verify the active target computer & screen focus after async biometric prompt.
      if (!mountedRef.current || !focusedRef.current || computerKeyRef.current !== targetKey) {
        return;
      }
      if (!auth.ok) {
        if (auth.notConfigured) {
          setDeviceAuthKind("none");
          return;
        }
        if (!auth.cancelled && !auth.missing) {
          setDesktopUnlockError(
            pick({
              zh: `${authName}验证未通过，请重试`,
              en: `${authName} authentication failed. Try again.`,
              ja: `${authName} 認証に失敗しました。再試行してください。`,
            }),
          );
        }
        return;
      }

      setUnlockingDesktop(true);
      const result = await link.call("screen.unlockDesktop", { password: auth.password }, 15_000);
      if (!mountedRef.current || computerKeyRef.current !== targetKey) return;
      if (result.unlocked) {
        haptics.success();
        prevOsLockedRef.current = false;
        promptedForLockEpisodeRef.current = false;
        setDesktopUnlockError(null);
        setDismissedLockBanner(false);
        setOsLockState((prev) => (prev ? { ...prev, locked: false } : prev));
        setJustUnlockedDesktop(true);
        clearTimeout(justUnlockedTimerRef.current);
        justUnlockedTimerRef.current = setTimeout(() => setJustUnlockedDesktop(false), 1600);
      } else {
        haptics.error();
        setDesktopUnlockError(
          result.message ||
            pick(describeLockUnavailableReason(result.reason ?? "still_locked", osLockState.platform)),
        );
      }
    } catch {
      haptics.error();
      setDesktopUnlockError(pick(describeLockUnavailableReason("failed", osLockState.platform)));
    } finally {
      unlockingDesktopRef.current = false;
      setUnlockingDesktop(false);
    }
  }, [osLockState, deviceAuthKind, computer.key, computerName, link, pick, t]);

  // Automatically prompt the phone's configured unlock method once per lock episode when the remote computer is on its OS login screen.
  useEffect(() => {
    if (
      shouldAutoPromptDesktopUnlock({
        focused,
        foreground: appForeground,
        online: linkStatus === "online",
        pictureReady,
        hasFailure: Boolean(failure),
        deviceAuthKind,
        lockState: osLockState,
        configured: desktopUnlockConfigured,
        autoPrompt: desktopUnlockAutoPrompt,
        unlocking: unlockingDesktop,
        promptedForLockEpisode: promptedForLockEpisodeRef.current,
        dismissedForLockEpisode: dismissedLockBanner,
      })
    ) {
      void runDesktopUnlock();
    }
  }, [
    focused,
    appForeground,
    linkStatus,
    pictureReady,
    failure,
    deviceAuthKind,
    osLockState,
    desktopUnlockConfigured,
    desktopUnlockAutoPrompt,
    unlockingDesktop,
    dismissedLockBanner,
    runDesktopUnlock,
  ]);

  const openDesktopUnlockSetup = useCallback(() => {
    router.push({ pathname: "/desktop-unlock", params: { unlockNow: "1" } });
  }, []);

  const unlockOverlay = useMemo(
    () =>
      screenUnlockSupported && pictureReady && !failure ? (
        <DesktopUnlockBanner
          topInset={fullscreen ? insets.top : topInset}
          leftInset={fullscreen ? insets.left : 0}
          rightInset={fullscreen ? insets.right : 0}
          lockState={osLockState}
          configured={desktopUnlockConfigured}
          deviceAuthKind={deviceAuthKind}
          unlocking={unlockingDesktop}
          justUnlocked={justUnlockedDesktop}
          errorMessage={desktopUnlockError}
          dismissed={dismissedLockBanner}
          onUnlock={() => void runDesktopUnlock()}
          onConfigure={openDesktopUnlockSetup}
          onDismiss={() => setDismissedLockBanner(true)}
        />
      ) : null,
    [
      screenUnlockSupported,
      pictureReady,
      failure,
      fullscreen,
      insets.top,
      insets.left,
      insets.right,
      topInset,
      osLockState,
      desktopUnlockConfigured,
      deviceAuthKind,
      unlockingDesktop,
      justUnlockedDesktop,
      desktopUnlockError,
      dismissedLockBanner,
      runDesktopUnlock,
      openDesktopUnlockSetup,
    ],
  );
  // What the page is told about the display it has: under the header only the sides and the bottom are the phone's edges.
  const chrome = useMemo(
    () =>
      JSON.stringify({
        fullscreen,
        landscape,
        mode,
        // Hide the separate rotation control when connected to an older host.
        canRotate: false,
        canRetryScreen: true,
        fontScale: window.fontScale,
        // This app lets the page play video in place: the page may take the picture as a video track.
        video: !relayOnly,
        nativePicture: playback === "native",
        // RN owns the unified initial loading overlay so WebView never flashes a second loading UI.
        nativeLoading: true,
        // This app starts a new viewer for a new pacing choice (`pacing` in the address).
        canPace: true,
        canMatch,
        match,
        relayFallback: !relayOnly,
        clear: null,
        // Whether the keyboard is on the screen: the system tells the app, and a page only its field's focus,
        // which a phone leaves standing when it takes the keyboard away.
        keyboard: keyboardOpen,
        shortcuts,
        liveSupported: showLiveEntry,
        liveActive,
        divisions: layout?.divisions ?? [],
        // The keyboard covers the bottom edge while it is up.
        insets: { top: fullscreen ? insets.top : topInset, right: insets.right, bottom: keyboardOpen ? 0 : insets.bottom, left: insets.left },
      }),
    [fullscreen, landscape, window.fontScale, topInset, keyboardOpen, shortcuts, showLiveEntry, liveActive, layout?.divisions, insets.top, insets.right, insets.bottom, insets.left, relayOnly, playback, mode, canMatch, match],
  );
  const onMessage = useCallback(
    (message: ScreenPageMessage, generation: number) => {
      if (message.type === "fullscreen") present(message.on === true);
      else if (message.type === "liveToggle") toggleLive();
      else if (message.type === "haptic") (message.kind === "medium" ? haptics.medium : haptics.light)();
      else if (message.type === "keyboard") {
        focus(owner);
        clearTimeout(keyboardRetry.current);
        keyboardRetry.current = setTimeout(() => {
          if (!keyboardUp.current) inject(owner, "window.linkshellKeyboard && window.linkshellKeyboard(); true;", generation);
        }, 900);
      } else if (message.type === "shortcuts") {
        const kept = screenShortcuts(message.list);
        saveScreenShortcuts(kept);
        setShortcuts(kept);
      } else if (message.type === "clipboard") {
        const focusAtRead = focusGeneration.current;
        void Clipboard.getStringAsync()
          .catch(() => "")
          .then((text) => {
            if (focusGeneration.current === focusAtRead) inject(owner, `window.linkshellClipboard && window.linkshellClipboard(${JSON.stringify(text.slice(0, 20_000))}); true;`, generation);
          });
      } else if (message.type === "setDeviceClipboard") {
        // What the computer copied, fetched by the page over its own connection to the host.
        if (typeof message.text === "string" && message.text) void Clipboard.setStringAsync(message.text.slice(0, 100_000)).catch(() => {});
      } else if (message.type === "screenPrivacy") {
        const patch: { curtain?: boolean; lockOnDisconnect?: boolean } = {};
        if (typeof message.curtain === "boolean") patch.curtain = message.curtain;
        if (typeof message.lockOnDisconnect === "boolean") patch.lockOnDisconnect = message.lockOnDisconnect;
        if (patch.curtain !== undefined || patch.lockOnDisconnect !== undefined) {
          void link
            .call("screen.privacy", patch)
            .then((next) => {
              inject(owner, `window.linkshellPrivacy && window.linkshellPrivacy(${JSON.stringify(next)}); true;`, generation);
            })
            .catch(() => {});
        }
      } else if (message.type === "ready" && Platform.OS === "android") focus(owner);
    },
    [present, toggleLive, focus, inject, owner, link],
  );

  // The page ends above the keyboard, frame by frame, so its key bar sits on the keys.
  const { height: keyboardHeight } = useReanimatedKeyboardAnimation();
  const lift = useAnimatedStyle(() => ({ paddingBottom: Math.max(-keyboardHeight.value, 0) }));
  const routePresentation = useRef<ScreenPresentation>(null!);
  routePresentation.current = { viewport, clipInsets, bottomInset: insets.bottom, chrome, keyboardLift: lift, overlay: unlockOverlay, onMessage, onCancel: exitScreen };
  useLayoutEffect(() => {
    if (!focused) return;
    const resume = () => {
      if (!navigation.isFocused()) return;
      if (!routeActive.current) {
        routeActive.current = true;
        attach(owner);
        publishPresentation(owner, routePresentation.current);
      }
      inject(owner, `window.linkshellPresent && window.linkshellPresent(${fullscreenRef.current}); true;`);
      measureAnchor();
    };
    const leave = () => {
      if (!routeActive.current) return;
      routeActive.current = false;
      focusGeneration.current += 1;
      clearTimeout(keyboardRetry.current);
      detach(owner);
    };
    resume();
    // The retained receiver is outside the native stack and cannot follow its pop animation.
    // Hide it before a JS pop, or as a native swipe starts, instead of waiting for blur.
    const remove = navigation.addListener("beforeRemove", leave);
    const start = navigation.addListener("transitionStart", ({ data }) => {
      if (data.closing) {
        transitioning.current = false;
        leave();
      } else {
        transitioning.current = true;
      }
    });
    const end = navigation.addListener("transitionEnd", ({ data }) => {
      transitioning.current = false;
      if (!data.closing) resume();
    });
    const cancelGesture = navigation.addListener("gestureCancel", () => {
      transitioning.current = false;
      resume();
    });
    return () => {
      transitioning.current = false;
      remove();
      start();
      end();
      cancelGesture();
      leave();
      void clearOrientationRequest().catch(() => {});
    };
  }, [focused, navigation, attach, detach, inject, owner, measureAnchor, publishPresentation]);
  useLayoutEffect(() => {
    if (!focused || !routeActive.current) return;
    measureAnchor();
    publishPresentation(owner, { viewport, clipInsets, bottomInset: insets.bottom, chrome, keyboardLift: lift, overlay: unlockOverlay, onMessage, onCancel: exitScreen });
  }, [focused, measureAnchor, publishPresentation, owner, viewport, clipInsets, insets.bottom, chrome, lift, unlockOverlay, onMessage, exitScreen]);
  const current = viewer?.displays.find((entry) => entry.index === display);
  const streamVia = viewer?.via;

  const connectingBackdrop = !pictureReady && !failure && (linkStatus === "online" || linkStatus === "connecting");

  // The header is set from these, so they change only when what it shows does (not on every
  // frame report, input event or Dive line this page re-renders for).
  const headerHandlers = useRef({ toggleAudio, selectDisplay });
  headerHandlers.current = { toggleAudio, selectDisplay };
  const headerTitle = pick({ zh: "电脑屏幕", en: "Computer Screen", ja: "PC 画面" });
  const headerTitleWidth = Math.max(120, Math.min(360, window.width - insets.left - insets.right - 144));
  const displays = viewer?.displays;
  const headerSubtitle = viewer
    ? [
        current && viewer.displays.length > 1 ? current.name : null,
        formatScreenConnectionPath({ playback, nativePath, videoPath, streamVia, isDirectComputer: computer.kind === "direct" }),
      ].filter(Boolean).join(" · ")
    : undefined;
  const gestureEnabled = screenGestureEnabled({ fullscreen, pictureReady, mode });
  const screenOptions = useMemo(
    () => ({
      title: headerTitle,
      ...(nativeStatusBar ? { statusBarHidden: fullscreen, statusBarStyle: "light", statusBarAnimation: "fade" } as const : {}),
      headerTitle: Platform.OS === "ios" ? undefined : () => (
        <View style={{ alignItems: Platform.OS === "ios" ? "center" : "flex-start", maxWidth: headerTitleWidth }}>
          <Text numberOfLines={1} style={[type.headline, { color: "#ffffff" }]}>{headerTitle}</Text>
          {headerSubtitle !== undefined ? (
            <Text numberOfLines={1} style={[type.caption, { color: "rgba(255,255,255,0.6)" }]}>
              {headerSubtitle}
            </Text>
          ) : null}
        </View>
      ),
      headerTintColor: "#ffffff",
      headerTitleStyle: { color: "#ffffff" },
      headerStyle: { backgroundColor: Platform.OS === "ios" ? "transparent" : "#000000" },
      contentStyle: { backgroundColor: "#000000" },
      ...(Platform.OS === "ios" ? { unstable_nativeProps: { headerConfig: { experimental_userInterfaceStyle: "dark" as const } } } : {}),
      headerShadowVisible: false,
      // Keep the live surface in one coordinate space while the system controls come and go.
      headerTransparent: true,
      headerShown: !fullscreen,
      navigationBarHidden: fullscreen,
      autoHideHomeIndicator: fullscreen,
      // Keep swipe-back enabled until the live screen is showing in an active control mode.
      gestureEnabled,
    }),
    [headerTitle, headerTitleWidth, headerSubtitle, fullscreen, gestureEnabled],
  );
  const headerActions = useMemo((): HeaderAction[] => [
    ...(audioAvailable
      ? [
          {
            kind: "button" as const,
            key: "audio",
            icon: {
              sf: (audio ? "speaker.wave.2.fill" : "speaker.slash") as "speaker.wave.2.fill" | "speaker.slash",
              md: (audio ? "volume_up" : "volume_off") as "volume_up" | "volume_off",
            },
            label: audio ? pick({ zh: "静音", en: "Mute", ja: "ミュート" }) : pick({ zh: "声音", en: "Sound", ja: "サウンド" }),
            live: audio,
            onPress: () => {
              haptics.selection();
              headerHandlers.current.toggleAudio();
            },
          },
        ]
      : []),
    ...(displays && displays.length > 1
      ? [
          {
            kind: "menu" as const,
            key: "display",
            icon: { sf: "rectangle.on.rectangle" as const, md: "screenshot_monitor" as const },
            label: pick({ zh: "切换屏幕", en: "Switch Display", ja: "画面を切替" }),
            items: displays.map((entry) => ({
              title: entry.index === display ? `${entry.name} ✓` : entry.name,
              icon: { sf: "display" as const, md: "desktop_windows" as const },
              onPress: () => headerHandlers.current.selectDisplay(entry.index),
            })),
          },
        ]
      : []),
  ], [audioAvailable, audio, displays, display, pick]);

  return (
    <View ref={anchor} collapsable={false} onLayout={(event) => { geometry.onLayout(event); measureAnchor(); }} style={{ flex: 1, backgroundColor: connectingBackdrop ? "#08090e" : "#000000" }}>
      {focused ? <ScreenKeepAwake /> : null}
      <LayoutProbe onMetrics={geometry.onMetrics} revision={geometry.revision} />
      {!nativeStatusBar ? <StatusBar style="light" hidden={fullscreen} animated /> : null}
      <Stack.Screen options={screenOptions} />
      {/* Dive and Mic now live inside the unified #bar toolbar (works in both portrait and fullscreen). */}
      {!fullscreen && viewer && (audioAvailable || viewer.displays.length > 1) ? <HeaderActions actions={headerActions} /> : null}
      {failure ? (
        <ScrollView style={{ flex: 1 }} contentInsetAdjustmentBehavior="never" contentContainerStyle={{ flexGrow: 1, alignItems: "center", justifyContent: "center", paddingTop: Math.max(insets.top, fullscreen ? 0 : headerHeight) + 24, paddingBottom: insets.bottom + 24, paddingLeft: insets.left + 24, paddingRight: insets.right + 24, gap: 12 }}>
          <Icon sf="display" md="desktop_access_disabled" size={36} color="rgba(255,255,255,0.45)" />
          <Text style={[type.subhead, { color: "rgba(255,255,255,0.75)", textAlign: "center" }]}>{screenFailureText(failure, locale)}</Text>
          <Button title={failure === SCREEN_IDLE ? t("connection.reconnect") : t("common.retry")} variant="tonal" size="small" onPress={retry} />
        </ScrollView>
      ) : !viewer && linkStatus !== "online" && linkStatus !== "connecting" ? (
        // The picture only starts once the computer is reachable: say what it waits for
        // instead of a "connecting" page that cannot finish.
        <ScrollView style={{ flex: 1 }} contentInsetAdjustmentBehavior="never" contentContainerStyle={{ flexGrow: 1, alignItems: "center", justifyContent: "center", paddingTop: Math.max(insets.top, fullscreen ? 0 : headerHeight) + 24, paddingBottom: insets.bottom + 24, paddingLeft: insets.left + 24, paddingRight: insets.right + 24, gap: 12 }}>
          <Icon sf={linkStatus === "locked" ? "lock" : "wifi.slash"} md={linkStatus === "locked" ? "lock" : "wifi_off"} size={36} color="rgba(255,255,255,0.45)" />
          <Text style={[type.subhead, { color: "rgba(255,255,255,0.75)", textAlign: "center" }]}>
            {linkStatus === "locked" ? pick({ zh: "这台电脑设置了访问密码", en: "This computer has an access password", ja: "このコンピュータにはパスワードが設定されています" }) : pick({ zh: "电脑暂时连不上", en: "Can't reach the computer", ja: "コンピュータに接続できません" })}
          </Text>
          <Text style={[type.footnote, { color: "rgba(255,255,255,0.5)", textAlign: "center" }]}>
            {linkStatus === "locked" ? pick({ zh: "输入密码后才能查看屏幕", en: "Enter the password to view the screen", ja: "画面を見るにはパスワードを入力してください" }) : pick({ zh: "连上之后，画面会自动显示", en: "The picture will appear once it's connected", ja: "接続されると画面が自動で表示されます" })}
          </Text>
          {linkStatus === "locked" ? <Button title={pick({ zh: "输入访问密码", en: "Enter Password", ja: "パスワードを入力" })} variant="tonal" size="small" onPress={() => router.push("/unlock")} /> : null}
        </ScrollView>
      ) : null}
      {liveActive && !failure ? (
        <LiveHud
          voiceMode={liveVoiceMode}
          talking={liveTalking}
          fullscreen={fullscreen}
          bottomInset={keyboardOpen ? 0 : insets.bottom}
          leftInset={insets.left}
          rightInset={insets.right}
          onToggleVoiceMode={() => {
            setLiveTalking(false);
            setLiveVoiceMode(liveVoiceMode === "handsfree" ? "ptt" : "handsfree");
          }}
          onTalkStart={() => {
            setLiveTalking(true);
          }}
          onTalkEnd={() => {
            if (!liveTalking) return;
            setLiveTalking(false);
            if (playback === "native") {
              triggerLiveSpeechEnd();
            } else {
              void actions.liveSpeechEnd().catch(() => {});
            }
          }}
          onConfirm={(confirm, allow) => {
            void actions.liveConfirm(confirm.actionId, allow, false, confirm.liveId).catch(() => {});
          }}
          onMemoryScan={(includeBookmarks) => {
            void actions.liveMemoryScan({ includeBookmarks, background: true }).catch((err: unknown) => {
              const msg = err instanceof Error ? err.message : String(err);
              Alert.alert(pick({ zh: "后台了解工作台失败", en: "Couldn't scan your workspace", ja: "ワークスペースを把握できませんでした" }), msg);
            });
          }}
          onMemoryDismiss={() => {
            void actions.liveMemorySet({ dismissed: true }).catch(() => {});
          }}
          onStop={() => {
            liveStartingRef.current = false;
            triggerLiveBargeIn();
            setLiveTalking(false);
            void actions.liveStop().catch(() => {});
          }}
        />
      ) : null}
    </View>
  );
}


function ScreenKeepAwake() {
  useKeepAwake("screen");
  return null;
}
