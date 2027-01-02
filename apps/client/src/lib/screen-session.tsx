import { createContext, use, useCallback, useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState, type ComponentProps, type ReactNode } from "react";
import { describeActionError, mt } from "@/lib/locale";
import { currentLocale, localText, pickLocaleText, type Locale } from "@/lib/locale-text";
import { Alert, AppState, Dimensions, Linking, PermissionsAndroid, Platform, View, type AppStateStatus, type LayoutChangeEvent } from "react-native";
import Animated from "react-native-reanimated";
import { WebView, type WebViewMessageEvent } from "react-native-webview";
import type { HostLink } from "@linkshell/client-core";
import { isLiveSessionActive } from "@linkshell/client-core";
import type { LiveMode, LiveVoiceMode, ScreenMicStatus } from "@linkshell/wire";
import { NativeScreenPane } from "@/components/native-screen-pane";
import { ScreenConnectionLoadingOverlay } from "@/components/screen-connection-loading";
import { nativeScreenAvailable, type NativeScreenPath, type ScreenState } from "../../modules/link-screen";
import { useAccount } from "./account";
import { useActions, useClient, useConnection, useStreamPath } from "./client";
// Only the standalone page renderer is bundled, never the Node host or its server.
import { viewerPage } from "../../../../packages/host/src/screen-viewer";
import { forwardPort, type Forward } from "./preview";
import {
  advanceScreenConnectStage,
  advanceScreenConnectState,
  createScreenConnectState,
  resetScreenConnectState,
  resolveScreenOverlayVisibility,
  type ScreenConnectStage,
  type ScreenConnectState,
} from "./screen-connect-state";
import { ScreenSessionLease, ScreenSessionPauseWatchdog } from "./screen-session-lease";
import {
  buildScreenViewerQuery,
  isScreenAudioAvailable,
  mobileScreenMatch,
  resolveScreenPlaybackFailure,
  legacyScreenProgressScript,
  screenAppLoadingGuardScript,
  screenAudioBridgeInstallScript,
  screenAudioInjectScript,
  screenNativePointerBridgeScript,
  type ScreenPlaybackMode,
} from "./screen-playback";
import {
  isScreenPacing,
  isScreenWidth,
  loadScreenAudio,
  loadScreenMatch,
  loadScreenMicAutoSwitch,
  loadScreenMode,
  loadScreenPacing,
  loadScreenRouteHint,
  loadScreenWidth,
  saveScreenAudio,
  saveScreenMatch,
  saveScreenMicAutoSwitch,
  saveScreenMode,
  saveScreenPacing,
  saveScreenRouteHint,
  saveScreenWidth,
  type ScreenMode,
} from "./settings";

export interface ScreenViewport { x: number; y: number; width: number; height: number }

export interface ScreenPageMessage {
  type?: string;
  on?: boolean;
  enabled?: boolean;
  mode?: string;
  kind?: string;
  list?: unknown;
  width?: unknown;
  pacing?: unknown;
  reason?: string;
  text?: unknown;
  phase?: string;
  path?: string | null;
  nativeLoading?: boolean;
  curtain?: boolean;
  lockOnDisconnect?: boolean;
  status?: ScreenMicStatus;
  autoSwitch?: boolean;
  session?: { t?: string; configure?: boolean; pause?: boolean; paused?: boolean; version?: number };
}

export interface ScreenPresentation {
  viewport: ScreenViewport | null;
  clipInsets: { top: number; left: number; right: number };
  bottomInset?: number;
  chrome: string;
  keyboardLift: ComponentProps<typeof Animated.View>["style"];
  /** Optional native RN overlay rendered above the persistent screen surface (e.g. desktop lock-screen unlock pill). */
  overlay?: ReactNode;
  onMessage(message: ScreenPageMessage, generation: number): void;
  onCancel?: () => void;
}

export { advanceScreenConnectStage };

interface Viewer {
  link: HostLink;
  accountId: string | undefined;
  generation: number;
  forward: Forward;
  displays: { index: number; name: string }[];
  source: { uri: string };
  bootstrap: string;
  playback: ScreenPlaybackMode;
  via: "direct" | "relay";
  initialTarget: { display: number; width: string };
}

interface ScreenSessionContextValue {
  viewer: Viewer | null;
  preparing: boolean;
  connectStage: ScreenConnectStage;
  pictureReady: boolean;
  generation: number;
  failure: string | null;
  display: number | null;
  mode: ScreenMode;
  playback: ScreenPlaybackMode;
  nativePath: NativeScreenPath | null;
  videoPath: NativeScreenPath | null;
  audio: boolean;
  audioAvailable: boolean;
  micEnabled: boolean;
  micAvailable: boolean;
  micStatus: ScreenMicStatus | null;
  micAutoSwitch: boolean;
  match: boolean;
  canMatch: boolean;
  attach(owner: object): void;
  detach(owner: object): void;
  present(owner: object, presentation: ScreenPresentation): void;
  inject(owner: object, script: string, generation?: number): void;
  focus(owner: object): void;
  selectDisplay(display: number): void;
  setAudio(enabled: boolean): void;
  toggleAudio(): void;
  toggleMic(): void;
  setMicEnabled(enabled: boolean): void;
  setMicAutoSwitch(autoSwitch: boolean): void;
  installMic(): void;
  liveVoiceMode: LiveVoiceMode;
  liveTalking: boolean;
  setLiveVoiceMode(mode: LiveVoiceMode): void;
  setLiveTalking(talking: boolean): void;
  triggerLiveBargeIn(): void;
  triggerLiveSpeechEnd(): void;
  retry(): void;
  cancel(): void;
}

/** The host's words when another device takes the screen (screen-viewer.ts SCREEN_TAKEN). */
const SCREEN_TAKEN = "屏幕画面被另一台设备接手了";
/** The host's words when it ends a relayed picture no one used for minutes (screen-viewer.ts SCREEN_IDLE). */
export const SCREEN_IDLE = "长时间没有操作，画面已断开";

/**
 * The failure in the app's language. The two host messages stay in the host's words in state,
 * because the session logic and the screen compare against them; only what is shown is translated.
 */
export function screenFailureText(failure: string, locale: Locale): string {
  if (failure === SCREEN_TAKEN) return pickLocaleText(locale, { zh: SCREEN_TAKEN, en: "Another device took over the screen", ja: "別のデバイスが画面を引き継ぎました" });
  if (failure === SCREEN_IDLE) return pickLocaleText(locale, { zh: SCREEN_IDLE, en: "Disconnected after a long time without use", ja: "長時間操作がなかったため切断しました" });
  return failure;
}

/**
 * Transient `inactive` states (Notification Center, Control Center, App Switcher peek, Face ID)
 * keep the screen live and visible; `background` pauses capture/Metal while retaining the session
 * so brief app switches resume without disconnecting.
 */
export function screenAppStateAction(state: AppStateStatus): "resume" | "keep" | "pause" {
  if (state === "active") return "resume";
  if (state === "background") return "pause";
  return "keep";
}

const MAX_POST_LIVE_AUTO_RECONNECTS = 2;
const LIVE_STABILITY_RESET_MS = 10_000;

function sameMicStatus(a: ScreenMicStatus | null, b: ScreenMicStatus | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.supported === b.supported &&
    a.installed === b.installed &&
    a.installing === b.installing &&
    a.active === b.active &&
    a.autoSwitch === b.autoSwitch &&
    a.deviceName === b.deviceName &&
    a.inputClients === b.inputClients &&
    a.error === b.error
  );
}

const ScreenSessionContext = createContext<ScreenSessionContextValue | null>(null);
const initialPlayback = (): ScreenPlaybackMode => nativeScreenAvailable ? "native" : "standard";

/** The real receiver stays in this slot while route components come and go. */
export function ScreenSessionProvider({ children }: { children: ReactNode }) {
  const { link, streams, computer } = useConnection();
  const actions = useActions();
  const status = useClient((state) => state.status);
  const platform = useClient((state) => state.machine?.platform);
  const liveActive = useClient((state) => isLiveSessionActive(state.live));
  const liveMode = useClient((state) => state.live.mode);
  const liveEpoch = useClient((state) => state.live.epoch);
  const liveActiveRef = useRef(liveActive);
  liveActiveRef.current = liveActive;
  const [liveVoiceMode, setLiveVoiceMode] = useState<LiveVoiceMode>("handsfree");
  const [liveTalking, setLiveTalking] = useState(false);
  const [liveBargeInToken, setLiveBargeInToken] = useState(0);
  const [liveSpeechEndToken, setLiveSpeechEndToken] = useState(0);
  const triggerLiveBargeIn = useCallback(() => setLiveBargeInToken((n) => n + 1), []);
  const triggerLiveSpeechEnd = useCallback(() => setLiveSpeechEndToken((n) => n + 1), []);
  const path = useStreamPath();
  const accountId = useAccount((state) => state.session?.userId);
  const [, redraw] = useReducer((value: number) => value + 1, 0);
  const [lease] = useState(() => new ScreenSessionLease<Viewer>((viewer) => viewer.forward.stop(), redraw));
  const [pauseWatchdog] = useState(() => new ScreenSessionPauseWatchdog((generation) => {
    if (lease.isCurrent(generation) && !lease.getSnapshot().active) {
      lease.reset();
      const nextGen = lease.getSnapshot().generation;
      setStageState((previous) => resetScreenConnectState(previous, nextGen));
    }
  }));
  const snapshot = lease.getSnapshot();
  const [foreground, setForeground] = useState(AppState.currentState !== "background");
  const backgroundPaused = useRef(AppState.currentState === "background");
  const [failure, setFailure] = useState<string | null>(null);
  const [stageState, setStageState] = useState<ScreenConnectState>(() => createScreenConnectState(snapshot.generation));
  // A blocked player needs a tap in the WebView. Uncover it without claiming a first frame.
  const [promptGeneration, setPromptGeneration] = useState<number | null>(null);
  const stageStateRef = useRef(stageState);
  stageStateRef.current = stageState;
  const autoReconnects = useRef(0);
  const [display, setDisplay] = useState<number | null>(null);
  const [width, setWidth] = useState(loadScreenWidth);
  const [mode, setMode] = useState(loadScreenMode);
  const [audio, setAudioState] = useState(loadScreenAudio);
  const [match, setMatch] = useState(loadScreenMatch);
  const [nativeAudioAvailable, setNativeAudioAvailable] = useState<boolean | undefined>(undefined);
  const [nativePath, setNativePath] = useState<NativeScreenPath | null>(null);
  const [videoPath, setVideoPath] = useState<NativeScreenPath | null>(null);
  const [micEnabled, setMicEnabledState] = useState(false);
  const [micAutoSwitch, setMicAutoSwitchState] = useState(loadScreenMicAutoSwitch);
  const [micInstallToken, setMicInstallToken] = useState(0);
  const [nativeMicAvailable, setNativeMicAvailable] = useState<boolean | undefined>(undefined);
  const [micStatus, setMicStatus] = useState<ScreenMicStatus | null>(null);
  const micEnabledRef = useRef(micEnabled);
  micEnabledRef.current = micEnabled;
  const micStatusRef = useRef<ScreenMicStatus | null>(micStatus);
  micStatusRef.current = micStatus;
  const micAutoSwitchRef = useRef(micAutoSwitch);
  micAutoSwitchRef.current = micAutoSwitch;
  const micAutoEnableAfterInstallRef = useRef(false);
  // Read when a viewer starts: a new choice is a new negotiation, so it takes a new viewer.
  const pacing = useRef(loadScreenPacing());
  const matchRef = useRef(match);
  matchRef.current = match;
  const audioRef = useRef(audio);
  audioRef.current = audio;
  const [playback, setPlayback] = useState(initialPlayback);
  const [presentation, setPresentation] = useState<ScreenPresentation | null>(null);
  const [origin, setOrigin] = useState({ x: 0, y: 0 });
  const [rootSize, setRootSize] = useState(() => {
    const win = Dimensions.get("window");
    return { width: win.width, height: win.height };
  });
  const root = useRef<View>(null);
  const web = useRef<WebView>(null);
  const owner = useRef<object | null>(null);
  const route = useRef<ScreenPresentation | null>(null);
  const desired = useRef({ display, width, mode });
  desired.current = { display, width, mode };
  const configurable = useRef<boolean | null>(null);
  const starting = useRef<number | null>(null);
  /** The way the picture came before it was ended for being unused: reconnecting goes straight back to it. */
  const resumeWith = useRef<ScreenPlaybackMode | null>(null);
  const context = useRef({ link, accountId });

  const sendSession = useCallback((active: boolean) => {
    const target = { active, display: desired.current.display ?? 0, width: desired.current.width, maxFps: 120 };
    web.current?.injectJavaScript(`window.linkshellSession && window.linkshellSession(${JSON.stringify(target)}); true;`);
  }, []);
  const sendChrome = useCallback(() => {
    if (route.current) web.current?.injectJavaScript(`window.linkshellChrome && window.linkshellChrome(${route.current.chrome}); true;`);
  }, []);
  const advanceStage = useCallback((generation: number, next: ScreenConnectStage) => {
    setStageState((previous) => advanceScreenConnectState(previous, generation, next));
  }, []);

  const syncMicToWebView = useCallback((active: boolean, autoSwitch: boolean, notify = false) => {
    web.current?.injectJavaScript(`window.linkshellMicState && window.linkshellMicState(${JSON.stringify({ active, autoSwitch, notify })}); true;`);
  }, []);

  const stopMicSilently = useCallback(() => {
    micAutoEnableAfterInstallRef.current = false;
    const wasEnabled = micEnabledRef.current;
    micEnabledRef.current = false;
    if (wasEnabled) {
      setMicEnabledState(false);
      syncMicToWebView(false, micAutoSwitchRef.current, false);
    }
    const activeViewer = lease.getSnapshot().resource;
    if (activeViewer && activeViewer.playback !== "native") {
      web.current?.injectJavaScript("typeof closeMic === 'function' ? closeMic(true) : typeof closeMicDock === 'function' && closeMicDock(); true;");
    }
  }, [lease, syncMicToWebView]);

  const reset = useCallback((options?: { preserveLoading?: boolean }) => {
    pauseWatchdog.clear();
    configurable.current = null;
    setNativeAudioAvailable(undefined);
    setNativePath(null);
    setVideoPath(null);
    setNativeMicAvailable(undefined);
    micStatusRef.current = null;
    micAutoEnableAfterInstallRef.current = false;
    micEnabledRef.current = false;
    setMicStatus(null);
    setMicEnabledState(false);
    lease.reset();
    const nextGen = lease.getSnapshot().generation;
    setStageState((previous) => resetScreenConnectState(previous, nextGen, options));
  }, [lease, pauseWatchdog]);

  useLayoutEffect(() => {
    if (context.current.link === link && context.current.accountId === accountId) return;
    context.current = { link, accountId };
    autoReconnects.current = 0;
    setDisplay(null);
    resumeWith.current = null;
    setPlayback(initialPlayback());
    setFailure(null);
    reset();
  }, [link, accountId, reset]);

  useEffect(() => link.onStatus((next) => {
    if (context.current.link !== link || next === "online") return;
    const wasLive = stageStateRef.current.generation === lease.getSnapshot().generation && stageStateRef.current.stage === "live";
    reset({ preserveLoading: next === "connecting" && !wasLive });
  }), [lease, link, reset]);

  useEffect(() => {
    const subscription = AppState.addEventListener("change", (next) => {
      const action = screenAppStateAction(next);
      if (action === "keep") return;
      if (action === "pause") {
        backgroundPaused.current = true;
        setForeground(false);
        stopMicSilently();
        if (liveActiveRef.current) {
          setLiveTalking(false);
          triggerLiveBargeIn();
          void actions.liveStop().catch(() => {});
        }
        sendSession(false);
      } else {
        const wasBackgroundPaused = backgroundPaused.current;
        backgroundPaused.current = false;
        if (wasBackgroundPaused) autoReconnects.current = 0;
        setForeground(true);
        pauseWatchdog.clear();
        if (wasBackgroundPaused && lease.getSnapshot().active) sendSession(true);
      }
    });
    return () => subscription.remove();
  }, [actions, lease, pauseWatchdog, sendSession, stopMicSilently, triggerLiveBargeIn]);
  useEffect(() => () => { pauseWatchdog.clear(); lease.dispose(); }, [lease, pauseWatchdog]);

  useEffect(() => {
    if (stageState.stage !== "live" || !foreground) return;
    const timer = setTimeout(() => {
      autoReconnects.current = 0;
    }, LIVE_STABILITY_RESET_MS);
    return () => clearTimeout(timer);
  }, [stageState.generation, stageState.stage, foreground]);

  const measureRoot = useCallback(() => root.current?.measureInWindow((x, y) => {
    setOrigin((previous) => previous.x === x && previous.y === y ? previous : { x, y });
  }), []);
  const onRootLayout = useCallback((event: LayoutChangeEvent) => {
    const { width: w, height: h } = event.nativeEvent.layout;
    if (w > 0 && h > 0) {
      setRootSize((previous) => previous.width === w && previous.height === h ? previous : { width: w, height: h });
    }
    measureRoot();
  }, [measureRoot]);

  const failedAt = useRef(0);
  useEffect(() => {
    if (failure) failedAt.current = Date.now();
  }, [failure]);
  const attach = useCallback((nextOwner: object) => {
    pauseWatchdog.clear();
    autoReconnects.current = 0;
    owner.current = nextOwner;
    lease.activate(nextOwner);
    const nextGen = lease.getSnapshot().generation;
    if (nextGen !== stageStateRef.current.generation) {
      setStageState((previous) => resetScreenConnectState(previous, nextGen));
    }
    measureRoot();
    // Opening the screen again asks for it again: what failed on an earlier visit (taken over,
    // idle, offline at the time) must not answer for this one. A session kept from a moment ago
    // still has its picture and its path; a failure that only just happened stays on screen.
    if (!lease.getSnapshot().resource && failedAt.current && Date.now() - failedAt.current > 2000) {
      failedAt.current = 0;
      setFailure(null);
      setPlayback(resumeWith.current ?? initialPlayback());
      resumeWith.current = null;
    }
    sendSession(AppState.currentState !== "background");
  }, [lease, measureRoot, pauseWatchdog, sendSession]);
  const detach = useCallback((previousOwner: object) => {
    if (owner.current !== previousOwner) return;
    // Pause before the route loses its callback; opacity alone cannot stop input or capture.
    const current = lease.getSnapshot();
    if (current.reusable && current.resource) pauseWatchdog.wait(current.generation);
    stopMicSilently();
    sendSession(false);
    owner.current = null;
    lease.deactivate(previousOwner);
    const nextGen = lease.getSnapshot().generation;
    if (nextGen !== stageStateRef.current.generation) {
      setStageState((previous) => resetScreenConnectState(previous, nextGen));
    }
  }, [lease, pauseWatchdog, sendSession, stopMicSilently]);
  const present = useCallback((routeOwner: object, next: ScreenPresentation) => {
    if (owner.current !== routeOwner) return;
    route.current = next;
    // Re-measure root alongside anchor so iPad Stage Manager / Duo window translations stay aligned.
    measureRoot();
    setPresentation(next);
    sendChrome();
  }, [measureRoot, sendChrome]);
  const inject = useCallback((routeOwner: object, script: string, generation?: number) => {
    if (owner.current !== routeOwner || !lease.getSnapshot().active || AppState.currentState === "background" || (generation !== undefined && !lease.isCurrent(generation))) return;
    web.current?.injectJavaScript(script);
  }, [lease]);
  const focus = useCallback((routeOwner: object) => {
    if (owner.current === routeOwner && lease.getSnapshot().active) web.current?.requestFocus();
  }, [lease]);
  const selectDisplay = useCallback((next: number) => {
    if (desired.current.display === next) return;
    desired.current.display = next;
    setDisplay(next);
    if (configurable.current === false) reset();
  }, [reset]);
  const setAudio = useCallback((enabled: boolean) => {
    audioRef.current = enabled;
    setAudioState(enabled);
    saveScreenAudio(enabled);
    const activeViewer = lease.getSnapshot().resource;
    if (activeViewer) {
      web.current?.injectJavaScript(screenAudioInjectScript(enabled));
    }
  }, [lease]);
  const toggleAudio = useCallback(() => {
    setAudio(!audioRef.current);
  }, [setAudio]);

  const installMic = useCallback(() => {
    const activeViewer = lease.getSnapshot().resource;
    if (activeViewer && activeViewer.playback === "native") {
      setMicInstallToken((token) => token + 1);
    } else {
      web.current?.injectJavaScript("typeof requestMicInstall === 'function' && requestMicInstall(); true;");
    }
  }, [lease]);

  const promptMicPermissionSettings = useCallback(() => {
    Alert.alert(
      localText({ zh: "需要麦克风权限", en: "Microphone Access Needed", ja: "マイクへのアクセスが必要です" }),
      localText({ zh: "请在系统设置中允许 LinkShell 使用麦克风，才能将手机麦克风直通到电脑。", en: "Allow LinkShell to use the microphone in Settings to pass your phone's microphone through to the computer.", ja: "スマートフォンのマイクをコンピュータに渡すには、設定で LinkShell にマイクの使用を許可してください。" }),
      [
        { text: mt("common.cancel"), style: "cancel" },
        { text: localText({ zh: "去设置", en: "Settings", ja: "設定を開く" }), onPress: () => { void Linking.openSettings().catch(() => {}); } },
      ],
    );
  }, []);

  const promptInstallMic = useCallback(() => {
    if (micStatusRef.current?.installing) {
      micAutoEnableAfterInstallRef.current = true;
      Alert.alert(
        localText({ zh: "正在安装虚拟麦克风驱动", en: "Installing the Virtual Microphone Driver", ja: "仮想マイクドライバをインストール中" }),
        localText({ zh: "请在电脑上输入密码完成授权，安装完成后会自动开启麦克风。", en: "Enter your password on the computer to authorize it. The microphone turns on when the install finishes.", ja: "コンピュータでパスワードを入力して許可してください。インストールが終わるとマイクが自動でオンになります。" }),
        [{ text: localText({ zh: "知道了", en: "OK", ja: "OK" }) }],
      );
      return;
    }
    Alert.alert(
      localText({ zh: "需要安装虚拟麦克风驱动", en: "Virtual Microphone Driver Needed", ja: "仮想マイクドライバが必要です" }),
      localText({ zh: "首次开启远程麦克风需要在电脑上安装 LinkShell Microphone 驱动，只需授权一次。", en: "The first time you turn on the remote microphone, the LinkShell Microphone driver is installed on the computer. You authorize it once.", ja: "リモートマイクを初めて使うときは、コンピュータに LinkShell Microphone ドライバをインストールします。許可は一度だけです。" }),
      [
        { text: mt("common.cancel"), style: "cancel" },
        {
          text: localText({ zh: "在电脑安装", en: "Install", ja: "PC にインストール" }),
          onPress: () => {
            micAutoEnableAfterInstallRef.current = true;
            installMic();
          },
        },
      ],
    );
  }, [installMic]);

  const setMicEnabled = useCallback((enabled: boolean) => {
    if (!enabled) {
      micAutoEnableAfterInstallRef.current = false;
      const wasEnabled = micEnabledRef.current;
      micEnabledRef.current = false;
      setMicEnabledState(false);
      syncMicToWebView(false, micAutoSwitchRef.current, wasEnabled);
      return;
    }
    if (micStatusRef.current && !micStatusRef.current.installed) {
      promptInstallMic();
      return;
    }
    micAutoEnableAfterInstallRef.current = false;
    const activate = () => {
      if (!lease.getSnapshot().active || AppState.currentState === "background") return;
      micEnabledRef.current = true;
      setMicEnabledState(true);
      syncMicToWebView(true, micAutoSwitchRef.current, true);
    };
    if (Platform.OS === "android") {
      void PermissionsAndroid.request(PermissionsAndroid.PERMISSIONS.RECORD_AUDIO)
        .then((result) => {
          if (result === PermissionsAndroid.RESULTS.GRANTED) {
            activate();
          } else {
            promptMicPermissionSettings();
          }
        })
        .catch(() => promptMicPermissionSettings());
      return;
    }
    activate();
  }, [lease, promptInstallMic, promptMicPermissionSettings, syncMicToWebView]);

  const toggleMic = useCallback(() => {
    const activeViewer = lease.getSnapshot().resource;
    if (activeViewer && activeViewer.playback !== "native") {
      if (!micEnabledRef.current && micStatusRef.current && !micStatusRef.current.installed) {
        promptInstallMic();
        return;
      }
      web.current?.injectJavaScript("typeof toggleMic === 'function' ? void toggleMic() : typeof toggleMicDock === 'function' && void toggleMicDock(); true;");
      return;
    }
    setMicEnabled(!micEnabledRef.current);
  }, [lease, promptInstallMic, setMicEnabled]);

  const setMicAutoSwitch = useCallback((autoSwitch: boolean) => {
    micAutoSwitchRef.current = autoSwitch;
    setMicAutoSwitchState(autoSwitch);
    saveScreenMicAutoSwitch(autoSwitch);
    syncMicToWebView(micEnabledRef.current, autoSwitch, false);
  }, [syncMicToWebView]);

  const applyMicStatus = useCallback((nextStatus: ScreenMicStatus) => {
    const prevStatus = micStatusRef.current;
    micStatusRef.current = nextStatus;
    setMicStatus((previous) => (sameMicStatus(previous, nextStatus) ? previous : nextStatus));
    if (!nextStatus.installed && micEnabledRef.current) {
      micEnabledRef.current = false;
      setMicEnabledState(false);
      syncMicToWebView(false, micAutoSwitchRef.current, false);
    }
    if (micAutoEnableAfterInstallRef.current) {
      if (nextStatus.installed && !prevStatus?.installed) {
        micAutoEnableAfterInstallRef.current = false;
        const activeViewer = lease.getSnapshot().resource;
        if (lease.getSnapshot().active && AppState.currentState !== "background") {
          if (activeViewer && activeViewer.playback !== "native") {
            web.current?.injectJavaScript("typeof toggleMic === 'function' ? void toggleMic() : typeof toggleMicDock === 'function' && void toggleMicDock(); true;");
          } else {
            setMicEnabled(true);
          }
        }
      } else if (!nextStatus.installing && !nextStatus.installed && (prevStatus?.installing || nextStatus.error)) {
        micAutoEnableAfterInstallRef.current = false;
      }
    }
  }, [lease, setMicEnabled, syncMicToWebView]);
  const retry = useCallback(() => {
    autoReconnects.current = 0;
    setFailure(null);
    // After an idle end the path that worked is still the one that works: no waiting for the others to fail again.
    setPlayback(resumeWith.current ?? initialPlayback());
    resumeWith.current = null;
    reset();
  }, [reset]);

  const cancel = useCallback(() => {
    setFailure(null);
    reset();
  }, [reset]);

  useEffect(() => {
    if (!snapshot.active || snapshot.resource || failure || !foreground || status !== "online") return;
    const generation = snapshot.generation;
    if (starting.current === generation || !lease.isCurrent(generation) || !lease.getSnapshot().active) return;
    starting.current = generation;
    if (streams.path !== "direct") {
      streams.connect(true);
    }
    const via = playback === "relay" || path !== "direct" ? "relay" : "direct";
    // Start immediately without stalling on unrelated bulk channels: screen.start is tiny JSON
    // over the open RPC tunnel and the native receiver opens its own UDP + TURN media transport in parallel.
    void link.call("screen.start", {}, 20_000).then(async ({ port, token, displays }) => {
      if (!lease.isCurrent(generation)) return;
      advanceStage(generation, "receiving");
      // Native UDP carries all video/input/audio on its own encrypted UDP + TURN transport; keeping
      // its tiny `/stream` signaling socket on the gateway RPC tunnel prevents unrelated WebRTC
      // direct-data-channel drops from tearing down an otherwise healthy native screen session.
      // Serve the controls from this app at the same loopback origin as /stream.
      // The native WebKit bridge checks that origin, including the port.
      const forward = await forwardPort(streams, port, {
        direct: playback === "standard",
        screen: {
          token,
          html: viewerPage(platform === "win32" || platform === "linux" ? platform : "darwin", currentLocale(), { appManagedLoading: true }),
        },
      });
      if (!lease.isCurrent(generation)) { forward.stop(); return; }
      const targetDisplay = displays.some((entry) => entry.index === desired.current.display) ? desired.current.display! : displays[0]?.index ?? 0;
      const target = { active: true, display: targetDisplay, width: desired.current.width, maxFps: 120 };
      // These are the initial target only. The immutable source object survives every later
      // configuration, including the native receiver which starts before the page bridge.
      const query = buildScreenViewerQuery({
        token,
        playback,
        display: targetDisplay,
        width: target.width,
        mode: desired.current.mode,
        via,
        isDirectComputer: computer.kind === "direct",
        pacing: pacing.current,
        audio: audioRef.current,
        match: matchRef.current ? mobileScreenMatch(Dimensions.get("window"), Dimensions.get("screen")) : undefined,
        fastRelay: loadScreenRouteHint(computer.key) === "relay",
      });
      const initialChrome = route.current?.chrome ?? "{}";
      const viewer: Viewer = {
        link, accountId, generation, forward, displays, playback, via, initialTarget: { display: targetDisplay, width: target.width },
        source: { uri: `${forward.url}?${query.toString()}` },
        bootstrap: `${screenAppLoadingGuardScript()} window.__linkshellChrome = Object.assign({}, window.__linkshellChrome || {}, ${initialChrome}, ${JSON.stringify({ nativePicture: playback === "native", nativeLoading: true })}); window.__linkshellSession = ${JSON.stringify(target)}; true;`,
      };
      if (lease.install(generation, viewer)) {
        desired.current.display = targetDisplay;
        setDisplay(targetDisplay);
      }
    }).catch((reason: unknown) => {
      if (lease.isCurrent(generation)) setFailure(describeActionError(reason));
    });
  }, [snapshot.active, snapshot.resource, snapshot.generation, failure, foreground, status, path, playback, link, streams, computer.kind, computer.key, platform, accountId, lease, advanceStage]);

  const viewer = snapshot.resource?.link === link && snapshot.resource.accountId === accountId ? snapshot.resource : null;
  const active = snapshot.active && foreground && status === "online";
  useEffect(() => {
    if (active && streams.path !== "direct") {
      streams.connect(true);
    }
  }, [active, streams]);
  useEffect(() => {
    if (!liveActive || !active) {
      setLiveTalking(false);
    }
  }, [liveActive, active]);
  useEffect(() => {
    if (viewer) sendSession(active);
  }, [viewer, active, display, width, sendSession]);

  const consumeAutoReconnect = useCallback(() => {
    if (autoReconnects.current >= MAX_POST_LIVE_AUTO_RECONNECTS) return false;
    autoReconnects.current += 1;
    return true;
  }, []);

  const unavailable = useCallback((failed: Viewer, description?: string) => {
    if (lease.getSnapshot().resource !== failed) return;
    // Ended for being unused: the next path would only start the picture again by itself.
    if (description === SCREEN_IDLE) resumeWith.current = failed.playback;
    const wasLive = stageStateRef.current.generation === failed.generation && stageStateRef.current.stage === "live";
    const canAutoReconnect = wasLive && description !== SCREEN_TAKEN && description !== SCREEN_IDLE && consumeAutoReconnect();
    // Another device has the screen now: trying the next path would only take it back from them.
    const resolution = resolveScreenPlaybackFailure({
      failedPlayback: failed.playback,
      description,
      takenMessage: SCREEN_TAKEN,
      idleMessage: SCREEN_IDLE,
      wasLive,
      canAutoReconnect,
    });
    if (resolution.failure) setFailure(resolution.failure);
    else if (resolution.nextPlayback && resolution.nextPlayback !== failed.playback) setPlayback(resolution.nextPlayback);
    reset({ preserveLoading: !resolution.failure && !wasLive });
  }, [lease, reset, consumeAutoReconnect]);

  const enableLegacy = useCallback((current: Viewer) => {
    if (lease.getSnapshot().resource !== current) return;
    configurable.current = false;
    lease.setReusable(current.generation, false);
    // A target chosen before capability discovery was queued in the page. An older native
    // receiver needs that queued target in a fresh URL; its initial target already works.
    if (current.initialTarget.display !== desired.current.display || current.initialTarget.width !== desired.current.width) {
      const wasLive = stageStateRef.current.generation === current.generation && stageStateRef.current.stage === "live";
      reset({ preserveLoading: !wasLive });
    }
  }, [lease, reset]);

  const onMessage = useCallback((current: Viewer, event: WebViewMessageEvent) => {
    if (lease.getSnapshot().resource !== current) return;
    let message: ScreenPageMessage;
    try { message = JSON.parse(event.nativeEvent.data) as ScreenPageMessage; } catch { return; }
    if (!message || typeof message !== "object") return;
    if (message.type === "screenRetry") {
      if (lease.getSnapshot().active && AppState.currentState !== "background") retry();
      return;
    }
    if (message.type === "screenClosed") {
      const wasActive = lease.close(current.generation);
      if (wasActive === null) return;
      pauseWatchdog.clear();
      configurable.current = null;
      if (message.reason === "idle") resumeWith.current = current.playback;
      const wasLive = stageStateRef.current.generation === current.generation && stageStateRef.current.stage === "live";
      if (
        wasActive &&
        message.reason !== "taken" &&
        message.reason !== "idle" &&
        (wasLive || backgroundPaused.current) &&
        consumeAutoReconnect()
      ) {
        const nextGen = lease.getSnapshot().generation;
        setStageState((previous) => resetScreenConnectState(previous, nextGen));
        return;
      }
      const nextGen = lease.getSnapshot().generation;
      setStageState((previous) => resetScreenConnectState(previous, nextGen));
      setFailure(wasActive ? (message.reason === "taken" ? SCREEN_TAKEN : message.reason === "idle" ? SCREEN_IDLE : localText({ zh: "屏幕连接已断开，请重新连接", en: "The screen disconnected. Reconnect to continue.", ja: "画面の接続が切れました。再接続してください" })) : null);
      return;
    }
    if (message.type === "screenSession" && !lease.getSnapshot().active) {
      // The page only forwards acknowledgements for its latest requested configuration.
      // A failed or missing pause must never leave capture running behind an invisible view.
      if (message.session?.t === "error") { reset(); return; }
      if (message.session?.t === "configured" && message.session.paused === true) pauseWatchdog.acknowledge(current.generation);
    }
    if (message.type === "nativeUnavailable") unavailable(current);
    else if (message.type === "screenFallback") unavailable(current);
    else if (message.type === "screenLegacy") enableLegacy(current);
    else if (message.type === "audio" && typeof message.enabled === "boolean") {
      audioRef.current = message.enabled;
      setAudioState(message.enabled);
      saveScreenAudio(message.enabled);
    } else if (message.type === "micStatus" && message.status && typeof message.status === "object") {
      applyMicStatus(message.status);
    } else if (message.type === "micToggle") {
      setMicEnabled(!micEnabledRef.current);
    } else if (message.type === "micNeedInstall") {
      promptInstallMic();
    } else if (message.type === "micState" && typeof message.enabled === "boolean") {
      micEnabledRef.current = message.enabled;
      setMicEnabledState(message.enabled);
    } else if (message.type === "micAutoSwitch" && typeof message.autoSwitch === "boolean") {
      micAutoSwitchRef.current = message.autoSwitch;
      setMicAutoSwitchState(message.autoSwitch);
      saveScreenMicAutoSwitch(message.autoSwitch);
    }
    else if (message.type === "screenSession" && message.session?.t === "capabilities") {
      const supported = message.session.version === 1 && message.session.configure === true;
      configurable.current = supported;
      lease.setReusable(current.generation, supported && message.session.pause === true);
      if (!supported) enableLegacy(current);
    } else if (message.type === "width" && isScreenWidth(message.width)) {
      saveScreenWidth(message.width);
      if (desired.current.width !== message.width) {
        desired.current.width = message.width;
        setWidth(message.width);
        if (configurable.current === false) reset();
      }
    } else if (message.type === "pacing" && isScreenPacing(message.pacing)) {
      saveScreenPacing(message.pacing);
      if (pacing.current !== message.pacing) {
        pacing.current = message.pacing;
        // A new viewer the same way the picture came (playback is kept): only the answer changes.
        reset();
      }
    } else if (message.type === "match" && typeof message.enabled === "boolean") {
      saveScreenMatch(message.enabled);
      if (matchRef.current !== message.enabled) {
        matchRef.current = message.enabled;
        setMatch(message.enabled);
        reset();
      }
    } else if (message.type === "pictureReady") {
      advanceStage(current.generation, "live");
    } else if (message.type === "videoPath") {
      const nextPath = message.path === "lan" || message.path === "direct" || message.path === "relay" ? message.path : null;
      setVideoPath((previous) => (previous === nextPath ? previous : nextPath));
      if (nextPath) saveScreenRouteHint(computer.key, nextPath === "relay" ? "relay" : "direct");
    } else if (message.type === "screenLoading") {
      if (message.phase === "blocked" || message.phase === "error") {
        setPromptGeneration(current.generation);
      } else if (message.phase === "ready") {
        advanceStage(current.generation, "live");
      } else if (message.phase === "receiving") {
        advanceStage(current.generation, "receiving");
      }
    } else if (message.type === "mode" || message.type === "ready") {
      if (message.type === "mode" && (message.mode === "view" || message.mode === "trackpad" || message.mode === "touch")) {
        setMode(message.mode);
        saveScreenMode(message.mode);
      }
      if (message.type === "ready") {
        // Page readiness only confirms the controls are loaded. The decoder may still fall back.
        advanceStage(current.generation, "receiving");
        if (message.nativeLoading !== true) {
          web.current?.injectJavaScript(legacyScreenProgressScript());
        }
        sendChrome();
        sendSession(lease.getSnapshot().active && AppState.currentState !== "background");
      }
    }
    if (owner.current && lease.getSnapshot().active && AppState.currentState !== "background") route.current?.onMessage(message, current.generation);
  }, [lease, pauseWatchdog, unavailable, enableLegacy, reset, retry, sendChrome, sendSession, advanceStage, consumeAutoReconnect, applyMicStatus, setMicEnabled, promptInstallMic, computer.key]);

  const onLoading = useCallback((_current: Viewer) => {}, []);

  const onLoaded = useCallback((current: Viewer) => {
    if (lease.getSnapshot().resource !== current) return;
    const audioBridge = screenAudioBridgeInstallScript();
    const audioSync = audioRef.current ? screenAudioInjectScript(true) : "";
    const nativePointerBridge = Platform.OS === "ios" && current.playback === "native" ? screenNativePointerBridgeScript() : "";
    // On Android, LinkScreenView may reload the initial page once to attach its document-start native bridge;
    // wait until that bridge has run before deciding the host lacks `window.linkshellNative`.
    const nativeMissingCheck = current.playback === "native"
      ? Platform.OS === "android"
        ? 'if (window.__linkshellScreenAndroidReady === true && !window.linkshellNative) window.ReactNativeWebView.postMessage(JSON.stringify({type:"nativeUnavailable"}));'
        : 'if (!window.linkshellNative) window.ReactNativeWebView.postMessage(JSON.stringify({type:"nativeUnavailable"}));'
      : "";
    const loadingGuard = screenAppLoadingGuardScript();
    web.current?.injectJavaScript(`${nativeMissingCheck} if (typeof window.linkshellSession !== "function") window.ReactNativeWebView.postMessage(JSON.stringify({type:"screenLegacy"})); ${loadingGuard} ${audioBridge} ${audioSync} ${nativePointerBridge} true;`);
    sendChrome();
    sendSession(lease.getSnapshot().active && AppState.currentState !== "background");
    syncMicToWebView(micEnabledRef.current, micAutoSwitchRef.current, false);
  }, [lease, sendChrome, sendSession, syncMicToWebView]);

  const onNativeState = useCallback((current: Viewer, state: ScreenState) => {
    if (lease.getSnapshot().resource !== current) return;
    if (typeof state.audioAvailable === "boolean") {
      setNativeAudioAvailable(state.audioAvailable);
    }
    if (state.path === "lan" || state.path === "direct" || state.path === "relay") {
      const nextPath = state.path;
      setNativePath((previous) => (previous === nextPath ? previous : nextPath));
      saveScreenRouteHint(computer.key, nextPath === "relay" ? "relay" : "direct");
    }
    if (typeof state.micAvailable === "boolean") {
      setNativeMicAvailable(state.micAvailable);
    }
    if (state.micStatus && typeof state.micStatus === "object") {
      applyMicStatus(state.micStatus);
    }
    if (state.micPermission === "denied") {
      micAutoEnableAfterInstallRef.current = false;
      micEnabledRef.current = false;
      setMicEnabledState(false);
      syncMicToWebView(false, micAutoSwitchRef.current, false);
      promptMicPermissionSettings();
    }
    if (state.state === "receiving") {
      advanceStage(current.generation, "receiving");
    } else if (state.state === "ready") {
      advanceStage(current.generation, "live");
    }
  }, [lease, advanceStage, applyMicStatus, promptMicPermissionSettings, syncMicToWebView, computer.key]);

  const viewport = presentation?.viewport ?? (presentation ? { x: origin.x, y: origin.y, width: rootSize.width, height: rootSize.height } : null);
  const clipTop = Math.min(viewport?.height ?? 0, Math.max(0, presentation?.clipInsets.top ?? 0));
  const clipLeft = Math.min(viewport?.width ?? 0, Math.max(0, presentation?.clipInsets.left ?? 0));
  const clipRight = Math.min((viewport?.width ?? 0) - clipLeft, Math.max(0, presentation?.clipInsets.right ?? 0));
  // Lease notifications can render before the matching React state update during fallback.
  const connectStage: ScreenConnectStage = stageState.generation !== snapshot.generation && stageState.stage === "live"
    ? "connecting" : stageState.stage;
  const connectAttempt = stageState.attempt;
  const pictureReady = viewer !== null && connectStage === "live";
  const preparing = connectStage !== "connecting";
  const overlay = resolveScreenOverlayVisibility({
    routeActive: snapshot.active,
    foreground,
    hasViewport: viewport !== null,
    hasViewer: viewer !== null,
    failure,
    status,
    pictureReady,
  });
  const showOverlay = overlay.showOverlay;
  const showLoading = overlay.loadingActive && !(viewer && promptGeneration === viewer.generation);
  const audioAvailable = isScreenAudioAvailable(playback, nativeAudioAvailable);
  const micAvailable = playback === "native" ? nativeMicAvailable === true && micStatus?.supported === true : micStatus?.supported === true;
  const canMatch = mobileScreenMatch(Dimensions.get("window"), Dimensions.get("screen")) !== undefined;
  const value = useMemo<ScreenSessionContextValue>(
    () => ({
      viewer, failure, preparing, connectStage, pictureReady, generation: snapshot.generation,
      display, mode, playback, nativePath, videoPath, audio, audioAvailable,
      micEnabled, micAvailable, micStatus, micAutoSwitch,
      match, canMatch,
      attach, detach, present, inject, focus, selectDisplay,
      setAudio, toggleAudio, toggleMic, setMicEnabled, setMicAutoSwitch, installMic,
      liveVoiceMode, liveTalking, setLiveVoiceMode, setLiveTalking, triggerLiveBargeIn, triggerLiveSpeechEnd,
      retry, cancel,
    }),
    [
      viewer, failure, preparing, connectStage, pictureReady, snapshot.generation,
      display, mode, playback, nativePath, videoPath, audio, audioAvailable,
      micEnabled, micAvailable, micStatus, micAutoSwitch,
      match, canMatch,
      attach, detach, present, inject, focus, selectDisplay,
      setAudio, toggleAudio, toggleMic, setMicEnabled, setMicAutoSwitch, installMic,
      liveVoiceMode, liveTalking, setLiveVoiceMode, setLiveTalking, triggerLiveBargeIn, triggerLiveSpeechEnd,
      retry, cancel,
    ],
  );

  return <ScreenSessionContext value={value}>
    <View ref={root} collapsable={false} onLayout={onRootLayout} style={{ flex: 1 }}>
      {children}
      {/* Duo can place navigation controls at either side; keep the navigation header above clipTop uncovered. */}
      {viewer || showLoading ? <View
        pointerEvents={showOverlay ? "auto" : "none"}
        accessibilityElementsHidden={!showOverlay}
        importantForAccessibility={showOverlay ? "auto" : "no-hide-descendants"}
        style={{ position: "absolute", left: (viewport?.x ?? 0) - origin.x + clipLeft, top: (viewport?.y ?? 0) - origin.y + clipTop, width: Math.max(1, (viewport?.width ?? 1) - clipLeft - clipRight), height: Math.max(1, (viewport?.height ?? 1) - clipTop), overflow: "hidden", opacity: showOverlay ? 1 : 0 }}
      >
        {/* Keep the receiver's full frame so clipping never changes video or pointer coordinates. */}
        <Animated.View style={[{ position: "absolute", left: -clipLeft, top: -clipTop, width: viewport?.width ?? 1, height: viewport?.height ?? 1, backgroundColor: "#000000" }, presentation?.keyboardLift]}>
          {viewer ? <PersistentScreenSurface key={viewer.generation} viewer={viewer} active={active} audio={audio} mic={liveActive ? false : micEnabled} micAutoSwitch={micAutoSwitch} micInstallToken={micInstallToken} liveVoice={liveActive} liveMode={liveMode} liveVoiceMode={liveVoiceMode} liveTalking={liveTalking} liveBargeInToken={liveBargeInToken} liveSpeechEndToken={liveSpeechEndToken} liveOverlayEpoch={liveEpoch} web={web} onMessage={onMessage} onNativeState={(state) => onNativeState(viewer, state)} onUnavailable={unavailable} onLoaded={onLoaded} onLoading={onLoading} /> : null}
          {presentation?.overlay}
          <ScreenConnectionLoadingOverlay
            active={showLoading}
            fadeOut={overlay.fadeOutOnHide}
            attempt={connectAttempt}
            stage={connectStage}
            onRetry={retry}
            onCancel={presentation?.onCancel}
            top={clipTop}
            bottom={presentation?.bottomInset ?? 0}
          />
        </Animated.View>
      </View> : null}
    </View>
  </ScreenSessionContext>;
}

function PersistentScreenSurface({ viewer, active, audio, mic, micAutoSwitch, micInstallToken, liveVoice, liveMode, liveVoiceMode, liveTalking, liveBargeInToken, liveSpeechEndToken, liveOverlayEpoch, web, onMessage, onNativeState, onUnavailable, onLoaded, onLoading }: {
  viewer: Viewer;
  active: boolean;
  audio: boolean;
  mic: boolean;
  micAutoSwitch: boolean;
  micInstallToken: number;
  liveVoice: boolean;
  liveMode: LiveMode;
  liveVoiceMode: LiveVoiceMode;
  liveTalking: boolean;
  liveBargeInToken: number;
  liveSpeechEndToken: number;
  liveOverlayEpoch: number;
  web: React.RefObject<WebView | null>;
  onMessage(viewer: Viewer, event: WebViewMessageEvent): void;
  onNativeState(state: ScreenState): void;
  onUnavailable(viewer: Viewer, description?: string): void;
  onLoaded(viewer: Viewer): void;
  onLoading(viewer: Viewer): void;
}) {
  const page = <WebView
    ref={web}
    source={viewer.source}
    onLoadStart={() => onLoading(viewer)}
    originWhitelist={["http://127.0.0.1*"]}
    onMessage={(event) => onMessage(viewer, event)}
    onLoadEnd={() => onLoaded(viewer)}
    onError={() => onUnavailable(viewer, localText({ zh: "屏幕页面加载失败，请重试", en: "The screen page didn't load. Try again.", ja: "画面ページを読み込めませんでした。再試行してください" }))}
    // A stale token answers 403: without this the page stays blank behind the loading cover.
    onHttpError={({ nativeEvent }) => onUnavailable(viewer, nativeEvent.statusCode === 403
      ? localText({ zh: "屏幕连接已过期，请重新连接", en: "The screen connection expired. Reconnect to continue.", ja: "画面の接続の有効期限が切れました。再接続してください" })
      : localText({ zh: "屏幕页面加载失败，请重试", en: "The screen page didn't load. Try again.", ja: "画面ページを読み込めませんでした。再試行してください" }))}
    onContentProcessDidTerminate={() => onUnavailable(viewer)}
    injectedJavaScriptBeforeContentLoaded={viewer.bootstrap}
    bounces={false}
    scrollEnabled={false}
    overScrollMode="never"
    setBuiltInZoomControls={false}
    textZoom={100}
    automaticallyAdjustContentInsets={false}
    contentInsetAdjustmentBehavior="never"
    hideKeyboardAccessoryView
    keyboardDisplayRequiresUserAction={false}
    allowsInlineMediaPlayback
    mediaPlaybackRequiresUserAction={false}
    style={{ flex: 1, backgroundColor: viewer.playback === "native" ? "transparent" : "#000000" }}
    containerStyle={{ backgroundColor: viewer.playback === "native" ? "transparent" : "#000000" }}
  />;
  return viewer.playback === "native" ? (
    <NativeScreenPane
      url={viewer.source.uri}
      active={active}
      audio={audio}
      mic={mic}
      micMode="handsfree"
      micTalking={false}
      micAutoSwitch={micAutoSwitch}
      micInstallToken={micInstallToken}
      liveVoice={liveVoice}
      liveMode={liveMode}
      liveVoiceMode={liveVoiceMode}
      liveTalking={liveTalking}
      liveBargeInToken={liveBargeInToken}
      liveSpeechEndToken={liveSpeechEndToken}
      liveOverlayEpoch={liveOverlayEpoch}
      onState={onNativeState}
      onUnavailable={(message) => onUnavailable(viewer, message)}
    >
      {page}
    </NativeScreenPane>
  ) : page;
}

export function useScreenSession() {
  const value = use(ScreenSessionContext);
  if (!value) throw new Error("ScreenSessionProvider is missing");
  return value;
}
