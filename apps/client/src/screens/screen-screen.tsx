import { nativeStatusBar } from "@/lib/native-status-bar";
import * as Clipboard from "expo-clipboard";
import { useKeepAwake } from "expo-keep-awake";
import { router, Stack, useIsFocused, useNavigation, type NativeStackNavigationProp } from "expo-router";
import { useHeaderHeight, type ParamListBase } from "expo-router/react-navigation";
import { StatusBar } from "expo-status-bar";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Alert, BackHandler, Platform, ScrollView, View } from "react-native";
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
import { HeaderActions } from "@/components/header-actions";
import { Icon } from "@/components/icon";
import { LiveHud, shouldShowLiveEntry } from "@/components/live-hud";
import { useActions, useClient, useConnection, useConnectionStatus } from "@/lib/client";
import { useDiveAccess } from "@/lib/dive-access";
import { SCREEN_IDLE, useScreenSession, type ScreenPageMessage, type ScreenPresentation, type ScreenViewport } from "@/lib/screen-session";
import { formatScreenConnectionPath } from "@/lib/screen-playback";
import { haptics } from "@/lib/haptics";
import { type ScreenMode, loadScreenShortcuts, saveScreenShortcuts, screenShortcuts } from "@/lib/settings";
import { type } from "@/theme/type";

/**
 * Guarantees the native header bar (including iOS 26 Liquid Glass back pill) is never covered
 * by the persistent screen overlay even when `useHeaderHeight()` momentarily reports 0.
 */
export function resolveScreenHeaderInset(params: { fullscreen: boolean; headerHeight: number; safeTop: number }): number {
  if (params.fullscreen) return 0;
  return Math.max(params.headerHeight, params.safeTop + 56);
}

/**
 * Keep swipe-back enabled while connecting or before the live screen is shown, even when the
 * user's persisted control mode is trackpad or direct touch.
 */
export function screenGestureEnabled(params: { fullscreen: boolean; pictureReady: boolean; mode: ScreenMode }): boolean {
  return !params.fullscreen && (!params.pictureReady || params.mode === "view");
}

/**
 * The computer's screen, live: the host's viewer page and H.264 stream,
 * opened through the encrypted forwarder like a port preview. The page has
 * the gestures and the toolbar (they come with the host); this screen gives it
 * what a page can't take: the whole display, its orientation, room above the
 * keyboard and word of whether it is up, the phone's clipboard, and a place to
 * keep the user's own shortcuts.
 */
export function ScreenScreen() {
  const { computer, link } = useConnection();
  const actions = useActions();
  const linkStatus = useConnectionStatus();
  const machine = useClient((state) => state.machine);
  const live = useClient((state) => state.live);
  const liveSupported = hasHostFeature(machine, "live");
  const liveActive = isLiveSessionActive(live);
  const diveAccess = useDiveAccess();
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
  const [fullscreen, setFullscreen] = useState(false);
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
  const window = useWindowDimensions();
  // Measure the picture's frame independently of the requested rotation (including folding and resizing).
  const landscape = window.width > window.height;
  const present = useCallback((full: boolean) => {
    inject(owner, `window.linkshellPresent && window.linkshellPresent(${full}); true;`);
    setFullscreen(full);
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
          "Pro 会员专属功能",
          "LinkShell Dive 面向 LinkShell Pro 会员开放（需填写您自己的 Gemini API Key）。请在电脑端管理会员后使用。",
        );
        return;
      }
      if (diveAccess.status === "sign_in_required") {
        Alert.alert("请先登录账号", "使用 LinkShell Dive 需要登录 LinkShell Pro 会员账号。", [
          { text: "取消", style: "cancel" },
          { text: "去登录", onPress: () => router.push("/account") },
        ]);
        return;
      }
      const activeProfile =
        live.profiles.find((p) => p.id === (live.defaultProfileId ?? live.profiles[0]?.id)) ?? live.profiles[0];
      if (activeProfile && !activeProfile.configured) {
        Alert.alert(
          "需要填写 Gemini API Key",
          "LinkShell Dive 由您自己的 Gemini API Key 驱动，密钥仅保存在您的 Mac 钥匙串中。",
          [
            { text: "取消", style: "cancel" },
            { text: "前往 Dive 设置", onPress: () => router.push("/dive-settings") },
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
              "需要填写 Gemini API Key",
              "请先在 Dive 设置中填入您自己的 Gemini API Key（保存在您的电脑钥匙串中）。",
              [
                { text: "取消", style: "cancel" },
                { text: "前往 Dive 设置", onPress: () => router.push("/dive-settings") },
              ],
            );
          } else {
            Alert.alert("Dive 启动失败", msg);
          }
        })
        .finally(() => {
          liveStartingRef.current = false;
        });
    }
  }, [liveActive, live.profiles, live.defaultProfileId, diveAccess.status, triggerLiveBargeIn, setLiveTalking, actions, display, liveVoiceMode, playback]);

  useEffect(() => {
    inject(
      owner,
      `window.linkshellLiveState && window.linkshellLiveState(${JSON.stringify({ supported: showLiveEntry, active: liveActive })}); true;`,
    );
  }, [inject, owner, showLiveEntry, liveActive]);

  // Keep fullscreen UI and orientation lock synchronized when the screen blurs/focuses.
  useEffect(() => {
    if (!focused) {
      if (fullscreenRef.current) setFullscreen(false);
      void clearOrientationRequest().catch(() => {});
    } else if (fullscreenRef.current) {
      void requestLandscape().catch(() => {});
    } else {
      void clearOrientationRequest().catch(() => {});
    }
  }, [focused]);

  // Sync any already-running Dive session and Dive Memory state on host when opening or reconnecting.
  useEffect(() => {
    if (!focused || !liveSupported || linkStatus !== "online") return;
    void actions.liveCapabilities().catch(() => {});
  }, [focused, liveSupported, linkStatus, actions]);

  useEffect(() => {
    if (!liveActive || !liveSupported || linkStatus !== "online" || live.memory) return;
    void actions.liveMemoryGet().catch(() => {});
  }, [liveActive, liveSupported, linkStatus, live.memory, actions]);

  // Surface mid-session Dive errors instead of silently dismissing the HUD.
  useEffect(() => {
    if (live.state !== "error" || !live.error) return;
    const key = `${live.liveId ?? ""}:${live.error}`;
    if (lastLiveErrorKeyRef.current === key) return;
    lastLiveErrorKeyRef.current = key;
    Alert.alert("Dive 已断开", live.error);
  }, [live.state, live.error, live.liveId]);

  // A screen that failed has only the header to leave by.
  useEffect(() => {
    if (failure) present(false);
  }, [failure, present]);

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
  routePresentation.current = { viewport, clipInsets, bottomInset: insets.bottom, chrome, keyboardLift: lift, onMessage, onCancel: exitScreen };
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
    publishPresentation(owner, { viewport, clipInsets, bottomInset: insets.bottom, chrome, keyboardLift: lift, onMessage, onCancel: exitScreen });
  }, [focused, measureAnchor, publishPresentation, owner, viewport, clipInsets, insets.bottom, chrome, lift, onMessage, exitScreen]);
  const current = viewer?.displays.find((entry) => entry.index === display);
  const streamVia = viewer?.via;

  const connectingBackdrop = !pictureReady && !failure && (linkStatus === "online" || linkStatus === "connecting");

  return (
    <View ref={anchor} collapsable={false} onLayout={(event) => { geometry.onLayout(event); measureAnchor(); }} style={{ flex: 1, backgroundColor: connectingBackdrop ? "#08090e" : "#000000" }}>
      {focused ? <ScreenKeepAwake /> : null}
      <LayoutProbe onMetrics={geometry.onMetrics} revision={geometry.revision} />
      {!nativeStatusBar ? <StatusBar style="light" hidden={fullscreen} animated /> : null}
      <Stack.Screen
        options={{
          title: "电脑屏幕",
          ...(nativeStatusBar ? { statusBarHidden: fullscreen, statusBarStyle: "light", statusBarAnimation: "fade" } as const : {}),
          headerTitle: Platform.OS === "ios" ? undefined : () => (
            <View style={{ alignItems: Platform.OS === "ios" ? "center" : "flex-start", maxWidth: Math.max(120, Math.min(360, window.width - insets.left - insets.right - 144)) }}>
              <Text style={[type.headline, { color: "#ffffff" }]}>电脑屏幕</Text>
              {viewer ? (
                <Text numberOfLines={1} style={[type.caption, { color: "rgba(255,255,255,0.6)" }]}>
                  {[
                    current && viewer.displays.length > 1 ? current.name : null,
                    formatScreenConnectionPath({ playback, nativePath, videoPath, streamVia, isDirectComputer: computer.kind === "direct" }),
                  ].filter(Boolean).join(" · ")}
                </Text>
              ) : null}
            </View>
          ),
          headerTintColor: "#ffffff",
          headerTitleStyle: { color: "#ffffff" },
          headerStyle: { backgroundColor: Platform.OS === "ios" ? "transparent" : "#000000" },
          contentStyle: { backgroundColor: "#000000" },
          ...(Platform.OS === "ios" ? { unstable_nativeProps: { headerConfig: { experimental_userInterfaceStyle: "dark" } } } : {}),
          headerShadowVisible: false,
          // Keep the live surface in one coordinate space while the system controls come and go.
          headerTransparent: true,
          headerShown: !fullscreen,
          navigationBarHidden: fullscreen,
          autoHideHomeIndicator: fullscreen,
          // Keep swipe-back enabled until the live screen is showing in an active control mode.
          gestureEnabled: screenGestureEnabled({ fullscreen, pictureReady, mode }),
        }}
      />
      {/* Dive and Mic now live inside the unified #bar toolbar (works in both portrait and fullscreen). */}
      {!fullscreen && viewer && (audioAvailable || viewer.displays.length > 1) ? (
        <HeaderActions
          actions={[
            ...(audioAvailable
              ? [
                  {
                    kind: "button" as const,
                    key: "audio",
                    icon: {
                      sf: (audio ? "speaker.wave.2.fill" : "speaker.slash") as "speaker.wave.2.fill" | "speaker.slash",
                      md: (audio ? "volume_up" : "volume_off") as "volume_up" | "volume_off",
                    },
                    label: audio ? "静音" : "声音",
                    live: audio,
                    onPress: () => {
                      haptics.selection();
                      toggleAudio();
                    },
                  },
                ]
              : []),
            ...(viewer.displays.length > 1
              ? [
                  {
                    kind: "menu" as const,
                    key: "display",
                    icon: { sf: "rectangle.on.rectangle" as const, md: "screenshot_monitor" as const },
                    label: "切换屏幕",
                    items: viewer.displays.map((entry) => ({
                      title: entry.index === display ? `${entry.name} ✓` : entry.name,
                      icon: { sf: "display" as const, md: "desktop_windows" as const },
                      onPress: () => selectDisplay(entry.index),
                    })),
                  },
                ]
              : []),
          ]}
        />
      ) : null}
      {failure ? (
        <ScrollView style={{ flex: 1 }} contentInsetAdjustmentBehavior="never" contentContainerStyle={{ flexGrow: 1, alignItems: "center", justifyContent: "center", paddingTop: Math.max(insets.top, fullscreen ? 0 : headerHeight) + 24, paddingBottom: insets.bottom + 24, paddingLeft: insets.left + 24, paddingRight: insets.right + 24, gap: 12 }}>
          <Icon sf="display" md="desktop_access_disabled" size={36} color="rgba(255,255,255,0.45)" />
          <Text style={[type.subhead, { color: "rgba(255,255,255,0.75)", textAlign: "center" }]}>{failure}</Text>
          {failure === SCREEN_IDLE ? <Text style={[type.footnote, { color: "rgba(255,255,255,0.5)", textAlign: "center" }]}>画面经中转传输时，3 分钟没有操作会自动断开，以节省流量</Text> : null}
          <Button title={failure === SCREEN_IDLE ? "重新连接" : "重试"} variant="tonal" size="small" onPress={retry} />
        </ScrollView>
      ) : !viewer && linkStatus !== "online" && linkStatus !== "connecting" ? (
        // The picture only starts once the computer is reachable: say what it waits for
        // instead of a "connecting" page that cannot finish.
        <ScrollView style={{ flex: 1 }} contentInsetAdjustmentBehavior="never" contentContainerStyle={{ flexGrow: 1, alignItems: "center", justifyContent: "center", paddingTop: Math.max(insets.top, fullscreen ? 0 : headerHeight) + 24, paddingBottom: insets.bottom + 24, paddingLeft: insets.left + 24, paddingRight: insets.right + 24, gap: 12 }}>
          <Icon sf={linkStatus === "locked" ? "lock" : "wifi.slash"} md={linkStatus === "locked" ? "lock" : "wifi_off"} size={36} color="rgba(255,255,255,0.45)" />
          <Text style={[type.subhead, { color: "rgba(255,255,255,0.75)", textAlign: "center" }]}>
            {linkStatus === "locked" ? "这台电脑设置了访问密码" : "电脑暂时连不上"}
          </Text>
          <Text style={[type.footnote, { color: "rgba(255,255,255,0.5)", textAlign: "center" }]}>
            {linkStatus === "locked" ? "输入密码后才能查看屏幕" : "连上之后，画面会自动显示"}
          </Text>
          {linkStatus === "locked" ? <Button title="输入访问密码" variant="tonal" size="small" onPress={() => router.push("/unlock")} /> : null}
        </ScrollView>
      ) : null}
      {liveActive && !failure ? (
        <LiveHud
          live={live}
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
              Alert.alert("后台了解工作台失败", msg);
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
